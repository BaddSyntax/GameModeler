// GameModeler weapon player for three.js games. Plays a model's weapons exactly as the editor previews them:
// the editor's preview calls the same buildFireRequest() and FxEngine.
//
//   import { readGameModel } from './gm-loader.js';
//   import { createWeaponPlayer } from './gm-weapons.js';
//   const ship = readGameModel(gltf);                       // gltf from GLTFLoader
//   const player = createWeaponPlayer({ scene, model: ship, loadSound: ref => fetch('sounds/' + ref.replace('file:', '')).then(r => r.arrayBuffer()),
//                                       sheetUrl: name => 'sheets/' + name + '.png' });
//   player.fire('Weapon_3', enemyObject3D);                 // or player.fireAll(target), player.salvo('phaser', target)
//   // every frame:
//   player.update(dt, camera, renderer);
import * as THREE from 'three';
import { FxEngine, EffectDef, Emitter, FireRequest, SheetDef } from '../core/effects';
import type { GMModel, GMHardpoint } from './gm-loader';

export { FxEngine };
export type { EffectDef, FireRequest };

type PointLike = THREE.Vector3 | THREE.Object3D;
const gmOf = (o: THREE.Object3D) => o.userData?.gm ?? {};

/** The emitter of a Weapon hardpoint node (its sub-points are child nodes, see FORMAT.md section 3). */
export function emitterOf(o: THREE.Object3D): Emitter {
  const g = gmOf(o); const e = g.emitter ?? { shape: 'point' };
  const sub = (ids?: string[]) => (ids ?? []).map(id => o.children.find(c => gmOf(c).id === id)).filter(Boolean) as THREE.Object3D[];
  const dir = (x: THREE.Object3D) => new THREE.Vector3(0, 0, -1).applyQuaternion(x.getWorldQuaternion(new THREE.Quaternion()));
  switch (e.shape) {
    case 'focus': return { shape: 'focus', points: [o], feeds: sub(e.feeds), charge: e.charge };
    case 'strip': case 'pair': case 'array': case 'cells': { const pts = sub(e.points); const list = pts.length ? pts : [o]; return { shape: e.shape, points: list, dirs: list.map(dir), pattern: e.pattern, interval: e.interval }; }
    default: return { shape: 'point', points: [o], dirs: [dir(o)] };
  }
}

export interface Lookup { weapons: Record<string, any>; effects: Record<string, EffectDef> }

/** Resolve weapon + effect for a Weapon node: the model's own definitions first, then the fallback library. */
export function resolveWeapon(weaponId: string, model: Lookup, fallback?: Lookup) {
  const w = model.weapons[weaponId] ?? fallback?.weapons[weaponId];
  const e: EffectDef | undefined = (w && (model.effects[w.effect] ?? fallback?.effects[w.effect])) ?? model.effects[weaponId] ?? fallback?.effects[weaponId];
  return { weapon: w, effect: e };
}

/** Build the request FxEngine.fire() takes. `parts` finds a part node by name (for recoil). */
export function buildFireRequest(node: THREE.Object3D, target: PointLike, model: Lookup, opts: {
  fallback?: Lookup; targetRadius?: number; hullPoints?: THREE.Vector3[];
  findPart?: (name: string) => THREE.Object3D | undefined; recoil?: (part: THREE.Object3D, r: NonNullable<EffectDef['recoil']>) => void;
} = {}): FireRequest | null {
  const { weapon, effect } = resolveWeapon(gmOf(node).weapon, model, opts.fallback);
  if (!effect) return null;
  return {
    effect, sounds: weapon?.sounds, pitchVariation: weapon?.pitchVariation, emitter: emitterOf(node), target,
    targetRadius: opts.targetRadius, hullPoints: opts.hullPoints,
    onRecoil: (r) => {
      let part = r.part ? opts.findPart?.(r.part) : undefined;
      if (!part && node.parent && gmOf(node.parent).kind === 'part') part = node.parent;
      if (part) opts.recoil?.(part, r);
    },
  };
}

/** Moves recoiling parts back along their local +Z and returns them (shared by editor and player). */
export class RecoilAnimator {
  private list: { o: THREE.Object3D; base: THREE.Vector3; dist: number; t1: number; t2: number; age: number }[] = [];
  start(o: THREE.Object3D, r: { distance: number; recoilTime: number; returnTime: number }) {
    const ex = this.list.find(x => x.o === o); const base = ex ? ex.base : o.position.clone(); if (ex) this.list.splice(this.list.indexOf(ex), 1);
    this.list.push({ o, base, dist: r.distance, t1: r.recoilTime, t2: r.returnTime, age: 0 });
  }
  update(dt: number) {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const r = this.list[i]; r.age += dt; const k = r.age < r.t1 ? r.age / r.t1 : Math.max(0, 1 - (r.age - r.t1) / r.t2);
      r.o.position.copy(r.base).addScaledVector(new THREE.Vector3(0, 0, 1), r.dist * k);
      if (r.age >= r.t1 + r.t2) { r.o.position.copy(r.base); this.list.splice(i, 1); }
    }
  }
}

export interface WeaponPlayerOptions {
  scene: THREE.Object3D;
  model: GMModel;
  /** sounds the file does not embed (e.g. "file:PhaFire.MP3") -> bytes; "builtin:*" and embedded sounds need nothing */
  loadSound?: (ref: string) => Promise<ArrayBuffer | null>;
  /** sprite sheets the file does not embed -> image URL (sheet grid comes from `sheets`) */
  sheetUrl?: (name: string) => string | null;
  sheets?: Record<string, SheetDef>;
  /** weapon/effect library used when the model has no definition of its own */
  fallback?: Lookup;
  /** effect scale in world units per effect unit; default = the model's longest side in world space */
  scale?: number;
}

export function createWeaponPlayer(o: WeaponPlayerOptions) {
  const model = o.model;
  const fx = new FxEngine(o.scene, {
    loadSound: async (ref) => {
      if (model.sounds[ref]) return (await fetch(model.sounds[ref])).arrayBuffer();
      return o.loadSound ? o.loadSound(ref) : null;
    },
  });
  for (const [name, s] of Object.entries(model.sprites ?? {})) if (s?.image) fx.addSheet(name, s, s.image);
  const needSheet = (n?: string) => { if (!n || fx.hasSheet(n)) return; const def = o.sheets?.[n]; const url = o.sheetUrl?.(n); if (def && url) fx.addSheet(n, def, url); };
  const recoil = new RecoilAnimator();
  const measure = () => { const b = new THREE.Box3().setFromObject(model.root); const s = b.getSize(new THREE.Vector3()); return Math.max(s.x, s.y, s.z, 1e-4); };
  fx.scale = o.scale ?? measure();
  const lookup: Lookup = { weapons: model.weapons, effects: model.effects };

  function fire(hp: string | GMHardpoint | THREE.Object3D, target: PointLike, targetRadius = 1): number {
    const node = typeof hp === 'string' ? model.byId(hp)?.node : (hp as GMHardpoint).node ?? (hp as THREE.Object3D);
    if (!node) return 0;
    const req = buildFireRequest(node, target, lookup, {
      fallback: o.fallback, targetRadius, findPart: n => model.parts[n], recoil: (p, r) => recoil.start(p, r),
      hullPoints: (model.hardpoints.Damage ?? []).map(d => d.node.getWorldPosition(new THREE.Vector3())),
    });
    if (!req) return 0;
    needSheet(req.effect.sprite?.sheet); needSheet(req.effect.impact?.sprite?.sheet);
    return fx.fire(req);
  }
  const weapons = () => model.hardpoints.Weapon ?? [];
  return {
    fx,
    fire,
    /** every Weapon hardpoint whose weapon id (or `group`) matches */
    salvo: (key: string, target: PointLike) => weapons().filter(w => (w.data.group || w.data.weapon) === key).map(w => fire(w, target)),
    fireAll: (target: PointLike) => weapons().map(w => fire(w, target)),
    /** call once per frame */
    update(dt: number, camera?: THREE.Camera, renderer?: THREE.WebGLRenderer) {
      if (camera) { fx.setViewport(camera, renderer ? renderer.domElement.height : innerHeight); fx.audio.setListener(camera); }
      recoil.update(dt * fx.timeScale); fx.update(dt);
    },
    setScale(s: number) { fx.scale = s; },
    dispose() { fx.clear(); fx.root.parent?.remove(fx.root); },
  };
}
