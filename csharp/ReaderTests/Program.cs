// Cross-check: the C# reader must read every file in tests/out exactly as the TypeScript runtime loader did
// (<name>.expected.json is written by the editor's test suite: `electron . --run-tests`).
// Run: dotnet run --project csharp/ReaderTests -- <path to tests/out>
using System.Numerics;
using GameModeler;

var dir = args.Length > 0 ? args[0] : Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "..", "tests", "out");
var files = Directory.GetFiles(dir, "*.expected.json");
if (files.Length == 0) { Console.WriteLine($"no *.expected.json in {dir} (run the editor tests first)"); return 2; }
int failed = 0;
foreach (var exp in files.OrderBy(f => f))
{
    var name = Path.GetFileName(exp).Replace(".expected.json", "");
    var errors = new List<string>();
    void Check(bool ok, string msg) { if (!ok) errors.Add(msg); }
    try
    {
        var e = JsonValue.Parse(File.ReadAllText(exp));
        var m = GmModel.Load(Path.Combine(dir, name + ".glb"));
        Check(m.Profile == e["profile"].AsString(), $"profile {m.Profile} != {e["profile"]}");
        var eh = e["hardpoints"];
        Check(m.Hardpoints.Count == eh.Count, $"hardpoints {m.Hardpoints.Count} != {eh.Count}");
        for (int i = 0; i < Math.Min(m.Hardpoints.Count, eh.Count); i++)
        {
            var h = m.Hardpoints[i]; var x = eh[i];
            var p = new Vector3(x["pos"][0].AsFloat(), x["pos"][1].AsFloat(), x["pos"][2].AsFloat());
            Check(h.Id == x["id"].AsString() && h.Type == x["type"].AsString(), $"#{i}: {h.Id}/{h.Type} != {x["id"]}/{x["type"]}");
            Check(h.Floating == x["floating"].AsBool(), $"{h.Id}: floating {h.Floating}");
            Check(h.Subpoints.Count == x["subpoints"].AsInt(), $"{h.Id}: subpoints {h.Subpoints.Count} != {x["subpoints"]}");
            Check(Vector3.Distance(h.WorldPosition, p) < 1e-3f, $"{h.Id}: position {h.WorldPosition} != {p}");
        }
        string Keys(IEnumerable<string> k) => string.Join(",", k.OrderBy(s => s, StringComparer.Ordinal));
        string Arr(JsonValue a) => string.Join(",", a.Items.Select(v => v.AsString()).OrderBy(s => s, StringComparer.Ordinal));
        Check(Keys(m.Parts.Keys) == Arr(e["parts"]), $"parts [{Keys(m.Parts.Keys)}] != [{Arr(e["parts"])}]");
        Check(string.Join(",", m.Turrets.Select(t => t.Id)) == string.Join(",", e["turrets"].Items.Select(v => v.AsString())), "turrets differ");
        Check(m.Lods.Count == e["lods"].Count && m.Lods.Select((l, i) => l.Level == e["lods"][i]["level"].AsInt() && Math.Abs(l.Distance - e["lods"][i]["distance"].AsFloat()) < 1e-4).All(b => b), "lods differ");
        Check(string.Join(";", m.Animations.Select(a => a.Name + "/" + a.Mode)) == string.Join(";", e["animations"].Items.Select(a => a["name"].AsString() + "/" + a["mode"].AsString())), "animations differ");
        Check(Keys(m.Weapons.Keys) == Arr(e["weapons"]), "weapons differ");
        Check(Keys(m.Effects.Keys) == Arr(e["effects"]), "effects differ");
        Check(Keys(m.Sounds.Keys) == Arr(e["sounds"]), "sounds differ");
        foreach (var s in m.Sounds.Keys) Check(m.SoundBytes(s) != null, $"sound {s} not decodable");
        foreach (var w in m.HardpointsOf("Weapon")) { var (wd, ef) = m.WeaponFor(w); if (!wd.IsNull) Check(!ef.IsNull, $"{w.Id}: weapon {w.Data["weapon"]} has no effect"); }
        Check(m.Warnings.Count == 0, "warnings: " + string.Join("; ", m.Warnings));
        Console.WriteLine(errors.Count == 0
            ? $"PASS {name}: {m.Hardpoints.Count} hardpoints, {m.Parts.Count} parts, {m.Turrets.Count} turrets, {m.Lods.Count} LODs, {m.Animations.Count} animations, {m.Weapons.Count} weapons, axes {m.Forward}/{m.Up}/{m.Right} x{m.ScaleFactor}"
            : $"FAIL {name}\n   " + string.Join("\n   ", errors.Take(10)));
    }
    catch (Exception ex) { errors.Add(ex.Message); Console.WriteLine($"FAIL {name}: {ex}"); }
    if (errors.Count > 0) failed++;
}
Console.WriteLine($"{files.Length - failed}/{files.Length} files read identically");
return failed == 0 ? 0 : 1;
