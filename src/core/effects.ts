// GameModeler effects engine: shared by the editor preview and the runtime loader.
// Pooled and batched: beams are instanced cylinders, particles/sprites are one Points draw per texture,
// lightning is one LineSegments draw. Additive blending everywhere (black = nothing, fading = darkening).
import * as THREE from 'three';

export interface SpriteRef { sheet: string; first?: number; last?: number | null; fps?: number; oriented?: boolean }
export interface ImpactDef { type: 'none' | 'flash' | 'ring' | 'animation' | 'orientedAnimation' | 'shield' | 'scorch'; color?: string; size?: number; duration?: number; delay?: number; sprite?: SpriteRef | null }
export interface EffectDef {
  id: string; type: 'beam' | 'pulse' | 'projectile' | 'missile' | 'ion' | 'animation' | 'none';
  /** how many of this effect's size/speed units equal the model's longest side (default 1) */
  refLength?: number;
  color?: string; core?: string; size?: number; duration?: number; delay?: number;
  sprite?: SpriteRef | null;
  beam?: { noise?: number; rake?: { path: 'none' | 'line' | 'arc'; length: number } };
  pulse?: { count: number; interval: number; spread: number };
  projectile?: { speed?: number; travelTime?: number; trail?: number; spin?: number };
  missile?: { speed: number; homing: number; trail: 'smoke' | 'glow'; launchDir?: 'forward' | 'up'; turn?: number };
  ion?: { arcs: number };
  charge?: { time: number; color?: string; size?: number };
  gather?: { time: number; color?: string };
  recoil?: { part: string; distance: number; recoilTime: number; returnTime: number };
  impact?: ImpactDef;
}
export interface WeaponSounds { charge?: string; fire?: string; loop?: string; end?: string; impact?: string }
export type PointLike = THREE.Vector3 | THREE.Object3D;
export interface Emitter {
  shape: 'point' | 'strip' | 'pair' | 'focus' | 'array' | 'cells';
  points: PointLike[];             // point: [muzzle]; strip: ordered; pair: [a,b]; focus: [focus]; array/cells: all
  feeds?: PointLike[];
  dirs?: THREE.Vector3[];          // optional facing (world) per point; used by strips and missile launch
  pattern?: 'all' | 'ripple' | 'random' | 'stagger'; interval?: number; charge?: number;
}
export interface FireRequest {
  effect: EffectDef; sounds?: WeaponSounds; pitchVariation?: number;
  emitter: Emitter; target: PointLike; targetRadius?: number; hullPoints?: THREE.Vector3[];
  onRecoil?: (r: NonNullable<EffectDef['recoil']>, muzzle: THREE.Vector3) => void;
}
export interface SheetDef { columns: number; rows: number; cell?: number; pixels?: number; strip?: boolean }

const wp = (p: PointLike, out = new THREE.Vector3()) => (p as THREE.Object3D).isObject3D ? (p as THREE.Object3D).getWorldPosition(out) : out.copy(p as THREE.Vector3);
const col = (c: string | undefined, d = '#ffffff') => new THREE.Color(c || d);
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

/** Convert an effect to refLength 1 (sizes, speeds and rake lengths times k). */
export function rescale(e: EffectDef, k: number): EffectDef {
  const r: EffectDef = JSON.parse(JSON.stringify(e)); r.refLength = 1;
  if (r.size != null) r.size *= k;
  if (r.impact?.size != null) r.impact.size *= k;
  if (r.beam?.rake) r.beam.rake.length *= k;
  if (r.projectile?.speed) r.projectile.speed *= k;
  if (r.missile?.speed) r.missile.speed *= k;
  return r;
}

// ---------------- procedural textures ----------------
function canvasTex(draw: (g: CanvasRenderingContext2D, s: number) => void, s = 64) {
  const c = document.createElement('canvas'); c.width = c.height = s; draw(c.getContext('2d')!, s);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}
const glowTex = () => canvasTex((g, s) => { const r = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2); r.addColorStop(0, '#fff'); r.addColorStop(0.25, '#ccc'); r.addColorStop(0.6, '#333'); r.addColorStop(1, '#000'); g.fillStyle = r; g.fillRect(0, 0, s, s); });
const ringTex = () => canvasTex((g, s) => { g.fillStyle = '#000'; g.fillRect(0, 0, s, s); const r = g.createRadialGradient(s / 2, s / 2, s * 0.3, s / 2, s / 2, s / 2); r.addColorStop(0, '#000'); r.addColorStop(0.7, '#fff'); r.addColorStop(1, '#000'); g.fillStyle = r; g.fillRect(0, 0, s, s); }, 128);
const smokeTex = () => canvasTex((g, s) => { for (let i = 0; i < 12; i++) { const x = s / 2 + rnd(-8, 8), y = s / 2 + rnd(-8, 8); const r = g.createRadialGradient(x, y, 0, x, y, s * 0.35); r.addColorStop(0, 'rgba(110,110,110,0.35)'); r.addColorStop(1, 'rgba(0,0,0,0)'); g.fillStyle = r; g.fillRect(0, 0, s, s); } });

// ---------------- point sprite pool ----------------
interface Particle { p: THREE.Vector3; v: THREE.Vector3; s0: number; s1: number; c: THREE.Color; life: number; age: number; f0: number; f1: number; fps: number; oneShot: boolean; fade: 'out' | 'inout' | 'hold' }
const VS = `attribute float size; attribute vec3 tint; attribute float frame; uniform float vh; uniform float ortho;
varying vec3 vT; varying float vF;
void main(){ vec4 mv = modelViewMatrix*vec4(position,1.); gl_Position = projectionMatrix*mv;
 float s = size*projectionMatrix[1][1]*vh*0.5; gl_PointSize = ortho>0.5 ? s : s/max(-mv.z,1e-4); vT=tint; vF=frame; }`;
const FS = `uniform sampler2D map; uniform vec2 grid; uniform vec2 cs; varying vec3 vT; varying float vF;
void main(){ vec2 uv = vec2(gl_PointCoord.x, 1.-gl_PointCoord.y); float f=floor(vF+0.5); float c=mod(f,grid.x); float r=floor(f/grid.x);
 uv = vec2(c*cs.x, 1.-(r+1.)*cs.y) + uv*cs; vec4 t = texture2D(map, uv); gl_FragColor = vec4(t.rgb*t.a*vT, 1.); }`;
class PointPool {
  parts: Particle[] = []; points: THREE.Points; geo = new THREE.BufferGeometry(); cap = 0; mat: THREE.ShaderMaterial; frames: number;
  constructor(tex: THREE.Texture, sheet: SheetDef | null, parent: THREE.Object3D) {
    const g = sheet ? [sheet.columns, sheet.rows] : [1, 1];
    const cs = sheet?.cell && sheet.pixels ? [sheet.cell / sheet.pixels, sheet.cell / sheet.pixels] : [1 / g[0], sheet?.strip ? 1 : 1 / g[1]];
    this.frames = g[0] * g[1];
    this.mat = new THREE.ShaderMaterial({ vertexShader: VS, fragmentShader: FS, uniforms: { map: { value: tex }, grid: { value: new THREE.Vector2(...g) }, cs: { value: new THREE.Vector2(...cs) }, vh: { value: 600 }, ortho: { value: 0 } }, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true });
    this.points = new THREE.Points(this.geo, this.mat); this.points.frustumCulled = false; this.points.renderOrder = 5; parent.add(this.points);
    this.grow(256);
  }
  grow(n: number) {
    this.cap = n;
    this.geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('tint', new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('size', new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('frame', new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage));
  }
  add(p: Partial<Particle> & { p: THREE.Vector3 }): Particle {
    const q: Particle = { v: new THREE.Vector3(), s0: 1, s1: 1, c: new THREE.Color(1, 1, 1), life: 0.5, age: 0, f0: 0, f1: 0, fps: 0, oneShot: false, fade: 'out', ...p, p: p.p.clone() } as Particle;
    this.parts.push(q); return q;
  }
  update(dt: number) {
    const ps = this.parts; let w = 0;
    for (let i = 0; i < ps.length; i++) { const q = ps[i]; q.age += dt; if (q.age < q.life) { q.p.addScaledVector(q.v, dt); ps[w++] = q; } }
    ps.length = w;
    if (w > this.cap) this.grow(Math.ceil(w * 1.5));
    const P = this.geo.attributes.position.array as Float32Array, T = this.geo.attributes.tint.array as Float32Array, S = this.geo.attributes.size.array as Float32Array, F = this.geo.attributes.frame.array as Float32Array;
    for (let i = 0; i < w; i++) {
      const q = ps[i], k = q.age / q.life;
      const a = q.fade === 'hold' ? 1 : q.fade === 'inout' ? Math.min(1, k * 6, (1 - k) * 3) : (k < 0.6 ? 1 : 1 - (k - 0.6) / 0.4);
      P[i * 3] = q.p.x; P[i * 3 + 1] = q.p.y; P[i * 3 + 2] = q.p.z;
      T[i * 3] = q.c.r * a; T[i * 3 + 1] = q.c.g * a; T[i * 3 + 2] = q.c.b * a;
      S[i] = q.s0 + (q.s1 - q.s0) * k;
      const n = Math.max(1, q.f1 - q.f0 + 1);
      F[i] = q.f0 + (q.oneShot ? Math.min(n - 1, Math.floor(k * n)) : Math.floor(q.age * q.fps) % n);
    }
    for (const k of ['position', 'tint', 'size', 'frame']) this.geo.attributes[k].needsUpdate = true;
    this.geo.setDrawRange(0, w);
  }
}

// ---------------- instanced beams ----------------
interface Beam { from: () => THREE.Vector3; to: (k: number) => THREE.Vector3; width: number; c: THREE.Color; core: THREE.Color; life: number; age: number; noise: number; onTick?: (to: THREE.Vector3, dt: number) => void; textured?: SheetMesh }
class BeamPool {
  beams: Beam[] = []; glow: THREE.InstancedMesh; core: THREE.InstancedMesh; cap: number;
  constructor(parent: THREE.Object3D, cap = 1024) {
    this.cap = cap;
    const g = new THREE.CylinderGeometry(1, 1, 1, 8, 1, true);
    const mk = (op: number) => { const m = new THREE.InstancedMesh(g, new THREE.MeshBasicMaterial({ blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, opacity: op }), cap); m.instanceMatrix.setUsage(THREE.DynamicDrawUsage); m.frustumCulled = false; m.count = 0; parent.add(m); m.renderOrder = 4; return m; };
    this.glow = mk(0.8); this.core = mk(1);
    this.glow.setColorAt(0, new THREE.Color()); this.core.setColorAt(0, new THREE.Color());
  }
  update(dt: number) {
    const bs = this.beams; let w = 0;
    for (const b of bs) { b.age += dt; if (b.age < b.life) bs[w++] = b; else b.textured?.release(); }
    bs.length = w;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), Y = new THREE.Vector3(0, 1, 0), c = new THREE.Color();
    let n = 0;
    for (const b of bs) {
      const k = b.age / b.life; const a = k < 0.7 ? 1 : (1 - k) / 0.3;
      const A = b.from(), B = b.to(k); b.onTick?.(B, dt);
      if (b.textured) { b.textured.placeBeam(A, B, b.width, b.age, a); continue; }
      if (n >= this.cap) continue;
      const d = B.clone().sub(A); const len = Math.max(d.length(), 1e-4);
      q.setFromUnitVectors(Y, d.divideScalar(len));
      const jitter = 1 + (b.noise ? rnd(-b.noise, b.noise) : 0);
      const mid = A.clone().lerp(B, 0.5);
      m.compose(mid, q, new THREE.Vector3(b.width * jitter, len, b.width * jitter)); this.glow.setMatrixAt(n, m);
      m.compose(mid, q, new THREE.Vector3(b.width * 0.35, len, b.width * 0.35)); this.core.setMatrixAt(n, m);
      this.glow.setColorAt(n, c.copy(b.c).multiplyScalar(a)); this.core.setColorAt(n, c.copy(b.core).multiplyScalar(a));
      n++;
    }
    this.glow.count = this.core.count = n;
    for (const im of [this.glow, this.core]) { im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true; }
  }
}

// ---------------- crossed-plane sheet meshes (textured beams, bolts, oriented animations) ----------------
class SheetMesh {
  group = new THREE.Group(); mat: THREE.MeshBasicMaterial; tex: THREE.Texture; busy = true;
  constructor(public owner: FxEngine, public name: string, base: THREE.Texture, public sheet: SheetDef) {
    this.tex = base.clone(); this.tex.needsUpdate = true;
    const cs = sheet.cell && sheet.pixels ? [sheet.cell / sheet.pixels, sheet.cell / sheet.pixels] : [1 / sheet.columns, sheet.strip ? 1 : 1 / sheet.rows];
    this.tex.repeat.set(cs[0], cs[1]); this.tex.wrapS = THREE.ClampToEdgeWrapping; this.tex.wrapT = sheet.strip ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
    this.mat = new THREE.MeshBasicMaterial({ map: this.tex, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, side: THREE.DoubleSide });
    const g = owner.planeGeo; const a = new THREE.Mesh(g, this.mat), b = new THREE.Mesh(g, this.mat);
    b.rotation.x = Math.PI / 2; this.group.add(a, b); this.group.renderOrder = 6; owner.root.add(this.group);
  }
  setFrame(i: number) {
    const s = this.sheet, n = s.columns * s.rows; const f = ((Math.floor(i) % n) + n) % n; const c = f % s.columns, r = Math.floor(f / s.columns);
    if (s.cell && s.pixels) { this.tex.offset.set(c * s.cell / s.pixels, 1 - (r + 1) * s.cell / s.pixels); return; }
    this.tex.offset.x = c / s.columns; if (!s.strip) this.tex.offset.y = 1 - (r + 1) / s.rows;
  }
  aspect() { const im: any = this.tex.image; if (!im?.width || this.sheet.cell) return 1; return (im.width / this.sheet.columns) / (im.height / this.sheet.rows); }
  /** lay along X from A toward B */
  orient(A: THREE.Vector3, B: THREE.Vector3) { const d = B.clone().sub(A); if (d.lengthSq() > 1e-12) this.group.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), d.normalize()); }
  placeBeam(A: THREE.Vector3, B: THREE.Vector3, width: number, t: number, a: number) {
    const d = B.clone().sub(A); const len = Math.max(d.length(), 1e-4);
    this.group.position.copy(A).lerp(B, 0.5); this.orient(A, B); this.group.scale.set(len, width, width);
    if (this.sheet.strip) { this.tex.repeat.x = len / (width * 4) / this.sheet.columns; this.tex.wrapS = THREE.RepeatWrapping; this.setFrame(t * 12); this.tex.offset.x -= t * 1.5; }
    this.mat.color.setScalar(a); this.group.visible = true;
  }
  release() { this.group.visible = false; this.busy = false; }
}

// ---------------- lightning ----------------
interface Arc { a: () => THREE.Vector3; b: () => THREE.Vector3; c: THREE.Color; life: number; age: number; segs: number; amp: number }
class ArcPool {
  arcs: Arc[] = []; geo = new THREE.BufferGeometry(); lines: THREE.LineSegments; cap = 0;
  constructor(parent: THREE.Object3D) { this.lines = new THREE.LineSegments(this.geo, new THREE.LineBasicMaterial({ vertexColors: true, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false })); this.lines.frustumCulled = false; parent.add(this.lines); this.grow(4096); }
  grow(n: number) { this.cap = n; this.geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3)); this.geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3), 3)); }
  update(dt: number) {
    let w = 0; for (const a of this.arcs) { a.age += dt; if (a.age < a.life) this.arcs[w++] = a; } this.arcs.length = w;
    const need = this.arcs.reduce((s, a) => s + a.segs * 2, 0); if (need > this.cap) this.grow(need * 2);
    const P = this.geo.attributes.position.array as Float32Array, C = this.geo.attributes.color.array as Float32Array; let v = 0;
    const prev = new THREE.Vector3(), cur = new THREE.Vector3();
    for (const a of this.arcs) {
      const A = a.a(), B = a.b(); const len = A.distanceTo(B); const k = a.age / a.life; const al = Math.random() < 0.15 ? 0.3 : (1 - k * k);
      prev.copy(A);
      for (let i = 1; i <= a.segs; i++) {
        cur.lerpVectors(A, B, i / a.segs); if (i < a.segs) cur.add(new THREE.Vector3(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).multiplyScalar(len * a.amp));
        for (const p of [prev, cur]) { P[v * 3] = p.x; P[v * 3 + 1] = p.y; P[v * 3 + 2] = p.z; C[v * 3] = a.c.r * al; C[v * 3 + 1] = a.c.g * al; C[v * 3 + 2] = a.c.b * al; v++; }
        prev.copy(cur);
      }
    }
    this.geo.attributes.position.needsUpdate = true; this.geo.attributes.color.needsUpdate = true; this.geo.setDrawRange(0, v);
  }
}

// ---------------- missiles ----------------
interface Missile { p: THREE.Vector3; v: THREE.Vector3; target: PointLike; speed: number; homing: number; trail: 'smoke' | 'glow'; c: THREE.Color; size: number; age: number; maxAge: number; emit: number; onHit: (p: THREE.Vector3) => void; head: Particle }

// ---------------- audio ----------------
export class FxAudio {
  ctx: AudioContext | null = null; buffers = new Map<string, Promise<AudioBuffer | null>>(); volume = 0.6; muted = false;
  constructor(public load?: (ref: string) => Promise<ArrayBuffer | null>) { }
  private ac() { if (!this.ctx) this.ctx = new AudioContext(); return this.ctx; }
  setListener(cam: THREE.Camera) {
    if (!this.ctx) return; const l = this.ctx.listener; const p = cam.getWorldPosition(new THREE.Vector3()); const f = cam.getWorldDirection(new THREE.Vector3()); const u = new THREE.Vector3(0, 1, 0).applyQuaternion(cam.getWorldQuaternion(new THREE.Quaternion()));
    if (l.positionX) { l.positionX.value = p.x; l.positionY.value = p.y; l.positionZ.value = p.z; l.forwardX.value = f.x; l.forwardY.value = f.y; l.forwardZ.value = f.z; l.upX.value = u.x; l.upY.value = u.y; l.upZ.value = u.z; }
  }
  buffer(ref: string): Promise<AudioBuffer | null> {
    if (!this.buffers.has(ref)) this.buffers.set(ref, (async () => {
      const ctx = this.ac();
      if (ref.startsWith('builtin:')) return synth(ctx, ref.slice(8));
      let data: ArrayBuffer | null = null;
      if (ref.startsWith('data:')) data = await (await fetch(ref)).arrayBuffer();
      else if (this.load) data = await this.load(ref);
      if (!data) return null;
      try { return await ctx.decodeAudioData(data.slice(0)); } catch { return null; }
    })());
    return this.buffers.get(ref)!;
  }
  /** play a sound at a world position; returns stop() */
  play(ref: string | undefined, pos: THREE.Vector3 | null, opts: { pitchVar?: number; loop?: boolean; rate?: number; gain?: number } = {}): () => void {
    if (!ref || this.muted) return () => { };
    const ctx = this.ac(); let src: AudioBufferSourceNode | null = null; let stopped = false;
    this.buffer(ref).then(buf => {
      if (!buf || stopped) return;
      src = ctx.createBufferSource(); src.buffer = buf; src.loop = !!opts.loop;
      src.playbackRate.value = (opts.rate ?? 1) * (1 + rnd(-(opts.pitchVar ?? 0), opts.pitchVar ?? 0));
      const g = ctx.createGain(); g.gain.value = this.volume * (opts.gain ?? 1);
      let node: AudioNode = src;
      if (pos) { const pn = ctx.createPanner(); pn.panningModel = 'HRTF'; pn.distanceModel = 'inverse'; pn.refDistance = 2; pn.positionX.value = pos.x; pn.positionY.value = pos.y; pn.positionZ.value = pos.z; node.connect(pn); node = pn; }
      node.connect(g).connect(ctx.destination); src.start();
    });
    return () => { stopped = true; try { src?.stop(); } catch { } };
  }
}

/** Built-in placeholder sounds, synthesised at runtime (no files, no licence). */
export const BUILTIN_SOUNDS = ['laser', 'beamloop', 'pulse', 'cannon', 'missile', 'torpedo', 'charge', 'ion', 'explosion', 'impact', 'shield'];
function synth(ctx: AudioContext, name: string): AudioBuffer {
  const sr = ctx.sampleRate; const len = { beamloop: 1, charge: 1.2, explosion: 1.4, missile: 0.9, torpedo: 0.8 }[name] ?? 0.45;
  const b = ctx.createBuffer(1, Math.floor(sr * len), sr); const d = b.getChannelData(0); let ph = 0, lp = 0;
  for (let i = 0; i < d.length; i++) {
    const t = i / sr, k = t / len; let f = 440, s = 0; const env = Math.pow(1 - k, 2);
    switch (name) {
      case 'laser': f = 1800 * Math.pow(0.15, k); ph += f / sr; s = Math.sign(Math.sin(ph * 2 * Math.PI)) * 0.4 * env; break;
      case 'beamloop': ph += (220 + 15 * Math.sin(t * 40)) / sr; s = (Math.sin(ph * 2 * Math.PI) * 0.5 + Math.sin(ph * 6 * Math.PI) * 0.2 + rnd(-0.08, 0.08)) * 0.6 * Math.min(1, t * 50, (len - t) * 50); break;
      case 'pulse': f = 900 * Math.pow(0.3, k); ph += f / sr; s = Math.sin(ph * 2 * Math.PI) * env * 0.6; break;
      case 'cannon': lp += (rnd(-1, 1) - lp) * 0.08; s = lp * 3 * Math.pow(1 - k, 4); break;
      case 'missile': lp += (rnd(-1, 1) - lp) * 0.25; s = lp * Math.min(1, t * 10) * (1 - k) * 0.9; break;
      case 'torpedo': f = 200 + 600 * k; ph += f / sr; s = Math.sin(ph * 2 * Math.PI) * Math.sin(k * Math.PI) * 0.6; break;
      case 'charge': f = 150 + 900 * k * k; ph += f / sr; s = Math.sin(ph * 2 * Math.PI) * 0.4 * Math.min(1, k * 3); break;
      case 'ion': s = (Math.random() < 0.02 ? rnd(-1, 1) : 0) + rnd(-0.2, 0.2) * Math.sin(t * 90); s *= (1 - k); break;
      case 'explosion': lp += (rnd(-1, 1) - lp) * (0.02 + 0.1 * (1 - k)); s = lp * 6 * Math.pow(1 - k, 2); break;
      case 'shield': f = 300 + 80 * Math.sin(t * 30); ph += f / sr; s = Math.sin(ph * 2 * Math.PI) * env * 0.5 + rnd(-0.1, 0.1) * env; break;
      default: lp += (rnd(-1, 1) - lp) * 0.1; s = lp * 3 * Math.pow(1 - k, 3);
    }
    d[i] = Math.max(-1, Math.min(1, s));
  }
  return b;
}

// ---------------- engine ----------------
export class FxEngine {
  root = new THREE.Group();
  planeGeo = new THREE.PlaneGeometry(1, 1);
  timeScale = 1; scale = 1;
  glow: PointPool; ring: PointPool; smoke: PointPool;
  sheetPools = new Map<string, PointPool>();
  sheetDefs = new Map<string, { def: SheetDef; tex: THREE.Texture }>();
  sheetMeshes: SheetMesh[] = [];
  beams: BeamPool; arcs: ArcPool; missiles: Missile[] = [];
  timers: { t: number; fn: () => void }[] = [];
  audio: FxAudio;
  private loops = new Set<() => void>();

  constructor(parent: THREE.Object3D, opts: { loadSound?: (ref: string) => Promise<ArrayBuffer | null> } = {}) {
    parent.add(this.root); this.root.name = 'GM_FX';
    this.glow = new PointPool(glowTex(), null, this.root); this.ring = new PointPool(ringTex(), null, this.root); this.smoke = new PointPool(smokeTex(), null, this.root);
    this.beams = new BeamPool(this.root); this.arcs = new ArcPool(this.root);
    this.audio = new FxAudio(opts.loadSound);
  }
  /** register a sprite sheet (image URL or texture) */
  addSheet(name: string, def: SheetDef, src: string | THREE.Texture) {
    const tex = typeof src === 'string' ? new THREE.TextureLoader().load(src) : src; tex.colorSpace = THREE.SRGBColorSpace;
    this.sheetDefs.set(name, { def, tex });
  }
  hasSheet(n?: string) { return !!n && this.sheetDefs.has(n); }
  private pool(name: string) { let p = this.sheetPools.get(name); if (!p) { const s = this.sheetDefs.get(name)!; p = new PointPool(s.tex, s.def, this.root); this.sheetPools.set(name, p); } return p; }
  private sheetMesh(name: string) { let m = this.sheetMeshes.find(x => !x.busy && x.name === name); if (!m) { const s = this.sheetDefs.get(name)!; m = new SheetMesh(this, name, s.tex, s.def); this.sheetMeshes.push(m); } m.busy = true; m.group.visible = false; return m; }
  after(t: number, fn: () => void) { if (t <= 0) fn(); else this.timers.push({ t, fn }); }
  setViewport(cam: THREE.Camera, heightPx: number) {
    const ortho = (cam as THREE.OrthographicCamera).isOrthographicCamera ? 1 : 0;
    for (const p of [this.glow, this.ring, this.smoke, ...this.sheetPools.values()]) { p.mat.uniforms.vh.value = heightPx; p.mat.uniforms.ortho.value = ortho; }
  }
  get liveCount() { return { beams: this.beams.beams.length, missiles: this.missiles.length, particles: this.glow.parts.length + this.smoke.parts.length + [...this.sheetPools.values()].reduce((s, p) => s + p.parts.length, 0) }; }
  clear() { this.beams.beams.forEach(b => b.textured?.release()); this.beams.beams = []; this.missiles = []; this.timers = []; this.arcs.arcs = []; for (const p of [this.glow, this.ring, this.smoke, ...this.sheetPools.values()]) p.parts = []; this.sheetMeshes.forEach(m => m.release()); this.loops.forEach(s => s()); this.loops.clear(); }

  update(realDt: number) {
    const dt = Math.min(realDt, 0.1) * this.timeScale;
    if (dt <= 0) return;
    for (const t of [...this.timers]) { t.t -= dt; if (t.t <= 0) { this.timers.splice(this.timers.indexOf(t), 1); t.fn(); } }
    this.updateMissiles(dt);
    this.beams.update(dt); this.arcs.update(dt);
    for (const p of [this.glow, this.ring, this.smoke, ...this.sheetPools.values()]) p.update(dt);
    for (const m of this.sheetMeshes) if (m.busy && m.group.userData.tick) m.group.userData.tick(dt);
  }

  // ---- primitives ----
  flash(p: THREE.Vector3, color: THREE.Color, size: number, life: number) { this.glow.add({ p, c: color, s0: size * 0.4, s1: size, life, fade: 'out' }); }
  sprite(p: THREE.Vector3, sp: SpriteRef, size: number, life: number, color = new THREE.Color(1, 1, 1), oneShot = true) {
    if (!this.hasSheet(sp.sheet)) return this.flash(p, color, size, life);
    const pool = this.pool(sp.sheet); const last = sp.last ?? pool.frames - 1;
    return pool.add({ p, c: color, s0: size, s1: size, life, f0: sp.first ?? 0, f1: last, fps: sp.fps ?? 20, oneShot, fade: 'out' });
  }
  impact(def: ImpactDef | undefined, at: THREE.Vector3, from: THREE.Vector3, sounds?: WeaponSounds, pv = 0) {
    if (!def || def.type === 'none') { if (sounds?.impact) this.audio.play(sounds.impact, at, { pitchVar: pv }); return; }
    const go = () => {
      const S = (def.size ?? 1) * this.scale, D = def.duration ?? 0.5, C = col(def.color);
      switch (def.type) {
        case 'flash': this.flash(at, C, S, D); break;
        case 'ring': if (def.sprite && this.hasSheet(def.sprite.sheet)) this.sprite(at, def.sprite, S * 2.2, D, C); else this.ring.add({ p: at, c: C, s0: S * 0.3, s1: S * 2.2, life: D }); this.flash(at, C, S * 0.6, D * 0.5); break;
        case 'animation': if (def.sprite) this.sprite(at, def.sprite, S, D, C); else this.flash(at, C, S, D); break;
        case 'orientedAnimation': this.oriented(def.sprite, from, at, S, D, C); break;
        case 'shield': this.shieldHit(at, C, S, D); break;
        case 'scorch': this.flash(at, C, S * 0.5, D * 0.3); this.smoke.add({ p: at, c: new THREE.Color(0.5, 0.5, 0.5), s0: S * 0.3, s1: S, life: D * 3 }); break;
      }
      if (sounds?.impact) this.audio.play(sounds.impact, at, { pitchVar: pv });
    };
    this.after(def.delay ?? 0, go);
  }
  oriented(sp: SpriteRef | null | undefined, from: THREE.Vector3, at: THREE.Vector3, size: number, life: number, c: THREE.Color) {
    if (!sp || !this.hasSheet(sp.sheet)) return this.flash(at, c, size, life);
    const m = this.sheetMesh(sp.sheet); const n = m.sheet.columns * m.sheet.rows; const f0 = sp.first ?? 0, f1 = sp.last ?? n - 1;
    m.orient(from, at); m.group.position.copy(at); m.group.scale.set(size * m.aspect(), size, size); m.group.visible = true; m.mat.color.copy(c);
    let age = 0; m.group.userData.tick = (dt: number) => { age += dt; const k = age / life; if (k >= 1) { m.group.userData.tick = null; m.release(); return; } m.setFrame(Math.min(f1, f0 + Math.floor(k * (f1 - f0 + 1)))); m.mat.color.copy(c).multiplyScalar(k < 0.7 ? 1 : (1 - k) / 0.3); };
  }
  shieldHit(at: THREE.Vector3, c: THREE.Color, size: number, life: number) {
    this.ring.add({ p: at, c, s0: size * 0.5, s1: size * 3, life }); this.glow.add({ p: at, c: c.clone().multiplyScalar(0.6), s0: size * 2, s1: size * 2.5, life, fade: 'inout' });
  }

  // ---- firing ----
  /** Fire a weapon. Returns the total time (s) until the effect has finished. */
  fire(req: FireRequest): number {
    if (req.effect.refLength && req.effect.refLength !== 1) req = { ...req, effect: rescale(req.effect, 1 / req.effect.refLength) };
    const e = req.effect; const em = req.emitter; const pv = req.pitchVariation ?? 0.05;
    const tgt = () => wp(req.target);
    const pts = em.points.length ? em.points : [new THREE.Vector3()];
    const S = this.scale;
    switch (em.shape) {
      case 'strip': {
        // closest strip point facing the target, after a gather glow from both ends
        const T = tgt(); let best = 0, bd = Infinity;
        pts.forEach((p, i) => { const P = wp(p); const d = P.distanceTo(T); const dir = em.dirs?.[i]; const faces = !dir || dir.dot(T.clone().sub(P)) > 0; if (faces && d < bd) { bd = d; best = i; } });
        const gt = e.gather?.time ?? 0.35; const gc = col(e.gather?.color ?? e.color);
        const P = pts.map(p => wp(p));
        for (const [startIdx, endIdx] of [[0, best], [P.length - 1, best]]) {
          if (startIdx === endIdx) continue;
          const steps = Math.abs(endIdx - startIdx);
          for (let s = 0; s <= steps; s++) { const i = startIdx + Math.sign(endIdx - startIdx) * s; this.after(gt * s / steps, () => this.flash(P[i], gc, (e.size ?? 0.1) * S * 3, gt * 0.6)); }
        }
        this.audio.play(req.sounds?.charge, P[best], { pitchVar: pv });
        this.after(gt, () => this.fireFrom(req, () => wp(pts[best])));
        return gt + this.span(e);
      }
      case 'pair': {
        const A = () => wp(pts[0]), B = () => wp(pts[1] ?? pts[0]);
        const mid = () => A().lerp(B(), 0.5);
        const width = () => A().distanceTo(B()) / 2;
        return this.fireFrom({ ...req, effect: { ...e, size: width() / S } }, mid);
      }
      case 'focus': {
        const ct = em.charge ?? e.charge?.time ?? 1; const F = () => wp(pts[0]);
        const c = col(e.charge?.color ?? e.color);
        for (const f of em.feeds ?? []) for (let i = 0; i < 2; i++) this.arcs.arcs.push({ a: () => wp(f), b: F, c, life: ct, age: 0, segs: 10, amp: 0.08 });
        this.glow.add({ p: F(), c, s0: 0.01, s1: (e.charge?.size ?? e.size ?? 0.2) * S * 4, life: ct + 0.1, fade: 'hold' });
        this.audio.play(req.sounds?.charge, F(), { pitchVar: pv });
        this.after(ct, () => this.fireFrom({ ...req, effect: { ...e, charge: undefined } }, F));
        return ct + this.span(e);
      }
      case 'array': case 'cells': {
        const n = pts.length; const iv = em.interval ?? (em.shape === 'cells' ? 0.08 : 0.04);
        const order = [...pts.keys()]; if (em.pattern === 'random') order.sort(() => Math.random() - 0.5);
        let total = 0;
        order.forEach((idx, k) => {
          const delay = em.pattern === 'all' || !em.pattern ? 0 : em.pattern === 'stagger' ? (k % 2) * iv + Math.floor(k / 2) * iv * 2 : k * iv;
          total = Math.max(total, delay);
          this.after(delay, () => this.fireFrom({ ...req, sounds: k < 6 || k % 8 === 0 ? req.sounds : { impact: req.sounds?.impact } }, () => wp(pts[idx]), em.dirs?.[idx]));
        });
        return total + this.span(e);
      }
      default: return this.fireFrom(req, () => wp(pts[0]), em.dirs?.[0]);
    }
  }
  private span(e: EffectDef) { return (e.delay ?? 0) + (e.charge?.time ?? 0) + Math.max(e.duration ?? 0.6, 1) + (e.impact?.duration ?? 0.5); }

  /** fire one shot from a single muzzle */
  fireFrom(req: FireRequest, muzzle: () => THREE.Vector3, launchDir?: THREE.Vector3): number {
    if (req.effect.refLength && req.effect.refLength !== 1) req = { ...req, effect: rescale(req.effect, 1 / req.effect.refLength) };
    const e = req.effect; const S = this.scale; const pv = req.pitchVariation ?? 0.05; const snd = req.sounds ?? {};
    const tgt = () => wp(req.target);
    const C = col(e.color), CORE = col(e.core, '#ffffff');
    const size = (e.size ?? 0.1) * S; const dur = e.duration ?? 0.6;
    const run = () => {
      const M = muzzle();
      if (e.recoil && req.onRecoil) req.onRecoil(e.recoil, M);
      if (e.recoil) this.flash(M, C, size * 4, 0.12);
      this.audio.play(snd.fire, M, { pitchVar: pv });
      switch (e.type) {
        case 'beam': {
          const rake = e.beam?.rake; const T0 = tgt(); const dir = T0.clone().sub(M).normalize();
          const side = new THREE.Vector3().crossVectors(dir, new THREE.Vector3(0, 1, 0)); if (side.lengthSq() < 1e-6) side.set(1, 0, 0); side.normalize();
          const L = (rake?.length ?? 0) * S;
          const to = (k: number) => { const T = tgt(); if (!rake || rake.path === 'none' || !L) return T; if (rake.path === 'line') return T.addScaledVector(side, (k - 0.5) * L); const a = (k - 0.5) * Math.PI * 0.8; return T.addScaledVector(side, Math.sin(a) * L / 2).addScaledVector(dir, -(1 - Math.cos(a)) * L / 4); };
          let stopLoop: (() => void) | null = null;
          if (snd.loop && dur > 0.8) { stopLoop = this.audio.play(snd.loop, M, { loop: true }); this.loops.add(stopLoop); this.after(dur, () => { stopLoop!(); this.loops.delete(stopLoop!); this.audio.play(snd.end, M); }); }
          const textured = e.sprite && this.hasSheet(e.sprite.sheet) ? this.sheetMesh(e.sprite.sheet) : undefined;
          if (textured) textured.mat.color.copy(C);
          // one glow at the beam's end that follows it (the game: a flash sprite width x 12 at the target, fading)
          const endGlow = textured ? null : this.glow.add({ p: to(0), c: C, s0: size * 12, s1: size * 9, life: dur, fade: 'out' });
          this.beams.beams.push({ from: muzzle, to, width: size, c: C, core: CORE, life: dur, age: 0, noise: e.beam?.noise ?? 0.05, textured, onTick: (T) => { endGlow?.p.copy(T); } });
          this.impact(e.impact, to(0), M, snd, pv);
          break;
        }
        case 'pulse': {
          const n = e.pulse?.count ?? 3, iv = e.pulse?.interval ?? 0.1, sp = THREE.MathUtils.degToRad(e.pulse?.spread ?? 2);
          for (let i = 0; i < n; i++) this.after(i * iv, () => {
            const T = tgt(); const off = new THREE.Vector3(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).multiplyScalar(Math.tan(sp) * T.distanceTo(muzzle()));
            this.projectile(e, muzzle(), () => T.clone().add(off), req, i > 0);
          });
          break;
        }
        case 'projectile': this.projectile(e, M, tgt, req); break;
        case 'missile': this.missile(e, M, req, launchDir); break;
        case 'ion': {
          const T = tgt(); const r = (req.targetRadius ?? 1);
          const hp = req.hullPoints?.length ? req.hullPoints : null;
          const pick = () => hp ? hp[Math.floor(Math.random() * hp.length)].clone() : T.clone().add(new THREE.Vector3(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).normalize().multiplyScalar(r * 0.8));
          this.arcs.arcs.push({ a: muzzle, b: tgt, c: C, life: Math.min(0.3, dur), age: 0, segs: 14, amp: 0.05 });
          const arcs = e.ion?.arcs ?? 6;
          for (let i = 0; i < arcs * 4; i++) this.after(rnd(0, dur), () => { const a = pick(), b = pick(); this.arcs.arcs.push({ a: () => a, b: () => b, c: C, life: rnd(0.1, 0.3), age: 0, segs: 8, amp: 0.12 }); this.flash(a, C, size * 3, 0.15); });
          this.impact(e.impact, T, M, snd, pv);
          break;
        }
        case 'animation': { const T = tgt(); if (e.sprite) this.sprite(T, e.sprite, size, dur, C); else this.flash(T, C, size, dur); this.impact(e.impact, T, M, snd, pv); break; }
        case 'none': this.impact(e.impact, tgt(), M, snd, pv); break;
      }
    };
    const delay = (e.delay ?? 0);
    if (e.charge?.time) {
      const M = muzzle(); this.audio.play(snd.charge, M, { pitchVar: pv });
      this.glow.add({ p: M, c: col(e.charge.color ?? e.color), s0: 0.01, s1: (e.charge.size ?? 1) * size * 6, life: e.charge.time, fade: 'hold' });
      this.after(delay + e.charge.time, run);
    } else this.after(delay, run);
    return delay + (e.charge?.time ?? 0) + dur + (e.impact?.duration ?? 0.5);
  }

  private projectile(e: EffectDef, from: THREE.Vector3, tgt: () => THREE.Vector3, req: FireRequest, quiet = false) {
    const S = this.scale; const C = col(e.color); const size = (e.size ?? 0.1) * S; const T = tgt();
    const dist = from.distanceTo(T); const pr = e.projectile ?? {};
    const travel = pr.travelTime ?? (pr.speed ? dist / (pr.speed * S) : (e.duration ?? 0.5));
    const v = T.clone().sub(from).divideScalar(Math.max(travel, 1e-3));
    const snd = req.sounds ?? {}; if (quiet) this.audio.play(snd.fire, from, { pitchVar: req.pitchVariation ?? 0.05 });
    if (e.sprite?.oriented && this.hasSheet(e.sprite.sheet)) {
      const m = this.sheetMesh(e.sprite.sheet); const n = m.sheet.columns * m.sheet.rows; const f0 = e.sprite.first ?? 0, f1 = e.sprite.last ?? n - 1;
      m.orient(from, T); m.group.scale.set(size, size / m.aspect(), size / m.aspect()); m.group.position.copy(from); m.group.visible = true; m.mat.color.copy(C);
      let age = 0; m.group.userData.tick = (dt: number) => { age += dt; m.group.position.addScaledVector(v, dt); m.setFrame(Math.min(f1, f0 + Math.floor(age * (e.sprite!.fps ?? 16)) % (f1 - f0 + 1))); if (age >= travel) { m.group.userData.tick = null; m.release(); } };
    } else if (e.sprite && this.hasSheet(e.sprite.sheet)) {
      const pool = this.pool(e.sprite.sheet); pool.add({ p: from, v, c: C.clone().lerp(new THREE.Color(1, 1, 1), 0.5), s0: size, s1: size, life: travel, f0: e.sprite.first ?? 0, f1: e.sprite.last ?? pool.frames - 1, fps: e.sprite.fps ?? 20, fade: 'hold' });
    } else {
      this.glow.add({ p: from, v, c: C, s0: size, s1: size, life: travel, fade: 'hold' });
      this.glow.add({ p: from, v, c: new THREE.Color(1, 1, 1), s0: size * 0.4, s1: size * 0.4, life: travel, fade: 'hold' });
    }
    if (pr.trail) { const steps = Math.min(30, Math.ceil(travel / 0.02)); for (let i = 0; i < steps; i++) this.after(travel * i / steps, () => this.glow.add({ p: from.clone().addScaledVector(v, travel * i / steps), c: C.clone().multiplyScalar(0.5), s0: size * 0.7, s1: size * 0.1, life: pr.trail! })); }
    this.after(travel, () => this.impact(e.impact, tgt(), from, snd, req.pitchVariation));
  }

  private missile(e: EffectDef, from: THREE.Vector3, req: FireRequest, launchDir?: THREE.Vector3) {
    const S = this.scale; const mi = e.missile ?? { speed: 6, homing: 1, trail: 'smoke' };
    const speed = mi.speed * S; const T = wp(req.target);
    const dir = (launchDir?.clone() ?? (mi.launchDir === 'up' ? new THREE.Vector3(0, 1, 0) : T.clone().sub(from))).normalize();
    const size = (e.size ?? 0.1) * S; const C = col(e.color);
    const head = this.glow.add({ p: from, c: C, s0: size * 2, s1: size * 2, life: 60, fade: 'hold' });
    this.missiles.push({ p: from.clone(), v: dir.multiplyScalar(speed), target: req.target, speed, homing: mi.homing, trail: mi.trail, c: C, size, age: 0, maxAge: 30, emit: 0, head,
      onHit: (p) => { head.life = 0; this.impact(e.impact, p, from, req.sounds, req.pitchVariation); } });
  }
  private updateMissiles(dt: number) {
    let w = 0; const T = new THREE.Vector3();
    for (const m of this.missiles) {
      m.age += dt; wp(m.target, T);
      const want = T.clone().sub(m.p); const d = want.length();
      if (d < m.speed * dt * 1.5 || m.age > m.maxAge) { m.onHit(m.age > m.maxAge ? m.p : T.clone()); continue; }
      const turn = Math.min(1, m.homing * dt * 3 * Math.min(1, m.age * 2));
      m.v.lerp(want.normalize().multiplyScalar(m.speed), turn).setLength(m.speed);
      m.p.addScaledVector(m.v, dt); m.head.p.copy(m.p);
      m.emit -= dt;
      if (m.emit <= 0) { m.emit = 0.03; if (m.trail === 'smoke') this.smoke.add({ p: m.p, v: new THREE.Vector3(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).multiplyScalar(m.size * 0.5), c: new THREE.Color(0.8, 0.8, 0.8), s0: m.size * 1.5, s1: m.size * 5, life: 0.9 }); else this.glow.add({ p: m.p, c: m.c.clone().multiplyScalar(0.6), s0: m.size * 1.5, s1: m.size * 0.2, life: 0.4 }); }
      this.missiles[w++] = m;
    }
    this.missiles.length = w;
  }
}
