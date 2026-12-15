# GameModeler .glb format, version 1

A GameModeler file is a normal binary glTF 2.0 file. Any glTF viewer can open it. Games read the
extra data from `extras.gm` on nodes, materials and the scene. Everything is embedded; there are no
external files.

Version: every `extras.gm` object has `"v": 1`. A reader must ignore unknown fields and must refuse
(or warn about) a `v` higher than it knows.

## 1. Axes and units
- Written in the axis convention of the active profile (Default: glTF's own, +Y up, forward -Z,
  right +X). The scene's `extras.gm.axes` records `{forward, up, right}` so a reader can check.
- Units are the source model's units, multiplied by `profile.scale.factor` (default 1).

## 2. Node tree
```
<scene root>                       extras.gm = SceneMeta (section 6)
  <Model>                          extras.gm = {v, kind:"model"}
    <Part node>                    extras.gm = {v, kind:"part", name}
      <mesh nodes>                 geometry local to the part, part placed at its centre
      <Turret node>                extras.gm = {v, kind:"turret", ...}   (a turret is also a part)
      <hardpoint nodes parented to the part>
    <hardpoint nodes>              extras.gm = Hardpoint (section 3)
    LOD1, LOD2 ...                 extras.gm = {v, kind:"lod", level, distance}
```
- Node names come from the profile's `exportNames` map. The editor's own ID is always kept in
  `extras.gm.id`, so names can change per game and nothing is lost on reload.
- A hardpoint's position/orientation is its node transform (translation + rotation quaternion),
  relative to its parent. Its local -Z axis is its "direction" (where it fires/points) and +Y is
  its "up".

## 3. Hardpoints
Common fields: `{v:1, kind:"hardpoint", type, id, name?, floating?:bool, group?:string}`.
`id` is `<Type>_<n>`, for example `Weapon_3`. Sub-points use `<id>_<Sub><n>`, for example
`Weapon_3_Feed1`, `Weapon_3_Strip4`, `Weapon_3_Cell17`.

| type | extra fields |
|---|---|
| Weapon | `weapon` (weapon definition id), `emitter` (see below) |
| Thrust | `shape: "circle"|"rect"`, `radius`, `width`, `height` |
| Bay | `width`, `height` |
| Navigation | `color` ("#rrggbb"), `size`, `offset` (s), `pattern` (number[] on/off seconds, starts "on") |
| Light | `color`, `intensity`, `range`, `cone` (degrees, 0 = omni). Also written as KHR_lights_punctual on the same node. |
| Damage | `facing?` ("a".."f" or none) |
| Docking | (direction = -Z, up = +Y of the node) |
| View | `fov` (degrees), `role` ("bridge","cockpit","periscope","hatch", free text) |
| Name | `size`, `font`, `color`, `arcRadius` (0 = straight) |

`floating: true` means: never snap this point to the hull; a loader must not move it.

### Emitter (`Weapon.emitter`)
```
{ "shape": "point" }
{ "shape": "strip", "points": ["Weapon_3_Strip1", ...] }              ordered child nodes
{ "shape": "pair",  "points": ["Weapon_3_A", "Weapon_3_B"] }
{ "shape": "focus", "feeds": ["Weapon_3_Feed1", ...], "charge": 1.2 }  the Weapon node is the focus
{ "shape": "array", "points": [...], "pattern": "all|ripple|random|stagger", "interval": 0.05 }
{ "shape": "cells", "points": [...], "pattern": "all|ripple|random|stagger", "interval": 0.1 }
```
Sub-points are child nodes of the Weapon node with `extras.gm = {v, kind:"subpoint", id}`.

## 4. Parts, turrets, LODs
- Part: `{v, kind:"part", name}`. The game may hide, swap, detach or animate a part.
- Turret: `{v, kind:"turret", id:"Turret_1", name, rotAxis:[x,y,z], elevPivot:[x,y,z], elevAxis:[x,y,z],
  rotMin, rotMax, elevMin, elevMax (degrees), rotRate, elevRate (deg/s)}`.
  The node origin is the rotation pivot. Barrel parts and Weapon points that move with it are its children.
- LOD: `{v, kind:"lod", level:1.., distance}`. Also mirrored in the scene meta `lods`.

## 5. Materials and textures
- Base colour: embedded PNG. Glow/illumination maps: `emissiveTexture` with `emissiveFactor` 1,1,1.
- Team colour mask: `material.extras.gm = {v, teamMask: "<image index>"}`. The mask is a greyscale
  PNG embedded as a glTF image (white = tint with team colour).

## 6. Scene meta (`scene.extras.gm`)
```
{
  "v": 1,
  "generator": "GameModeler 0.1",
  "profile": "Default",
  "axes": {"forward":"-Z","up":"+Y","right":"+X"},
  "scaleFactor": 1,      the profile's scale.factor the file was written with
                         (the Model node carries the axis turn + scale; a reader that wants glTF axes inverts it)
  "weapons":  { "<weaponId>": WeaponDef },
  "effects":  { "<effectId>": EffectDef },
  "sounds":   { "<soundId>": "data:audio/...;base64,..." },   only sounds the user assigned
  "sprites":  { "<sheetId>": {"image":"data:image/png;base64,...","columns":4,"rows":8} },
  "animations": [ {"name":"Bay Open","mode":"once|loop|reversible"} ],
  "lods": [ {"level":1,"node":"LOD1","distance":200} ]
}
```
Weapon definitions and effects that come from the built-in library are copied into the file, so a
game never needs the editor's library.

### WeaponDef
```
{ "id":"phaser", "label":"Phaser", "effect":"<effectId>",
  "sounds": {"charge":"","fire":"<soundId or builtin:name>","loop":"","end":"","impact":""},
  "pitchVariation": 0.05 }
```

### EffectDef
```
{ "id":"phaser", "type":"beam|pulse|projectile|missile|ion|animation|none",
  "refLength": 6,   // this many size/speed units = the model's longest side (default 1).
                    // size, impact.size, beam.rake.length, projectile.speed, missile.speed scale with it.
                    // SFC kit presets use 6; GameModeler's built-in presets use 1.
  // animation = a sprite that plays at the target (kit style "animation")
  // sprite.oriented = true: crossed planes laid along the shot (kit style "bolt")
  // projectile.travelTime (s) overrides projectile.speed (kit presets use travel times)
  // gather: {"time":0.35,"color":"#..."} glow that runs along a strip before it fires
  "color":"#ff2a18", "core":"#ffffff", "size":0.11, "duration":0.7, "delay":0,
  "sprite": {"sheet":"","first":0,"last":null,"fps":20} | null,
  "beam":   {"noise":0, "rake":{"path":"none|line|arc","length":0}},
  "pulse":  {"count":3,"interval":0.1,"spread":2},
  "projectile": {"speed":20,"trail":0.5,"spin":0},
  "missile":{"speed":8,"homing":1,"trail":"smoke|glow","launchDir":"forward|up"},
  "ion":    {"arcs":6},
  "charge": {"time":0,"color":"#ffffff","size":1} ,
  "recoil": {"part":"","distance":0,"recoilTime":0.05,"returnTime":0.3},
  "impact": {"type":"none|flash|ring|animation|orientedAnimation|shield|scorch",
             "color":"#ffffff","size":1,"duration":0.5,"delay":0,"sprite":{...}|null} }
```
Kit preset mapping (SFC): `main.style` beam -> type beam; texturedBeam -> beam with sprite;
bolt / projectile / sheetProjectile -> projectile (sprite for sheet styles); animation -> projectile
with sprite that plays in place; none -> none. Impact styles map one to one.

## 7. Game profile JSON
```
{
  "profile": "Default",                 name shown in the editor
  "version": 1,
  "axes": {"forward":"-Z","up":"+Y","right":"+X"},
  "scale": {"factor": 1},
  "fxReferenceLength": 6,               refLength given to this profile's effect presets (SFC default 6)
  "exportNames": { "Weapon": "Weapon_#", "Damage": "Damage_#", "Part": "Part_<Name>", ... },
  "damageFacings": false,               true: Damage names use <a-f> (SFC dmg_<f><n>)
  "partNames": ["Hull", ...],
  "animationNames": ["Bay Open", ...],
  "hullSnapping": "text",
  "weapons": [ {"id","label","effectPreset","sound"} ],
  "effectsFile": "effects/effects_presets.json",   optional, relative to the profile
  "soundsFolder": "sounds/"                         optional
}
```
`exportNames` values use `#` for the number and `<f>` for the shield-facing letter, for example
SFC: `{"Weapon":"hp_#","Damage":"dmg_<f>#","DamageInternal":"dmgx_#","Part":"<Name>"}`.
On import, the reverse map recognises these names in models that have no `extras.gm`.
