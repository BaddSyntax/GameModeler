"""GameModeler Python bridge: convert game / legacy model files into one self-contained binary glTF (.glb).

Usage:
    python -P tools/convert.py <input> <output.glb> [--models C:\\GameModeler\\models]

Exit code 0 and the output file written = success; errors go to stderr (exit code 1; 2 = bad arguments).
Never run with -I or -s: numpy / Pillow / olefile live in the USER site-packages.

The parsers are the read-only reference readers in --models (imported by adding their folders to sys.path); the
geometry / axis / UV / texture / hard-point handling is ported from the reference convert_*.py scripts, WITHOUT their
normalisation (no centring, no "longest side = 1.0": the source scale and origin are kept) and without their hard-coded
game folders.  Formats (dispatch by extension):

    .mod          Starfleet Command          sfc_mod.read_mod (LOD 0)
    .pof          FreeSpace 1/2              freespace/pof.read_pof
    .sod          Star Trek Armada I/II      armada/sod.read_sod (+ convert_sod LOD selection / normals)
    .peo .geo     Homeworld 1 / Cataclysm    homeworld/hw_formats.read_mesh (+ .lif textures, .mex points, .shp gun types)
    .mesh         Sins of a Solar Empire II  port of sins2/convert_sins2.read_mesh (that module does not import cleanly)
    .x            DirectX (SE5 packs)        sev/convert_x.read_x + parse + decode_mesh
    .blend        Blender 2.45               blend245/blend_reader + blend_to_glb.Converter
    .max          old 3ds Max (OLE)          max/maxfile + convert_max.Scene
    .cob .scn     trueSpace                  cob/read_cob
    .3ds          3D Studio                  3ds/read_3ds
    .lwo          LightWave                  lwo/read_lwo (untextured: the reader has no UVs / images)

Output: glTF 2.0 (+Y up, forward -Z, right +X), one root node (extras.gm kind "model") whose children are one node per
mesh / subobject (source name kept) and one empty node per hard point (extras.gm kind "hardpoint", see FORMAT.md).
Textures are found next to the model (case-insensitive, any common extension), converted to PNG and embedded;
glow / illumination maps become emissiveTexture with emissiveFactor [1,1,1]; a texture that cannot be found is recorded
as material.extras.gm.missingTexture.
"""
import argparse
import io
import json
import os
import re
import struct
import sys
import traceback

import numpy as np
from PIL import Image

GENERATOR = "GameModeler tools/convert.py"
DEFAULT_MODELS = r"C:\GameModeler\models"
MODEL_SUBDIRS = ("", "freespace", "armada", "homeworld", "sins2", "sev", "blend245", "max", "cob", "3ds", "lwo")
TEXTURE_EXTENSIONS = (".png", ".tga", ".dds", ".bmp", ".pcx", ".jpg", ".jpeg", ".tif", ".tiff", ".gif", ".lif")
GLOW_SUFFIXES = ("-glow", "_glow", "glow", "_illum", "-illum", "_illumination", "_lum", "_emissive", "_emit", "_i")


class ConvertError(Exception):
    """A clear, user-facing conversion failure."""


def setup_models_path(models):
    if not os.path.isdir(models):
        raise ConvertError(f"reference readers folder not found: {models}")
    for sub in reversed(MODEL_SUBDIRS):
        folder = os.path.join(models, sub) if sub else models
        if os.path.isdir(folder) and folder not in sys.path:
            sys.path.insert(0, folder)


# ============================================================================================ textures
class TextureFinder:
    """Case-insensitive texture lookup: the model folder, extra folders, textures/ maps/ beside it, then the parent folder
    (and its textures/ maps/).  Ported from convert_sfc_mod.TextureFinder (incl. the DOS 8.3 short-name rule)."""

    def __init__(self, model_path, extra_dirs=(), prefer=()):
        here = os.path.dirname(os.path.abspath(model_path))
        parent = os.path.dirname(here)
        candidates = [here] + list(extra_dirs) + [os.path.join(here, "textures"), os.path.join(here, "maps"),
                                                  os.path.join(here, "texture"), parent, os.path.join(parent, "textures"),
                                                  os.path.join(parent, "maps")]
        self.dirs = []
        for directory in candidates:
            if directory and os.path.isdir(directory) and os.path.normcase(directory) not in map(os.path.normcase, self.dirs):
                self.dirs.append(directory)
        self.extensions = list(prefer) + [e for e in TEXTURE_EXTENSIONS if e not in prefer]
        self.listing = {}

    def files(self, directory):
        if directory not in self.listing:
            try:
                names = os.listdir(directory)
            except OSError:
                names = []
            self.listing[directory] = {name.lower(): os.path.join(directory, name) for name in names
                                       if os.path.isfile(os.path.join(directory, name))}
        return self.listing[directory]

    def find(self, name, extensions=None):
        if not name:
            return None
        extensions = list(extensions) if extensions else self.extensions
        base = os.path.basename(str(name).replace("\\", "/")).strip().lower()
        if not base:
            return None
        stem, extension = os.path.splitext(base)
        if extension in extensions:
            candidates = [base] + [stem + e for e in extensions if e != extension]
        else:
            candidates = [base + e for e in extensions] + [base]
        for directory in self.dirs:
            files = self.files(directory)
            for candidate in candidates:
                if candidate in files:
                    return files[candidate]
        # Library re-namer: a folder renamed to "<Race> - <name>" had its files renamed the same way, so texture "tfa_1_1"
        # became "Unknown - tfa_1_1.bmp" and "chybrid" became "Cardassian - Chybrid.bmp".  Model's own folder only.
        wanted = " - " + (stem if extension in extensions else base)
        files = self.files(self.dirs[0]) if self.dirs else {}
        renamed = [name for name in files if os.path.splitext(name)[0].endswith(wanted) and os.path.splitext(name)[1] in extensions]
        if renamed:
            renamed.sort(key=lambda name: extensions.index(os.path.splitext(name)[1]))
            return files[renamed[0]]
        short = re.match(r"^(.{1,6})~(\d+)$", stem)       # DOS 8.3 short name: the Nth image with that prefix, in name order
        if short:
            # Files that are themselves short names were already tried above, so they never count here (a folder can
            # hold ENT-D_~5..~9 next to the long names that ~1..~4 stand for).  Glow-looking names (_i, _glow ...) are
            # left out first; when that leaves too few, they count too: kit-bash packs often ship colour maps under
            # "_i" names (BC Galaxy / Nebula / Ambassador).
            # The short name plus a suffix: Neutral Zone jemdd ships only BUG1_G~1i.bmp, whose Windows alias is
            # BUG1_G~1.BMP (what the model asks for, so the game loads it as the colour map); the library de-duplicator
            # renamed AMBASS~2.bmp to "AMBASS~2 #2.bmp".  Damage variants (…D) and real (mostly black) glow maps never.
            prefix, number = short.group(1), int(short.group(2))
            for directory in self.dirs:
                files = self.files(directory)
                extended = sorted(f for f in files if os.path.splitext(f)[1] in extensions
                                  and os.path.splitext(f)[0].startswith(stem) and os.path.splitext(f)[0] != stem
                                  and not os.path.splitext(f)[0][len(stem)].isdigit()     # ~1 is not ~12
                                  and not os.path.splitext(f)[0].endswith("d"))
                for candidate in extended:
                    renamed_copy = re.fullmatch(r" #\d+", os.path.splitext(candidate)[0][len(stem):])
                    if renamed_copy or self.looks_like_colour_map(files[candidate]):
                        return files[candidate]
            for directory in self.dirs:
                files = self.files(directory)
                images = sorted(f for f in files if f.startswith(prefix) and "~" not in f
                                and os.path.splitext(f)[1] in extensions
                                and not re.search(r"_(parts|hp)(_\d+)?$", os.path.splitext(f)[0]))  # GameModeler's own shots
                not_glow = [f for f in images if not re.search(r"(_i|i|_glow|_illum)$", os.path.splitext(f)[0])]
                for matches in (not_glow, images):
                    if len(matches) >= number:
                        chosen = files[matches[number - 1]]
                        if matches is not_glow or not self.mostly_black(chosen):
                            return chosen
                        return None      # a real illumination map is no colour texture: leave it missing
        return None

    def looks_like_colour_map(self, path):
        """Glow maps are masks: mostly pure black / pure white, or one strong lit colour (Karemma's CARDGA~1i: 95% of
        pixels saturated orange).  Colour maps are mid-tone detail (Neutral Zone jemdd BUG1_G~1i: 2% extreme, 0%)."""
        try:
            image = load_image(path).convert("RGB").resize((128, 128))
        except Exception as error:
            print(f"warning: cannot read {path}: {type(error).__name__}: {error}", file=sys.stderr)
            return False
        luminance = np.asarray(image.convert("L"), dtype=np.int16)
        saturation = np.asarray(image.convert("HSV"), dtype=np.int16)[..., 1]
        extreme = float(((luminance < 24) | (luminance > 232)).mean())
        saturated = float((saturation > 150).mean())
        return extreme <= 0.3 and saturated <= 0.6

    def mostly_black(self, path):
        """True for an image that is more than half near-black pixels (how illumination maps look)."""
        try:
            histogram = load_image(path).convert("L").histogram()
        except Exception as error:
            print(f"warning: cannot read {path}: {type(error).__name__}: {error}", file=sys.stderr)
            return True
        return sum(histogram[:16]) * 2 > sum(histogram)

    def find_glow(self, color_path, suffixes=GLOW_SUFFIXES):
        """A glow / illumination companion of a found colour texture (<stem>-glow, <stem>_glow, <stem>_illum ...)."""
        if not color_path:
            return None
        stem = os.path.splitext(os.path.basename(color_path))[0]
        for suffix in suffixes:
            found = self.find(stem + suffix)
            if found and os.path.normcase(found) != os.path.normcase(color_path):
                return found
        return None


def load_image(path):
    if path.lower().endswith(".lif"):
        import hw_formats
        return hw_formats.read_lif(path)
    image = Image.open(path)
    image.load()
    return image


class ImageRef:
    """A texture to embed: key (dedupe), label (for missing / error messages) and a loader returning a PIL image
    (or None = nothing to embed, e.g. an all-black illumination map)."""

    def __init__(self, key, label, loader):
        self.key, self.label, self.loader = key, label, loader


def file_ref(path):
    return ImageRef(("file", os.path.normcase(os.path.abspath(path))), os.path.basename(path), lambda: load_image(path))


def glow_ref(path):
    """An illumination map as emissive; all black -> nothing (as convert_sfc_mod / convert_max do)."""
    def loader():
        image = load_image(path)
        if image.convert("L").getextrema()[1] < 8:
            return None
        return image
    return ImageRef(("glow", os.path.normcase(os.path.abspath(path))), os.path.basename(path), loader)


def png_bytes(image):
    """PIL image -> (PNG bytes, has alpha).  Keeps an alpha channel only when it is used."""
    has_alpha = image.mode in ("RGBA", "LA", "PA") or (image.mode == "P" and "transparency" in image.info)
    if has_alpha:
        image = image.convert("RGBA")
        if image.getchannel("A").getextrema()[0] >= 255:
            image, has_alpha = image.convert("RGB"), False
    else:
        image = image.convert("RGB")
    buffer = io.BytesIO()
    image.save(buffer, format="PNG", optimize=True)
    alpha_min = image.getchannel("A").getextrema()[0] if has_alpha else 255
    return buffer.getvalue(), has_alpha, alpha_min


# ============================================================================================ model container
POINT_TYPES = ("Weapon", "Thrust", "Bay", "Docking", "Damage", "Light", "Navigation")


def flat_normals(positions):
    triangles = np.asarray(positions, dtype=np.float64).reshape(-1, 3, 3)
    normals = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    normals /= np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-12)
    return np.repeat(normals, 3, axis=0)


class Model:
    def __init__(self, name, source_format, source_path):
        self.name, self.format, self.source = name, source_format, source_path
        self.meshes = []        # dict(name, positions (C,3), normals (C,3), uvs (C,2), materials (T,))
        self.materials = []     # spec dicts (see GlbWriter.material)
        self.material_keys = {}
        self.points = []        # dict(type, position, source, number, extra)
        self.notes = []

    def material(self, key, **spec):
        if key not in self.material_keys:
            spec.setdefault("name", f"material{len(self.materials)}")
            spec.setdefault("color", (180, 180, 185))
            self.material_keys[key] = len(self.materials)
            self.materials.append(spec)
        return self.material_keys[key]

    def add_mesh(self, name, positions, normals=None, uvs=None, materials=None):
        positions = np.asarray(positions, dtype=np.float64).reshape(-1, 3)
        count = len(positions) // 3
        if count == 0:
            return
        positions = positions[:count * 3]
        normals = flat_normals(positions) if normals is None else np.asarray(normals, dtype=np.float64).reshape(-1, 3)[:count * 3]
        uvs = np.zeros((count * 3, 2)) if uvs is None else np.asarray(uvs, dtype=np.float64).reshape(-1, 2)[:count * 3]
        if materials is None:
            materials = np.full(count, self.material(("default",), name="default"))
        materials = np.asarray(materials, dtype=np.int64).reshape(-1)[:count]
        self.meshes.append({"name": name or "mesh", "positions": positions, "normals": normals, "uvs": uvs,
                            "materials": materials})

    def add_point(self, point_type, position, source="", number=None, **extra):
        if point_type not in POINT_TYPES:
            raise ValueError(point_type)
        position = np.asarray(position, dtype=np.float64).reshape(3)
        if not np.all(np.isfinite(position)):
            self.notes.append(f"point {source} has a non-finite position (skipped)")
            return
        self.points.append({"type": point_type, "position": position, "source": source, "number": number, "extra": extra})


def classify_point_name(name):
    """Generic hard point name -> GameModeler type (None = not a hard point)."""
    lower = name.strip().lower()
    for pattern, kind in ((r"^(hard ?point|hp[_ \d]|hp$|weapon|gun|turret|phaser|torp|missile|launcher|cannon|disrupt|beam|"
                           r"frm_weapon)", "Weapon"),
                          (r"^(engine|thrust|exhaust|eng[_ \d]|eng$|frm_engine)", "Thrust"),
                          (r"^(bay|hangar|launch)", "Bay"),
                          (r"^(dock)", "Docking"),
                          (r"^(damage|dmg)", "Damage"),
                          (r"^(nav)", "Navigation"),
                          (r"^(light)", "Light")):
        if re.match(pattern, lower):
            return kind
    return None


# ============================================================================================ GLB writer
class GlbWriter:
    def __init__(self):
        self.binary = bytearray()
        self.gltf = {"asset": {"version": "2.0", "generator": GENERATOR}, "scene": 0, "scenes": [], "nodes": [], "meshes": [],
                     "accessors": [], "bufferViews": [], "buffers": [], "materials": [], "textures": [], "images": [],
                     "samplers": [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}]}
        self.texture_cache = {}
        self.stats = {"images": 0, "missing": []}

    def _view(self, data, target=None):
        while len(self.binary) % 4:
            self.binary.append(0)
        view = {"buffer": 0, "byteOffset": len(self.binary), "byteLength": len(data)}
        if target:
            view["target"] = target
        self.binary.extend(data)
        self.gltf["bufferViews"].append(view)
        return len(self.gltf["bufferViews"]) - 1

    def _accessor(self, array, kind, component, target, minmax=False):
        array = np.ascontiguousarray(array)
        accessor = {"bufferView": self._view(array.tobytes(), target), "componentType": component,
                    "count": int(array.shape[0]), "type": kind}
        if minmax:
            accessor["min"] = [float(x) for x in array.min(axis=0)]
            accessor["max"] = [float(x) for x in array.max(axis=0)]
        self.gltf["accessors"].append(accessor)
        return len(self.gltf["accessors"]) - 1

    def texture(self, ref):
        """ImageRef -> (texture index or None, alpha min).  Raises on unreadable images."""
        if ref.key not in self.texture_cache:
            image = ref.loader()
            if image is None:
                self.texture_cache[ref.key] = (None, 255)
            else:
                data, _, alpha_min = png_bytes(image)
                self.gltf["images"].append({"name": ref.label, "bufferView": self._view(data), "mimeType": "image/png"})
                self.gltf["textures"].append({"sampler": 0, "source": len(self.gltf["images"]) - 1})
                self.texture_cache[ref.key] = (len(self.gltf["textures"]) - 1, alpha_min)
                self.stats["images"] += 1
        return self.texture_cache[ref.key]

    def material(self, spec):
        """spec: name, color (rgb 0..255), alpha (0..1), texture (ImageRef), emissive (ImageRef), missing [names],
        missingEmissive [names], doubleSided, alphaFromTexture (MASK when the texture has alpha)."""
        missing = list(spec.get("missing") or [])
        missing_emissive = list(spec.get("missingEmissive") or [])
        material = {"name": spec.get("name") or "material",
                    "pbrMetallicRoughness": {"metallicFactor": 0.1, "roughnessFactor": 0.7},
                    "doubleSided": bool(spec.get("doubleSided"))}
        texture = None
        if spec.get("texture") is not None:
            try:
                texture, alpha_min = self.texture(spec["texture"])
                if texture is not None and spec.get("alphaFromTexture") and alpha_min < 250:
                    material["alphaMode"] = "MASK"
            except Exception as error:  # unreadable texture: reported like a missing one, flat colour instead
                missing.append(f"{spec['texture'].label} (unreadable: {type(error).__name__}: {error})")
        colour = [max(0.0, min(1.0, c / 255.0)) for c in spec.get("color", (180, 180, 185))[:3]]
        alpha = max(0.0, min(1.0, float(spec.get("alpha", 1.0))))
        if texture is not None:
            material["pbrMetallicRoughness"]["baseColorTexture"] = {"index": texture}
            if alpha < 0.999:
                material["pbrMetallicRoughness"]["baseColorFactor"] = [1.0, 1.0, 1.0, alpha]
        else:
            material["pbrMetallicRoughness"]["baseColorFactor"] = colour + [alpha]
        if alpha < 0.999 and "alphaMode" not in material:
            material["alphaMode"] = "BLEND"
        if spec.get("emissive") is not None:
            try:
                emissive, _ = self.texture(spec["emissive"])
                if emissive is not None:
                    material["emissiveTexture"] = {"index": emissive}
                    material["emissiveFactor"] = [1.0, 1.0, 1.0]
            except Exception as error:
                missing_emissive.append(f"{spec['emissive'].label} (unreadable: {type(error).__name__}: {error})")
        gm = {}
        if missing:
            gm["missingTexture"] = missing[0]
            if len(missing) > 1:
                gm["missingTextures"] = missing
        if missing_emissive:
            gm["missingEmissiveTexture"] = missing_emissive[0]
        if gm:
            material["extras"] = {"gm": {"v": 1, **gm}}
            self.stats["missing"] += missing + missing_emissive
        self.gltf["materials"].append(material)
        return len(self.gltf["materials"]) - 1

    def mesh(self, name, mesh, material_lookup):
        positions, normals, uvs, materials = mesh["positions"], mesh["normals"], mesh["uvs"], mesh["materials"]
        triangles = positions.reshape(-1, 3, 3)
        keep = np.isfinite(triangles).all(axis=(1, 2))
        # glTF wants unit normals: renormalise, fall back to the face normal, then +Y
        lengths = np.linalg.norm(normals, axis=1, keepdims=True)
        good = np.isfinite(lengths) & (lengths > 1e-9)
        normals = np.where(good, normals / np.where(good, lengths, 1.0), flat_normals(np.nan_to_num(positions)))
        bad = ~np.isfinite(normals).all(axis=1) | (np.linalg.norm(normals, axis=1) < 0.5)
        normals[bad] = (0.0, 1.0, 0.0)
        uvs = np.nan_to_num(uvs, nan=0.0, posinf=0.0, neginf=0.0)
        primitives = []
        for material in np.unique(materials[keep]):
            selected = np.nonzero(keep & (materials == material))[0]
            corners = (selected[:, None] * 3 + np.arange(3)[None, :]).reshape(-1)
            p, n, t = positions[corners], normals[corners], uvs[corners]
            key = np.concatenate([np.round(p, 6), np.round(n, 4), np.round(t, 6)], axis=1)
            _, first, inverse = np.unique(key, axis=0, return_index=True, return_inverse=True)
            inverse = inverse.reshape(-1)
            attributes = {"POSITION": self._accessor(p[first].astype("<f4"), "VEC3", 5126, 34962, minmax=True),
                          "NORMAL": self._accessor(n[first].astype("<f4"), "VEC3", 5126, 34962),
                          "TEXCOORD_0": self._accessor(t[first].astype("<f4"), "VEC2", 5126, 34962)}
            index_type = (5123, "<u2") if len(first) < 65535 else (5125, "<u4")
            indices = self._accessor(inverse.astype(index_type[1]), "SCALAR", index_type[0], 34963)
            primitives.append({"attributes": attributes, "indices": indices, "material": material_lookup[int(material)],
                               "mode": 4})
        if not primitives:
            return None
        self.gltf["meshes"].append({"name": name, "primitives": primitives})
        return len(self.gltf["meshes"]) - 1

    def write(self, model, out_path):
        used_materials = sorted({int(m) for mesh in model.meshes for m in np.unique(mesh["materials"])})
        lookup = {index: self.material(model.materials[index]) for index in used_materials}
        root = {"name": model.name, "children": [], "extras": {"gm": {"v": 1, "kind": "model"}}}
        self.gltf["nodes"].append(root)
        used_names = {model.name}

        def unique(name):
            candidate, counter = name, 2
            while candidate in used_names:
                candidate = f"{name}_{counter}"
                counter += 1
            used_names.add(candidate)
            return candidate

        triangle_total = 0
        for mesh in model.meshes:
            index = self.mesh(mesh["name"], mesh, lookup)
            if index is None:
                continue
            triangle_total += len(mesh["materials"])
            self.gltf["nodes"].append({"name": unique(mesh["name"]), "mesh": index})
            root["children"].append(len(self.gltf["nodes"]) - 1)
        if not root["children"]:
            raise ConvertError("the model has no usable triangles")
        # hard points: explicit numbers kept when free, the rest numbered from 1 per type
        taken = {}
        for point in model.points:
            number = point["number"]
            if number is not None and number >= 1 and number not in taken.setdefault(point["type"], set()):
                taken[point["type"]].add(number)
                point["id_number"] = number
            else:
                point["id_number"] = None
        for point in model.points:
            if point["id_number"] is None:
                used = taken.setdefault(point["type"], set())
                number = 1
                while number in used:
                    number += 1
                used.add(number)
                point["id_number"] = number
        for point in model.points:
            point_id = f"{point['type']}_{point['id_number']}"
            gm = {"v": 1, "kind": "hardpoint", "type": point["type"], "id": point_id}
            if point["source"]:
                gm["name"] = point["source"]
            gm.update(point["extra"])
            self.gltf["nodes"].append({"name": unique(point_id), "translation": [float(x) for x in point["position"]],
                                       "extras": {"gm": gm}})
            root["children"].append(len(self.gltf["nodes"]) - 1)
        self.gltf["scenes"].append({"name": model.name, "nodes": [0], "extras": {"gm": {
            "v": 1, "generator": GENERATOR, "profile": "Default", "axes": {"forward": "-Z", "up": "+Y", "right": "+X"},
            "source": {"file": os.path.basename(model.source), "format": model.format, "notes": model.notes}}}})
        while len(self.binary) % 4:
            self.binary.append(0)
        self.gltf["buffers"] = [{"byteLength": len(self.binary)}]
        for key in ("textures", "images", "samplers", "materials"):
            if not self.gltf[key]:
                del self.gltf[key]
        if "textures" not in self.gltf:
            self.gltf.pop("samplers", None)
        json_bytes = json.dumps(self.gltf, separators=(",", ":")).encode("utf-8")
        json_bytes += b" " * ((4 - len(json_bytes) % 4) % 4)
        total = 12 + 8 + len(json_bytes) + 8 + len(self.binary)
        temporary = out_path + ".tmp"
        try:
            with open(temporary, "wb") as handle:
                handle.write(struct.pack("<III", 0x46546C67, 2, total))
                handle.write(struct.pack("<II", len(json_bytes), 0x4E4F534A))
                handle.write(json_bytes)
                handle.write(struct.pack("<II", len(self.binary), 0x004E4942))
                handle.write(bytes(self.binary))
            os.replace(temporary, out_path)
        finally:
            if os.path.exists(temporary):
                os.remove(temporary)
        return {"triangles": triangle_total, "meshes": len(self.gltf["meshes"]), "points": len(model.points),
                "images": self.stats["images"], "missing": self.stats["missing"], "bytes": total}


# ============================================================================================ helpers
def stem_of(path):
    return os.path.splitext(os.path.basename(path))[0]


def wind_to(positions, others, reference):
    """Per triangle: swap corners 1/2 where the winding disagrees with `reference` (T,3).  positions (T,3,3); others: list of
    (T,3,k) arrays reordered the same way.  Returns (positions, others, flip mask)."""
    winding = np.cross(positions[:, 1] - positions[:, 0], positions[:, 2] - positions[:, 0])
    flip = np.einsum("ij,ij->i", winding, reference) < 0
    positions = positions.copy()
    positions[flip] = positions[flip][:, [0, 2, 1]]
    out = []
    for array in others:
        array = array.copy()
        array[flip] = array[flip][:, [0, 2, 1]]
        out.append(array)
    return positions, out, flip


def texture_material(model, finder, key, name, texture_name, color=(180, 180, 185), glow=True, **extra):
    """Material with a colour texture found by name (+ a glow companion when `glow`); missing -> missingTexture."""
    spec = {"name": name, "color": tuple(color), **extra}
    if texture_name:
        path = finder.find(texture_name)
        if path:
            spec["texture"] = file_ref(path)
            if glow:
                glow_path = finder.find_glow(path)
                if glow_path:
                    spec["emissive"] = glow_ref(glow_path)
        else:
            spec["missing"] = [os.path.basename(str(texture_name).replace("\\", "/"))]
    return model.material(key, **spec)


# ============================================================================================ SFC .mod
def sfc_to_game(points):
    """convert_sfc_mod.sfc_to_game: SFC (X bow, Y dorsal, Z starboard) -> glTF (z, y, -x), a rotation."""
    points = np.asarray(points, dtype=np.float64).reshape(-1, 3)
    return np.stack([points[:, 2], points[:, 1], -points[:, 0]], axis=1)


MOD_POINTS = [(re.compile(r"^hardpoint0*(\d+)$"), "Weapon"), (re.compile(r"^([a-f])0*(\d+)$"), "Damage"),
              (re.compile(r"^damagepoint0*(\d+)$"), "DamageInternal")]


def reproject_collapsed_uvs(positions, uvs, materials, neighbours=24):
    """Faces whose texture coordinates collapse to a line (an author's side-view planar projection hitting a
    horizontal deck: every corner gets the same V) smear one texel row across the face.  For each such face the
    projection is fitted (affine 3D -> UV) on the nearest well-mapped faces of the same material; the face is turned
    about its centre until its normal points along that projection's viewing axis, then projected with it.  A guess:
    the face shows texture from the drawing at its own position instead of a streak.  Faces whose neighbourhood is
    not planar-mapped (poor fit) are left as they are.  positions (T,3,3), uvs (T,3,2), materials (T,).
    Returns (uvs, number of faces re-projected).  Seen on Maggot's Regula One / Starbase 375 (_tng_2\\FlitR1, F375)."""
    uvs = uvs.copy()
    edge1, edge2 = positions[:, 1] - positions[:, 0], positions[:, 2] - positions[:, 0]
    area3 = 0.5 * np.linalg.norm(np.cross(edge1, edge2), axis=1)
    uv1, uv2 = uvs[:, 1] - uvs[:, 0], uvs[:, 2] - uvs[:, 0]
    area2 = 0.5 * np.abs(uv1[:, 0] * uv2[:, 1] - uv1[:, 1] * uv2[:, 0])
    centres = positions.mean(axis=1)
    fixed = 0
    for material in np.unique(materials):
        in_material = (materials == material) & (area3 > 0)
        if in_material.sum() < 8:
            continue
        ratio = area2[in_material] / area3[in_material]
        typical = np.median(ratio[ratio > 0]) if (ratio > 0).any() else 0
        if typical <= 0:
            continue
        good = in_material & (area2 / np.maximum(area3, 1e-30) >= 0.2 * typical)
        # collapsed to a line only: all corners on one texel is the old flat-colour trick, kept as authored
        extent = np.ptp(uvs, axis=1).max(axis=1)
        bad = np.flatnonzero(in_material & (area2 / np.maximum(area3, 1e-30) < 0.02 * typical) & (extent > 1.0 / 512))
        good_index = np.flatnonzero(good)
        if len(bad) == 0 or len(good_index) < 6:
            continue
        for face in bad:
            distance = np.linalg.norm(centres[good_index] - centres[face], axis=1)
            nearest = good_index[np.argsort(distance)[:neighbours]]
            points = positions[nearest].reshape(-1, 3)
            targets = uvs[nearest].reshape(-1, 2)
            # Fit only along the directions the neighbours actually spread in.  A nearly flat neighbourhood (a deck
            # of a disc-shaped base) has almost no extent along its normal; an unrestricted fit turns noise there into
            # huge coefficients, and the re-projected face got UVs in the thousands (Gorn G-SAMSFB gsams, gn_4).
            mean_point = points.mean(axis=0)
            _, singular, basis = np.linalg.svd(points - mean_point, full_matrices=False)
            basis = basis[singular > 0.05 * singular[0]]
            design = np.hstack([(points - mean_point) @ basis.T, np.ones((len(points), 1))])
            reduced, *_ = np.linalg.lstsq(design, targets, rcond=None)
            coefficients = np.vstack([basis.T @ reduced[:-1], reduced[-1:] - mean_point @ (basis.T @ reduced[:-1])])
            spread = np.ptp(targets, axis=0).max()
            error = np.sqrt(np.mean((design @ reduced - targets) ** 2))
            if spread <= 0 or error > 0.03 * spread + 1e-6:
                continue                                       # neighbourhood is not one planar projection
            view = np.cross(coefficients[:3, 0], coefficients[:3, 1])
            if np.linalg.norm(view) < 1e-12:
                continue
            view /= np.linalg.norm(view)
            normal = np.cross(edge1[face], edge2[face])
            normal /= np.linalg.norm(normal)
            if np.dot(normal, view) < 0:
                view = -view
            axis = np.cross(normal, view)
            sine, cosine = np.linalg.norm(axis), float(np.dot(normal, view))
            corners = positions[face] - centres[face]
            if sine > 1e-9:                                    # Rodrigues: turn the face so it faces the projection
                axis /= sine
                corners = (corners * cosine + np.cross(axis, corners) * sine
                           + np.outer(corners @ axis, axis) * (1 - cosine))
            projected = np.hstack([corners + centres[face], np.ones((3, 1))]) @ coefficients
            low, high = targets.min(axis=0) - spread, targets.max(axis=0) + spread
            if not np.isfinite(projected).all() or (projected < low).any() or (projected > high).any():
                continue                                       # the guess left the neighbours' texture: keep as authored
            uvs[face] = projected
            fixed += 1
    return uvs, fixed


def repair_corner_normals(positions, normals):
    """Authored corner normals that are zero-length or point against their (already oriented) face shade black;
    those corners get the face normal.  The rest are made unit length (SFC files store them shorter, e.g. 0.7).
    positions, normals: (T,3,3).  Seen on the _tng_2 Romulan bgk* packs (286 zero + 756 reversed corners)."""
    face = np.cross(positions[:, 1] - positions[:, 0], positions[:, 2] - positions[:, 0])
    face_length = np.linalg.norm(face, axis=1, keepdims=True)
    face_unit = np.divide(face, face_length, out=np.zeros_like(face), where=face_length > 0)
    lengths = np.linalg.norm(normals, axis=2, keepdims=True)
    unit = np.divide(normals, lengths, out=np.zeros_like(normals), where=lengths > 1e-6)
    facing = np.einsum("tcj,tj->tc", unit, face_unit)
    bad = ((lengths[..., 0] <= 1e-6) | (facing < 0)) & (face_length > 0)
    repaired = np.where(bad[..., None], face_unit[:, None, :], unit)
    still_zero = np.linalg.norm(repaired, axis=2) < 0.5        # degenerate triangle with no usable normal
    repaired[still_zero] = (0.0, 1.0, 0.0)
    return repaired


def hidden_layer_faces(positions):
    """Faces the author meant to be culled: the face's front looks straight at another surface that faces back at
    it.  Seen from outside, from behind, such a face is a cover over that surface, which the game shows because it
    culls the cover (8472 Scout: an inward-facing sleeve over the blue spine stripes).  A face wound backwards on the
    outer skin (KB10's hull plate, Greed's hull top) looks into empty space or at the far wall's back instead: it
    stays double-sided so it does not become a hole.  positions (T,3,3); returns a bool mask (T,)."""
    edge1, edge2 = positions[:, 1] - positions[:, 0], positions[:, 2] - positions[:, 0]
    cross = np.cross(edge1, edge2)
    length = np.linalg.norm(cross, axis=1)
    normal = cross / np.maximum(length, 1e-30)[:, None]
    centres = positions.mean(axis=1)
    minimum_distance = 1e-5 * np.ptp(positions.reshape(-1, 3), axis=0).max()
    hidden = np.zeros(len(positions), dtype=bool)
    for face in np.flatnonzero(length > 1e-12):         # Moller-Trumbore ray from the face centre along its normal
        direction = normal[face]
        h = np.cross(direction, edge2)
        determinant = np.einsum("ij,ij->i", edge1, h)
        usable = np.abs(determinant) > 1e-12
        inverse = np.where(usable, 1.0 / np.where(usable, determinant, 1.0), 0.0)
        offset = centres[face] - positions[:, 0]
        u = inverse * np.einsum("ij,ij->i", offset, h)
        q = np.cross(offset, edge1)
        v = inverse * (q @ direction)
        distance = inverse * np.einsum("ij,ij->i", edge2, q)
        hit = usable & (u >= 0) & (v >= 0) & (u + v <= 1) & (distance > minimum_distance)
        hit[face] = False
        if hit.any():
            nearest = np.flatnonzero(hit)[np.argmin(distance[hit])]
            hidden[face] = float(np.dot(normal[nearest], direction)) < 0
    return hidden


def convert_mod(path):
    import sfc_mod
    data = sfc_mod.read_mod(path, lod=0)
    model = Model(stem_of(path), "SFC .mod", path)
    if data["lodCount"] > 1:
        model.notes.append(f"LOD 0 of {data['lodCount']} converted")
    finder = TextureFinder(path)
    vertex_index, normals, uvs, materials = [], [], [], []
    for material_index, corners, corner_normals, corner_uvs in data["polygons"]:
        for k in range(1, len(corners) - 1):
            for corner in (0, k, k + 1):
                vertex_index.append(corners[corner])
                normals.append(corner_normals[corner])
                u, v = corner_uvs[corner]
                uvs.append((u, 1.0 - v))                     # SFC V origin is the image bottom
            materials.append(int(material_index))
    if not materials:
        raise ConvertError("model has no polygons")
    vertex_index = np.asarray(vertex_index, dtype=np.int64).reshape(-1, 3)
    normals = np.asarray(normals, dtype=np.float64).reshape(-1, 3, 3)
    uvs = np.asarray(uvs, dtype=np.float64).reshape(-1, 3, 2)
    materials = np.asarray(materials, dtype=np.int64)
    keep = (vertex_index < len(data["vertices"])).all(axis=1)
    vertex_index, normals, uvs, materials = vertex_index[keep], normals[keep], uvs[keep], materials[keep]
    positions = sfc_to_game(data["vertices"])[vertex_index.reshape(-1)].reshape(-1, 3, 3)
    normals = sfc_to_game(normals.reshape(-1, 3)).reshape(-1, 3, 3)
    # D3D clockwise winding: orient every triangle to agree with its authored corner normals (as Prepared does)
    positions, (normals, uvs), _ = wind_to(positions, [normals, uvs], normals.sum(axis=1))
    normals = repair_corner_normals(positions, normals)
    # grouped by texture image, not material number: a material whose every face collapsed borrows the projection
    # from another material drawing on the same image (F375's first sb375_2 material: all 94 faces on one point)
    texture_groups = {}
    groups = np.array([texture_groups.setdefault(
        data["materials"][index]["textureRaw"].lower() if index < len(data["materials"]) else f"#{index}",
        len(texture_groups)) for index in materials.tolist()], dtype=np.int64)
    uvs, reprojected = reproject_collapsed_uvs(positions, uvs, groups)
    if reprojected:
        model.notes.append(f"{reprojected} faces with collapsed texture coordinates re-projected")

    records = data["materials"]
    used = sorted(set(materials.tolist()))
    texture_names = {}
    for index in used:
        if index >= len(records):
            continue
        record = records[index]
        raw = record["textureRaw"]
        texture_name = raw if (record["flags"] & 1 or finder.find(raw)) else ""
        if texture_name and not finder.find(texture_name) and record["illumination"]:
            base = re.sub(r"(_i|i)$", "", os.path.splitext(record["illumination"])[0], flags=re.I)
            for candidate in (base, base + "_glow", base + "_color", base + "_c"):
                if finder.find(candidate):
                    texture_name = candidate
                    break
        texture_names[index] = texture_name
    # A file that some material uses as its colour map is not anyone's illumination map (kit-bash packs name colour
    # maps "<part>_i", the same name other materials give as illumination; using it would light the whole part).
    color_files = {os.path.normcase(found) for found in (finder.find(name) for name in texture_names.values() if name)
                   if found}
    # Released models need both sides drawn (KB10's hull plate is wound to face down and is only seen from above), so
    # .mod materials are double-sided, except on faces that are an authored culled cover (hidden_layer_faces).
    hidden = hidden_layer_faces(positions)
    lookup = {}
    for index in used:
        if index >= len(records):
            lookup[index] = model.material(("fallback",), name="fallback", color=(160, 160, 165), doubleSided=True)
            continue
        record = records[index]
        texture_name = texture_names[index]
        color_path = finder.find(texture_name) if texture_name else None
        spec = {"name": os.path.basename(color_path) if color_path else (texture_name or f"color{index}"),
                "color": record["color"], "doubleSided": True}
        if texture_name and not color_path:
            spec["missing"] = [texture_name]
        illumination_path = None
        if color_path:
            spec["texture"] = file_ref(color_path)
            if record["illumination"]:
                illumination_path = finder.find(record["illumination"])
                if illumination_path and os.path.normcase(illumination_path) in color_files:
                    illumination_path = None
                elif illumination_path:
                    spec["emissive"] = sfc_emissive_ref(illumination_path, color_path)
                else:
                    spec["missingEmissive"] = [record["illumination"]]
        lookup[index] = model.material((color_path, illumination_path, None if color_path else tuple(record["color"]),
                                        tuple(spec.get("missing", ()))), **spec)
    single_sided = {}
    def material_for(index, is_hidden):
        if not is_hidden:
            return lookup[index]
        if index not in single_sided:                   # same material, culled
            original = model.materials[lookup[index]]
            single_sided[index] = model.material(("single-sided", lookup[index]),
                                                 **{**original, "doubleSided": False})
        return single_sided[index]
    model.add_mesh(stem_of(path), positions, normals, uvs,
                   np.array([material_for(m, h) for m, h in zip(materials.tolist(), hidden.tolist())]))

    seen = set()
    for point in data["points"]:
        raw = point["name"].strip().lower()
        for pattern, kind in MOD_POINTS:
            match = pattern.match(raw)
            if not match:
                continue
            key = (kind,) + match.groups()
            if key in seen:
                model.notes.append(f"duplicate point {point['name']} skipped")
                break
            seen.add(key)
            position = sfc_to_game(point["position"])[0]
            if kind == "Weapon":
                model.add_point("Weapon", position, point["name"], number=int(match.group(1)))
            elif kind == "Damage":
                model.add_point("Damage", position, point["name"], facing=match.group(1))
            else:
                model.add_point("Damage", position, point["name"], internal=True)
            break
    return model


def sfc_emissive_ref(illumination_path, color_path):
    """SFC illumination maps say how much of the colour texture shows self-lit: emissive = colour x map
    (convert_sfc_mod.MaterialSet._texture); an all-black map -> no emissive."""
    def loader():
        image = load_image(illumination_path).convert("RGB")
        if image.convert("L").getextrema()[1] < 8:
            return None
        base = load_image(color_path).convert("RGB").resize(image.size, Image.LANCZOS)
        product = np.asarray(base, dtype=np.uint16) * np.asarray(image, dtype=np.uint16) // 255
        return Image.fromarray(product.astype(np.uint8), "RGB")
    return ImageRef(("sfc-illum", os.path.normcase(illumination_path), os.path.normcase(color_path)),
                    os.path.basename(illumination_path), loader)


# ============================================================================================ FreeSpace .pof
def fs_to_game(points):
    """convert_pof.fs_to_game: FreeSpace (left-handed, +Z bow) -> (x, y, -z)."""
    points = np.asarray(points, dtype=np.float64).reshape(-1, 3)
    return np.stack([points[:, 0], points[:, 1], -points[:, 2]], axis=1)


def convert_pof(path):
    import pof as pofmod
    with open(path, "rb") as handle:
        data = pofmod.read_pof(handle.read())
    if not data["subobjects"]:
        raise ConvertError("POF has no subobjects")
    model = Model(stem_of(path), f"FreeSpace .pof v{data['version']}", path)
    finder = TextureFinder(path)
    root = data["detail"][0] if data["detail"] and data["detail"][0] in data["subobjects"] else min(data["subobjects"])
    numbers = pofmod.tree(data, root)
    excluded = set()
    for number in list(numbers):
        name = data["subobjects"][number]["name"].lower()
        if name.endswith("-destroyed") or "debris" in name:
            excluded.update(pofmod.tree(data, number))
    if excluded:
        model.notes.append("excluded subobjects: " + ", ".join(sorted(data["subobjects"][n]["name"] for n in excluded)))
    textures = data["textures"]
    for number in numbers:
        if number in excluded:
            continue
        subobject = data["subobjects"][number]
        offset = np.array(pofmod.global_offset(data, number))
        vertices = np.array(subobject["vertices"], dtype=np.float64).reshape(-1, 3) + offset
        vertex_normals = subobject["normals"]
        positions, normals, uvs, materials = [], [], [], []
        for texture, rgb, face_normal, corners in subobject["polygons"]:
            if 0 <= texture < len(textures) and textures[texture].lower() == "invisible":
                continue
            if len(corners) < 3 or any(c[0] >= len(vertices) for c in corners):
                continue
            if 0 <= texture < len(textures):
                material = texture_material(model, finder, ("tex", texture), textures[texture], textures[texture])
            else:
                rgb = tuple(rgb[:3]) if rgb else (160, 160, 165)
                material = model.material(("rgb", rgb), name=f"flat_{rgb[0]}_{rgb[1]}_{rgb[2]}", color=rgb)
            authored = fs_to_game(face_normal)[0]
            for k in range(1, len(corners) - 1):
                triangle = (corners[0], corners[k], corners[k + 1])
                points = fs_to_game([vertices[c[0]] for c in triangle])
                corner_normals = fs_to_game([vertex_normals[c[1]] if c[1] < len(vertex_normals) else face_normal
                                             for c in triangle])
                winding = np.cross(points[1] - points[0], points[2] - points[0])
                order = [0, 1, 2] if float(np.dot(winding, authored)) >= 0 else [0, 2, 1]
                positions.extend(points[order])
                normals.extend(corner_normals[order])
                uvs.extend([(triangle[i][2], triangle[i][3]) for i in order])
                materials.append(material)
        model.add_mesh(subobject["name"] or f"subobject{number}", positions, normals, uvs, materials)
    if not model.meshes:
        raise ConvertError("no detail-0 geometry")

    detail_numbers = set(numbers)
    for kind, banks, tag in (("gun", data["guns"], "GPNT"), ("missile", data["missiles"], "MPNT")):
        for bank_index, bank in enumerate(banks):
            for point_index, point in enumerate(bank):
                model.add_point("Weapon", fs_to_game(point)[0], f"{tag} bank {bank_index + 1} point {point_index + 1}",
                                weaponKind=kind, bank=bank_index + 1)
    for turret in sorted(data["turrets"], key=lambda t: t["kind"] != "turret_gun"):
        subobject = data["subobjects"].get(turret["sobj"])
        name = subobject["name"] if subobject else f"subobject {turret['sobj']}"
        extra = {"weaponKind": turret["kind"], "firingPoints": len(turret["points"])}
        if turret["sobj"] not in detail_numbers:
            extra["note"] = "turret subobject outside the detail-0 tree"
        model.add_point("Weapon", fs_to_game(pofmod.global_offset(data, turret["sobj"]))[0], name, **extra)
    for thruster_index, thruster in enumerate(data["thrusters"]):
        for glow_index, glow in enumerate(thruster["glows"]):
            extra = {"properties": thruster["properties"].strip()} if thruster["properties"].strip() else {}
            model.add_point("Thrust", fs_to_game(glow)[0], f"FUEL thruster {thruster_index + 1} glow {glow_index + 1}", **extra)
    for dock_index, dock in enumerate(data["docks"]):
        if dock["points"]:
            centre = np.mean(np.array(dock["points"]), axis=0)
            model.add_point("Docking", fs_to_game(centre)[0], f"DOCK {dock_index + 1} {dock['properties'].strip()}".strip())
    for path_item in data["paths"]:
        if path_item["name"].lower().startswith("$bay") and path_item["verts"]:
            inner = min((path_item["verts"][0], path_item["verts"][-1]), key=lambda v: sum(c * c for c in v))
            model.add_point("Bay", fs_to_game(inner)[0], path_item["name"])
    return model


# ============================================================================================ Armada .sod
def convert_sod(path):
    import sod
    import convert_sod as sodconv
    data = sod.read_sod(path)
    model = Model(stem_of(path), f"Armada .sod v{data.version}", path)
    if data.tail_note:
        model.notes.append("animation: " + data.tail_note)
    here = os.path.dirname(os.path.abspath(path))
    extra_dirs = []
    for textures in (os.path.join(here, "textures"), os.path.join(os.path.dirname(here), "textures")):
        if os.path.isdir(textures):
            extra_dirs.append(textures)
            extra_dirs += [os.path.join(textures, name) for name in os.listdir(textures)
                           if os.path.isdir(os.path.join(textures, name))]
    finder = TextureFinder(path, extra_dirs, prefer=(".tga", ".bmp"))
    nodes, lod_notes = sodconv.geometry_nodes(data)
    if lod_notes:
        model.notes.append("LOD kept: " + ",".join(lod_notes))
    parts = []
    vertex_base = 0
    for node in nodes:
        mesh = node.mesh
        colour = next((name for name, kind in mesh["textures"] if kind == 0 and name), "")
        if not colour and mesh["textures"]:
            colour = mesh["textures"][0][0]
        world = sod.transform(mesh["vertices"], node.world)
        mirror = np.linalg.det(node.world[:3, :3]) < 0
        positions, uvs, ids = [], [], []
        for _, faces in mesh["groups"]:
            if not len(faces):
                continue
            vertex_index, uv_index = faces[:, :, 0], faces[:, :, 1]
            if mirror:
                vertex_index, uv_index = vertex_index[:, ::-1], uv_index[:, ::-1]
            positions.append(world[vertex_index.reshape(-1)])
            uvs.append(mesh["uvs"][uv_index.reshape(-1)] if len(mesh["uvs"]) else np.zeros((vertex_index.size, 2)))
            ids.append(vertex_index.reshape(-1) + vertex_base)
        vertex_base += len(mesh["vertices"])
        if positions:
            positions = sodconv.to_game(np.concatenate(positions))
            parts.append([node.name, positions, np.concatenate(uvs), np.concatenate(ids), colour])
    if not parts:
        raise ConvertError("no mesh geometry")
    # convert_sod.orient_outward: flip every triangle when the face normals point inward on the whole
    every = np.concatenate([part[1] for part in parts])
    centre = (every.min(axis=0) + every.max(axis=0)) / 2
    outward = 0.0
    for part in parts:
        triangles = part[1].reshape(-1, 3, 3)
        face = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
        outward += float(np.einsum("ij,ij->i", face, triangles.mean(axis=1) - centre).sum())
    if outward < 0:
        model.notes.append("winding flipped (outward)")
        for part in parts:
            order = np.arange(len(part[1])).reshape(-1, 3)[:, [0, 2, 1]].reshape(-1)
            part[1], part[2], part[3] = part[1][order], part[2][order], part[3][order]
    for name, positions, uvs, ids, colour in parts:
        triangles = positions.reshape(-1, 3, 3)
        area = np.linalg.norm(np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0]), axis=1)
        corner_keep = np.repeat(area > 1e-12, 3)
        positions, uvs, ids = positions[corner_keep], uvs[corner_keep], ids[corner_keep]
        if not len(positions):
            continue
        normals = sodconv.compute_normals(positions, ids)
        material = texture_material(model, finder, ("tex", colour.lower()), colour or "untextured", colour,
                                    color=(170, 170, 180), doubleSided=True)
        model.add_mesh(name, positions, normals, uvs, np.full(len(positions) // 3, material))

    hp_nodes = [node for node in data.nodes if re.match(r"^hp\d+$", node.name.lower())]
    hp_nodes.sort(key=lambda node: int(re.sub(r"\D", "", node.name)))
    for node in hp_nodes:
        model.add_point("Weapon", sodconv.to_game(node.world[3, :3])[0], node.name, number=int(re.sub(r"\D", "", node.name)))
    if data.by_name.get("engines") is not None:
        for node in data.nodes:
            if node.parent.lower() == "engines" and node.kind == sod.NODE_EMITTER:
                model.add_point("Thrust", sodconv.to_game(node.world[3, :3])[0], node.name, emitter=node.emitter)
    for node in data.nodes:
        match = re.match(r"^(dock|launch|bay)\w*$", node.name.lower())
        if match:
            model.add_point("Docking" if match.group(1) == "dock" else "Bay", sodconv.to_game(node.world[3, :3])[0], node.name)
    return model


# ============================================================================================ Homeworld .peo / .geo
def hw_to_game(points):
    """convert_homeworld.hw_to_game: Homeworld (+X up, +Y starboard, +Z bow) -> (y, x, -z)."""
    points = np.asarray(points, dtype=np.float64)
    return np.stack([points[..., 1], points[..., 0], -points[..., 2]], axis=-1)


def convert_homeworld(path):
    import hw_formats
    import convert_homeworld as hwconv
    mesh = hw_formats.read_mesh(path)
    model = Model(stem_of(path), "Homeworld RMF 0x%x" % mesh["version"], path)
    model_dir = os.path.dirname(os.path.abspath(path))
    while re.match(r"^(rl|lod)\d+$", os.path.basename(model_dir), re.I):
        model_dir = os.path.dirname(model_dir)
    positions, face_normals, corner_normals, uvs, materials, owners = hw_formats.mesh_triangles(mesh)
    if not len(positions):
        raise ConvertError("no polygons")
    markers = [index for index, item in enumerate(mesh["objects"])
               if "null" in item["name"].lower() and len(item["polygons"]) <= 2]
    finite = np.isfinite(positions).all(axis=(1, 2)) & np.isfinite(uvs).all(axis=(1, 2)) & ~np.isin(owners, markers)
    if not finite.any():
        raise ConvertError("no usable polygons")
    positions, face_normals, corner_normals, uvs, materials, owners = (
        positions[finite], face_normals[finite], corner_normals[finite], uvs[finite], materials[finite], owners[finite])
    game, game_face, game_corner = hw_to_game(positions), hw_to_game(face_normals), hw_to_game(corner_normals)
    winding = np.cross(game[:, 1] - game[:, 0], game[:, 2] - game[:, 0])
    reference = np.where(np.linalg.norm(game_face, axis=1, keepdims=True) > 1e-6, game_face, game_corner.sum(axis=1))
    game, (game_corner, uvs), flip = wind_to(game, [game_corner, uvs.copy()], reference)
    lengths = np.linalg.norm(game_corner, axis=2, keepdims=True)
    fallback = np.repeat((winding / np.maximum(np.linalg.norm(winding, axis=1, keepdims=True), 1e-12))[:, None, :], 3, axis=1)
    fallback[flip] = -fallback[flip]
    game_corner = np.where(lengths > 1e-6, game_corner / np.maximum(lengths, 1e-12), fallback)

    finder = TextureFinder(path, [model_dir] + [os.path.join(folder) for folder, _, _ in os.walk(model_dir)][1:20],
                           prefer=(".lif",))
    lookup = {}
    for material_index in np.unique(materials):
        spec = mesh["materials"][material_index] if material_index < len(mesh["materials"]) else \
            {"texture": "", "diffuse": (180, 180, 180), "flags": 0, "name": f"material{material_index}"}
        color = tuple(int(c) for c in spec["diffuse"]) if any(spec["diffuse"]) else (180, 180, 180)
        lookup[int(material_index)] = texture_material(
            model, finder, ("hw", int(material_index)), spec["texture"] or spec["name"] or f"material{material_index}",
            spec["texture"], color=color, glow=False, doubleSided=bool(spec["flags"] & 0x02), alphaFromTexture=True)
    for owner in np.unique(owners):
        mask = owners == owner
        name = mesh["objects"][int(owner)]["name"] or f"object{int(owner)}"
        model.add_mesh(name, game[mask], game_corner[mask], uvs[mask], [lookup[int(m)] for m in materials[mask]])

    mex = hwconv.find_mex(path)
    if not mex:
        model.notes.append("no .mex (no hard points)")
        return model
    shp_path = hwconv.find_shp(model_dir, path)
    shp = hw_formats.read_shp(shp_path) if shp_path else {"guns": {}, "docks": []}
    guns, engines, docks, navs, damage = [], [], [], [], []
    for order, chunk in enumerate(hw_formats.read_mex(mex)):
        if chunk["position"] is None or not np.all(np.isfinite(chunk["position"])):
            continue
        position = hw_to_game(chunk["position"])
        if chunk["type"] == "Gun":
            match = re.match(r"([A-Za-z]+)(\d*)", chunk["name"])
            prefix, number = (match.group(1).upper(), int(match.group(2)) if match.group(2) else order) if match else ("GUN", order)
            info = shp["guns"].get(number, {}) if prefix == "GUN" else {}
            gun_type = info.get("type", "").upper()
            if prefix == "REP":
                kind, rank = "repair", 3
            elif prefix == "BEAM" or gun_type == "GUN_FIXED":
                kind, rank = ("beam" if prefix == "BEAM" else "gun"), 0
            elif "MISSILE" in gun_type:
                kind, rank = "missile", 1
            elif "MINE" in gun_type:
                kind, rank = "mine", 1
            elif "GIMBLE" in gun_type:
                kind, rank = "turret", 2
            else:
                kind, rank = "gun", 0
            extra = {"weaponKind": kind}
            if gun_type:
                extra["gunType"] = info.get("type")
            if info.get("bullet"):
                extra["bullet"] = info["bullet"]
            guns.append(((rank, prefix, number, order), position, chunk["name"], extra))
        elif chunk["type"] == "Eng":
            match = re.search(r"(\d+)", chunk["name"])
            engines.append(((int(match.group(1)) if match else order, order), position, chunk["name"], {}))
        elif chunk["type"] == "Dok":
            index = len(docks)
            source, extra = chunk["name"], {}
            if index < len(shp["docks"]):
                source, extra = shp["docks"][index][0], {"dockType": shp["docks"][index][1]}
            docks.append(((index,), position, source, extra))
        elif chunk["type"] == "Nav":
            navs.append(((order,), position, chunk["name"], {}))
    for point_type, items in (("Weapon", guns), ("Thrust", engines), ("Docking", docks), ("Navigation", navs)):
        for _, position, source, extra in sorted(items, key=lambda item: item[0]):
            model.add_point(point_type, position, source, **extra)
    return model


# ============================================================================================ Sins of a Solar Empire II .mesh
def read_sins2_mesh(path):
    """Port of convert_sins2.read_mesh (that module imports build_hitcharts_243 -> openpyxl and does not import cleanly)."""
    data = open(path, "rb").read()
    version = struct.unpack_from("<I", data, 0)[0]
    if version != 1:
        raise ConvertError(f"{os.path.basename(path)}: unknown Sins II mesh version {version}")
    offset = 0x35
    vertex_count = struct.unpack_from("<Q", data, offset)[0]
    offset += 8
    has_uv1 = data[offset + 48] if vertex_count else 0
    stride = 57 if has_uv1 else 49
    raw = np.frombuffer(data, dtype=np.uint8, count=vertex_count * stride, offset=offset).reshape(vertex_count, stride)
    if not np.all(raw[:, 48] == has_uv1):
        raise ConvertError("mixed uv1 flags")
    floats = raw[:, :48].copy().view("<f4").reshape(vertex_count, 12)
    offset += vertex_count * stride
    index_count = struct.unpack_from("<Q", data, offset)[0]
    offset += 8
    indices = np.frombuffer(data, dtype="<u4", count=index_count, offset=offset).astype(np.int64)
    offset += 4 * index_count
    primitive_count = struct.unpack_from("<Q", data, offset)[0]
    offset += 8
    primitives = []
    for _ in range(primitive_count):
        primitives.append(struct.unpack_from("<HII", data, offset))
        offset += 10
    point_count = struct.unpack_from("<Q", data, offset)[0]
    offset += 8
    points = []
    for _ in range(point_count):
        length = struct.unpack_from("<I", data, offset)[0]
        name = data[offset + 4:offset + 4 + length].decode("utf-8")
        offset += 4 + length
        values = struct.unpack_from("<12f", data, offset)
        offset += 50
        points.append((name, np.array(values[:3]), np.array(values[3:]).reshape(3, 3)))
    offset += 8
    material_count = struct.unpack_from("<Q", data, offset)[0]
    offset += 8
    materials = []
    for _ in range(material_count):
        length = struct.unpack_from("<I", data, offset)[0]
        materials.append(data[offset + 4:offset + 4 + length].decode("utf-8"))
        offset += 4 + length
    if index_count % 3 or (index_count and indices.max() >= vertex_count):
        raise ConvertError("bad index data")
    return {"positions": floats[:, 0:3].astype(np.float64), "normals": floats[:, 3:6].astype(np.float64),
            "uvs": floats[:, 10:12].astype(np.float64), "indices": indices, "primitives": primitives,
            "points": points, "materials": materials}


def sins2_material(model, finder, material_finder, name):
    """mesh_materials/<name>.mesh_material (JSON) -> base_color_texture (+ any *emissive*_texture) -> textures/<name>.dds."""
    spec = {"name": name, "color": (150, 150, 155)}
    material_path = material_finder.find(name + ".mesh_material", extensions=(".mesh_material",))
    texture_name, emissive_name = None, None
    if material_path:
        try:
            with open(material_path, encoding="utf-8-sig") as handle:
                description = json.load(handle)
            texture_name = description.get("base_color_texture")
            emissive_name = next((value for key, value in description.items()
                                  if "emissive" in key and key.endswith("texture") and isinstance(value, str) and value), None)
        except (OSError, ValueError) as error:
            model.notes.append(f"{os.path.basename(material_path)} unreadable: {error}")
    else:
        model.notes.append(f"material file {name}.mesh_material not found; looking for a texture named {name}")
        texture_name = name
    if texture_name:
        found = finder.find(texture_name)
        if found:
            spec["texture"] = file_ref(found)
        else:
            spec["missing"] = [texture_name]
    if emissive_name:
        found = finder.find(emissive_name)
        if found:
            spec["emissive"] = glow_ref(found)
        else:
            spec["missingEmissive"] = [emissive_name]
    return model.material(("sins", name), **spec)


def convert_sins2(path):
    mesh = read_sins2_mesh(path)
    model = Model(stem_of(path), "Sins of a Solar Empire II .mesh", path)
    here = os.path.dirname(os.path.abspath(path))
    parent = os.path.dirname(here)
    finder = TextureFinder(path, [os.path.join(parent, "textures")], prefer=(".dds",))
    material_finder = TextureFinder(path, [os.path.join(parent, "mesh_materials"), os.path.join(here, "mesh_materials")])

    def to_game(points):
        points = np.asarray(points, dtype=np.float64)
        return np.stack([points[..., 0], points[..., 1], -points[..., 2]], axis=-1)

    positions = to_game(mesh["positions"])
    normals = to_game(mesh["normals"])
    corners, materials = [], []
    for material_index, first, count in mesh["primitives"]:
        name = mesh["materials"][material_index] if material_index < len(mesh["materials"]) else "default"
        triangles = mesh["indices"][first:first + count].reshape(-1, 3)[:, [0, 2, 1]]   # z mirror -> reverse winding
        corners.append(triangles.reshape(-1))
        materials += [sins2_material(model, finder, material_finder, name)] * len(triangles)
    if not corners:
        raise ConvertError("mesh has no primitives")
    corners = np.concatenate(corners)
    model.add_mesh(stem_of(path), positions[corners], normals[corners], mesh["uvs"][corners], materials)
    children = []
    for name, position, _ in mesh["points"]:
        lower = name.lower()
        game = to_game(position)
        if lower.startswith("weapon"):
            match = re.match(r"weapon[._]?(\d+)", lower)
            model.add_point("Weapon", game, name, number=int(match.group(1)) if match and lower.count(".") <= 1 else None)
        elif lower.startswith("exhaust"):
            model.add_point("Thrust", game, name)
        elif lower.startswith("hangar"):
            model.add_point("Bay", game, name)
        elif lower.startswith("child."):
            children.append(name)
    if children:
        model.notes.append("child mesh points not assembled (need the unit / skin files): " + ", ".join(children))
    return model


# ============================================================================================ DirectX .x
def convert_x(path):
    import convert_x as cx
    format_label, tokens = cx.read_x(path)
    objects = cx.parse(tokens)
    named_materials = {obj.name: cx.material_of(obj) for obj in objects if obj.type == "Material" and obj.name}
    scene = cx.Scene()
    mesh_names = []

    def walk(obj, parent, frame_name):
        if obj.type == "Frame":
            local = np.eye(4)
            for matrix in obj.children("FrameTransformMatrix"):
                if len(matrix.numbers) >= 16:
                    local = matrix.numbers[:16].reshape(4, 4)
            world = local @ parent
            scene.frames.append((obj.name or "", world[3, :3].copy()))
            for item in obj.items:
                if isinstance(item, cx.XObject):
                    walk(item, world, obj.name or frame_name)
        elif obj.type == "Mesh":
            before = len(scene.positions)
            cx.decode_mesh(obj, parent, scene, named_materials)
            if len(scene.positions) > before:
                mesh_names.append(obj.name or frame_name or f"mesh{len(mesh_names)}")

    for obj in objects:
        walk(obj, np.eye(4), "")
    if not scene.positions:
        raise ConvertError("no mesh")
    stem = stem_of(path)
    model = Model(stem, f"DirectX .x ({format_label})", path)
    if any(obj.type == "AnimationSet" for obj in objects):
        model.notes.append("AnimationSet skipped (rest pose)")
    mirror = np.diag([1.0, 1.0, -1.0])                                    # left-handed D3D -> right-handed
    every = np.concatenate(scene.positions).reshape(-1, 3)
    orientation = cx.choose_orientation(stem, every @ mirror)
    transform = cx.ORIENTATIONS[orientation] @ mirror
    model.notes.append(f"orientation {orientation}")
    parts = []
    for index in range(len(scene.positions)):
        positions = (scene.positions[index].reshape(-1, 3) @ transform.T).reshape(-1, 3, 3)
        normals = (scene.normals[index].reshape(-1, 3) @ transform.T).reshape(-1, 3, 3)
        lengths = np.linalg.norm(normals, axis=2, keepdims=True)
        normals = np.where(lengths > 1e-9, normals / np.maximum(lengths, 1e-9), 0.0)
        winding = np.cross(positions[:, 1] - positions[:, 0], positions[:, 2] - positions[:, 0])
        agrees_reversed = np.einsum("ij,ij->i", -winding, normals.sum(axis=1)) >= 0
        parts.append((positions, normals, winding, scene.has_normals[index], agrees_reversed, scene.uvs[index],
                      scene.materials[index]))
    has_all = np.concatenate([part[3] for part in parts])
    disagree_all = np.concatenate([part[3] & ~part[4] for part in parts])
    fraction = float(disagree_all[has_all].mean()) if has_all.any() else 0.0
    trusted = fraction < cx.NORMAL_TRUST
    if not trusted:
        model.notes.append(f"authored normals inconsistent ({fraction:.0%} disagree): flat normals")
    # convert_x.Prepared: every triangle reversed for glTF's CCW rule, except where trusted authored normals say otherwise
    finder = TextureFinder(path)
    material_lookup = {}
    for index, spec in enumerate(scene.material_specs):
        material_lookup[index] = texture_material(model, finder, ("x", spec["name"], spec["texture"], tuple(spec["color"])),
                                                  spec["name"], spec["texture"], color=spec["color"])
    for name, (positions, normals, winding, has, agrees_reversed, uvs, materials) in zip(mesh_names, parts):
        has = has if trusted else np.zeros_like(has)
        disagreeing = has & ~agrees_reversed
        flip = ~disagreeing
        face = winding / np.maximum(np.linalg.norm(winding, axis=1, keepdims=True), 1e-12)
        face[flip] *= -1
        normals = np.where(has[:, None, None], normals, np.repeat(face[:, None, :], 3, axis=1))
        positions = positions.copy()
        uvs = uvs.copy()
        positions[flip] = positions[flip][:, [0, 2, 1]]
        normals = normals.copy()
        normals[flip] = normals[flip][:, [0, 2, 1]]
        uvs[flip] = uvs[flip][:, [0, 2, 1]]
        area = np.linalg.norm(np.cross(positions[:, 1] - positions[:, 0], positions[:, 2] - positions[:, 0]), axis=1)
        keep = area > 1e-12
        model.add_mesh(name, positions[keep], normals[keep], uvs[keep], [material_lookup[int(m)] for m in materials[keep]])
    for frame_name, translation in scene.frames:
        if not frame_name:
            continue
        position = (np.asarray(translation) @ transform.T)
        if cx.ENGINE_PATTERN.search(frame_name):
            model.add_point("Thrust", position, frame_name)
        elif cx.MOUNT_PATTERN.search(frame_name):
            model.add_point("Weapon", position, frame_name)
    return model


# ============================================================================================ Blender 2.45 .blend
def convert_blend(path):
    import blend_to_glb as bconv
    finder = TextureFinder(path)

    class Converter(bconv.Converter):
        """blend_to_glb.Converter with any packed image format (decoded by Pillow) and unpacked images looked up beside
        the .blend; images[pointer] = (name, ImageRef or None)."""

        def image_of(self, pointer):
            if not pointer:
                return None
            if pointer in self.images:
                return pointer if self.images[pointer] else None
            blend = self.blend
            block = blend.deref(pointer)
            if block is None:
                self.images[pointer] = None
                return None
            name = blend.get("ID", block.offset, "name")[2:]
            file_path = blend.get("Image", block.offset, "name") if blend.has_field("Image", "name") else ""
            packed = blend.deref(blend.get("Image", block.offset, "packedfile")) if blend.has_field("Image", "packedfile") else None
            ref = None
            if packed is not None:
                size = blend.get("PackedFile", packed.offset, "size")
                data = blend.bytes_at(blend.get("PackedFile", packed.offset, "data"), size)
                if data is not None:
                    ref = ImageRef(("packed", pointer), name, lambda data=data: Image.open(io.BytesIO(data)))
            if ref is None:
                for candidate in (file_path.replace("//", "", 1) if file_path.startswith("//") else file_path, name):
                    found = finder.find(candidate) if candidate else None
                    if found:
                        ref = file_ref(found)
                        break
            self.images[pointer] = (name or os.path.basename(file_path), ref, os.path.basename(file_path.replace("\\", "/")) or name)
            return pointer

    converter = Converter(path)
    blend = converter.blend
    scenes = blend.blocks_of(b"SC\0\0")
    if not scenes:
        raise ConvertError("no scene in the .blend")
    layers = blend.get("Scene", scenes[0].offset, "lay")
    model = Model(stem_of(path), f"Blender .blend {blend.version}", path)
    for object_block in blend.blocks_of(b"OB\0\0"):
        base = object_block.offset
        if not blend.get("Object", base, "lay") & layers:
            continue
        name = blend.get("ID", base, "name")[2:]
        kind = blend.get("Object", base, "type")
        if kind == bconv.OB_MESH:
            mesh_block = blend.deref(blend.get("Object", base, "data"))
            if mesh_block is None:
                continue
            converter.materials, converter.primitives = {}, {}
            converter.add_mesh(base, mesh_block.offset)
            positions, normals, uvs, materials = [], [], [], []
            for key, primitive in converter.primitives.items():
                if not primitive["positions"]:
                    continue
                info = converter.materials[key]
                spec = {"name": info["name"], "color": tuple(int(c * 255) for c in info["rgb"]), "alpha": info["alpha"]}
                if info["image"] is not None:
                    image_name, ref, file_name = converter.images[info["image"]]
                    if ref is not None:
                        spec["texture"] = ref
                        glow = finder.find_glow(finder.find(file_name)) if finder.find(file_name) else None
                        if glow:
                            spec["emissive"] = glow_ref(glow)
                    else:
                        spec["missing"] = [file_name or image_name]
                material = model.material(("blend", key), **spec)
                count = len(primitive["positions"])
                positions += primitive["positions"]
                normals += primitive["normals"]
                uvs += primitive["uvs"] if primitive["uvs"] else [(0.0, 0.0)] * count
                materials += [material] * (count // 3)
            model.add_mesh(name, positions, normals, uvs, materials)
        elif kind == 0:                                                  # Empty: a hard point when its name says so
            point_type = classify_point_name(name)
            if point_type:
                matrix = blend.get("Object", base, "obmat")
                model.add_point(point_type, bconv.to_gltf(matrix[12:15]), name)
    if converter.skipped:
        model.notes += converter.skipped
    if not model.meshes:
        raise ConvertError("no mesh faces on visible layers")
    return model


# ============================================================================================ 3ds Max .max
def convert_max(path):
    import convert_max as cm
    scene = cm.Scene(path)
    model = Model(stem_of(path), "3ds Max .max", path)
    finder = TextureFinder(path)
    for node in scene.nodes().values():
        mesh_index = scene.base_mesh(node.object)
        if mesh_index is None:
            point_type = classify_point_name(node.name)
            if point_type:
                position = (np.array([0, 0, 0, 1.0]) @ node.offset @ node.world)[:3]
                model.add_point(point_type, cm.max_to_game(position[None])[0], node.name)
            continue
        mesh = scene.mesh(mesh_index)
        if mesh is None or not len(mesh.faces):
            continue
        matrix = node.offset @ node.world
        homogeneous = np.hstack([mesh.vertices, np.ones((len(mesh.vertices), 1))]) @ matrix
        world = cm.max_to_game(homogeneous[:, :3])
        faces = mesh.faces
        valid = (faces < len(world)).all(axis=1)
        mirrored = np.linalg.det(matrix[:3, :3]) < 0
        if mirrored:
            faces = faces[:, [0, 2, 1]]
        table = scene.material_table(node.material)
        normals = cm.smooth_normals(world, faces[valid], mesh.smoothing[valid])
        positions = world[faces[valid]].reshape(-1, 3)
        if mesh.tfaces is not None:
            tfaces = mesh.tfaces[valid]
            if mirrored:
                tfaces = tfaces[:, [0, 2, 1]]
            uvs = mesh.tverts[tfaces].reshape(-1, 2).copy()
            uvs[:, 1] = 1.0 - uvs[:, 1]
        else:
            uvs = np.zeros((valid.sum() * 3, 2))
        materials = []
        for material_id in mesh.material_ids[valid]:
            diffuse, illumination = table[int(material_id) % len(table)] if table else (None, None)
            key = ("max", diffuse, illumination)
            if key not in model.material_keys:
                spec = {"name": os.path.basename(re.split(r"[\\/]", diffuse)[-1]) if diffuse else "untextured",
                        "color": (170, 170, 180)}
                for slot, file_name in (("texture", diffuse), ("emissive", illumination)):
                    if not file_name:
                        continue
                    base = re.split(r"[\\/]", file_name)[-1]
                    found = finder.find(base)
                    if found:
                        spec[slot] = file_ref(found) if slot == "texture" else glow_ref(found)
                    else:
                        spec["missing" if slot == "texture" else "missingEmissive"] = [base]
                model.material(key, **spec)
            materials.append(model.material_keys[key])
        model.add_mesh(node.name, positions, normals, uvs, materials)
    model.notes += sorted(set(scene.notes))
    if not model.meshes:
        raise ConvertError("no Editable Mesh geometry found")
    return model


# ============================================================================================ soups: .3ds / .cob / .lwo
def max_axes(points):
    import convert_max as cm
    return cm.max_to_game(np.asarray(points, dtype=np.float64).reshape(-1, 3))


def lwo_axes(points):
    points = np.asarray(points, dtype=np.float64).reshape(-1, 3)
    return np.stack([points[:, 0], points[:, 1], -points[:, 2]], axis=1)


def soup_model(path, soup, to_game, label, object_counts):
    """convert351.convert_soup: positions through to_game, flat normals, doubleSided materials, reader points as Weapon;
    split into one node per source object when the per-object triangle counts add up."""
    model = Model(stem_of(path), label, path)
    finder = TextureFinder(path)
    positions = to_game(soup.positions.reshape(-1, 3)).reshape(-1, 3, 3)
    lookup = []
    for index, spec in enumerate(soup.material_specs):
        lookup.append(texture_material(model, finder, ("soup", index), spec.get("name") or f"m{index}", spec.get("texture"),
                                       color=spec.get("color", (170, 170, 175)), doubleSided=True))
    materials = np.array([lookup[int(m)] for m in soup.materials])
    if not object_counts or sum(count for _, count in object_counts) != len(positions):
        if object_counts:
            model.notes.append("object split did not match the reader; one node")
        object_counts = [(stem_of(path), len(positions))]
    start = 0
    for name, count in object_counts:
        model.add_mesh(name, positions[start:start + count], None, soup.uvs[start:start + count],
                       materials[start:start + count])
        start += count
    for name, position in soup.points:
        model.add_point(classify_point_name(name) or "Weapon", to_game(np.asarray(position, float)[None])[0], name)
    return model


def objects_3ds(path):
    import read_3ds as r3
    data = open(path, "rb").read()
    out = []
    for chunk_id, body, end in r3._chunks(data, 6, len(data)):
        if chunk_id != 0x3D3D:
            continue
        for sub_id, sub_body, sub_end in r3._chunks(data, body, end):
            if sub_id != 0x4000:
                continue
            name, offset = r3._cstring(data, sub_body)
            for obj_id, obj_body, obj_end in r3._chunks(data, offset, sub_end):
                if obj_id != 0x4100:
                    continue
                vertex_count, faces = 0, None
                for mesh_id, mesh_body, _ in r3._chunks(data, obj_body, obj_end):
                    if mesh_id == 0x4110:
                        vertex_count = struct.unpack_from("<H", data, mesh_body)[0]
                    elif mesh_id == 0x4120:
                        count = struct.unpack_from("<H", data, mesh_body)[0]
                        faces = np.frombuffer(data, "<u2", count * 4, mesh_body + 2).reshape(-1, 4)[:, :3]
                if faces is not None and len(faces):
                    valid = int((faces < vertex_count).all(axis=1).sum())
                    if valid:
                        out.append((name, valid))
    return out


def convert_3ds(path):
    import read_3ds
    soup = read_3ds.read_3ds(path)
    return soup_model(path, soup, max_axes, "3D Studio .3ds", objects_3ds(path))


def objects_cob(path):
    import read_cob
    data = open(path, "rb").read()
    objects = {}
    for kind, _, chunk_id, _, body, end in read_cob._chunks(data):
        if kind == "PolH":
            try:
                objects[chunk_id] = read_cob._polh(data, body, end)
            except (struct.error, ValueError):
                pass
    out = []
    for item in objects.values():
        count = sum(len(corners) - 2 for _, corners in item["faces"]
                    if len(corners) >= 3 and all(vertex < len(item["vertices"]) for vertex, _ in corners))
        if count:
            out.append((item["name"] or "object", count))
    return out


def convert_cob(path):
    import read_cob
    soup = read_cob.read_cob(path)
    return soup_model(path, soup, max_axes, "trueSpace .cob", objects_cob(path))


def objects_lwo(path):
    """Per-layer triangle counts of an LWO2 file (layer name from LAYR); None for LWOB / unparsable."""
    data = open(path, "rb").read()
    if data[8:12] != b"LWO2":
        return None
    offset, end = 12, min(len(data), 8 + struct.unpack_from(">I", data, 4)[0])
    layer_name, out, current = "", [], None

    def vx(position):
        if data[position] == 0xFF:
            return struct.unpack_from(">I", data, position)[0] & 0xFFFFFF, position + 4
        return struct.unpack_from(">H", data, position)[0], position + 2

    while offset + 8 <= end:
        chunk, length = data[offset:offset + 4], struct.unpack_from(">I", data, offset + 4)[0]
        body, offset = offset + 8, offset + 8 + length + (length & 1)
        if chunk == b"LAYR":
            layer_name = data[body + 16:body + length].split(b"\0")[0].decode("latin-1")
            current = None
        elif chunk == b"PNTS":
            current = [layer_name or f"layer{len(out) + 1}", 0, length // 12]
            out.append(current)
        elif chunk == b"POLS" and current is not None:
            position, stop = body + 4, body + length
            face = data[body:body + 4] == b"FACE"
            while position + 2 <= stop:
                count = struct.unpack_from(">H", data, position)[0] & 0x3FF
                position += 2
                indices = []
                for _ in range(count):
                    index, position = vx(position)
                    indices.append(index)
                if face and len(indices) >= 3 and max(indices) < current[2]:
                    current[1] += len(indices) - 2
    return [(name, count) for name, count, _ in out if count]


def convert_lwo(path):
    import read_lwo
    soup = read_lwo.read_lwo(path)
    model = soup_model(path, soup, lwo_axes, f"LightWave .lwo ({soup.format})", objects_lwo(path))
    model.notes.append("read_lwo has no UVs / image maps: surfaces use their flat colour")
    return model


# ============================================================================================ main
HANDLERS = {".mod": convert_mod, ".pof": convert_pof, ".sod": convert_sod, ".peo": convert_homeworld, ".geo": convert_homeworld,
            ".mesh": convert_sins2, ".x": convert_x, ".blend": convert_blend, ".max": convert_max, ".cob": convert_cob,
            ".scn": convert_cob, ".3ds": convert_3ds, ".lwo": convert_lwo}


def convert(input_path, output_path, models=DEFAULT_MODELS):
    extension = os.path.splitext(input_path)[1].lower()
    handler = HANDLERS.get(extension)
    if handler is None:
        raise ConvertError(f"unsupported file type '{extension or '(none)'}' ({os.path.basename(input_path)}); supported: "
                           + " ".join(sorted(HANDLERS)))
    if not os.path.isfile(input_path):
        raise ConvertError(f"input file not found: {input_path}")
    setup_models_path(models)
    model = handler(input_path)
    out_dir = os.path.dirname(os.path.abspath(output_path))
    os.makedirs(out_dir, exist_ok=True)
    return GlbWriter().write(model, output_path), model


def main(argv=None):
    parser = argparse.ArgumentParser(description="Convert a game / legacy model file to a self-contained .glb")
    parser.add_argument("input")
    parser.add_argument("output")
    parser.add_argument("--models", default=DEFAULT_MODELS, help="folder of the reference readers")
    parser.add_argument("--debug", action="store_true", help="print a traceback on failure")
    args = parser.parse_args(argv)
    try:
        stats, model = convert(args.input, args.output, args.models)
    except ConvertError as error:
        print(f"convert.py: error: {error}", file=sys.stderr)
        return 1
    except Exception as error:  # reader failures (bad / unsupported variant of a format)
        kind = "file truncated or corrupt" if isinstance(error, (struct.error, IndexError, EOFError)) else type(error).__name__
        print(f"convert.py: error: could not convert {os.path.basename(args.input)} ({model_label(args.input)} reader): "
              f"{kind}: {error}", file=sys.stderr)
        if args.debug:
            traceback.print_exc()
        return 1
    print(f"{os.path.basename(args.input)} -> {args.output}: {model.format}, {stats['triangles']} triangles, "
          f"{stats['meshes']} meshes, {stats['points']} hard points, {stats['images']} images"
          + (f", missing textures: {', '.join(stats['missing'])}" if stats["missing"] else ""))
    for note in model.notes:
        print("  note: " + note)
    return 0


def model_label(path):
    handler = HANDLERS.get(os.path.splitext(path)[1].lower())
    return handler.__name__.replace("convert_", "") if handler else "?"


if __name__ == "__main__":
    sys.exit(main())
