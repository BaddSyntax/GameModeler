# GameModeler

Windows desktop editor (Electron + TypeScript + three.js) for game ship models: hardpoints, parts and turrets,
weapon effects, LODs, animations and texture remaps. Saves one self-contained `.glb` per model (see `FORMAT.md`).

## Run
- From source (Node.js 22+): `npm install`, then `node build.mjs` and `node_modules\electron\dist\electron.exe .`
- Package: `npx electron-builder --win portable` writes `release\GameModeler.exe`.
- Tests: `node_modules\electron\dist\electron.exe . --run-tests` (needs `tests\samples*`, made by `python -P tests\make_samples.py` and `python -P tests\make_generic_samples.py`).
  Some test groups need a game kit or specific game models that are not part of this repository; without them those groups fail.

## Requirements
- Game / legacy formats (.mod .pof .sod .peo/.geo .mesh .x .lwo .3ds .cob .blend .max) need Python 3 on PATH with
  `pip install --user numpy pillow olefile`, and the reference readers in `C:\GameModeler\models` (not included in
  this repository).
  glTF/GLB, OBJ, STL, FBX and DAE need nothing extra.
- The kit (game profile, effect presets, sounds) is found at `%GM_KIT%`, `C:\GameModeler\kit` or
  `C:\GameModeler\GameModelerKit\kit`. Without it the editor uses its built-in Default profile and presets.

## Batch mode
```
GameModeler.exe --batch <folder> [--profile SFC] [--out <folder>]
```
Converts every model in the folder to `.glb` with the profile and writes `<name>_sheet.png`
(front / top / side / 3-4 view, textured, hardpoint overlay). Exit code 0 when all converted.

## Runtime for three.js games
One ES module, `gamemodeler-runtime.js` (48 KB; in `resources\runtime\` of the packaged app or `dist\runtime\`).
It imports only `three`, so give the page an import map for `three` (see `runtime-example\index.html`).
```js
import { readGameModel, createWeaponPlayer } from './gamemodeler-runtime.js';
const ship = readGameModel(gltf);                    // gltf from three's GLTFLoader
ship.hardpoints.Weapon, ship.parts.Saucer, ship.turrets, ship.lods, ship.animations, ship.weapons, ship.effects
const guns = createWeaponPlayer({
  scene, model: ship,
  loadSound: ref => fetch('sounds/' + ref.slice(5)).then(r => r.arrayBuffer()), // sounds the .glb does not embed ("file:X.MP3")
  sheets, sheetUrl: name => 'sheets/' + sheets[name].file,                       // sprite sheets the .glb does not embed
});
guns.fire('Weapon_3', enemy);   guns.salvo('phaser', enemy);   guns.fireAll(enemy);
// each frame:
guns.update(dt, camera, renderer);
```
- Weapons, effects, built-in sounds (`builtin:*`) and any sounds/sprites you assigned in the editor come from the .glb.
  Kit sounds and sheets are referenced by name only (they are private), so the game supplies them as above.
- The editor's preview calls the same `buildFireRequest()` and `FxEngine`, so shots look and sound the same (test 8).
- Also exported: `aimTurret`, `FxEngine`, `BUILTIN_EFFECTS`, `BUILTIN_WEAPONS`, `mapKitSlot`.
- Effect scale: one effect unit = the model's world-space longest side / `refLength`; pass `scale` to override.

## C# / .NET reader
`csharp\GameModeler.Reader` — a small library (`netstandard2.1`, no dependencies; `netstandard2.0` with Microsoft's
System.Numerics.Vectors for .NET Framework). Works in .NET 5+, Unity 2021+, Godot C#, MonoGame.
```csharp
var ship = GmModel.Load("ship.glb");
foreach (var w in ship.HardpointsOf("Weapon")) {
    var (weapon, effect) = ship.WeaponFor(w);           // JSON definitions saved in the file
    Console.WriteLine($"{w.Id} at {w.WorldPosition} facing {w.Direction}, effect {effect["type"].AsString()}");
}
ship.Parts["Saucer"], ship.Turrets, ship.Lods, ship.Animations, ship.SoundBytes("mysound.mp3"), ship.Forward/Up/Right, ship.ScaleFactor
```
It reads the node tree and GameModeler data (positions in the file's axes/units); load geometry with your engine's glTF importer
and match nodes by `Name` or `Index`. Weapon effects are not played in C#: the definitions are there for your own renderer.

Cross-check: `electron . --run-tests` writes `tests\out\*.glb` + `*.expected.json` (what the TypeScript loader read); then
`dotnet run --project csharp\ReaderTests -- tests\out` checks the C# reader reads the same. On a PC with Smart App Control /
Application Control on, Windows blocks running the freshly built unsigned test program.

## Licences of built-in content
- Built-in weapon sounds are synthesised at runtime by GameModeler (`builtin:<name>`); there are no sound files.
- Built-in effect textures (glow, ring, smoke) are drawn procedurally at runtime.
- three.js (MIT), Electron (MIT).
- No game models, sprite sheets or sounds are included in this repository or the EXE. A game kit, if you have one,
  stays on your own machine.

## Licence
MIT, see `LICENSE`. Game and format names are used only to describe file compatibility.
