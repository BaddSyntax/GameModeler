"""Writes tiny synthetic model files (one per format convert.py reads) into tests/samples/.  Re-runnable (overwrites).

Each sample is a small textured box (2 x 1 x 4 units, long axis = the format's bow axis) with one or more hard points where
the format has them, plus a small texture in the format the game uses.  Every file is laid out by following the reading
code of the reference parser in C:\\GameModeler\\models (not the full game specs), so they are minimal but parse exactly.

    python -P tests/make_samples.py
"""
import io
import json
import os
import struct
import sys

import numpy as np
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "samples")

# box corners in a generic (right, up, forward) frame; faces as quads (outward, counter-clockwise seen from outside
# in a right-handed frame with these axes interpreted as x=right, y=up, z=back -> callers remap per format)
HALF = np.array([1.0, 0.5, 2.0])
CORNERS = np.array([[x, y, z] for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)], dtype=np.float64) * HALF
# quads by corner index (index = 4*(x>0) + 2*(y>0) + (z>0)); CCW seen from outside in a right-handed x,y,z frame
QUADS = [(4, 6, 7, 5), (0, 1, 3, 2), (2, 3, 7, 6), (0, 4, 5, 1), (1, 5, 7, 3), (0, 2, 6, 4)]
QUAD_NORMALS = [(1, 0, 0), (-1, 0, 0), (0, 1, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1)]
QUAD_UV = [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]


def texture(colour, size=16, label=None):
    image = Image.new("RGB", (size, size), colour)
    draw = ImageDraw.Draw(image)
    for y in range(0, size, 4):
        for x in range(0, size, 4):
            if (x // 4 + y // 4) % 2:
                draw.rectangle([x, y, x + 3, y + 3], fill=tuple(max(0, c - 70) for c in colour))
    draw.rectangle([0, 0, size // 4, size // 4], fill=(255, 255, 255))      # marks the image's top-left corner
    return image


def glow(size=16):
    image = Image.new("RGB", (size, size), (0, 0, 0))
    ImageDraw.Draw(image).rectangle([size // 2, size // 2, size - 3, size - 3], fill=(255, 220, 120))
    return image


def save(name, data):
    path = os.path.join(OUT, name)
    with open(path, "wb") as handle:
        handle.write(data)
    return path


def box_triangles():
    """[(corner indices (3), normal, uvs (3))] for 12 triangles, CCW (right-handed x right, y up, z toward viewer)."""
    out = []
    for quad, normal in zip(QUADS, QUAD_NORMALS):
        for a, b, c in ((0, 1, 2), (0, 2, 3)):
            out.append(((quad[a], quad[b], quad[c]), normal, (QUAD_UV[a], QUAD_UV[b], QUAD_UV[c])))
    return out


def check_quads():
    for quad, normal in zip(QUADS, QUAD_NORMALS):
        p = CORNERS[list(quad)]
        n = np.cross(p[1] - p[0], p[2] - p[0])
        assert np.dot(n, normal) > 0, (quad, normal)


# ============================================================================================ SFC .mod
def make_mod():
    """sfc_mod.py: MDLS header, STRS, PNTS, MATS (flags 0x21: textured + illumination map), MOD0 (VTXS + POLY).
    SFC axes: X = bow, Y = up, Z = starboard (left-handed D3D, clockwise front faces); V origin at the image bottom."""
    strings = b""
    offsets = {}
    for text in ("modtex", "modtexi", "hardpoint1", "a1", "damagepoint1"):
        offsets[text] = len(strings)
        strings += text.encode() + b"\0"
    while len(strings) % 4:
        strings += b"\0"

    def chunk(tag, body):
        return tag + struct.pack("<I", len(body)) + body

    # SFC frame from the generic box: bow (generic +z) -> SFC +X, up -> +Y, starboard (generic +x) -> SFC +Z
    vertices = np.stack([CORNERS[:, 2], CORNERS[:, 1], CORNERS[:, 0]], axis=1)
    points = [((2.0, 0.6, 0.0), "hardpoint1"), ((2.0, 0.0, -1.0), "a1"), ((0.0, 0.0, 0.0), "damagepoint1")]
    pnts = b"".join(struct.pack("<3fI", *p, offsets[n]) for p, n in points)
    mats = struct.pack("<2I4fI", 0x21, 0x00A0A0A0, 1, 1, 1, 0, offsets["modtex"]) + struct.pack("<2I", 0, offsets["modtexi"])
    polys = b""
    for quad, normal in zip(QUADS, QUAD_NORMALS):
        sfc_normal = (normal[2], normal[1], normal[0])
        corners = b""
        for corner, (u, v) in zip(reversed(quad), reversed(QUAD_UV)):     # the generic->SFC swap mirrors: reverse the loop
            corners += struct.pack("<I3f2fI", corner, *sfc_normal, u, 1.0 - v, 0)
        body = struct.pack("<2I3f", 4, 0, *sfc_normal) + corners
        polys += chunk(b"POLY", body)
    vtxs = chunk(b"VTXS", vertices.astype("<f4").tobytes())
    mod0 = chunk(b"MOD0", struct.pack("<2I", 8, 6) + vtxs + polys)
    header = struct.pack("<IfIff4f", 0x200, 2.5, 1, 5.0, 0.0, 100, 200, 300, 400)
    body = header + chunk(b"STRS", strings) + chunk(b"PNTS", pnts) + chunk(b"MATS", mats) + mod0
    save("sample_mod.mod", b"MDLS" + struct.pack("<I", len(body)) + body)
    texture((200, 60, 60)).save(os.path.join(OUT, "modtex.bmp"))
    glow().save(os.path.join(OUT, "modtexi.bmp"))


# ============================================================================================ FreeSpace .pof
def pof_string(text):
    raw = text.encode("latin-1") + b"\0"
    return struct.pack("<i", len(raw)) + raw


def make_pof():
    """pof.py: PSPO v2117; TXTR, HDR2, OBJ2 (BSP: DEFPOINTS + TMAPPOLY + EOF), GPNT, FUEL, DOCK, PATH ($bay).
    FreeSpace: +X starboard, +Y up, +Z bow (left-handed); texture fstex.pcx + fstex-glow.pcx (FS2 glow map naming)."""
    vertices = CORNERS                     # generic x right, y up, z = bow
    normals = CORNERS / np.linalg.norm(CORNERS, axis=1, keepdims=True)
    count = len(vertices)
    defpoints_head = 8 + 12 + count
    defpoints_head += (-defpoints_head) % 4
    data = b"".join(struct.pack("<3f", *v) + struct.pack("<3f", *n) for v, n in zip(vertices, normals))
    defpoints_body = struct.pack("<3i", count, count, defpoints_head) + bytes([1] * count)
    defpoints_body += b"\0" * (defpoints_head - 8 - len(defpoints_body))
    bsp = struct.pack("<ii", 1, defpoints_head + len(data)) + defpoints_body + data
    for quad, normal in zip(QUADS, QUAD_NORMALS):
        corners = b"".join(struct.pack("<HHff", c, c, u, v) for c, (u, v) in zip(reversed(quad), reversed(QUAD_UV)))
        centre = CORNERS[list(quad)].mean(axis=0)
        body = struct.pack("<3f3ffii", *normal, *centre, 1.0, 4, 0) + corners
        bsp += struct.pack("<ii", 3, 8 + len(body)) + body
    bsp += struct.pack("<ii", 0, 0)

    def chunk(tag, body):
        return tag + struct.pack("<i", len(body)) + body

    txtr = chunk(b"TXTR", struct.pack("<i", 1) + pof_string("fstex"))
    hdr2 = chunk(b"HDR2", struct.pack("<fii3f3f", 2.5, 0, 1, -1, -0.5, -2, 1, 0.5, 2) + struct.pack("<ii", 1, 0)
                 + struct.pack("<i", 0) + struct.pack("<f3f9f", 1.0, 0, 0, 0, *([0.0] * 9)) + struct.pack("<ii", 0, 0))
    obj2 = chunk(b"OBJ2", struct.pack("<ifi3f3f3f3f", 0, 2.5, -1, 0, 0, 0, 0, 0, 0, -1, -0.5, -2, 1, 0.5, 2)
                 + pof_string("detail0") + pof_string("") + struct.pack("<4i", -1, -1, 0, len(bsp)) + bsp)
    gpnt = chunk(b"GPNT", struct.pack("<ii", 1, 2) + struct.pack("<6f", 0.5, 0.0, 2.0, 0, 0, 1)
                 + struct.pack("<6f", -0.5, 0.0, 2.0, 0, 0, 1))
    fuel = chunk(b"FUEL", struct.pack("<ii", 1, 1) + pof_string("$engine_subsystem=engine") + struct.pack("<7f", 0, 0, -2.1, 0, 0, -1, 0.4))
    dock = chunk(b"DOCK", struct.pack("<i", 1) + pof_string("$name=dock01") + struct.pack("<i", 0)
                 + struct.pack("<i", 2) + struct.pack("<6f", 0, 0.6, 0.5, 0, 1, 0) + struct.pack("<6f", 0, 0.6, -0.5, 0, 1, 0))
    path = chunk(b"PATH", struct.pack("<i", 1) + pof_string("$bay01") + pof_string("") + struct.pack("<i", 2)
                 + struct.pack("<3ffi", 0, -0.6, 0, 0.2, 0) + struct.pack("<3ffi", 0, -3, 0, 0.2, 0))
    save("sample_pof.pof", b"PSPO" + struct.pack("<i", 2117) + txtr + hdr2 + obj2 + gpnt + fuel + dock + path)
    texture((60, 90, 200)).save(os.path.join(OUT, "fstex.pcx"))
    glow().save(os.path.join(OUT, "fstex-glow.pcx"))


# ============================================================================================ Armada .sod
def sod_string(text):
    raw = text.encode("latin-1")
    return struct.pack("<H", len(raw)) + raw


def make_sod():
    """sod.py: "Storm3D_SW" v1.8; 1 lighting material; nodes: mesh "hull" (texture sodtex), null "hp01", null "engines" with
    emitter "eng1", null "dock1"; no animation.  Armada: X starboard, Y up, Z bow (left-handed, clockwise front faces)."""
    out = b"Storm3D_SW" + struct.pack("<f", 1.8)
    out += struct.pack("<H", 1) + sod_string("default") + struct.pack("<10f", .2, .2, .2, .8, .8, .8, .1, .1, .1, 10) + b"\0"
    identity = (1, 0, 0, 0, 1, 0, 0, 0, 1)
    nodes = []
    uvs = []
    faces = []
    for quad in QUADS:
        for a, b, c in ((0, 1, 2), (0, 2, 3)):
            tri = [(quad[i], QUAD_UV[i]) for i in (a, c, b)]                 # clockwise for D3D
            face = []
            for vertex, uv in tri:
                face += [vertex, len(uvs)]
                uvs.append(uv)
            faces.append(face)
    mesh = sod_string("default") + sod_string("sodtex")
    mesh += struct.pack("<3H", 8, len(uvs), 1) + CORNERS.astype("<f4").tobytes() + np.array(uvs, "<f4").tobytes()
    mesh += struct.pack("<H", len(faces)) + sod_string("default") + np.array(faces, "<u2").tobytes()
    mesh += struct.pack("<BH", 0, 0)
    nodes.append(struct.pack("<H", 1) + sod_string("hull") + sod_string("") + struct.pack("<12f", *identity, 0, 0, 0) + mesh)
    nodes.append(struct.pack("<H", 0) + sod_string("hp01") + sod_string("hull") + struct.pack("<12f", *identity, 0, 0.6, 1.5))
    nodes.append(struct.pack("<H", 0) + sod_string("engines") + sod_string("hull") + struct.pack("<12f", *identity, 0, 0, 0))
    nodes.append(struct.pack("<H", 12) + sod_string("eng1") + sod_string("engines") + struct.pack("<12f", *identity, 0, 0, -2.1)
                 + sod_string("engine_damage"))
    nodes.append(struct.pack("<H", 0) + sod_string("dock1") + sod_string("hull") + struct.pack("<12f", *identity, 0, -0.6, 0))
    out += struct.pack("<H", len(nodes)) + b"".join(nodes) + struct.pack("<HH", 0, 0)
    save("sample_sod.sod", out)
    texture((60, 180, 80)).save(os.path.join(OUT, "sodtex.tga"))


# ============================================================================================ Homeworld .peo + .lif + .mex + .shp
def make_homeworld():
    """hw_formats.py: RMF v0x402 mesh (1 material "hwtex", 1 object), "Willy 7" 32-bit .lif, .mex (Gun, Eng, Dok, Nav),
    .shp (GUN 0 type, DockPoint).  Homeworld axes: +X up, +Y starboard, +Z bow."""
    # generic (x right, y up, z bow) -> HW (x up, y right, z bow): a swap of x/y (mirror) -> reverse windings
    vertices = np.stack([CORNERS[:, 1], CORNERS[:, 0], CORNERS[:, 2]], axis=1)
    face_normals = [(n[1], n[0], n[2]) for n in QUAD_NORMALS]
    strings = b""
    offsets = {}
    for text in ("hwbox", "hull", "hwtex"):
        offsets[text] = len(strings)
        strings += text.encode() + b"\0"
    header_size, object_size, material_size = 68, 112, 32
    vertex_offset = header_size + object_size
    normal_offset = vertex_offset + 16 * 8
    polygon_offset = normal_offset + 16 * (6 + 8)
    material_offset = polygon_offset + 40 * 12
    string_offset = material_offset + material_size
    vertex_data = b"".join(struct.pack("<3fi", *v, 6 + i) for i, v in enumerate(vertices))
    vertex_normals = vertices / np.linalg.norm(vertices, axis=1, keepdims=True)
    normal_data = b"".join(struct.pack("<3f4x", *n) for n in face_normals) + \
        b"".join(struct.pack("<3f4x", *n) for n in vertex_normals)
    polygon_data = b""
    for face, quad in enumerate(QUADS):
        for a, b, c in ((0, 1, 2), (0, 2, 3)):
            order = (a, c, b)                                                 # mirrored frame: reverse
            polygon_data += struct.pack("<i3HH6fHH", face, *(quad[i] for i in order), 0,
                                        *(value for i in order for value in QUAD_UV[i]), 0, 0)
    material = struct.pack("<I4B4B4BfIHBBI", string_offset + offsets["hwtex"], 50, 50, 50, 255, 200, 200, 200, 255,
                           0, 0, 0, 255, 1.0, string_offset + offsets["hwtex"], 0, 0, 0, 0)
    matrix = np.eye(4).T.reshape(-1)                                         # column-major identity
    obj = struct.pack("<IIiiii", string_offset + offsets["hull"], 0, 8, 6, 8, 12)
    obj += struct.pack("<6I", vertex_offset, normal_offset, polygon_offset, 0, 0, 0) + struct.pack("<16f", *matrix)
    assert len(obj) == object_size
    body = obj + vertex_data + normal_data + polygon_data + material + strings
    total = header_size + len(body)
    header = b"RMF99ba\0" + struct.pack("<IIIIIIIII", 0x402, string_offset + offsets["hwbox"], total, total, 1, 0,
                                        material_offset, material_offset, 1) + b"\0" * 24
    assert len(header) == header_size
    save("sample_hw.peo", header + body)

    pixels = np.asarray(texture((210, 170, 60)).convert("RGBA"), dtype=np.uint8)
    lif = b"Willy 7\0" + struct.pack("<iiiiIIIIII", 0x104, 0, 16, 16, 0, 0, 48, 0, 0, 0) + pixels.tobytes()
    save("hwtex.lif", lif)

    def mex_chunk(kind, name, values, size):
        body = struct.pack(f"<{len(values)}f", *values)
        body += b"\0" * (size - len(body))
        return kind.encode().ljust(4, b"\0") + name.encode().ljust(8, b"\0") + struct.pack("<I", size) + body
    # positions in HW space (x up, y starboard, z bow)
    chunks = [mex_chunk("Gun", "GUN0", (0.6, 0.0, 1.5, 0, 0, 1, 0, 0), 32),
              mex_chunk("Eng", "Eng0", (0.0, 0.0, -2.1, 0, 0, -1, 0, 0), 32),
              mex_chunk("Dok", "Dock", (-0.6, 0.0, 0.0, -1, 0, 0), 52),
              mex_chunk("Nav", "Nav0", (0.0, 1.1, 0.0, 0, 1, 0, 0, 0), 32)]
    save("sample_hw.mex", b"mannngo\0" + struct.pack("<HH", 1, len(chunks)) + b"".join(chunks))
    save("sample_hw.shp", b"; synthetic tweak file\nGUN 0\nType GUN_Fixed\nBulletType KineticBullet\n"
                          b"DockPoint Fighter1,Fighter,0\n")


# ============================================================================================ Sins of a Solar Empire II .mesh
def make_sins2():
    """convert_sins2.read_mesh layout: u32 1, u8 0, 10 f32, u64 0, u64 vertices (pos, normal, tangent4, uv0, u8 has_uv1),
    u64 indices (u32), u64 primitives (u16 material, u32 first, u32 count), u64 points (u32 len, name, 12 f32, u16),
    u64 0, u64 materials (u32 len, name).  Material JSON sins_mat.mesh_material -> base_color_texture sins_tex (.dds).
    Sins II: +X starboard, +Y up, +Z bow (left-handed, clockwise front faces)."""
    vertices, indices = [], []
    for quad, normal in zip(QUADS, QUAD_NORMALS):
        base = len(vertices)
        for corner, uv in zip(quad, QUAD_UV):
            vertices.append(struct.pack("<3f3f4f2fB", *CORNERS[corner], *normal, 1, 0, 0, 1, *uv, 0))
        # D3D clockwise-front in its left-handed space = counter-clockwise in the raw numbers (the converter mirrors Z
        # and reverses every triangle)
        indices += [base, base + 1, base + 2, base, base + 2, base + 3]
    out = struct.pack("<IB10fQ", 1, 0, *([0.0] * 10), 0)
    assert len(out) == 0x35
    out += struct.pack("<Q", len(vertices)) + b"".join(vertices)
    out += struct.pack("<Q", len(indices)) + struct.pack(f"<{len(indices)}I", *indices)
    out += struct.pack("<Q", 1) + struct.pack("<HII", 0, 0, len(indices))
    points = [("weapon.0", (0.0, 0.6, 1.5)), ("exhaust", (0.0, 0.0, -2.1)), ("hangar.0", (0.0, -0.6, 0.0)),
              ("center", (0.0, 0.0, 0.0))]
    out += struct.pack("<Q", len(points))
    for name, position in points:
        raw = name.encode()
        out += struct.pack("<I", len(raw)) + raw + struct.pack("<12f", *position, 1, 0, 0, 0, 1, 0, 0, 0, 1) + b"\0\0"
    out += struct.pack("<Q", 0) + struct.pack("<Q", 1) + struct.pack("<I", 8) + b"sins_mat"
    out += b"\0" * 16                                                        # unknown tail (ignored by the reader)
    save("sample_sins2.mesh", out)
    with open(os.path.join(OUT, "sins_mat.mesh_material"), "w", encoding="utf-8") as handle:
        json.dump({"base_color_texture": "sins_tex", "emissive_texture": "sins_glow"}, handle, indent=1)
    texture((140, 80, 200)).convert("RGBA").save(os.path.join(OUT, "sins_tex.dds"))
    glow().convert("RGBA").save(os.path.join(OUT, "sins_glow.dds"))


# ============================================================================================ DirectX .x
def make_x():
    """Text .x (xof 0302txt 0032): Frame Box (FrameTransformMatrix, Mesh with MeshNormals, MeshTextureCoords,
    MeshMaterialList/Material/TextureFilename "xtex.bmp"), Frame frm_weapon_point_1, Frame frm_engine_glow_1.
    D3D "yup": X right, Y up, Z bow (left-handed, clockwise front faces)."""
    vertices, uvs, faces, normals = [], [], [], []
    for quad, normal in zip(QUADS, QUAD_NORMALS):
        base = len(vertices)
        for corner, uv in zip(quad, QUAD_UV):
            vertices.append(CORNERS[corner])
            uvs.append(uv)
        faces.append((base, base + 1, base + 2, base + 3))   # D3D clockwise-front (left-handed) = CCW in the raw numbers
        normals.append(normal)
    lines = ["xof 0302txt 0032", "template Header {", " <3D82AB43-62DA-11cf-AB39-0020AF71E433>", " WORD major;", "}",
             "Material BoxMat {", " 1.000000;1.000000;1.000000;1.000000;;", " 10.000000;", " 0.000000;0.000000;0.000000;;",
             " 0.000000;0.000000;0.000000;;", ' TextureFilename { "textures\\\\xtex.bmp"; }', "}",
             "Frame Box {", " FrameTransformMatrix { 1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1;; }", " Mesh BoxMesh {",
             f"  {len(vertices)};"]
    lines.append(",\n".join(f"  {v[0]:.6f};{v[1]:.6f};{v[2]:.6f};" for v in vertices) + ";")
    lines.append(f"  {len(faces)};")
    lines.append(",\n".join(f"  4;{a},{b},{c},{d};" for a, b, c, d in faces) + ";")
    lines.append("  MeshNormals {")
    lines.append(f"   {len(normals)};")
    lines.append(",\n".join(f"   {n[0]:.6f};{n[1]:.6f};{n[2]:.6f};" for n in normals) + ";")
    lines.append(f"   {len(faces)};")
    lines.append(",\n".join(f"   4;{i},{i},{i},{i};" for i in range(len(faces))) + ";")
    lines.append("  }")
    lines.append("  MeshTextureCoords {")
    lines.append(f"   {len(uvs)};")
    lines.append(",\n".join(f"   {u:.6f};{v:.6f};" for u, v in uvs) + ";")
    lines.append("  }")
    lines.append("  MeshMaterialList {")
    lines.append(f"   1; {len(faces)}; " + ",".join("0" for _ in faces) + ";")
    lines.append("   { BoxMat }")
    lines.append("  }")
    lines.append(" }")
    lines.append(" Frame frm_weapon_point_1 { FrameTransformMatrix { 1,0,0,0,0,1,0,0,0,0,1,0,0,0.6,1.5,1;; } }")
    lines.append(" Frame frm_engine_glow_1 { FrameTransformMatrix { 1,0,0,0,0,1,0,0,0,0,1,0,0,0,-2.1,1;; } }")
    lines.append("}")
    save("sample_x.x", ("\n".join(lines) + "\n").encode("latin-1"))
    texture((90, 200, 200)).save(os.path.join(OUT, "xtex.bmp"))


# ============================================================================================ Blender 2.45 .blend
class BlendWriter:
    """A minimal self-describing .blend (BLENDER_v245, 32-bit pointers, little endian) with its own SDNA holding only the
    structs / fields blend_reader + blend_to_glb read (the reader resolves everything by struct and field name)."""

    BASIC = {"char": 1, "uchar": 1, "short": 2, "ushort": 2, "int": 4, "uint": 4, "float": 4, "void": 0}

    def __init__(self):
        self.structs = []          # (name, [(type, raw field name)])
        self.blocks = []
        self.next_pointer = 0x1000

    def struct(self, name, fields):
        self.structs.append((name, fields))

    def type_length(self, type_name):
        if type_name in self.BASIC:
            return self.BASIC[type_name]
        for name, fields in self.structs:
            if name == type_name:
                return sum(self.field_size(t, f) for t, f in fields)
        raise KeyError(type_name)

    def field_size(self, type_name, raw):
        size = 4 if raw.startswith("*") or raw.startswith("(*") else self.type_length(type_name)
        for part in raw.split("[")[1:]:
            size *= int(part.split("]")[0])
        return size

    def offset(self, struct_name, field):
        fields = dict((f.lstrip("*").split("[")[0], (t, f)) for t, f in dict(self.structs)[struct_name])
        position = 0
        for type_name, raw in dict(self.structs)[struct_name]:
            if raw.lstrip("*").split("[")[0] == field:
                return position
            position += self.field_size(type_name, raw)
        raise KeyError(field)

    def new(self, struct_name, values, code=b"DATA"):
        """values: field -> value (pointers are ints, arrays flat lists, strings bytes).  Returns (pointer, data)."""
        size = self.type_length(struct_name)
        data = bytearray(size)
        layout = dict(self.structs)[struct_name]
        for type_name, raw in layout:
            name = raw.lstrip("*").split("[")[0]
            if name not in values:
                continue
            position = self.offset(struct_name, name)
            value = values[name]
            is_pointer = raw.startswith("*")
            if isinstance(value, bytes):
                data[position:position + len(value)] = value
                continue
            if type_name in self.BASIC or is_pointer:
                code_char = "I" if is_pointer else {"char": "b", "uchar": "B", "short": "h", "ushort": "H", "int": "i",
                                                   "uint": "I", "float": "f"}[type_name]
                items = value if isinstance(value, (list, tuple)) else [value]
                struct.pack_into(f"<{len(items)}{code_char}", data, position, *items)
            else:
                data[position:position + len(value)] = value
        index = [n for n, _ in self.structs].index(struct_name)
        return self.add_block(code, bytes(data), index)

    def add_block(self, code, data, sdna_index=0, count=1):
        pointer = self.next_pointer
        self.next_pointer += max(16, len(data) + 16)
        data += b"\0" * ((-len(data)) % 4)
        self.blocks.append((code, pointer, sdna_index, count, data))
        return pointer

    def id_bytes(self, code, name):
        raw = (code + name).encode("latin-1")[:23]
        return b"\0" * 8 + raw + b"\0" * (24 - len(raw))           # ID: *next, *prev, name[24]

    def dna(self):
        names, types = [], list(self.BASIC)
        for struct_name, fields in self.structs:
            if struct_name not in types:
                types.append(struct_name)
        for _, fields in self.structs:
            for type_name, raw in fields:
                if raw not in names:
                    names.append(raw)
        out = bytearray(b"SDNA")

        def align():
            while len(out) % 4:
                out.append(0)
        out += b"NAME" + struct.pack("<i", len(names)) + b"".join(n.encode() + b"\0" for n in names)
        align()
        out += b"TYPE" + struct.pack("<i", len(types)) + b"".join(t.encode() + b"\0" for t in types)
        align()
        out += b"TLEN" + struct.pack(f"<{len(types)}h", *(self.type_length(t) for t in types))
        align()
        out += b"STRC" + struct.pack("<i", len(self.structs))
        for struct_name, fields in self.structs:
            out += struct.pack("<hh", types.index(struct_name), len(fields))
            for type_name, raw in fields:
                out += struct.pack("<hh", types.index(type_name), names.index(raw))
        align()
        return bytes(out)

    def write(self, path):
        out = bytearray(b"BLENDER_v245")
        for code, pointer, sdna_index, count, data in self.blocks + [(b"DNA1", 0, 0, 1, self.dna())]:
            out += code + struct.pack("<iIii", len(data), pointer, sdna_index, count) + data
        out += b"ENDB" + struct.pack("<iIii", 0, 0, 0, 0)
        with open(path, "wb") as handle:
            handle.write(out)


def make_blend():
    """Scene (lay 1), mesh object "Hull" (8 MVert, 6 quad MFace smooth=0, MTFace UVs with tpage -> Image "blendtex.tga",
    PACKED as TGA), Material "HullMat", and an Empty object "hardpoint_1".  Blender is Z up, -Y = forward? No: the
    reference converter only maps (x, y, z) -> (x, z, -y), so the box's long axis is Blender +Y (= glTF -Z, forward)."""
    w = BlendWriter()
    w.struct("ID", [("void", "*next"), ("void", "*prev"), ("char", "name[24]")])
    w.struct("Scene", [("ID", "id"), ("int", "lay")])
    w.struct("Object", [("ID", "id"), ("short", "type"), ("short", "colbits"), ("int", "lay"), ("void", "*data"),
                        ("float", "obmat[4][4]"), ("void", "**mat")])
    w.struct("Mesh", [("ID", "id"), ("void", "*mvert"), ("void", "*mface"), ("void", "*mtface"), ("int", "totvert"),
                      ("int", "totface"), ("short", "totcol"), ("short", "pad"), ("void", "**mat")])
    w.struct("MVert", [("float", "co[3]"), ("short", "no[3]"), ("char", "flag"), ("char", "mat_nr")])
    w.struct("MFace", [("uint", "v1"), ("uint", "v2"), ("uint", "v3"), ("uint", "v4"), ("char", "mat_nr"),
                       ("char", "edcode"), ("char", "flag"), ("char", "pad")])
    w.struct("MTFace", [("float", "uv[4][2]"), ("void", "*tpage"), ("char", "flag"), ("char", "transp"), ("short", "mode"),
                        ("short", "tile"), ("short", "unwrap")])
    w.struct("Material", [("ID", "id"), ("float", "r"), ("float", "g"), ("float", "b"), ("float", "alpha"),
                          ("void", "*mtex[18]")])
    w.struct("Image", [("ID", "id"), ("char", "name[240]"), ("void", "*packedfile")])
    w.struct("PackedFile", [("int", "size"), ("int", "seek"), ("void", "*data")])

    buffer = io.BytesIO()
    texture((230, 120, 40)).save(buffer, format="TGA")
    tga = buffer.getvalue()
    data_pointer = w.add_block(b"DATA", tga)
    packed = w.new("PackedFile", {"size": len(tga), "seek": 0, "data": data_pointer})
    image = w.new("Image", {"id": w.id_bytes("IM", "blendtex.tga"), "name": b"//blendtex.tga\0", "packedfile": packed},
                  code=b"IM\0\0")
    material = w.new("Material", {"id": w.id_bytes("MA", "HullMat"), "r": 0.8, "g": 0.8, "b": 0.8, "alpha": 1.0},
                     code=b"MA\0\0")
    slots = w.add_block(b"DATA", struct.pack("<I", material))
    # Blender frame from the generic box: x right, y = bow (generic z), z = up (generic y): a swap -> reverse windings
    vertices = np.stack([CORNERS[:, 0], CORNERS[:, 2], CORNERS[:, 1]], axis=1)
    mvert = b""
    for vertex in vertices:
        normal = vertex / np.linalg.norm(vertex)
        mvert += struct.pack("<3f3hbb", *vertex, *(int(c * 32767) for c in normal), 0, 0)
    mface, mtface = b"", b""
    for quad in QUADS:
        order = (0, 3, 2, 1)
        mface += struct.pack("<4Ibbbb", *(quad[i] for i in order), 0, 0, 0, 0)
        uv = [value for i in order for value in QUAD_UV[i]]
        uv = [value if k % 2 == 0 else 1.0 - value for k, value in enumerate(uv)]     # Blender V origin = bottom
        mtface += struct.pack("<8fIbbhhh", *uv, image, 0, 0, 0, 0, 0)
    mvert_pointer = w.add_block(b"DATA", mvert, [n for n, _ in w.structs].index("MVert"), 8)
    mface_pointer = w.add_block(b"DATA", mface, [n for n, _ in w.structs].index("MFace"), 6)
    mtface_pointer = w.add_block(b"DATA", mtface, [n for n, _ in w.structs].index("MTFace"), 6)
    mesh = w.new("Mesh", {"id": w.id_bytes("ME", "HullMesh"), "mvert": mvert_pointer, "mface": mface_pointer,
                          "mtface": mtface_pointer, "totvert": 8, "totface": 6, "totcol": 1, "mat": slots}, code=b"ME\0\0")
    identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    w.new("Object", {"id": w.id_bytes("OB", "Hull"), "type": 1, "colbits": 0, "lay": 1, "data": mesh, "obmat": identity},
          code=b"OB\0\0")
    point_matrix = identity[:12] + [0.0, 1.5, 0.6, 1.0]                     # Blender (x, y = bow, z = up)
    w.new("Object", {"id": w.id_bytes("OB", "hardpoint_1"), "type": 0, "lay": 1, "obmat": point_matrix}, code=b"OB\0\0")
    w.new("Scene", {"id": w.id_bytes("SC", "Scene"), "lay": 1}, code=b"SC\0\0")
    w.write(os.path.join(OUT, "sample_blend.blend"))


# ============================================================================================ Max-family axes
# convert_max.max_to_game is (x, y, z) -> (-x, z, y); with glTF forward = -Z that puts the bow at Max -Y and starboard at
# Max -X.  From the generic box: max X = -right, Y = -bow, Z = up (a mirror: quad loops reversed).
MAX_QUADS = [tuple(reversed(quad)) for quad in QUADS]


def max_vertices():
    return np.stack([-CORNERS[:, 0], -CORNERS[:, 2], CORNERS[:, 1]], axis=1)


# ============================================================================================ 3ds Max .max (OLE)
def max_chunk(chunk_type, data=None, children=None):
    if children is not None:
        body = b"".join(children)
        return struct.pack("<HI", chunk_type, (6 + len(body)) | 0x80000000) + body
    return struct.pack("<HI", chunk_type, 6 + len(data)) + data


def utf16(text):
    return text.encode("utf-16-le")


def ole_file(streams):
    """Minimal OLE2 / CFB v3 writer (512-byte sectors); every stream must be >= 4096 bytes (no mini stream)."""
    sector = 512
    end_of_chain, free, fat_sector, no_stream = 0xFFFFFFFE, 0xFFFFFFFF, 0xFFFFFFFD, 0xFFFFFFFF
    body, fat, starts = bytearray(), [], {}
    for name, data in streams.items():
        assert len(data) >= 4096, name
        count = (len(data) + sector - 1) // sector
        starts[name] = len(fat)
        fat += [len(fat) + i + 1 for i in range(count - 1)] + [end_of_chain]
        body += data + b"\0" * (count * sector - len(data))
    directory_start = len(fat)
    entries = 1 + len(streams)
    directory_sectors = (entries * 128 + sector - 1) // sector
    fat += [directory_start + i + 1 for i in range(directory_sectors - 1)] + [end_of_chain]
    fat_count = 1
    while (len(fat) + fat_count) > fat_count * (sector // 4):
        fat_count += 1
    fat_start = len(fat)
    fat += [fat_sector] * fat_count
    fat += [free] * (fat_count * (sector // 4) - len(fat))

    names = sorted(streams, key=lambda n: (len(n), n.upper()))
    # a small balanced tree (all black is accepted by readers): middle entry is the root's child
    def entry(name, kind, left, right, child, start, size):
        raw = utf16(name) + b"\0\0"
        return (raw + b"\0" * (64 - len(raw)) + struct.pack("<HBB3I", len(raw), kind, 1, left, right, child)
                + b"\0" * 16 + struct.pack("<I", 0) + b"\0" * 16 + struct.pack("<II", start, size) + b"\0" * 4)
    ids = {name: index + 1 for index, name in enumerate(names)}

    def build(items):
        if not items:
            return no_stream, {}
        middle = len(items) // 2
        left, left_links = build(items[:middle])
        right, right_links = build(items[middle + 1:])
        links = {**left_links, **right_links, items[middle]: (left, right)}
        return ids[items[middle]], links
    root_child, links = build(names)
    directory = entry("Root Entry", 5, no_stream, no_stream, root_child, end_of_chain, 0)
    for name in names:
        left, right = links[name]
        directory += entry(name, 2, left, right, no_stream, starts[name], len(streams[name]))
    directory += b"\0" * (directory_sectors * sector - len(directory))
    body += directory
    fat_bytes = struct.pack(f"<{len(fat)}I", *fat)
    body += fat_bytes
    difat = [fat_start + i for i in range(fat_count)] + [free] * (109 - fat_count)
    header = (bytes.fromhex("D0CF11E0A1B11AE1") + b"\0" * 16 + struct.pack("<HHHHH", 0x3E, 3, 0xFFFE, 9, 6) + b"\0" * 6
              + struct.pack("<IIIIIIIII", 0, fat_count, directory_start, 0, 4096, end_of_chain, 0, end_of_chain, 0)
              + struct.pack("<109I", *difat))
    assert len(header) == 512
    return header + bytes(body)


def make_max():
    """maxfile.py / convert_max.py: OLE streams DllDirectory, ClassDirectory3, Scene.  Scene objects (chunk type = class
    index): Editable Mesh (0x08FE: 0x0914 verts, 0x0912 faces, 0x0916 tverts, 0x0918 tfaces), Bitmap x2 (0x1230 paths),
    Texmaps (refs: slot 3 diffuse, slot 11 self-illumination), Standard material, Node "Hull", Dummy + Node "hardpoint01".
    Max axes: Z up, bow +Y, starboard -X (convert_max.max_to_game)."""
    classes = [("Node", 0x1, 0x0, 0x1), ("Editable Mesh", 0xE44F10B3, 0x0, 0x10), ("Standard", 0x2, 0x0, 0xC00),
               ("Texmaps", 0x0, 0x0, 0x0), ("Bitmap", 0x240, 0x0, 0xC10), ("Dummy", 0x876234, 0x0, 0x10)]
    index = {name: i for i, (name, *_rest) in enumerate(classes)}
    filler = max_chunk(0x7FFF, b"\0" * 4096)                                  # a leaf: skipped by the class / dll readers
    class_directory = b"".join(max_chunk(0x2040, children=[max_chunk(0x2060, struct.pack("<iIII", -1, a, b, s)),
                                                           max_chunk(0x2042, utf16(name))])
                               for name, a, b, s in classes) + filler
    dll_directory = max_chunk(0x2038, children=[max_chunk(0x2039, utf16("synthetic")), max_chunk(0x2037, utf16("none.dlo"))]) \
        + filler
    vertices = max_vertices()
    faces, tverts, tfaces = [], [], []
    for quad in MAX_QUADS:
        for a, b, c in ((0, 1, 2), (0, 2, 3)):
            face = [quad[a], quad[b], quad[c]]
            faces.append(struct.pack("<5I", *face, 1, (0 << 16)))
            uv_ids = []
            for i in (a, b, c):
                uv_ids.append(len(tverts))
                tverts.append((QUAD_UV[i][0], 1.0 - QUAD_UV[i][1], 0.0))    # Max V origin = bottom
            tfaces.append(struct.pack("<3I", *uv_ids))
    mesh = max_chunk(0x08FE, children=[
        max_chunk(0x0914, struct.pack("<I", 8) + vertices.astype("<f4").tobytes()),
        max_chunk(0x0912, struct.pack("<I", len(faces)) + b"".join(faces)),
        max_chunk(0x0916, struct.pack("<I", len(tverts)) + np.array(tverts, "<f4").tobytes()),
        max_chunk(0x0918, b"".join(tfaces))])

    def obj(class_name, children):
        return max_chunk(index[class_name], children=children)

    def refs(values):
        return max_chunk(0x2034, struct.pack(f"<{len(values)}i", *values))
    objects = [obj("Editable Mesh", [mesh]),                                                   # 0
               obj("Bitmap", [max_chunk(0x1230, utf16("C:\\3dsmax\\maps\\MAXTEX.BMP"))]),       # 1
               obj("Bitmap", [max_chunk(0x1230, utf16("C:\\3dsmax\\maps\\maxtexi.bmp"))]),      # 2
               obj("Texmaps", [max_chunk(0x2035, struct.pack("<5i", 0, 3, 1, 11, 2))]),         # 3
               obj("Standard", [refs([3])]),                                                    # 4
               obj("Node", [max_chunk(0x0962, utf16("Hull")), max_chunk(0x0960, struct.pack("<i", -1)),
                            refs([-1, 0, -1, 4])]),                                             # 5
               obj("Dummy", [max_chunk(0x0100, b"\0" * 4)]),                                     # 6
               obj("Node", [max_chunk(0x0962, utf16("hardpoint01")), max_chunk(0x0960, struct.pack("<i", -1)),
                            max_chunk(0x096A, struct.pack("<3f", 0.0, -1.5, 0.6)), refs([-1, 6, -1, -1])])]  # 7
    scene = max_chunk(0x2008, children=objects) + filler
    with open(os.path.join(OUT, "sample_max.max"), "wb") as handle:
        handle.write(ole_file({"Scene": scene, "DllDirectory": dll_directory, "ClassDirectory3": class_directory}))
    texture((120, 120, 220)).save(os.path.join(OUT, "maxtex.bmp"))
    glow().save(os.path.join(OUT, "maxtexi.bmp"))


# ============================================================================================ 3D Studio .3ds
def chunk3ds(chunk_id, body):
    return struct.pack("<HI", chunk_id, 6 + len(body)) + body


def make_3ds():
    """read_3ds.py: 4D4D > 3D3D > AFFF material (A000 name, A020 > 0011 rgb, A200 > A300 "TEX3DS.TGA") + 4000 "Hull" >
    4100 > 4110 / 4120 (+4130 group) / 4140, and 4000 "hp01" with one vertex and no faces (a hard point).
    3ds Max axes: Z up, bow +Y, starboard -X."""
    vertices = max_vertices()
    # per-corner vertices so every corner can have its own UV (3ds stores one UV per vertex)
    points, uvs, faces = [], [], []
    for quad in MAX_QUADS:
        base = len(points)
        for corner, uv in zip(quad, QUAD_UV):
            points.append(vertices[corner])
            uvs.append((uv[0], 1.0 - uv[1]))
        faces += [(base, base + 1, base + 2), (base, base + 2, base + 3)]
    material = chunk3ds(0xAFFF, chunk3ds(0xA000, b"HullMat\0") + chunk3ds(0xA020, chunk3ds(0x0011, bytes([200, 200, 200])))
                        + chunk3ds(0xA200, chunk3ds(0xA300, b"TEX3DS.TGA\0")))
    group = chunk3ds(0x4130, b"HullMat\0" + struct.pack("<H", len(faces)) + struct.pack(f"<{len(faces)}H", *range(len(faces))))
    face_data = struct.pack("<H", len(faces)) + b"".join(struct.pack("<4H", *f, 7) for f in faces) + group
    trimesh = chunk3ds(0x4100, chunk3ds(0x4110, struct.pack("<H", len(points)) + np.array(points, "<f4").tobytes())
                       + chunk3ds(0x4140, struct.pack("<H", len(uvs)) + np.array(uvs, "<f4").tobytes())
                       + chunk3ds(0x4120, face_data))
    hull = chunk3ds(0x4000, b"Hull\0" + trimesh)
    hardpoint = chunk3ds(0x4000, b"hp01\0" + chunk3ds(0x4100, chunk3ds(0x4110, struct.pack("<H3f", 1, 0.0, -1.5, 0.6))))
    editor = chunk3ds(0x3D3D, material + hull + hardpoint)
    save("sample_3ds.3ds", chunk3ds(0x4D4D, chunk3ds(0x0002, struct.pack("<I", 3)) + editor))
    texture((200, 200, 70)).save(os.path.join(OUT, "tex3ds.tga"))


# ============================================================================================ trueSpace .cob
def make_cob():
    """read_cob.py: "Caligari V00.01BLH" header, PolH "Hull" (identity axes / position, 8 vertices, 4 uvs, 6 quads),
    Mat1 (parent = the PolH id) with a 't:' texture "cobtex.bmp", END.  trueSpace is Z up; read as Max axes."""
    vertices = max_vertices()

    def chunk(kind, chunk_id, parent, body):
        return kind + struct.pack("<HHIII", 0, 6, chunk_id, parent, len(body)) + body
    name = b"Hull"
    body = struct.pack("<HH", 0, len(name)) + name
    body += struct.pack("<12f", 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1)                    # local axes (skipped)
    body += struct.pack("<12f", 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0)                    # current position (local -> world)
    body += struct.pack("<I", 8) + vertices.astype("<f4").tobytes()
    body += struct.pack("<I", 4) + np.array([(u, 1.0 - v) for u, v in QUAD_UV], "<f4").tobytes()   # V origin bottom
    body += struct.pack("<I", 6)
    for quad in MAX_QUADS:
        body += struct.pack("<BHH", 0, 4, 0) + b"".join(struct.pack("<II", c, i) for i, c in enumerate(quad))
    texture_path = b"C:\\trueSpace\\textures\\cobtex.bmp"
    mat = struct.pack("<H", 0) + b"pf" + bytes([30]) + struct.pack("<3f", 0.8, 0.8, 0.8) + struct.pack("<5f", 0.1, 0.5, 0.2, 1.0, 0)
    mat += b"t:" + bytes([0]) + struct.pack("<H", len(texture_path)) + texture_path + struct.pack("<4f", 0, 0, 1, 1)
    data = b"Caligari V00.01BLH".ljust(32, b" ")
    data += chunk(b"PolH", 1, 0, body) + chunk(b"Mat1", 2, 1, mat) + chunk(b"END ", 3, 0, b"")
    save("sample_cob.cob", data)
    texture((70, 200, 140)).save(os.path.join(OUT, "cobtex.bmp"))


# ============================================================================================ LightWave .lwo
def make_lwo():
    """read_lwo.py: FORM LWO2 > TAGS, LAYR "Hull", PNTS, POLS FACE, PTAG SURF, SURF (COLR).  LightWave: Y up, +Z bow,
    left-handed (clockwise polygons).  No texture: read_lwo reads no UVs or image maps."""
    def chunk(tag, body):
        return tag + struct.pack(">I", len(body)) + body + (b"\0" if len(body) % 2 else b"")
    tags = chunk(b"TAGS", b"HullSurf\0\0")
    layer = chunk(b"LAYR", struct.pack(">HH3f", 0, 0, 0, 0, 0) + b"Hull\0\0")
    points = chunk(b"PNTS", CORNERS.astype(">f4").tobytes())
    polys = b"FACE" + b"".join(struct.pack(">H4H", 4, *reversed(quad)) for quad in QUADS)
    ptag = b"SURF" + b"".join(struct.pack(">HH", i, 0) for i in range(len(QUADS)))
    surf = chunk(b"SURF", b"HullSurf\0\0" + b"\0\0" + b"COLR" + struct.pack(">H3fH", 14, 0.3, 0.6, 0.9, 0))
    body = b"LWO2" + tags + layer + points + chunk(b"POLS", polys) + chunk(b"PTAG", ptag) + surf
    save("sample_lwo.lwo", b"FORM" + struct.pack(">I", len(body)) + body)


MAKERS = [make_mod, make_pof, make_sod, make_homeworld, make_sins2, make_x, make_blend, make_max, make_3ds, make_cob, make_lwo]


def main():
    os.makedirs(OUT, exist_ok=True)
    check_quads()
    for maker in MAKERS:
        maker()
        print("wrote", maker.__name__[5:])
    return 0


if __name__ == "__main__":
    sys.exit(main())
