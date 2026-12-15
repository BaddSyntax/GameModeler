// GameModeler .glb reader for C#/.NET games (FORMAT.md version 1).
// Reads the glTF node tree and GameModeler's extras.gm data. Geometry/textures are left to your engine's glTF importer;
// match nodes by Name or Index.
//
//   var model = GmModel.Load("ship.glb");
//   foreach (var w in model.HardpointsOf("Weapon")) Console.WriteLine($"{w.Id} at {w.WorldPosition} facing {w.Direction}");
//   var phaser = model.WeaponFor(w);          // weapon definition (JSON) + its effect
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Numerics;
using System.Text;

namespace GameModeler
{
    public sealed class GmNode
    {
        public int Index { get; internal set; }
        public string Name { get; internal set; } = "";
        public GmNode? Parent { get; internal set; }
        public List<GmNode> Children { get; } = new List<GmNode>();
        public Vector3 Translation { get; internal set; }
        public Quaternion Rotation { get; internal set; } = Quaternion.Identity;
        public Vector3 Scale { get; internal set; } = Vector3.One;
        /// <summary>Local transform (System.Numerics row-vector convention: v * Local).</summary>
        public Matrix4x4 Local { get; internal set; } = Matrix4x4.Identity;
        /// <summary>Transform relative to the scene root (the file's axes and units).</summary>
        public Matrix4x4 World { get; internal set; } = Matrix4x4.Identity;
        /// <summary>The node's extras.gm object (Null when the node has none).</summary>
        public JsonValue Gm { get; internal set; } = JsonValue.Null;
        public string? Kind => Gm["kind"].AsString();
        public Vector3 WorldPosition => World.Translation;
        public Quaternion WorldRotation { get { Matrix4x4.Decompose(World, out _, out var q, out _); return q; } }
        public override string ToString() => $"{Name} ({Kind ?? "node"})";
    }

    public sealed class GmHardpoint
    {
        public string Id { get; internal set; } = "";
        public string Type { get; internal set; } = "";
        public string? LongName { get; internal set; }
        /// <summary>Never snap this point to the hull and never move it.</summary>
        public bool Floating { get; internal set; }
        public GmNode Node { get; internal set; } = null!;
        /// <summary>All type-specific fields (extras.gm), e.g. Data["weapon"], Data["emitter"], Data["color"].</summary>
        public JsonValue Data => Node.Gm;
        /// <summary>Strip/pair/feed/cell points (child nodes with kind "subpoint").</summary>
        public List<GmNode> Subpoints { get; } = new List<GmNode>();
        public Vector3 WorldPosition => Node.WorldPosition;
        /// <summary>The way the point faces: its local -Z in scene space.</summary>
        public Vector3 Direction => Vector3.Normalize(Vector3.TransformNormal(-Vector3.UnitZ, Node.World));
        /// <summary>Its local +Y in scene space.</summary>
        public Vector3 Up => Vector3.Normalize(Vector3.TransformNormal(Vector3.UnitY, Node.World));
        public override string ToString() => $"{Id} {Type} @ {WorldPosition}";
    }

    public sealed class GmTurret
    {
        public string Id { get; internal set; } = "";
        public GmNode Node { get; internal set; } = null!;
        public JsonValue Data => Node.Gm;
        public Vector3 RotAxis => V3(Data["rotAxis"], Vector3.UnitY);
        public Vector3 ElevAxis => V3(Data["elevAxis"], Vector3.UnitX);
        public float RotMin => Data["rotMin"].AsFloat(-180); public float RotMax => Data["rotMax"].AsFloat(180);
        public float ElevMin => Data["elevMin"].AsFloat(-90); public float ElevMax => Data["elevMax"].AsFloat(90);
        public float RotRate => Data["rotRate"].AsFloat(90); public float ElevRate => Data["elevRate"].AsFloat(60);
        static Vector3 V3(JsonValue a, Vector3 d) => a.Count == 3 ? new Vector3(a[0].AsFloat(), a[1].AsFloat(), a[2].AsFloat()) : d;
    }

    public sealed class GmLod { public int Level; public float Distance; public GmNode Node = null!; }
    public sealed class GmAnimation { public string Name = ""; public string Mode = "once"; /** index into glTF "animations", -1 if meta only */ public int GltfIndex = -1; }

    public sealed class GmModel
    {
        public const int SupportedVersion = 1;
        public int Version { get; private set; }
        public string Profile { get; private set; } = "";
        public string Forward { get; private set; } = "-Z";
        public string Up { get; private set; } = "+Y";
        public string Right { get; private set; } = "+X";
        public float ScaleFactor { get; private set; } = 1;
        public List<string> Warnings { get; } = new List<string>();

        /// <summary>The whole glTF JSON chunk.</summary>
        public JsonValue Gltf { get; private set; } = JsonValue.Null;
        /// <summary>The binary chunk (geometry, images, animation data).</summary>
        public byte[] Bin { get; private set; } = Array.Empty<byte>();
        public List<GmNode> Nodes { get; } = new List<GmNode>();
        public List<GmNode> Roots { get; } = new List<GmNode>();

        public List<GmHardpoint> Hardpoints { get; } = new List<GmHardpoint>();
        public Dictionary<string, GmNode> Parts { get; } = new Dictionary<string, GmNode>();
        public List<GmTurret> Turrets { get; } = new List<GmTurret>();
        public List<GmLod> Lods { get; } = new List<GmLod>();
        public List<GmAnimation> Animations { get; } = new List<GmAnimation>();
        /// <summary>scene extras.gm: weapons, effects, sounds, sprites (JSON objects keyed by id).</summary>
        public JsonValue Meta { get; private set; } = JsonValue.Null;
        public JsonValue Weapons => Meta["weapons"];
        public JsonValue Effects => Meta["effects"];
        public JsonValue Sounds => Meta["sounds"];
        public JsonValue Sprites => Meta["sprites"];

        public IEnumerable<GmHardpoint> HardpointsOf(string type) => Hardpoints.Where(h => h.Type == type);
        public GmHardpoint? ById(string id) => Hardpoints.FirstOrDefault(h => h.Id == id);
        public GmNode? NodeByName(string name) => Nodes.FirstOrDefault(n => n.Name == name);

        /// <summary>Weapon definition and its effect for a Weapon hardpoint (both Null when the file has none).</summary>
        public (JsonValue weapon, JsonValue effect) WeaponFor(GmHardpoint h)
        {
            var id = h.Data["weapon"].AsString() ?? "";
            var w = Weapons[id]; var effectId = w["effect"].AsString() ?? id;
            return (w, Effects[effectId]);
        }

        /// <summary>Bytes of a sound the file embeds (a data: URI in meta.sounds), else null.</summary>
        public byte[]? SoundBytes(string soundId) => DataUri(Sounds[soundId].AsString());
        public static byte[]? DataUri(string? uri)
        {
            if (uri == null || !uri.StartsWith("data:")) return null;
            int c = uri.IndexOf(','); if (c < 0) return null;
            var head = uri.Substring(5, c - 5); var body = uri.Substring(c + 1);
            return head.EndsWith(";base64") ? Convert.FromBase64String(body) : Encoding.UTF8.GetBytes(Uri.UnescapeDataString(body));
        }

        public static GmModel Load(string path) => Load(File.ReadAllBytes(path));

        public static GmModel Load(byte[] glb)
        {
            if (glb.Length < 20 || BitConverter.ToUInt32(glb, 0) != 0x46546C67) throw new InvalidDataException("not a .glb file");
            if (BitConverter.ToUInt32(glb, 4) != 2) throw new InvalidDataException("only glTF 2.0 .glb is supported");
            var m = new GmModel(); int off = 12; string? json = null;
            while (off + 8 <= glb.Length)
            {
                int len = (int)BitConverter.ToUInt32(glb, off); uint type = BitConverter.ToUInt32(glb, off + 4);
                if (type == 0x4E4F534A) json = Encoding.UTF8.GetString(glb, off + 8, len);
                else if (type == 0x004E4942) { m.Bin = new byte[len]; Buffer.BlockCopy(glb, off + 8, m.Bin, 0, len); }
                off += 8 + len;
            }
            if (json == null) throw new InvalidDataException("glb has no JSON chunk");
            m.Read(JsonValue.Parse(json));
            return m;
        }

        void Read(JsonValue g)
        {
            Gltf = g;
            var nodes = g["nodes"];
            for (int i = 0; i < nodes.Count; i++)
            {
                var n = nodes[i]; var node = new GmNode { Index = i, Name = n["name"].AsString() ?? "", Gm = n["extras"]["gm"] };
                if (n.Has("matrix"))
                {
                    var a = n["matrix"].AsFloats(); // glTF column-major == System.Numerics row-vector layout
                    node.Local = new Matrix4x4(a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8], a[9], a[10], a[11], a[12], a[13], a[14], a[15]);
                    Matrix4x4.Decompose(node.Local, out var s, out var q, out var t); node.Scale = s; node.Rotation = q; node.Translation = t;
                }
                else
                {
                    var t = n["translation"]; var r = n["rotation"]; var s = n["scale"];
                    if (t.Count == 3) node.Translation = new Vector3(t[0].AsFloat(), t[1].AsFloat(), t[2].AsFloat());
                    if (r.Count == 4) node.Rotation = new Quaternion(r[0].AsFloat(), r[1].AsFloat(), r[2].AsFloat(), r[3].AsFloat());
                    if (s.Count == 3) node.Scale = new Vector3(s[0].AsFloat(), s[1].AsFloat(), s[2].AsFloat());
                    node.Local = Matrix4x4.CreateScale(node.Scale) * Matrix4x4.CreateFromQuaternion(node.Rotation) * Matrix4x4.CreateTranslation(node.Translation);
                }
                Nodes.Add(node);
            }
            for (int i = 0; i < nodes.Count; i++)
                foreach (var c in nodes[i]["children"].Items) { var ch = Nodes[c.AsInt()]; ch.Parent = Nodes[i]; Nodes[i].Children.Add(ch); }

            var scene = g["scenes"][g["scene"].AsInt(0)];
            foreach (var r in scene["nodes"].Items) Roots.Add(Nodes[r.AsInt()]);
            void World(GmNode n, Matrix4x4 parent) { n.World = n.Local * parent; foreach (var c in n.Children) World(c, n.World); }
            foreach (var r in Roots) World(r, Matrix4x4.Identity);

            Meta = scene["extras"]["gm"];
            Version = Meta["v"].AsInt(0);
            if (Version > SupportedVersion) Warnings.Add($"file version {Version} is newer than this reader ({SupportedVersion})");
            Profile = Meta["profile"].AsString("") ?? "";
            var ax = Meta["axes"];
            Forward = ax["forward"].AsString("-Z")!; Up = ax["up"].AsString("+Y")!; Right = ax["right"].AsString("+X")!;
            ScaleFactor = Meta["scaleFactor"].AsFloat(1);

            // walk in scene order (same order as the three.js loader's traverse)
            void Walk(GmNode n)
            {
                var gm = n.Gm; var kind = gm["kind"].AsString();
                if (kind == "hardpoint")
                {
                    var h = new GmHardpoint { Node = n, Id = gm["id"].AsString() ?? n.Name, Type = gm["type"].AsString() ?? "", LongName = gm["name"].AsString(), Floating = gm["floating"].AsBool() };
                    h.Subpoints.AddRange(n.Children.Where(c => c.Kind == "subpoint"));
                    Hardpoints.Add(h);
                }
                else if (kind == "part") Parts[gm["name"].AsString() ?? n.Name] = n;
                else if (kind == "turret") { Turrets.Add(new GmTurret { Node = n, Id = gm["id"].AsString() ?? n.Name }); Parts[gm["name"].AsString() ?? n.Name] = n; }
                else if (kind == "lod") Lods.Add(new GmLod { Node = n, Level = gm["level"].AsInt(), Distance = gm["distance"].AsFloat() });
                foreach (var c in n.Children) Walk(c);
            }
            foreach (var r in Roots) Walk(r);
            Lods.Sort((a, b) => a.Level.CompareTo(b.Level));

            var anims = g["animations"]; var metaAnims = Meta["animations"];
            string ModeOf(string name) { foreach (var a in metaAnims.Items) if (a["name"].AsString() == name) return a["mode"].AsString("once")!; return "once"; }
            for (int i = 0; i < anims.Count; i++) { var name = anims[i]["name"].AsString($"animation_{i}")!; Animations.Add(new GmAnimation { Name = name, Mode = ModeOf(name), GltfIndex = i }); }
            foreach (var a in metaAnims.Items) { var name = a["name"].AsString("")!; if (!Animations.Any(x => x.Name == name)) Animations.Add(new GmAnimation { Name = name, Mode = a["mode"].AsString("once")! }); }
        }
    }
}
