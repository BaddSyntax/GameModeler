// Minimal JSON reader (no dependencies) for glTF JSON chunks and GameModeler extras.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace GameModeler
{
    public enum JsonKind { Null, Bool, Number, String, Array, Object }

    /// <summary>A parsed JSON value. Missing keys and out-of-range indexes return <see cref="Null"/>, never throw.</summary>
    public sealed class JsonValue
    {
        public static readonly JsonValue Null = new JsonValue(JsonKind.Null);
        public JsonKind Kind { get; }
        readonly bool _bool; readonly double _num; readonly string? _str;
        readonly List<JsonValue>? _arr; readonly Dictionary<string, JsonValue>? _obj; readonly List<string>? _keys;

        JsonValue(JsonKind k) { Kind = k; }
        JsonValue(bool b) { Kind = JsonKind.Bool; _bool = b; }
        JsonValue(double d) { Kind = JsonKind.Number; _num = d; }
        JsonValue(string s) { Kind = JsonKind.String; _str = s; }
        JsonValue(List<JsonValue> a) { Kind = JsonKind.Array; _arr = a; }
        JsonValue(Dictionary<string, JsonValue> o, List<string> keys) { Kind = JsonKind.Object; _obj = o; _keys = keys; }

        public bool IsNull => Kind == JsonKind.Null;
        public JsonValue this[string key] => _obj != null && _obj.TryGetValue(key, out var v) ? v : Null;
        public JsonValue this[int i] => _arr != null && i >= 0 && i < _arr.Count ? _arr[i] : Null;
        public int Count => _arr?.Count ?? _obj?.Count ?? 0;
        public IEnumerable<JsonValue> Items => (IEnumerable<JsonValue>?)_arr ?? Array.Empty<JsonValue>();
        /// <summary>Object keys in file order.</summary>
        public IEnumerable<string> Keys => (IEnumerable<string>?)_keys ?? Array.Empty<string>();
        public bool Has(string key) => _obj != null && _obj.ContainsKey(key);

        public double AsDouble(double def = 0) => Kind == JsonKind.Number ? _num : def;
        public float AsFloat(float def = 0) => Kind == JsonKind.Number ? (float)_num : def;
        public int AsInt(int def = 0) => Kind == JsonKind.Number ? (int)_num : def;
        public bool AsBool(bool def = false) => Kind == JsonKind.Bool ? _bool : def;
        public string? AsString(string? def = null) => Kind == JsonKind.String ? _str : def;
        public float[] AsFloats() { var r = new float[Count]; for (int i = 0; i < r.Length; i++) r[i] = this[i].AsFloat(); return r; }
        public override string ToString() => Write(this);

        // ---------------- parser ----------------
        public static JsonValue Parse(string s) { int i = 0; var v = ParseValue(s, ref i); Ws(s, ref i); if (i != s.Length) throw new FormatException("JSON: trailing data at " + i); return v; }

        static void Ws(string s, ref int i) { while (i < s.Length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++; }
        static JsonValue ParseValue(string s, ref int i)
        {
            Ws(s, ref i);
            if (i >= s.Length) throw new FormatException("JSON: unexpected end");
            char c = s[i];
            if (c == '{')
            {
                i++; var d = new Dictionary<string, JsonValue>(); var keys = new List<string>(); Ws(s, ref i);
                if (s[i] == '}') { i++; return new JsonValue(d, keys); }
                while (true)
                {
                    Ws(s, ref i); var k = ParseString(s, ref i); Ws(s, ref i);
                    if (s[i++] != ':') throw new FormatException("JSON: ':' expected at " + i);
                    var v = ParseValue(s, ref i); if (!d.ContainsKey(k)) keys.Add(k); d[k] = v; Ws(s, ref i);
                    if (s[i] == ',') { i++; continue; }
                    if (s[i] == '}') { i++; return new JsonValue(d, keys); }
                    throw new FormatException("JSON: ',' or '}' expected at " + i);
                }
            }
            if (c == '[')
            {
                i++; var a = new List<JsonValue>(); Ws(s, ref i);
                if (s[i] == ']') { i++; return new JsonValue(a); }
                while (true)
                {
                    a.Add(ParseValue(s, ref i)); Ws(s, ref i);
                    if (s[i] == ',') { i++; continue; }
                    if (s[i] == ']') { i++; return new JsonValue(a); }
                    throw new FormatException("JSON: ',' or ']' expected at " + i);
                }
            }
            if (c == '"') return new JsonValue(ParseString(s, ref i));
            if (s.Length - i >= 4 && string.CompareOrdinal(s, i, "true", 0, 4) == 0) { i += 4; return new JsonValue(true); }
            if (s.Length - i >= 5 && string.CompareOrdinal(s, i, "false", 0, 5) == 0) { i += 5; return new JsonValue(false); }
            if (s.Length - i >= 4 && string.CompareOrdinal(s, i, "null", 0, 4) == 0) { i += 4; return Null; }
            int st = i; while (i < s.Length && "+-0123456789.eE".IndexOf(s[i]) >= 0) i++;
            if (st == i) throw new FormatException("JSON: unexpected '" + c + "' at " + i);
            return new JsonValue(double.Parse(s.Substring(st, i - st), NumberStyles.Float, CultureInfo.InvariantCulture));
        }
        static string ParseString(string s, ref int i)
        {
            if (s[i] != '"') throw new FormatException("JSON: string expected at " + i);
            i++; var sb = new StringBuilder();
            while (true)
            {
                char c = s[i++];
                if (c == '"') return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                char e = s[i++];
                switch (e)
                {
                    case 'n': sb.Append('\n'); break; case 't': sb.Append('\t'); break; case 'r': sb.Append('\r'); break;
                    case 'b': sb.Append('\b'); break; case 'f': sb.Append('\f'); break;
                    case 'u': sb.Append((char)Convert.ToInt32(s.Substring(i, 4), 16)); i += 4; break;
                    default: sb.Append(e); break;
                }
            }
        }

        public static string Write(JsonValue v)
        {
            switch (v.Kind)
            {
                case JsonKind.Null: return "null";
                case JsonKind.Bool: return v._bool ? "true" : "false";
                case JsonKind.Number: return v._num.ToString("R", CultureInfo.InvariantCulture);
                case JsonKind.String: return Quote(v._str!);
                case JsonKind.Array: return "[" + string.Join(",", v._arr!.ConvertAll(Write)) + "]";
                default: return "{" + string.Join(",", v._keys!.ConvertAll(k => Quote(k) + ":" + Write(v._obj![k]))) + "}";
            }
        }
        static string Quote(string s) => "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", "\\n").Replace("\r", "\\r").Replace("\t", "\\t") + "\"";
    }
}
