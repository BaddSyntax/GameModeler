// Built-in weapon/effect library (works with no profile) and the kit preset mapping.
import type { EffectDef, WeaponSounds, SheetDef } from './effects';

export interface WeaponDef { id: string; label: string; effect: string; sounds: WeaponSounds; pitchVariation?: number; emitter?: string }

const fx = (id: string, type: EffectDef['type'], o: Partial<EffectDef> = {}): EffectDef => ({ id, type, color: '#ffffff', size: 0.1, duration: 0.6, delay: 0, ...o });
export const BUILTIN_EFFECTS: Record<string, EffectDef> = Object.fromEntries([
  // Units: 1 = the model's longest side (sizes = beam radius / sprite diameter; speeds = model lengths per second).
  fx('laser', 'beam', { color: '#ff3020', core: '#ffffff', size: 0.012, duration: 0.5, impact: { type: 'flash', color: '#ffb080', size: 0.1, duration: 0.3 } }),
  fx('heavyBeam', 'beam', { color: '#30a0ff', core: '#e0f4ff', size: 0.03, duration: 2.5, beam: { noise: 0.1 }, charge: { time: 0.6, color: '#80c0ff', size: 1 }, impact: { type: 'shield', color: '#60b0ff', size: 0.2, duration: 0.6 } }),
  fx('rakingBeam', 'beam', { color: '#ffa020', core: '#fff8e0', size: 0.016, duration: 1.5, beam: { noise: 0.05, rake: { path: 'line', length: 0.35 } }, impact: { type: 'scorch', color: '#ffc060', size: 0.09, duration: 0.4 } }),
  fx('arcBeam', 'beam', { color: '#a040ff', core: '#ffffff', size: 0.014, duration: 1.2, beam: { rake: { path: 'arc', length: 0.3 } }, impact: { type: 'flash', color: '#d090ff', size: 0.09, duration: 0.3 } }),
  fx('pulseCannon', 'pulse', { color: '#40ff60', size: 0.03, duration: 0.35, pulse: { count: 4, interval: 0.09, spread: 1.5 }, projectile: { speed: 6, trail: 0.15 }, impact: { type: 'flash', color: '#a0ffa0', size: 0.08, duration: 0.25 } }),
  fx('massDriver', 'pulse', { color: '#ffe080', size: 0.012, pulse: { count: 10, interval: 0.05, spread: 3 }, projectile: { speed: 9 }, recoil: { part: '', distance: 0.02, recoilTime: 0.04, returnTime: 0.25 }, impact: { type: 'flash', color: '#ffffff', size: 0.05, duration: 0.15 } }),
  fx('plasmaBolt', 'projectile', { color: '#30ff90', size: 0.09, projectile: { speed: 2.2, trail: 0.3 }, impact: { type: 'ring', color: '#60ffa0', size: 0.18, duration: 0.6 } }),
  fx('torpedo', 'projectile', { color: '#ff4020', size: 0.07, charge: { time: 0.4, color: '#ff8060', size: 1 }, projectile: { speed: 2.6, trail: 0.4, spin: 4 }, impact: { type: 'ring', color: '#ffa060', size: 0.3, duration: 0.8 } }),
  fx('missile', 'missile', { color: '#ffd080', size: 0.01, missile: { speed: 1.1, homing: 1, trail: 'smoke' }, impact: { type: 'ring', color: '#ff9040', size: 0.12, duration: 0.6 } }),
  fx('glowTorpedo', 'missile', { color: '#60c0ff', size: 0.018, missile: { speed: 1.5, homing: 0.6, trail: 'glow' }, impact: { type: 'flash', color: '#a0e0ff', size: 0.2, duration: 0.5 } }),
  fx('ionStorm', 'ion', { color: '#80e0ff', size: 0.012, duration: 1.5, ion: { arcs: 8 }, impact: { type: 'none' } }),
  fx('focusLance', 'beam', { color: '#40ff40', core: '#f0fff0', size: 0.04, duration: 1.2, charge: { time: 1.2, color: '#40ff40', size: 1.5 }, impact: { type: 'ring', color: '#80ff80', size: 0.25, duration: 0.7 } }),
].map(e => [e.id, e]));

const w = (id: string, label: string, effect: string, s: WeaponSounds): WeaponDef => ({ id, label, effect, sounds: s, pitchVariation: 0.06 });
export const BUILTIN_WEAPONS: Record<string, WeaponDef> = Object.fromEntries([
  w('laser', 'Laser', 'laser', { fire: 'builtin:laser', impact: 'builtin:impact' }),
  w('heavyBeam', 'Heavy beam', 'heavyBeam', { charge: 'builtin:charge', fire: 'builtin:laser', loop: 'builtin:beamloop', end: 'builtin:pulse', impact: 'builtin:shield' }),
  w('rakingBeam', 'Raking beam', 'rakingBeam', { fire: 'builtin:laser', loop: 'builtin:beamloop', impact: 'builtin:impact' }),
  w('arcBeam', 'Arc beam', 'arcBeam', { fire: 'builtin:laser', loop: 'builtin:beamloop' }),
  w('pulseCannon', 'Pulse cannon', 'pulseCannon', { fire: 'builtin:pulse', impact: 'builtin:impact' }),
  w('massDriver', 'Mass driver', 'massDriver', { fire: 'builtin:cannon', impact: 'builtin:impact' }),
  w('plasmaBolt', 'Plasma bolt', 'plasmaBolt', { fire: 'builtin:torpedo', impact: 'builtin:explosion' }),
  w('torpedo', 'Torpedo', 'torpedo', { charge: 'builtin:charge', fire: 'builtin:torpedo', impact: 'builtin:explosion' }),
  w('missile', 'Missile', 'missile', { fire: 'builtin:missile', impact: 'builtin:explosion' }),
  w('glowTorpedo', 'Seeker torpedo', 'glowTorpedo', { fire: 'builtin:torpedo', impact: 'builtin:explosion' }),
  w('ionStorm', 'Ion storm', 'ionStorm', { fire: 'builtin:ion', impact: 'builtin:ion' }),
  w('focusLance', 'Focus lance', 'focusLance', { charge: 'builtin:charge', fire: 'builtin:laser', loop: 'builtin:beamloop', impact: 'builtin:explosion' }),
].map(x => [x.id, x]));

// ---------------- kit (SFC) presets ----------------
/** Kit preset fields that have no equivalent in the GameModeler effect model. */
export const KIT_UNMAPPED = [
  'slot.source and slot.label (documentation only; label is kept as the weapon label)',
  'main.fps for plain "beam" / "projectile" styles (no sprite to animate)',
  'main.color for sheet styles is used as a tint multiplier (the game draws most sheets untinted, so kit colours are usually #ffffff)',
  'impact.style "ring" uses the kit "ring" sheet when present, else a procedural ring',
  'kit sizes are game world units (a frigate ~1 unit, a hex ~2.6); GameModeler treats 1 unit = the model\'s longest side (profile fxReferenceLength, default 1) times the FX slider',
];

export function mapKitLayer(l: any): { type: string; sprite: any } {
  const sprite = l?.sheet ? { sheet: l.sheet, first: l.first ?? 0, last: l.last ?? null, fps: l.fps ?? 20 } : null;
  return { type: l?.style ?? 'none', sprite };
}
export function mapKitSlot(slot: any, refLength = 1): EffectDef {
  const m = slot.main ?? {}, i = slot.impact ?? {};
  const main = mapKitLayer(m), imp = mapKitLayer(i);
  const e: EffectDef = { id: slot.id, type: 'none', refLength, color: m.color ?? '#ffffff', size: m.size ?? 0.1, duration: m.time ?? 0.6, delay: m.delay ?? 0 };
  switch (main.type) {
    case 'beam': e.type = 'beam'; e.core = '#ffffff'; break;
    case 'texturedBeam': e.type = 'beam'; e.sprite = main.sprite; break;
    case 'bolt': e.type = 'projectile'; e.sprite = { ...main.sprite, oriented: true, fps: m.fps ?? 16 }; e.projectile = { travelTime: m.time }; break;
    case 'sheetProjectile': e.type = 'projectile'; e.sprite = main.sprite; e.projectile = { travelTime: m.time }; break;
    case 'projectile': e.type = 'projectile'; e.projectile = { travelTime: m.time }; break;
    case 'animation': e.type = 'animation'; e.sprite = main.sprite; break;
    default: e.type = 'none';
  }
  const itype = imp.type === 'none' ? 'none' : imp.type;
  e.impact = { type: itype as any, color: i.color ?? '#ffffff', size: i.size ?? 1, duration: i.time ?? 0.5, delay: i.delay ?? 0, sprite: imp.sprite ?? (itype === 'ring' ? { sheet: 'ring', first: 0, last: null, fps: 20 } : null) };
  return e;
}

export interface Library { effects: Record<string, EffectDef>; weapons: Record<string, WeaponDef>; sheets: Record<string, SheetDef & { file: string }>; sheetDir: string; soundDir: string }

export function builtinLibrary(): Library { return { effects: { ...BUILTIN_EFFECTS }, weapons: { ...BUILTIN_WEAPONS }, sheets: {}, sheetDir: '', soundDir: '' }; }

/** Merge a profile's weapons + its effects file into the library. */
export async function loadProfileLibrary(profile: any, readText: (p: string) => Promise<string | null>): Promise<Library> {
  const lib = builtinLibrary();
  if (!profile?.baseDir) return lib;
  const base = profile.baseDir.replace(/[\\/]$/, '');
  if (profile.effectsFile) {
    const txt = await readText(base + '\\' + profile.effectsFile.replace(/\//g, '\\'));
    if (txt) {
      const j = JSON.parse(txt);
      for (const s of j.slots ?? []) lib.effects[s.id] = mapKitSlot(s, profile.fxReferenceLength ?? 1);
      lib.sheets = j.sheets ?? {};
      lib.sheetDir = base + '\\' + profile.effectsFile.replace(/\//g, '\\').replace(/[^\\]+$/, '') + 'sheets';
    }
  }
  lib.soundDir = base + '\\' + (profile.soundsFolder ?? 'sounds/').replace(/\//g, '\\');
  for (const pw of profile.weapons ?? []) {
    lib.weapons[pw.id] = { id: pw.id, label: pw.label ?? pw.id, effect: pw.effectPreset ?? pw.id, sounds: { fire: pw.sound ? 'file:' + pw.sound : undefined, impact: undefined }, pitchVariation: 0.04 };
  }
  // impacts in the kit use the game's hit sounds
  return lib;
}
