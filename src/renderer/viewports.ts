// Four views on one WebGL canvas: Main (perspective orbit) + Front/Top/Right orthographic.
import * as THREE from 'three';

export type ViewKind = 'main' | 'front' | 'top' | 'right';
/** the side a small view looks from */
export type ViewDir = 'front' | 'right' | 'left' | 'aft' | 'top' | 'bottom';
export interface View {
  kind: ViewKind; el: HTMLElement; camera: THREE.Camera; dir: ViewDir; textured: boolean;
  target: THREE.Vector3; dist: number; yaw: number; pitch: number; zoom: number;
}
// camera offset direction and up for each side. glTF axes: forward -Z, up +Y, right +X.
export const DIRS: Record<ViewDir, [THREE.Vector3, THREE.Vector3]> = {
  front: [new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 1, 0)],
  aft: [new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0)],
  right: [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0)],
  left: [new THREE.Vector3(-1, 0, 0), new THREE.Vector3(0, 1, 0)],
  top: [new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, -1)],
  bottom: [new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, 0, -1)],
};
export const DIR_LABEL: Record<ViewDir, string> = { front: 'Front', right: 'Right', left: 'Left', aft: 'Aft', top: 'Top', bottom: 'Bottom' };
/** the side each small view starts on (and goes back to with Reset) */
export const DEFAULT_DIR: Record<Exclude<ViewKind, 'main'>, ViewDir> = { front: 'front', top: 'top', right: 'right' };

export class Viewports {
  renderer: THREE.WebGLRenderer;
  views: View[] = [];
  size = 1; // model radius
  center = new THREE.Vector3();
  onRender: ((v: View) => void) | null = null;

  constructor(public canvas: HTMLCanvasElement, els: Record<ViewKind, HTMLElement>) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.setScissorTest(true);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    for (const k of ['main', 'front', 'top', 'right'] as ViewKind[]) {
      const cam = k === 'main' ? new THREE.PerspectiveCamera(45, 1, 0.001, 1e5) : new THREE.OrthographicCamera(-1, 1, 1, -1, -1e5, 1e5);
      this.views.push({ kind: k, el: els[k], camera: cam, dir: k === 'main' ? 'front' : DEFAULT_DIR[k], textured: true, target: new THREE.Vector3(), dist: 3, yaw: 0.8, pitch: 0.4, zoom: 1 });
    }
  }
  get main() { return this.views[0]; }
  view(k: ViewKind) { return this.views.find(v => v.kind === k)!; }

  /** model extents (box size), used to fit each small view to the model's outline as seen from that side */
  extent = new THREE.Vector3(2, 2, 2);
  frame(box: THREE.Box3) {
    if (box.isEmpty()) box = new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
    box.getCenter(this.center); this.size = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1e-3);
    box.getSize(this.extent); this.extent.max(new THREE.Vector3(1e-3, 1e-3, 1e-3));
    for (const v of this.views) this.reset(v);
  }
  /** Half the visible height of a small view at zoom 1, so the model's projected outline fills it with a small margin. */
  fitHalf(v: View, aspect: number) {
    const e = this.extent; const d = v.dir;
    const [w, h] = d === 'front' || d === 'aft' ? [e.x, e.y] : d === 'top' || d === 'bottom' ? [e.x, e.z] : [e.z, e.y];
    return Math.max(h / 2, w / 2 / Math.max(aspect, 1e-3)) * 1.08;
  }
  reset(v: View) { v.target.copy(this.center); v.zoom = 1; v.dist = this.size * 2.8; if (v.kind === 'main') { v.yaw = 0.8; v.pitch = 0.4; } }
  /** Reset button of a small view: back to its starting side, textured, fitted to the model. */
  resetAll(v: View) { if (v.kind !== 'main') v.dir = DEFAULT_DIR[v.kind]; v.textured = true; this.reset(v); }
  /** Look from another side; keeps the zoom when the outline size is the same. */
  setDir(v: View, d: ViewDir) { if (v.kind === 'main') return; v.dir = d; v.target.copy(this.center); }

  /** Double-click a small view: put the main camera on that axis. */
  mainFrom(v: View) {
    if (v.kind === 'main') return;
    const d = this.dirOf(v);
    const m = this.main; m.target.copy(v.target);
    m.pitch = Math.asin(THREE.MathUtils.clamp(d.y, -0.999, 0.999)); m.yaw = Math.atan2(d.x, d.z);
    if (Math.abs(d.y) > 0.99) m.yaw = 0;
  }
  dirOf(v: View) { return DIRS[v.dir][0].clone(); }

  updateCamera(v: View, w: number, h: number) {
    if (v.kind === 'main') {
      const c = v.camera as THREE.PerspectiveCamera; c.aspect = w / h;
      const off = new THREE.Vector3(Math.sin(v.yaw) * Math.cos(v.pitch), Math.sin(v.pitch), Math.cos(v.yaw) * Math.cos(v.pitch)).multiplyScalar(v.dist);
      c.position.copy(v.target).add(off); c.up.set(0, 1, 0); c.lookAt(v.target);
      c.near = v.dist / 1000; c.far = v.dist * 1000; c.updateProjectionMatrix();
    } else {
      const c = v.camera as THREE.OrthographicCamera; const d = DIRS[v.dir];
      const a = w / h; const half = this.fitHalf(v, a) / v.zoom;
      c.left = -half * a; c.right = half * a; c.top = half; c.bottom = -half;
      c.position.copy(v.target).addScaledVector(d[0], this.size * 10);
      c.up.copy(d[1]); c.lookAt(v.target); c.updateProjectionMatrix();
    }
  }

  render(scene: THREE.Scene, overlay: THREE.Scene, setTextured: (on: boolean) => void) {
    const r = this.renderer; const cr = this.canvas.getBoundingClientRect();
    const W = Math.floor(cr.width), H = Math.floor(cr.height);
    if (this.canvas.width !== Math.floor(W * r.getPixelRatio())) r.setSize(W, H, false);
    r.setClearColor(0x15181d); r.setScissor(0, 0, W, H); r.setViewport(0, 0, W, H); r.clear();
    for (const v of this.views) {
      const b = v.el.getBoundingClientRect();
      const x = b.left - cr.left, y = cr.bottom - b.bottom, w = b.width, h = b.height;
      if (w < 2 || h < 2) continue;
      this.updateCamera(v, w, h);
      r.setViewport(x, y, w, h); r.setScissor(x, y, w, h);
      r.setClearColor(v.kind === 'main' ? 0x0b0d12 : 0x1b1f26); r.clear();
      setTextured(v.textured);
      this.onRender?.(v);
      r.autoClear = false; r.render(scene, v.camera); r.clearDepth(); r.render(overlay, v.camera); r.autoClear = true;
    }
  }

  /** Mouse position inside a view element -> NDC */
  ndc(v: View, e: MouseEvent) { const b = v.el.getBoundingClientRect(); return new THREE.Vector2(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1); }
  ray(v: View, e: MouseEvent) { const rc = new THREE.Raycaster(); rc.setFromCamera(this.ndc(v, e), v.camera); return rc; }
  /** world point under the mouse on the plane through `through` facing the view */
  planePoint(v: View, e: MouseEvent, through: THREE.Vector3) {
    const rc = this.ray(v, e); const n = v.camera.getWorldDirection(new THREE.Vector3());
    const p = new THREE.Vector3(); return rc.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(n, through), p) ? p : through.clone();
  }
  /** world units per pixel (for panning) */
  unitsPerPx(v: View) {
    const b = v.el.getBoundingClientRect(); const h = b.height || 1;
    if (v.kind === 'main') return 2 * v.dist * Math.tan(THREE.MathUtils.degToRad(22.5)) / h;
    return (this.fitHalf(v, (b.width || 1) / h) * 2 / v.zoom) / h;
  }
  pan(v: View, dx: number, dy: number) {
    const u = this.unitsPerPx(v); const cam = v.camera; cam.updateMatrixWorld();
    const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0), up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
    v.target.addScaledVector(right, -dx * u).addScaledVector(up, dy * u);
  }
  wheel(v: View, dy: number) { const f = Math.exp(dy * 0.0015); if (v.kind === 'main') v.dist *= f; else v.zoom /= f; }
  orbit(v: View, dx: number, dy: number) { v.yaw -= dx * 0.008; v.pitch = THREE.MathUtils.clamp(v.pitch + dy * 0.008, -1.55, 1.55); }
}
