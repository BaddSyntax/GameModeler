// The editable document: a three.js tree whose GameModeler data lives in userData.gm,
// plus scene-level meta. Undo/redo snapshots every registered object's place and data.
import * as THREE from 'three';
import { Profile, DEFAULT_PROFILE, recogniseName, HardpointType, axisMatrix, isIdentityAxes } from './profile';

export const GM_V = 1;
export interface SceneMeta {
  v: number; generator?: string; profile?: string; axes?: any;
  weapons: Record<string, any>; effects: Record<string, any>;
  sounds: Record<string, string>; sprites: Record<string, any>;
  animations: { name: string; mode: 'once' | 'loop' | 'reversible' }[];
  lods: { level: number; node: string; distance: number }[];
}
export const emptyMeta = (): SceneMeta => ({ v: GM_V, weapons: {}, effects: {}, sounds: {}, sprites: {}, animations: [], lods: [] });

export const gm = (o: THREE.Object3D): any => o.userData.gm;
export const kindOf = (o: THREE.Object3D): string | undefined => o.userData.gm?.kind;

interface Snap { parent: string | null; index: number; pos: number[]; quat: number[]; scale: number[]; name: string; gm: string; visible: boolean; geom?: any; mat?: any }
interface State { objs: Map<string, Snap>; meta: string; anims: THREE.AnimationClip[] }

export class GMDocument {
  root = new THREE.Group();
  meta: SceneMeta = emptyMeta();
  profile: Profile = DEFAULT_PROFILE;
  animations: THREE.AnimationClip[] = [];
  /** all objects ever part of the document (so deletes can be undone) */
  private registry = new Map<string, THREE.Object3D>();
  private undoStack: { label: string; before: State; after: State }[] = [];
  private redoStack: { label: string; before: State; after: State }[] = [];
  listeners = new Set<() => void>();
  dirty = false;

  constructor() { this.root.name = 'Model'; this.root.userData.gm = { v: GM_V, kind: 'model' }; this.register(this.root); }

  changed() { this.dirty = true; this.listeners.forEach(f => f()); }
  register(o: THREE.Object3D) { o.traverse(c => this.registry.set(c.uuid, c)); }

  // ---------- undo / redo ----------
  private capture(): State {
    const objs = new Map<string, Snap>();
    this.root.traverse(o => {
      const m = o as THREE.Mesh;
      objs.set(o.uuid, {
        parent: o === this.root ? null : o.parent?.uuid ?? null, index: o.parent ? o.parent.children.indexOf(o) : 0,
        pos: o.position.toArray(), quat: o.quaternion.toArray(), scale: o.scale.toArray(), name: o.name,
        gm: JSON.stringify(o.userData.gm ?? null), visible: o.visible, geom: m.geometry, mat: m.material,
      });
    });
    return { objs, meta: JSON.stringify(this.meta), anims: [...this.animations] };
  }
  private restore(s: State) {
    // detach everything first, then rebuild parent links in index order
    for (const [uuid, o] of this.registry) if (o !== this.root && o.parent) o.parent.remove(o);
    const entries = [...s.objs.entries()].sort((a, b) => a[1].index - b[1].index);
    for (const [uuid, sn] of entries) {
      const o = this.registry.get(uuid); if (!o) continue;
      o.position.fromArray(sn.pos); o.quaternion.fromArray(sn.quat); o.scale.fromArray(sn.scale);
      o.name = sn.name; o.visible = sn.visible;
      const g = JSON.parse(sn.gm); if (g) o.userData.gm = g; else delete o.userData.gm;
      if (sn.geom) (o as THREE.Mesh).geometry = sn.geom;
      if (sn.mat) (o as THREE.Mesh).material = sn.mat;
    }
    for (const [uuid, sn] of entries) {
      if (!sn.parent) continue;
      const o = this.registry.get(uuid), p = this.registry.get(sn.parent);
      if (o && p) p.add(o);
    }
    this.meta = JSON.parse(s.meta);
    this.animations = [...s.anims];
    this.changed();
  }
  /** Run an edit as one undoable step. */
  edit<T>(label: string, fn: () => T): T {
    const before = this.capture();
    const r = fn();
    this.register(this.root);
    this.undoStack.push({ label, before, after: this.capture() });
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
    this.changed();
    return r;
  }
  undo() { const e = this.undoStack.pop(); if (!e) return; this.redoStack.push(e); this.restore(e.before); }
  redo() { const e = this.redoStack.pop(); if (!e) return; this.undoStack.push(e); this.restore(e.after); }
  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }

  // ---------- queries ----------
  all(pred: (o: THREE.Object3D) => boolean): THREE.Object3D[] { const r: THREE.Object3D[] = []; this.root.traverse(o => { if (pred(o)) r.push(o); }); return r; }
  hardpoints(type?: string) { return this.all(o => kindOf(o) === 'hardpoint' && (!type || gm(o).type === type)); }
  parts() { return this.all(o => kindOf(o) === 'part' || kindOf(o) === 'turret'); }
  /** meshes of the main model (meshes inside LOD nodes are excluded) */
  meshes(): THREE.Mesh[] { return this.all(o => (o as THREE.Mesh).isMesh && !o.userData.gmHelper && !inLod(o)) as THREE.Mesh[]; }
  lods() { return this.all(o => kindOf(o) === 'lod').sort((a, b) => gm(a).level - gm(b).level); }
  byId(id: string) { return this.all(o => gm(o)?.id === id)[0]; }
  nextNum(type: string): number {
    let n = 0; for (const h of this.all(o => typeof gm(o)?.id === 'string' && gm(o).id.startsWith(type + '_'))) { const m = /_(\d+)$/.exec(gm(h).id); if (m) n = Math.max(n, +m[1]); }
    return n + 1;
  }

  // ---------- loading ----------
  /** Adopt a loaded glTF scene; recognises profile names in files without extras.gm. */
  load(scene: THREE.Object3D, animations: THREE.AnimationClip[], profile: Profile) {
    this.profile = profile;
    this.root.clear();
    this.meta = { ...emptyMeta(), ...(scene.userData?.gm ?? {}) };
    this.animations = animations;
    // the exported Model node, if present, becomes our root content
    let src: THREE.Object3D = scene;
    const model = scene.children.find(c => kindOf(c) === 'model');
    // Files are written in the profile's axes and scale; the editor works in glTF axes at scale 1, so undo the
    // conversion here (otherwise a re-save would apply it twice).
    const sm = scene.userData?.gm;
    const toEditor = sm?.axes ? axisMatrix(sm.axes, sm.scaleFactor ?? 1).invert()
      : (!isIdentityAxes(profile.axes) || profile.scale.factor !== 1) ? axisMatrix(profile.axes, profile.scale.factor).invert() : null;
    this.root.position.set(0, 0, 0); this.root.quaternion.identity(); this.root.scale.set(1, 1, 1);
    if (model) {
      const m = new THREE.Matrix4().compose(model.position, model.quaternion, model.scale);
      if (toEditor) m.premultiply(toEditor);
      m.decompose(this.root.position, this.root.quaternion, this.root.scale); src = model;
    } else if (toEditor) toEditor.decompose(this.root.position, this.root.quaternion, this.root.scale);
    for (const c of [...src.children]) this.root.add(c);
    this.root.traverse(o => {
      // lights generated from Light hardpoints are re-created on save
      if ((o as THREE.Light).isLight && o.parent && gm(o.parent)?.type === 'Light') { o.parent.remove(o); return; }
      if (o.userData.gm || o === this.root) return;
      const lm = /^LOD(\d+)$/i.exec(o.name);
      if (lm) { const lv = +lm[1]; o.userData.gm = { v: GM_V, kind: 'lod', level: lv, distance: this.meta.lods.find(l => l.level === lv)?.distance ?? lv * 100 }; return; }
      const r = recogniseName(profile, o.name);
      if (!r) return;
      if (r.kind === 'hardpoint') {
        if (r.bay) {
          // bay points / hatches: ids are numbered per type; bay, slot and label keep the exported name
          const id = `${r.type}_${this.nextNum(r.type)}`;
          o.userData.gm = { v: GM_V, kind: 'hardpoint', type: r.type, id, ...defaultsFor(r.type as HardpointType), ...r.bay };
        } else
        o.userData.gm = { v: GM_V, kind: 'hardpoint', type: r.type, id: `${r.type}_${r.num}`, ...(r.facing ? { facing: r.facing } : {}), ...defaultsFor(r.type as HardpointType) };
      } else if (!(o as THREE.Mesh).isMesh || o.children.length) {
        o.userData.gm = { v: GM_V, kind: 'part', name: r.name };
      } else {
        // a bare mesh named like a part: wrap it so the mesh stays a mesh
        o.userData.gm = { v: GM_V, kind: 'part', name: r.name };
      }
    });
    // Keep any unrecognised top-level meshes.
    this.registry.clear(); this.register(this.root);
    this.undoStack = []; this.redoStack = []; this.dirty = false;
    this.changed();
  }

  // ---------- edits (call inside edit() or use the helpers below which wrap themselves) ----------
  addHardpoint(type: HardpointType, worldPos: THREE.Vector3, worldQuat?: THREE.Quaternion, parent?: THREE.Object3D, fields: any = {}) {
    return this.addHardpoints(type, [{ pos: worldPos, quat: worldQuat, parent, fields }])[0];
  }
  /** Add several hardpoints of one type as a single undo step (e.g. a point and its mirrored copies). */
  addHardpoints(type: HardpointType, items: { pos: THREE.Vector3; quat?: THREE.Quaternion; parent?: THREE.Object3D; fields?: any }[]) {
    return this.edit(`Add ${type}${items.length > 1 ? ' x' + items.length : ''}`, () => items.map(it => {
      const o = new THREE.Object3D();
      const id = `${type}_${this.nextNum(type)}`;
      o.name = id;
      o.userData.gm = { v: GM_V, kind: 'hardpoint', type, id, ...defaultsFor(type), ...(it.fields ?? {}) };
      (it.parent ?? this.root).add(o);
      setWorld(o, it.pos, it.quat);
      return o;
    }));
  }

  /** Mirror across a plane through the model origin with normal along axis (default X = port/starboard). */
  mirror(objs: THREE.Object3D[], axis: 'x' | 'y' | 'z' = 'x', centre?: THREE.Vector3) {
    // the plane goes through the model's centre (root space) unless given
    if (!centre) { const b = new THREE.Box3(); this.meshes().forEach(m => b.expandByObject(m)); centre = b.isEmpty() ? new THREE.Vector3() : this.root.worldToLocal(b.getCenter(new THREE.Vector3())); }
    const c0 = centre;
    return this.edit('Mirror', () => objs.filter(o => kindOf(o) === 'hardpoint').map(o => {
      const g = gm(o);
      const c = new THREE.Object3D();
      c.userData.gm = JSON.parse(JSON.stringify(g));
      c.userData.gm.id = `${g.type}_${this.nextNum(g.type)}`; c.name = c.userData.gm.id; delete c.userData.gm.slot;
      if (g.facing) c.userData.gm.facing = mirrorFacing(g.facing, axis);
      const local = this.root.worldToLocal(o.getWorldPosition(new THREE.Vector3()));
      local[axis] = 2 * c0[axis] - local[axis];
      const q = o.getWorldQuaternion(new THREE.Quaternion());
      // reflect the rotation: flip the two components that are not along the axis
      const mq = new THREE.Quaternion(axis === 'x' ? q.x : -q.x, axis === 'y' ? q.y : -q.y, axis === 'z' ? q.z : -q.z, q.w);
      (o.parent ?? this.root).add(c);
      setWorld(c, this.root.localToWorld(local), mq);
      return c;
    }));
  }

  /** Group meshes into a named part (part origin at their centre; geometry stays put in world). */
  groupPart(objs: THREE.Object3D[], name: string, kind: 'part' | 'turret' = 'part') {
    return this.edit(`Group ${name}`, () => {
      const box = new THREE.Box3(); objs.forEach(o => box.expandByObject(o));
      const g = new THREE.Group(); g.name = name;
      g.userData.gm = kind === 'part' ? { v: GM_V, kind, name } : { v: GM_V, kind, name, id: `Turret_${this.nextNum('Turret')}`, ...turretDefaults() };
      this.root.add(g);
      setWorld(g, box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3()));
      objs.forEach(o => g.attach(o));
      return g;
    });
  }
  /** Re-apply: set a part's pieces to exactly this list (pieces removed go back to the root). */
  reapplyPart(part: THREE.Object3D, pieces: THREE.Object3D[]) {
    this.edit(`Re-apply ${gm(part).name}`, () => {
      for (const c of [...part.children]) if ((c as THREE.Mesh).isMesh && !pieces.includes(c)) this.root.attach(c);
      for (const p of pieces) if (p.parent !== part) part.attach(p);
    });
  }
  /** Ungroup: pieces go to the part's parent, part node removed. */
  ungroup(part: THREE.Object3D) {
    this.edit('Ungroup', () => { const p = part.parent ?? this.root; for (const c of [...part.children]) p.attach(c); p.remove(part); });
  }
  delete(objs: THREE.Object3D[]) {
    this.edit('Delete', () => objs.forEach(o => { if (o !== this.root) o.parent?.remove(o); }));
  }
  /** Move/rotate objects by a world-space delta (translation and/or rotation about a pivot). */
  transform(objs: THREE.Object3D[], dPos: THREE.Vector3, dRot?: THREE.Quaternion, pivot?: THREE.Vector3) {
    this.edit('Move', () => objs.forEach(o => {
      const wp = o.getWorldPosition(new THREE.Vector3()), wq = o.getWorldQuaternion(new THREE.Quaternion());
      if (dRot) { const pv = pivot ?? wp; wp.sub(pv).applyQuaternion(dRot).add(pv); wq.premultiply(dRot); }
      setWorld(o, wp.add(dPos), wq);
    }));
  }
  setTransform(o: THREE.Object3D, worldPos: THREE.Vector3, worldQuat?: THREE.Quaternion) { this.edit('Set transform', () => setWorld(o, worldPos, worldQuat)); }
  /** Attach objects to a new parent keeping their world placement. */
  attach(objs: THREE.Object3D[], parent: THREE.Object3D) {
    this.edit('Attach', () => objs.forEach(o => { if (o !== parent && !isAncestor(o, parent)) parent.attach(o); }));
  }
  setData(o: THREE.Object3D, patch: any) { this.edit('Edit properties', () => { o.userData.gm = { ...gm(o), ...patch }; if (patch.id) o.name = patch.id; }); }
  setMeta(fn: (m: SceneMeta) => void) { this.edit('Edit model data', () => fn(this.meta)); }
  /** Copy objects from another loaded model into this one (as a new part unless they already are one). */
  importParts(objs: THREE.Object3D[], at?: THREE.Vector3) {
    return this.edit('Import parts', () => objs.map(src => {
      const c = src.clone(true);
      // renumber hardpoints so ids stay unique
      c.traverse(o => { const g = gm(o); if (g?.kind === 'hardpoint') { g.id = `${g.type}_${this.nextNum(g.type)}`; o.name = g.id; delete g.slot; } });
      if (!c.userData.gm) c.userData.gm = { v: GM_V, kind: 'part', name: src.name || 'Imported' };
      this.root.add(c);
      if (at) setWorld(c, at);
      return c;
    }));
  }
  /**
   * Split meshes into separate pieces (one undo step): 'material' = one piece per material group,
   * 'connected' = one piece per connected surface (vertices welded by position). Pieces keep the
   * original's materials, transform and parent. Returns all resulting meshes.
   */
  splitMeshes(meshes: THREE.Mesh[], how: 'connected' | 'material') {
    return this.edit(how === 'material' ? 'Split by texture' : 'Split into pieces', () => {
      const out: THREE.Mesh[] = [];
      for (const m of meshes) {
        const pieces = splitGeometry(m.geometry, how);
        if (pieces.length <= 1 || !m.parent) { out.push(m); continue; }
        const parent = m.parent; const base = m.name || 'piece';
        pieces.forEach((g, i) => {
          const p = new THREE.Mesh(g, m.material); p.name = `${base}_${i + 1}`;
          p.position.copy(m.position); p.quaternion.copy(m.quaternion); p.scale.copy(m.scale);
          parent.add(p); out.push(p);
        });
        // children of the mesh (e.g. hardpoints) move to the first piece's parent, keeping their place
        for (const c of [...m.children]) parent.attach(c);
        parent.remove(m);
      }
      return out;
    });
  }

  copy(objs: THREE.Object3D[]) { return objs.map(o => o.clone(true)); }
  paste(clones: THREE.Object3D[], offset = new THREE.Vector3()) {
    return this.edit('Paste', () => clones.map(src => {
      const c = src.clone(true);
      c.traverse(o => { const g = gm(o); if (g?.kind === 'hardpoint') { g.id = `${g.type}_${this.nextNum(g.type)}`; o.name = g.id; delete g.slot; } });
      this.root.add(c); c.position.add(offset); return c;
    }));
  }
}

/** Triangle subsets of a geometry -> new geometries (groups kept per material). Tiny bits (< 1% of the triangles)
 *  join the piece they are closest to, so "split" gives a usable number of pieces. */
export function splitGeometry(geo: THREE.BufferGeometry, how: 'connected' | 'material'): THREE.BufferGeometry[] {
  const pos = geo.attributes.position; const index = geo.index;
  const nTri = (index ? index.count : pos.count) / 3;
  const vi = (t: number, k: number) => index ? index.getX(t * 3 + k) : t * 3 + k;
  const matOf = new Int32Array(nTri);
  const groups = geo.groups.length ? geo.groups : [{ start: 0, count: nTri * 3, materialIndex: 0 }];
  for (const g of groups) for (let t = g.start / 3; t < (g.start + g.count) / 3; t++) matOf[t] = g.materialIndex ?? 0;
  const label = new Int32Array(nTri);
  if (how === 'material') label.set(matOf);
  else {
    // weld by position, union-find over vertices
    const key = new Map<string, number>(); const weld = new Int32Array(pos.count);
    const q = (v: number) => Math.round(v * 1e5);
    for (let i = 0; i < pos.count; i++) { const k = `${q(pos.getX(i))},${q(pos.getY(i))},${q(pos.getZ(i))}`; let w = key.get(k); if (w === undefined) { w = key.size; key.set(k, w); } weld[i] = w; }
    const par = new Int32Array(key.size).map((_, i) => i);
    const find = (a: number): number => { while (par[a] !== a) { par[a] = par[par[a]]; a = par[a]; } return a; };
    for (let t = 0; t < nTri; t++) { const a = find(weld[vi(t, 0)]), b = find(weld[vi(t, 1)]), c = find(weld[vi(t, 2)]); par[b] = a; par[find(c)] = a; }
    for (let t = 0; t < nTri; t++) label[t] = find(weld[vi(t, 0)]);
  }
  const byLabel = new Map<number, number[]>();
  for (let t = 0; t < nTri; t++) { let l = byLabel.get(label[t]); if (!l) byLabel.set(label[t], l = []); l.push(t); }
  let sets = [...byLabel.values()];
  if (how === 'connected' && sets.length > 1) {
    // fold tiny bits into the nearest bigger piece
    const min = Math.max(2, nTri * 0.01);
    const big = sets.filter(s => s.length >= min), small = sets.filter(s => s.length < min);
    if (big.length) {
      const centre = (s: number[]) => { const c = new THREE.Vector3(); for (const t of s) for (let k = 0; k < 3; k++) c.add(new THREE.Vector3().fromBufferAttribute(pos, vi(t, k))); return c.divideScalar(s.length * 3); };
      const bc = big.map(centre);
      for (const s of small) { const c = centre(s); let bi = 0, bd = Infinity; bc.forEach((b, i) => { const d = b.distanceToSquared(c); if (d < bd) { bd = d; bi = i; } }); big[bi].push(...s); }
      sets = big;
    }
  }
  sets.sort((a, b) => b.length - a.length);
  return sets.map(tris => {
    tris.sort((a, b) => matOf[a] - matOf[b] || a - b);
    const remap = new Map<number, number>(); const idx: number[] = [];
    for (const t of tris) for (let k = 0; k < 3; k++) { const v = vi(t, k); let n = remap.get(v); if (n === undefined) { n = remap.size; remap.set(v, n); } idx.push(n); }
    const g = new THREE.BufferGeometry(); const src = [...remap.keys()];
    for (const [name, attr] of Object.entries(geo.attributes)) {
      const a = attr as THREE.BufferAttribute; const arr = new (a.array.constructor as any)(src.length * a.itemSize);
      for (let i = 0; i < src.length; i++) for (let c = 0; c < a.itemSize; c++) arr[i * a.itemSize + c] = a.getComponent(src[i], c);
      g.setAttribute(name, new THREE.BufferAttribute(arr, a.itemSize, a.normalized));
    }
    g.setIndex(idx);
    let start = 0; for (let i = 0; i < tris.length;) { const mi = matOf[tris[i]]; let j = i; while (j < tris.length && matOf[tris[j]] === mi) j++; g.addGroup(start, (j - i) * 3, mi); start += (j - i) * 3; i = j; }
    g.computeBoundingBox(); g.computeBoundingSphere();
    return g;
  });
}

export function setWorld(o: THREE.Object3D, worldPos: THREE.Vector3, worldQuat?: THREE.Quaternion) {
  const p = o.parent; if (!p) { o.position.copy(worldPos); if (worldQuat) o.quaternion.copy(worldQuat); return; }
  p.updateWorldMatrix(true, false);
  o.position.copy(p.worldToLocal(worldPos.clone()));
  if (worldQuat) { const pq = p.getWorldQuaternion(new THREE.Quaternion()); o.quaternion.copy(pq.invert().multiply(worldQuat)); }
  o.updateMatrixWorld(true);
}
export const inLod = (o: THREE.Object3D) => { let p: THREE.Object3D | null = o; while (p) { if (kindOf(p) === 'lod') return true; p = p.parent; } return false; };
const isAncestor =(a: THREE.Object3D, b: THREE.Object3D) => { let p = b.parent; while (p) { if (p === a) return true; p = p.parent; } return false; };

/** shield facing a..f (a = bow, clockwise from above): mirrored across X swaps b<->f, c<->e. */
export function mirrorFacing(f: string, axis: string) {
  if (axis !== 'x') return f;
  return ({ a: 'a', b: 'f', c: 'e', d: 'd', e: 'c', f: 'b' } as any)[f] ?? f;
}

export function defaultsFor(type: HardpointType): any {
  switch (type) {
    case 'Weapon': return { weapon: '', emitter: { shape: 'point' } };
    case 'Thrust': return { shape: 'circle', radius: 0.05, width: 0.1, height: 0.05 };
    case 'Bay': return { width: 0.1, height: 0.05 };
    case 'Launch': case 'Recover': case 'Balcony': return { bay: 1 };
    case 'Hatch': return { label: '' };
    case 'Navigation': return { color: '#ff0000', size: 0.02, offset: 0, pattern: [0.2, 1.0] };
    case 'Light': return { color: '#ffffff', intensity: 1, range: 1, cone: 0 };
    case 'View': return { fov: 60, role: 'bridge' };
    case 'Name': return { size: 0.05, font: 'sans-serif', color: '#ffffff', arcRadius: 0 };
    default: return {};
  }
}
export const turretDefaults = () => ({ rotAxis: [0, 1, 0], elevPivot: [0, 0, 0], elevAxis: [1, 0, 0], rotMin: -180, rotMax: 180, elevMin: 0, elevMax: 80, rotRate: 90, elevRate: 60 });
