// Game profiles: axis convention, scale, export names, part/animation names, weapon list.
import * as THREE from 'three';
export interface ProfileWeapon { id: string; label?: string; effectPreset?: string; sound?: string }
export interface Profile {
  profile: string;
  version: number;
  axes: { forward: string; up: string; right: string };
  scale: { factor: number };
  exportNames: Record<string, string>;
  damageFacings: boolean;
  partNames: string[];
  animationNames: string[];
  weapons: ProfileWeapon[];
  /** effect sizes/speeds are in units where this many units = the model's longest side (default 1) */
  fxReferenceLength?: number;
  effectsFile?: string;
  soundsFolder?: string;
  /** folder the profile was loaded from (set at runtime, not saved) */
  baseDir?: string;
}

export const HARDPOINT_TYPES = ['Weapon', 'Thrust', 'Bay', 'Launch', 'Recover', 'Balcony', 'Hatch', 'Tractor', 'Navigation', 'Light', 'Damage', 'Docking', 'View', 'Name'] as const;
/** One clearly different colour per hardpoint type (editor markers, Explorer, view sheets). */
export const HARDPOINT_COLOURS: Record<string, number> = {
  Weapon: 0xff2a2a, Thrust: 0x2ab8ff, Bay: 0xffe02a, Navigation: 0x2aff5a, Light: 0xffffff,
  Damage: 0xff40d0, Docking: 0x9b6bff, View: 0xff8c1a, Name: 0x9aa4b0,
  Launch: 0x00e0c0, Recover: 0xb4ff3c, Balcony: 0xd2a064, Hatch: 0x4a6bff, Tractor: 0xff9cc8,
};
/** Bay points belong to a numbered bay: exported as Bay_<bay>_<Type>_<slot>. */
export const BAY_POINT_TYPES = ['Launch', 'Recover', 'Balcony'];

/**
 * Bay launch/recover/balcony points and hatches, whatever the profile:
 * "Bay_1_Launch_2", "Bay1_Recover_1", "Bay_2_Balcony_1", "T_Bomb_Hatch", "Hatch_3".
 */
export function recogniseBayName(name: string): { type: string; bay?: number; slot?: number; label?: string } | null {
  let m = /^Bay_?(\d+)_(Launch|Recover|Balcony)(?:_?(\d+))?$/i.exec(name);
  if (m) return { type: m[2][0].toUpperCase() + m[2].slice(1).toLowerCase(), bay: +m[1], slot: m[3] ? +m[3] : 1 };
  m = /^(?:(.+?)_)?Hatch(?:_?(\d+))?$/i.exec(name);
  if (m) return { type: 'Hatch', label: m[1] ?? '', ...(m[2] ? { slot: +m[2] } : {}) };
  return null;
}

/**
 * Export names for bay points and hatches. Points keep their slot number when it is unique in their bay
 * (or hatch label); new or clashing ones take the next free number, in creation order.
 */
export function bayExportNames(points: { type: string; num: number; bay?: number; slot?: number; label?: string }[]): string[] {
  const out: string[] = new Array(points.length);
  const groups = new Map<string, number[]>();
  points.forEach((p, i) => { const k = p.type === 'Hatch' ? 'Hatch|' + (p.label ?? '') : `${p.type}|${p.bay ?? 1}`; (groups.get(k) ?? groups.set(k, []).get(k)!).push(i); });
  for (const idx of groups.values()) {
    const used = new Set<number>(), slot = new Map<number, number>();
    for (const i of idx) { const s = points[i].slot; if (s && s > 0 && !used.has(s)) { used.add(s); slot.set(i, s); } }
    let free = 1;
    for (const i of [...idx].sort((a, b) => points[a].num - points[b].num)) {
      if (slot.has(i)) continue; while (used.has(free)) free++; used.add(free); slot.set(i, free);
    }
    for (const i of idx) {
      const p = points[i], s = slot.get(i)!;
      if (p.type === 'Hatch') out[i] = p.label ? (idx.length === 1 && !p.slot ? `${p.label}_Hatch` : `${p.label}_Hatch_${s}`) : `Hatch_${s}`;
      else out[i] = `Bay_${p.bay ?? 1}_${p.type}_${s}`;
    }
  }
  return out;
}
export type HardpointType = typeof HARDPOINT_TYPES[number];

export const DEFAULT_PROFILE: Profile = {
  profile: 'Default',
  version: 1,
  axes: { forward: '-Z', up: '+Y', right: '+X' },
  scale: { factor: 1 },
  exportNames: {
    Weapon: 'Weapon_#', Thrust: 'Thrust_#', Bay: 'Bay_#', Navigation: 'Navigation_#', Light: 'Light_#',
    Damage: 'Damage_#', Docking: 'Docking_#', View: 'View_#', Name: 'Name_#', Tractor: 'Tractor_#', Turret: 'Turret_#', Part: 'Part_<Name>',
  },
  damageFacings: false,
  partNames: ['Hull'],
  animationNames: [],
  weapons: [],
};

/** Accepts a GameModeler profile or the kit's SFC profile and returns a normalised Profile. */
export function normaliseProfile(raw: any, baseDir = ''): Profile {
  const p: Profile = { ...DEFAULT_PROFILE, ...raw, baseDir };
  p.scale = { factor: Number(raw?.scale?.factor ?? 1) || 1 };
  p.axes = { ...DEFAULT_PROFILE.axes, ...(raw?.axes ?? {}) };
  p.weapons = Array.isArray(raw?.weapons) ? raw.weapons : [];
  p.animationNames = Array.isArray(raw?.animationNames) ? raw.animationNames : [];
  const en = raw?.exportNames ?? {};
  // Kit SFC profile uses descriptive keys ("Weapon_#": "hp_#", "Damage_# (by shield facing A-F)": ...).
  if (en['Weapon_#'] !== undefined || raw?.profile === 'SFC') {
    p.exportNames = { ...DEFAULT_PROFILE.exportNames, Weapon: 'hp_#', Damage: 'dmg_<f>#', DamageInternal: 'dmgx_#', Part: '<Name>' };
    p.damageFacings = true;
    p.partNames = ['Hull', 'Saucer', 'Boom', 'Command', ...[1, 2, 3, 4, 5, 6].map(i => `Nacelle_${i}`), 'Nacelle_L', 'Nacelle_R', ...Array.from({ length: 12 }, (_, i) => `Pod_${i + 1}`)];
    p.effectsFile ??= 'effects/effects_presets.json';
    // kit sizes are game world units; the game draws ships far larger than their 1-unit model scale.
    // 6 units per model length matches the photon core (~1/3 of a cruiser) and a thin phaser line. Tunable.
    p.fxReferenceLength = Number(raw?.fxReferenceLength ?? 6);
    p.soundsFolder ??= 'sounds/';
  } else {
    p.exportNames = { ...DEFAULT_PROFILE.exportNames, ...en };
  }
  return p;
}

/** Editor id ("Weapon_3", facing "a") -> exported node name. */
export function exportName(p: Profile, type: string, num: number, facing?: string): string {
  let pat = p.exportNames[type];
  if (type === 'Damage' && p.damageFacings && !facing) pat = p.exportNames.DamageInternal ?? pat;
  if (!pat) return `${type}_${num}`;
  return pat.replace('#', String(num)).replace('<f>', facing ?? '');
}

export function partExportName(p: Profile, name: string): string {
  return (p.exportNames.Part ?? 'Part_<Name>').replace('<Name>', name);
}

/** Recognise a node name (from a model without extras) as a hardpoint or part. */
export function recogniseName(p: Profile, name: string): { kind: 'hardpoint'; type: string; num: number; facing?: string; bay?: { bay?: number; slot?: number; label?: string } } | { kind: 'part'; name: string } | null {
  if (!name) return null;
  const bay = recogniseBayName(name);
  if (bay) return { kind: 'hardpoint', type: bay.type, num: 0, bay };
  const tr = /^Tractor_?(\d+)$/i.exec(name);   // Tractor_1, TRACTOR_2, tractor3
  if (tr) return { kind: 'hardpoint', type: 'Tractor', num: +tr[1] };
  const pats: [string, string][] = Object.entries(p.exportNames).concat(Object.entries(DEFAULT_PROFILE.exportNames));
  for (const [type, pat] of pats) {
    if (type === 'Part' || type === 'Turret') continue;
    const re = new RegExp('^' + pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('#', '(\\d+)').replace('<f>', '([a-fA-F])') + '$');
    const m = re.exec(name);
    if (m) {
      const hasF = pat.includes('<f>');
      const fIdx = pat.indexOf('<f>'), nIdx = pat.indexOf('#');
      const facing = hasF ? (fIdx < nIdx ? m[1] : m[2]).toLowerCase() : undefined;
      const num = Number(hasF && fIdx < nIdx ? m[2] : m[1]);
      return { kind: 'hardpoint', type: type === 'DamageInternal' ? 'Damage' : type, num, facing };
    }
  }
  const partPat = p.exportNames.Part ?? 'Part_<Name>';
  const pre = partPat.split('<Name>')[0];
  if (pre && name.startsWith(pre)) return { kind: 'part', name: name.slice(pre.length) };
  if (p.partNames.includes(name)) return { kind: 'part', name };
  return null;
}

/**
 * For a file without GameModeler extras, pick the profile whose naming rules recognise the most hardpoints
 * (e.g. SFC "hp_1"/"dmg_a1"). Keeps `current` unless another profile recognises strictly more.
 */
export function detectProfile(scene: THREE.Object3D, profiles: Profile[], current: Profile): Profile {
  if (scene.userData?.gm) return current;
  let hasGm = false; const names: string[] = [];
  scene.traverse(o => { if (o.userData?.gm) hasGm = true; else if (o.name) names.push(o.name); });
  if (hasGm) return current;
  const count = (p: Profile) => names.reduce((s, n) => s + (recogniseName(p, n)?.kind === 'hardpoint' ? 1 : 0), 0);
  let best = current, bestN = count(current);
  for (const p of profiles) { const n = count(p); if (n > bestN) { best = p; bestN = n; } }
  return best;
}

/** Editor (glTF) space -> profile space: rotate axes, then scale. */
export function axisMatrix(axes: { forward: string; up: string; right: string }, scale = 1): THREE.Matrix4 {
  const ax = axisVectors({ axes } as Profile);
  const basis = new THREE.Matrix4().makeBasis(new THREE.Vector3(...ax.right), new THREE.Vector3(...ax.up), new THREE.Vector3(...ax.forward).negate());
  return basis.premultiply(new THREE.Matrix4().makeScale(scale, scale, scale));
}
export const isIdentityAxes = (a: { forward: string; up: string; right: string }) => a.forward === '-Z' && a.up === '+Y' && a.right === '+X';

/** Matrix basis (3x3 column vectors) that converts glTF axes to the profile's axes. */
export function axisVectors(p: Profile): { forward: number[]; up: number[]; right: number[] } {
  const v = (s: string) => { const sign = s.startsWith('-') ? -1 : 1; const a = s.replace(/[+-]/, '').toUpperCase(); return [a === 'X' ? sign : 0, a === 'Y' ? sign : 0, a === 'Z' ? sign : 0]; };
  return { forward: v(p.axes.forward), up: v(p.axes.up), right: v(p.axes.right) };
}
