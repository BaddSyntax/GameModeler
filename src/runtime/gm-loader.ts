// GameModeler reference runtime loader for three.js games.
// Usage:
//   import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
//   import { readGameModel } from './gm-loader.js';
//   const gltf = await new GLTFLoader().loadAsync('ship.glb');
//   const gmModel = readGameModel(gltf);
//   gmModel.hardpoints.Weapon[0].node.getWorldPosition(v);
// Effects playback: see effects module (createEffectPlayer) once present.
import type { Object3D, AnimationClip } from 'three';

export interface GMHardpoint { id: string; type: string; name?: string; floating: boolean; node: Object3D; data: any; subpoints: Object3D[] }
export interface GMModel {
  version: number; profile: string; axes: any;
  root: Object3D;
  hardpoints: Record<string, GMHardpoint[]>;
  all: GMHardpoint[];
  parts: Record<string, Object3D>;
  turrets: { id: string; node: Object3D; data: any }[];
  lods: { level: number; distance: number; node: Object3D }[];
  animations: { name: string; mode: string; clip?: AnimationClip }[];
  weapons: Record<string, any>; effects: Record<string, any>; sounds: Record<string, string>; sprites: Record<string, any>;
  byId(id: string): GMHardpoint | undefined;
}

export const GM_SUPPORTED_VERSION = 1;

export function readGameModel(gltf: { scene: Object3D; animations?: AnimationClip[] }): GMModel {
  const sceneMeta = gltf.scene.userData?.gm ?? {};
  if (sceneMeta.v && sceneMeta.v > GM_SUPPORTED_VERSION) console.warn(`GameModeler file version ${sceneMeta.v} is newer than this loader (${GM_SUPPORTED_VERSION})`);
  const m: GMModel = {
    version: sceneMeta.v ?? 0, profile: sceneMeta.profile ?? '', axes: sceneMeta.axes ?? null, root: gltf.scene,
    hardpoints: {}, all: [], parts: {}, turrets: [], lods: [], animations: [],
    weapons: sceneMeta.weapons ?? {}, effects: sceneMeta.effects ?? {}, sounds: sceneMeta.sounds ?? {}, sprites: sceneMeta.sprites ?? {},
    byId(id) { return this.all.find(h => h.id === id); },
  };
  gltf.scene.traverse(o => {
    const g = o.userData?.gm; if (!g) return;
    if (g.kind === 'hardpoint') {
      const hp: GMHardpoint = { id: g.id, type: g.type, name: g.name, floating: !!g.floating, node: o, data: g, subpoints: o.children.filter(c => c.userData?.gm?.kind === 'subpoint') };
      (m.hardpoints[g.type] ??= []).push(hp); m.all.push(hp);
    } else if (g.kind === 'part') m.parts[g.name] = o;
    else if (g.kind === 'turret') { m.turrets.push({ id: g.id, node: o, data: g }); m.parts[g.name] = o; }
    else if (g.kind === 'lod') m.lods.push({ level: g.level, distance: g.distance, node: o });
  });
  const clips = gltf.animations ?? [];
  const metaAnims: any[] = sceneMeta.animations ?? [];
  for (const c of clips) m.animations.push({ name: c.name, mode: metaAnims.find(a => a.name === c.name)?.mode ?? 'once', clip: c });
  for (const a of metaAnims) if (!m.animations.some(x => x.name === a.name)) m.animations.push({ name: a.name, mode: a.mode });
  m.lods.sort((a, b) => a.level - b.level);
  return m;
}

/** Aim a turret toward a world-space target within its limits. Call each frame with dt seconds. */
export function aimTurret(t: { node: Object3D; data: any }, targetWorld: { x: number; y: number; z: number }, dt: number, state: { yaw?: number; pitch?: number } = {}) {
  const n: any = t.node; const d = t.data;
  const p = n.parent ? n.parent.worldToLocal(targetWorld.constructor ? new (targetWorld as any).constructor(targetWorld.x, targetWorld.y, targetWorld.z) : targetWorld) : targetWorld;
  const dx = p.x - n.position.x, dy = p.y - n.position.y, dz = p.z - n.position.z;
  const wantYaw = Math.atan2(-dx, -dz) * 180 / Math.PI;
  const wantPitch = Math.atan2(dy, Math.hypot(dx, dz)) * 180 / Math.PI;
  const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
  const step = (cur: number, want: number, rate: number) => cur + clamp(want - cur, -rate * dt, rate * dt);
  state.yaw = step(state.yaw ?? 0, clamp(wantYaw, d.rotMin ?? -180, d.rotMax ?? 180), d.rotRate ?? 90);
  state.pitch = step(state.pitch ?? 0, clamp(wantPitch, d.elevMin ?? -90, d.elevMax ?? 90), d.elevRate ?? 60);
  if (!n.userData._gmBaseQuat) n.userData._gmBaseQuat = n.quaternion.clone();
  const Q = n.quaternion.constructor; const V = n.position.constructor;
  const ax = d.rotAxis ?? [0, 1, 0], ex = d.elevAxis ?? [1, 0, 0];
  const qy = new Q().setFromAxisAngle(new V(...ax).normalize(), state.yaw * Math.PI / 180);
  const qp = new Q().setFromAxisAngle(new V(...ex).normalize(), state.pitch * Math.PI / 180);
  n.quaternion.copy(n.userData._gmBaseQuat).multiply(qy).multiply(qp);
  return state;
}
