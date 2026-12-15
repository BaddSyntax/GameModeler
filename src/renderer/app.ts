// GameModeler editor UI.
import * as THREE from 'three';
import { GMDocument, gm, kindOf, setWorld } from '../core/doc';
import { Profile, DEFAULT_PROFILE, normaliseProfile, HARDPOINT_TYPES, HardpointType, detectProfile, HARDPOINT_COLOURS } from '../core/profile';
import { parseGlb, exportGlb, loadGlbIntoDoc } from '../core/gltf-io';
import { validate } from '../core/validate';
import { Viewports, View, ViewKind, ViewDir, DIR_LABEL, DEFAULT_DIR } from './viewports';
import { runTests } from './tests';

declare global { interface Window { host: any; gmApp: any } }
const host = window.host;
const $ = (s: string) => document.querySelector(s) as HTMLElement;
const h = (tag: string, attrs: any = {}, ...kids: (Node | string)[]) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) { if (k.startsWith('on')) (e as any)[k] = v; else if (v !== undefined && v !== false) e.setAttribute(k, String(v)); }
  e.append(...kids);
  if (tag === 'button' && !e.title) { const t = buttonTip(e.textContent ?? ''); if (t) e.title = t; }   // every button gets a mouse-over tip
  return e;
};
/** Mouse-over text for buttons that do not set their own title. */
const BUTTON_TIPS: Record<string, string> = {
  'Open': 'Open a model file (.glb, .gltf, game formats…)',
  'Save .glb': 'Save the model for the game, with hardpoint names in the profile\'s style',
  'Save project': 'Save everything as a GameModeler project (.gmproj.glb) to keep working on later',
  'Undo': 'Undo the last change (Ctrl+Z)', 'Redo': 'Redo the change you undid (Ctrl+Y)',
  'Select': 'Click to select points and pieces; drag a selected item in a small view to move it',
  'Add': 'Add hardpoints of the chosen type: the point sticks to the hull, left-click places it',
  'Snap': 'Snap moved points to the hull surface',
  'Validate': 'Check the model for problems (missing names, duplicate points…)',
  'Import': 'Import the ticked parts into this model', 'Cancel': 'Close without doing anything', 'Close': 'Close this window',
  'Re-apply': 'Put the selected pieces back into the part they belong to',
  'Ungroup': 'Break the selected part or turret back into loose pieces',
  'Delete': 'Delete the selected items (Undo brings them back)',
  'Attach': 'Attach the selected items to the chosen part (they move with it)',
  'Assign to selected': 'Give the selected Weapon points the chosen weapon',
  'Assign to all': 'Give every Weapon point the chosen weapon',
  'Make emitter': 'Change how the selected weapon point emits (point, line, arc…)',
  'Apply + fire': 'Apply the edited effect and fire it at the target',
  'Fire': 'Fire this Weapon point at the pink target ball',
  'Set…': 'Choose a sound file for this part of the weapon\'s firing',
  'Rename': 'Rename the folder', 'Rename…': 'Rename the folder and the files named after it (F2)',
  'LOD from selection': 'Make a lower-detail level (LOD) from the selected pieces',
  'LOD from file…': 'Add a lower-detail level (LOD) from another model file',
  '▶': 'Play this animation', '✕': 'Delete this animation', 'Stop / reset': 'Stop the animation and put the parts back',
  'Add to animation': 'Add a move/turn of the selected parts to the named animation',
  'Choose texture + apply': 'Pick an image and project it onto the selected part or pieces',
  'Re-project only': 'Project the last texture again with the current projection settings',
};
function buttonTip(text: string): string {
  text = text.trim();
  if (BUTTON_TIPS[text]) return BUTTON_TIPS[text];
  let m = /^(\w+) (\d+)$/.exec(text);
  if (m && (HARDPOINT_TYPES as readonly string[]).includes(m[1])) return `Show the ${m[2]} ${m[1]} hardpoint(s) (only one type is drawn at a time; Left/Right arrows switch)`;
  m = /^\+ Add (\w+)$/.exec(text); if (m) return `Add a ${m[1]} hardpoint: move over the model, it sticks to the hull, left-click places it`;
  if (/^Adding /.test(text)) return 'Stop adding points (Esc)';
  return text ? text.replace(/[…:]+$/, '') : '';
}

export const TYPE_COLORS = HARDPOINT_COLOURS;
declare const __GM_BUILD__: number, __GM_VERSION__: string, __GM_BUILT_AT__: string;

// ---------------- state ----------------
const doc = new GMDocument();
let profiles: Profile[] = [DEFAULT_PROFILE];
let profile: Profile = DEFAULT_PROFILE;
let paths: any = {};
let selection: THREE.Object3D[] = [];
let mode: 'select' | 'add' = 'select';
let listType: HardpointType = 'Weapon';
let snap = true;
let clipboard: THREE.Object3D[] = [];
let currentFile = '';
const show = { wire: false, hardpoints: true, parts: false };
const SHOW_LABEL: Record<string, [string, string]> = { wire: ['wireframe', 'Draw the model as wireframe'], hardpoints: ['hardpoints', 'Show the hardpoint markers'], parts: ['part colours', 'Colour every part / piece differently instead of the textures'] };

const scene = new THREE.Scene();
scene.add(new THREE.HemisphereLight(0xffffff, 0x404050, 1.2));
const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(3, 5, 4); scene.add(sun);
scene.add(doc.root);
const overlay = new THREE.Scene();
const markers = new Map<string, THREE.Object3D>();
const boxHelpers: THREE.BoxHelper[] = [];

const els: any = {}; document.querySelectorAll('.view').forEach(e => els[(e as HTMLElement).dataset.v!] = e);
const vp = new Viewports($('#gl') as HTMLCanvasElement, els);

function status(s: string) { $('#status').textContent = s; }

// ---------------- markers ----------------
const markerGeo = new THREE.SphereGeometry(1, 10, 8);
function rebuildMarkers() {
  for (const m of markers.values()) overlay.remove(m); markers.clear();
  for (const o of doc.hardpoints()) {
    const g = gm(o); const col = TYPE_COLORS[g.type] ?? 0xffffff;
    const grp = new THREE.Group();
    const s = new THREE.Mesh(markerGeo, new THREE.MeshBasicMaterial({ color: col, depthTest: false, transparent: true, opacity: 0.9 }));
    grp.add(s);
    const dir = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -4)]), new THREE.LineBasicMaterial({ color: col, depthTest: false }));
    grp.add(dir);
    grp.userData.target = o; grp.userData.type = g.type; grp.renderOrder = 10;
    overlay.add(grp); markers.set(o.uuid, grp);
  }
  // sub-points (strip/feeds/cells)
  doc.all(o => kindOf(o) === 'subpoint').forEach(o => {
    let hp: THREE.Object3D | null = o.parent; while (hp && kindOf(hp) !== 'hardpoint') hp = hp.parent;
    const t = hp ? gm(hp).type : 'Weapon';
    const s = new THREE.Mesh(markerGeo, new THREE.MeshBasicMaterial({ color: new THREE.Color(TYPE_COLORS[t] ?? 0xffffff).lerp(new THREE.Color(0xffffff), 0.45), depthTest: false }));
    s.userData.target = o; s.userData.sub = true; s.userData.type = t; overlay.add(s); markers.set(o.uuid, s);
  });
  for (const b of boxHelpers) overlay.remove(b); boxHelpers.length = 0;
  for (const o of selection) if (kindOf(o) !== 'hardpoint' && kindOf(o) !== 'subpoint') { const b = new THREE.BoxHelper(o, 0x4fa3ff); (b.material as any).depthTest = false; overlay.add(b); boxHelpers.push(b); }
}
function syncMarkers(v: View) {
  // keep markers a constant screen size
  for (const m of markers.values()) {
    const t = m.userData.target as THREE.Object3D;
    if (!t.parent) { m.visible = false; continue; }
    t.updateWorldMatrix(true, false);
    t.matrixWorld.decompose(m.position, m.quaternion, new THREE.Vector3());
    const px = vp.unitsPerPx(v) * (v.kind === 'main' ? m.position.distanceTo(v.camera.position) / v.dist : 1);
    const sel = selection.includes(t);
    m.scale.setScalar(px * (sel ? 6 : 4) * (m.userData.sub ? 0.7 : 1));
    // only one hardpoint type at a time: the type picked in the Hardpoints tabs
    m.visible = show.hardpoints && m.userData.type === listType;
    const mat = ((m as any).children?.[0] ?? m).material as THREE.MeshBasicMaterial; mat.opacity = sel ? 1 : 0.75;
  }
  for (const g of ghost.children) {
    const px = vp.unitsPerPx(v) * (v.kind === 'main' ? g.position.distanceTo(v.camera.position) / v.dist : 1);
    g.scale.setScalar(px * 5);
  }
  for (const b of boxHelpers) b.update();
}

// callout line + label for the selected hardpoint in every view
function drawCallouts() {
  for (const v of vp.views) {
    let svg = v.el.querySelector('svg') as SVGSVGElement | null;
    if (!svg) { svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); v.el.append(svg); }
    const b = v.el.getBoundingClientRect(); let out = '';
    for (const o of selection.slice(0, 8)) {
      if (kindOf(o) !== 'hardpoint') continue;
      const p = o.getWorldPosition(new THREE.Vector3()).project(v.camera);
      const x = (p.x + 1) / 2 * b.width, y = (1 - p.y) / 2 * b.height;
      const lx = x + 40, ly = y - 30;
      out += `<line x1="${x}" y1="${y}" x2="${lx}" y2="${ly}" stroke="#ffd060"/><text x="${lx + 3}" y="${ly - 2}" fill="#ffd060" font-size="11">${gm(o).id}${gm(o).name ? ' ' + gm(o).name : ''}</text>`;
    }
    svg.innerHTML = out;
  }
}

// ---------------- render loop ----------------
let texturedState = true;
const savedMaps = new WeakMap<THREE.Material, any>();
function setTextured(on: boolean) {
  if (on === texturedState) return; texturedState = on;
  doc.root.traverse(o => { const ms = (o as THREE.Mesh).material; if (!ms) return; for (const m of (Array.isArray(ms) ? ms : [ms]) as any[]) {
    if (!on) { savedMaps.set(m, m.map); m.map = null; } else if (savedMaps.has(m)) m.map = savedMaps.get(m); m.needsUpdate = true; } });
}
let lastT = performance.now(); export let fps = 0; let frames = 0, fpsT = 0;
export const frameHooks: ((dt: number, t: number) => void)[] = [];
function loop() {
  const t = performance.now(); const dt = (t - lastT) / 1000; lastT = t;
  frames++; fpsT += dt; if (fpsT > 0.5) { fps = frames / fpsT; frames = 0; fpsT = 0; }
  for (const f of frameHooks) f(dt, t / 1000);
  vp.onRender = syncMarkers;
  withPartColours(() => vp.render(scene, overlay, setTextured));
  drawCallouts();
  requestAnimationFrame(loop);
}

// ---------------- picking & mouse ----------------
function pickMarker(v: View, e: MouseEvent): THREE.Object3D | null {
  const b = v.el.getBoundingClientRect(); let best: THREE.Object3D | null = null, bd = 9;
  for (const m of markers.values()) {
    if (!m.visible) continue; const p = m.position.clone().project(v.camera);
    const d = Math.hypot((p.x + 1) / 2 * b.width - (e.clientX - b.left), (1 - p.y) / 2 * b.height - (e.clientY - b.top));
    if (d < bd) { bd = d; best = m.userData.target; }
  }
  return best;
}
function pickMesh(v: View, e: MouseEvent) { const hit = vp.ray(v, e).intersectObjects(doc.meshes(), false)[0]; return hit ?? null; }
function topPart(o: THREE.Object3D): THREE.Object3D { let p: THREE.Object3D | null = o, best = o; while (p && p !== doc.root) { if (kindOf(p) === 'part' || kindOf(p) === 'turret') best = p; p = p.parent; } return best; }

function select(objs: THREE.Object3D[], add = false) {
  selection = add ? [...new Set([...selection, ...objs])] : objs;
  // selecting a hardpoint shows its type (only one type is drawn at a time)
  const hp = objs.find(o => kindOf(o) === 'hardpoint'); if (hp) listType = gm(hp).type;
  rebuildMarkers(); renderPanels();
}

let drag: { v: View; button: number; x: number; y: number; moved: boolean; moving?: { start: THREE.Vector3; orig: Map<THREE.Object3D, THREE.Vector3> } } | null = null;
function installMouse() {
  for (const v of vp.views) {
    const el = v.el;
    // view toolbar
    const bar = h('div', { class: 'vbar' });
    if (v.kind !== 'main') {
      // pick the side this view looks from, textures on/off, Reset = back to this view's defaults
      const dirBtns = {} as Record<ViewDir, HTMLElement>;
      const tex = h('button', { class: 'on', title: 'Show textures in this view (off = plain shading)', onclick: () => { v.textured = !v.textured; sync(); } }, 'Tex');
      const sync = () => { for (const d of Object.keys(dirBtns) as ViewDir[]) dirBtns[d].classList.toggle('on', v.dir === d); tex.classList.toggle('on', v.textured); };
      for (const d of ['front', 'right', 'left', 'aft', 'top', 'bottom'] as ViewDir[]) {
        dirBtns[d] = h('button', { title: `Look at the model from the ${DIR_LABEL[d].toLowerCase()}`, onclick: () => { vp.setDir(v, d); sync(); } }, DIR_LABEL[d]);
        bar.append(dirBtns[d]);
      }
      bar.append(tex, h('button', { title: `Back to the defaults: ${DIR_LABEL[DEFAULT_DIR[v.kind]]} side, textured, whole model in view`, onclick: () => { vp.resetAll(v); sync(); } }, 'Reset'));
      sync();
    } else {
      bar.append(h('b', {}, 'Main '), h('button', { title: 'Put the camera back to the starting angle with the whole model in view', onclick: () => vp.reset(v) }, 'Reset'));
      for (const k of Object.keys(show) as (keyof typeof show)[]) {
        const b = h('button', { class: show[k] ? 'on' : '', title: SHOW_LABEL[k][1], onclick: () => { show[k] = !show[k]; b.classList.toggle('on', show[k]); applyShow(); if (k === 'parts') renderPanels(); } }, SHOW_LABEL[k][0]); bar.append(b);
        showButtons[k] = b;
      }
    }
    el.append(bar);
    el.addEventListener('contextmenu', e => e.preventDefault());
    el.addEventListener('wheel', e => { e.preventDefault(); vp.wheel(v, e.deltaY); }, { passive: false });
    el.addEventListener('dblclick', () => { if (v.kind !== 'main') vp.mainFrom(v); });
    el.addEventListener('mousedown', e => {
      if ((e.target as HTMLElement).tagName === 'BUTTON') return;
      drag = { v, button: e.button, x: e.clientX, y: e.clientY, moved: false };
      if (e.button === 0 && mode === 'select' && !e.ctrlKey && !e.shiftKey) {
        const mk = pickMarker(v, e); const mh = mk ? null : pickMesh(v, e);
        const target = mk ?? (mh ? topPart(mh.object) : null);
        if (target && selection.includes(target) && (v.kind !== 'main' || e.altKey)) {
          const start = vp.planePoint(v, e, target.getWorldPosition(new THREE.Vector3()));
          drag.moving = { start, orig: new Map(selection.map(o => [o, o.getWorldPosition(new THREE.Vector3())])) };
        }
      }
    });
  }
  window.addEventListener('mousemove', e => {
    if (!drag) {
      if (mode === 'add') { const v = vp.views.find(v => v.el.contains(e.target as Node)); if (v) updateGhost(v, e); else ghost.visible = false; }
      return;
    }
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (drag.moving) {
      const d = vp.planePoint(drag.v, e, drag.moving.start).sub(drag.moving.start);
      for (const [o, p] of drag.moving.orig) setWorld(o, p.clone().add(d));
      return;
    }
    if (drag.button === 2 || drag.button === 1) vp.pan(drag.v, dx, dy);
    else if (drag.button === 0 && drag.v.kind === 'main') vp.orbit(drag.v, dx, dy);
    drag.x = e.clientX; drag.y = e.clientY;
  });
  window.addEventListener('mouseup', e => {
    if (!drag) return; const d = drag; drag = null;
    if (d.moving) {
      if (!d.moved) { for (const [o, p] of d.moving.orig) setWorld(o, p); }
      else {
        // put back, then commit as one undoable move (snap hardpoints to the hull if enabled)
        const finals = [...d.moving.orig.keys()].map(o => o.getWorldPosition(new THREE.Vector3()));
        const objs = [...d.moving.orig.keys()];
        objs.forEach(o => setWorld(o, d.moving!.orig.get(o)!));
        doc.edit('Move', () => objs.forEach((o, i) => setWorld(o, snapPoint(o, finals[i], d.v))));
        return;
      }
    }
    if (d.moved || d.button !== 0) return;
    click(d.v, e);
  });
  window.addEventListener('keydown', e => {
    if ((e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'TEXTAREA') return;
    if (e.ctrlKey && e.key === 'z') { doc.undo(); select(selection.filter(o => o.parent)); }
    else if (e.ctrlKey && (e.key === 'y' || (e.shiftKey && e.key === 'Z'))) { doc.redo(); select(selection.filter(o => o.parent)); }
    else if (e.key === 'Delete') { doc.delete(selection); select([]); }
    else if (e.ctrlKey && e.key === 'c') { clipboard = doc.copy(selection); status(`Copied ${clipboard.length}`); }
    else if (e.ctrlKey && e.key === 'v') { select(doc.paste(clipboard, new THREE.Vector3(vp.size * 0.05, 0, 0))); }
    else if (e.key === 'm') select(doc.mirror(selection));
    else if (e.key === 'Escape') setMode('select');
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !(window.gmApp as any).explorer?.running && (e.target as HTMLElement).tagName !== 'SELECT') {
      e.preventDefault(); stepList(e.key);
    }
  });
}
/** Up/Down: previous/next hardpoint in the list; Left/Right: previous/next hardpoint type. */
function stepList(key: string) {
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const i = HARDPOINT_TYPES.indexOf(listType), n = HARDPOINT_TYPES.length;
    listType = HARDPOINT_TYPES[(i + (key === 'ArrowRight' ? 1 : n - 1)) % n];
    const first = doc.hardpoints(listType)[0]; select(first ? [first] : []); return;
  }
  const list = doc.hardpoints(listType); if (!list.length) return;
  const cur = list.findIndex(o => selection.includes(o));
  const next = cur < 0 ? (key === 'ArrowDown' ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, cur + (key === 'ArrowDown' ? 1 : -1)));
  select([list[next]]);
  document.querySelector('#hpList .sel')?.scrollIntoView({ block: 'nearest' });
}

// ---------------- add mode: a ghost point sticks to the hull under the mouse; left-click places it ----------------
const mirrorAdd = { lr: false, ud: false };
const ghost = new THREE.Group(); ghost.visible = false; ghost.renderOrder = 11; overlay.add(ghost);
type AddCand = { pos: THREE.Vector3; n: THREE.Vector3; quat?: THREE.Quaternion; parent?: THREE.Object3D; floating: boolean };
const FWD = new THREE.Vector3(0, 0, -1);
function surfaceAt(v: View, e: MouseEvent): AddCand {
  const hit = pickMesh(v, e);
  if (hit) {
    const n = hit.face!.normal.clone().transformDirection(hit.object.matrixWorld);
    if (n.dot(hit.point.clone().sub(vp.ray(v, e).ray.origin)) > 0) n.negate();   // face toward the viewer
    return snap ? { pos: hit.point.clone(), n, quat: new THREE.Quaternion().setFromUnitVectors(FWD, n), parent: partOf(hit.object), floating: false }
      : { pos: hit.point.clone(), n, parent: partOf(hit.object), floating: false };
  }
  const n = v.camera.getWorldDirection(new THREE.Vector3()).negate();
  return { pos: vp.planePoint(v, e, vp.center), n, floating: true };
}
/** Re-stick a mirrored point to the hull: cast back along its (mirrored) normal and take the nearest surface. */
function stick(p: THREE.Vector3, n: THREE.Vector3): AddCand {
  const r = vp.size;
  const rc = new THREE.Raycaster(p.clone().addScaledVector(n, r * 0.25), n.clone().negate(), 0, r * 0.6);
  const hits = rc.intersectObjects(doc.meshes(), false);
  let best: THREE.Intersection | null = null, bd = r * 0.3;
  for (const h of hits) { const d = h.point.distanceTo(p); if (d < bd) { bd = d; best = h; } }
  if (best) {
    const hn = best.face!.normal.clone().transformDirection(best.object.matrixWorld); if (hn.dot(n) < 0) hn.negate();
    return { pos: best.point.clone(), n: hn, quat: new THREE.Quaternion().setFromUnitVectors(FWD, hn), parent: partOf(best.object), floating: false };
  }
  return { pos: p, n, quat: new THREE.Quaternion().setFromUnitVectors(FWD, n), floating: false };
}
/** Centre of the model's meshes in model (root) space: the mirror planes go through it. */
function modelCentreLocal() {
  const b = new THREE.Box3(); doc.meshes().forEach(m => b.expandByObject(m));
  return b.isEmpty() ? new THREE.Vector3() : doc.root.worldToLocal(b.getCenter(new THREE.Vector3()));
}
/** The point under the mouse plus its mirror copies: left/right across the model's centreline,
 *  up/down across the model's middle (both through the meshes' bounding-box centre). */
function addCandidates(v: View, e: MouseEvent): AddCand[] {
  const base = surfaceAt(v, e); const out = [base];
  if (!mirrorAdd.lr && !mirrorAdd.ud) return out;
  const root = doc.root; root.updateMatrixWorld(true);
  const rq = root.getWorldQuaternion(new THREE.Quaternion()), rqi = rq.clone().invert();
  const lp = root.worldToLocal(base.pos.clone()), ln = base.n.clone().applyQuaternion(rqi);
  const mc = modelCentreLocal(); const cy = mc.y;
  const flips: [boolean, boolean][] = [];
  if (mirrorAdd.lr) flips.push([true, false]);
  if (mirrorAdd.ud) flips.push([false, true]);
  if (mirrorAdd.lr && mirrorAdd.ud) flips.push([true, true]);
  for (const [fx, fy] of flips) {
    const p = lp.clone(), n = ln.clone();
    if (fx) { p.x = 2 * mc.x - p.x; n.x = -n.x; }
    if (fy) { p.y = 2 * cy - p.y; n.y = -n.y; }
    const wp = root.localToWorld(p), wn = n.applyQuaternion(rq).normalize();
    const c = base.floating ? { pos: wp, n: wn, floating: true } : stick(wp, wn);
    if (out.some(o => o.pos.distanceTo(c.pos) < vp.size * 0.01)) continue;   // on the mirror line: no duplicate
    out.push(c);
  }
  return out;
}
const ghostGeo = new THREE.SphereGeometry(1, 12, 8);
function updateGhost(v: View, e: MouseEvent) {
  const cands = addCandidates(v, e); const col = TYPE_COLORS[listType] ?? 0xffffff;
  while (ghost.children.length < cands.length) {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(ghostGeo, new THREE.MeshBasicMaterial({ color: col, depthTest: false, transparent: true, opacity: 0.55 })));
    g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -5)]), new THREE.LineBasicMaterial({ color: col, depthTest: false })));
    ghost.add(g);
  }
  ghost.children.forEach((g, i) => {
    const c = cands[i]; g.visible = !!c; if (!c) return;
    g.position.copy(c.pos); g.quaternion.setFromUnitVectors(FWD, c.n);
    g.children.forEach(k => ((k as any).material as THREE.MeshBasicMaterial).color.setHex(col));
    ((g.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity = i === 0 ? 0.7 : 0.4;
  });
  ghost.visible = true;
}
function setMode(m: 'select' | 'add') {
  mode = m; ghost.visible = false;
  if (m === 'add') status(`Add ${listType}: move over the model (the point sticks to the hull), left-click to place. Esc or Select to stop.`);
  renderToolbar(); renderPanels();
}

/** Snap a hardpoint to the closest hull surface point along the view ray (unless floating). */
function snapPoint(o: THREE.Object3D, p: THREE.Vector3, v: View) {
  if (!snap || kindOf(o) !== 'hardpoint' || gm(o).floating) return p;
  const dir = v.camera.getWorldDirection(new THREE.Vector3());
  const rc = new THREE.Raycaster(p.clone().addScaledVector(dir, -vp.size * 10), dir);
  const hit = rc.intersectObjects(doc.meshes(), false)[0];
  return hit ? hit.point : p;
}

function click(v: View, e: MouseEvent) {
  if (mode === 'add') {
    const cands = addCandidates(v, e);
    // bay points / hatches carry on in the same bay (or hatch label) as the selected or last point of this type
    const like = (selection[0] && gm(selection[0])?.type === listType ? selection[0] : doc.hardpoints(listType).at(-1));
    const inherit: any = like ? ('bay' in gm(like) ? { bay: gm(like).bay } : 'label' in gm(like) ? { label: gm(like).label } : {}) : {};
    const added = doc.addHardpoints(listType, cands.map(c => ({ pos: c.pos, quat: c.quat, parent: c.parent, fields: { ...inherit, ...(c.floating ? { floating: true } : {}) } })));
    select(added);
    status(`Added ${added.map(o => gm(o).id).join(', ')}. Keep clicking to add more; Esc or Select to stop.`);
    return;
  }
  const mk = pickMarker(v, e);
  if (mk) { select([mk], e.shiftKey || e.ctrlKey); return; }
  const hit = pickMesh(v, e);
  if (!hit) { if (!e.shiftKey && !e.ctrlKey) select([]); return; }
  if (e.ctrlKey) { // pieces
    const o = hit.object; selection = selection.includes(o) ? selection.filter(s => s !== o) : [...selection, o]; select(selection); return;
  }
  select([topPart(hit.object)], e.shiftKey);
}
function partOf(o: THREE.Object3D) { let p: THREE.Object3D | null = o; while (p && p !== doc.root) { if (kindOf(p) === 'part' || kindOf(p) === 'turret') return p; p = p.parent; } return undefined; }

function applyShow() {
  doc.root.traverse(o => { const ms = (o as THREE.Mesh).material; if (ms) for (const m of (Array.isArray(ms) ? ms : [ms]) as any[]) m.wireframe = show.wire; });
}

// ---------------- file ops ----------------
const MODEL_FILTERS = [{ name: 'Models', extensions: ['glb', 'gltf', 'obj', 'stl', '3ds', 'x', 'lwo', 'fbx', 'dae', 'mod', 'pof', 'sod', 'peo', 'geo', 'mesh', 'blend', 'cob', 'scn', 'max'] }];
async function readModel(file: string): Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }> {
  const ext = file.split('.').pop()!.toLowerCase();
  if (ext === 'glb' || ext === 'gltf') return parseGlb(await host.read(file), file.replace(/[^\\/]+$/, ''));
  const { importAny } = await import('../core/importers');
  return importAny(file, host);
}
async function openModel(file?: string) {
  file ??= await host.openFile(MODEL_FILTERS); if (!file) return;
  status('Loading ' + file);
  try {
    const { scene: s, animations } = await readModel(file);
    // a file named for another game (e.g. SFC hp_1 / dmg_a1) switches to that game's profile
    const det = detectProfile(s, profiles, profile); let note = '';
    if (det !== profile) { profile = det; await window.gmApp.onProfile?.(profile); renderToolbar(); note = ` (switched to the ${profile.profile} profile: its hardpoint names were found)`; }
    doc.load(s, animations, profile); currentFile = file; host.setState('lastModel', file);
    applyShow(); vp.frame(new THREE.Box3().setFromObject(doc.root)); select([]);
    status(`Opened ${file}${note}`); return true;
  } catch (err: any) { status('Open failed: ' + err.message); console.error(err); return false; }
}
async function importParts() {
  const file = await host.openFile(MODEL_FILTERS); if (!file) return;
  const { scene: s } = await readModel(file);
  const tmp = new GMDocument(); tmp.load(s, [], profile);
  const cands = tmp.root.children.filter(c => kindOf(c) !== 'hardpoint');
  const body = $('#modalBody'); body.innerHTML = '';
  body.append(h('h3', {}, 'Import parts from ' + file.split(/[\\/]/).pop()));
  const checks = cands.map(c => { const cb = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement; body.append(h('div', {}, cb, ' ' + (gm(c)?.name ?? c.name ?? 'node') + ((c as any).isMesh ? ' (mesh)' : ''))); return cb; });
  body.append(h('div', { class: 'row' },
    h('button', { onclick: () => { const picked = cands.filter((_, i) => checks[i].checked); closeModal(); select(doc.importParts(picked)); status(`Imported ${picked.length} part(s). Drag them in the small views; use "Attach to" to parent them.`); } }, 'Import'),
    h('button', { onclick: closeModal }, 'Cancel')));
  $('#modal').style.display = 'flex';
}
const closeModal = () => { $('#modal').style.display = 'none'; };

async function saveGlb(asProject = false) {
  (window.gmApp as any).beforeSaveHooks?.forEach((f: any) => f());   // e.g. Texture upscale: back to After before writing
  const issues = validate(doc, profile);
  if (issues.length && !asProject) {
    const ok = await host.confirm(`${issues.length} validation warning(s)`, issues.slice(0, 30).map(i => '• ' + i.message).join('\n'));
    if (!ok) { showIssues(issues); return; }
  }
  const def = (currentFile || 'model.glb').replace(/\.[^.]+$/, asProject ? '.gmproj.glb' : '.glb');
  const file = await host.saveFile(def, [{ name: asProject ? 'GameModeler project' : 'glTF binary', extensions: ['glb'] }]); if (!file) return;
  const data = await exportGlb(doc, asProject ? DEFAULT_PROFILE : profile);
  await host.write(file, data); doc.dirty = false; status(`Saved ${file} (${(data.byteLength / 1024).toFixed(0)} KB, profile ${asProject ? 'Default' : profile.profile})`);
}
function showIssues(issues: { message: string }[]) {
  const body = $('#modalBody'); body.innerHTML = '';
  body.append(h('h3', {}, 'Validation'), ...issues.map(i => h('div', { class: 'warn' }, i.message)), h('button', { onclick: closeModal }, 'Close'));
  $('#modal').style.display = 'flex';
}

async function loadProfiles() {
  paths = await host.paths();
  profiles = [DEFAULT_PROFILE];
  if (paths.kit) {
    const txt = await host.readText(paths.kit + '\\profile_sfc.json');
    if (txt) profiles.push(normaliseProfile(JSON.parse(txt), paths.kit));
  }
  const userDir = paths.appDir + '\\profiles';
  for (const f of await host.list(userDir)) if (f.endsWith('.json') && f !== 'default.json') { try { profiles.push(normaliseProfile(JSON.parse(await host.readText(userDir + '\\' + f)), userDir)); } catch { } }
}

// ---------------- panels ----------------
function renderToolbar() {
  const tb = $('#toolbar'); tb.innerHTML = '';
  const psel = h('select', { title: 'Game profile: hardpoint naming, axes, scale and weapon list for the game you are making the model for', onchange: () => { profile = profiles[(psel as HTMLSelectElement).selectedIndex]; doc.profile = profile; window.gmApp.onProfile?.(profile); status('Profile: ' + profile.profile); } }) as HTMLSelectElement;
  profiles.forEach(p => psel.append(h('option', {}, p.profile))); psel.selectedIndex = profiles.indexOf(profile);
  const addSel = h('select', { title: 'Hardpoint type to show and add', onchange: () => { listType = (addSel as HTMLSelectElement).value as HardpointType; if (mode === 'add') setMode('add'); else renderPanels(); } }) as HTMLSelectElement;
  HARDPOINT_TYPES.forEach(t => addSel.append(h('option', { selected: t === listType }, t)));
  tb.append(
    h('button', { onclick: () => openModel() }, 'Open'),
    h('button', { onclick: importParts, title: 'Copy parts from another model file into this one (e.g. take a nacelle from another ship). They arrive at their original position: drag them in the small views, then use "Attach to" to fix them to a part.' }, 'Import parts…'),
    h('button', { onclick: () => saveGlb(false) }, 'Save .glb'),
    h('button', { onclick: () => saveGlb(true) }, 'Save project'),
    h('span', {}, ' Profile '), psel,
    h('button', { onclick: () => { doc.undo(); select(selection.filter(o => o.parent)); } }, 'Undo'),
    h('button', { onclick: () => { doc.redo(); select(selection.filter(o => o.parent)); } }, 'Redo'),
    h('span', {}, ' | '),
    h('button', { class: mode === 'select' ? 'on' : '', onclick: () => setMode('select') }, 'Select'),
    h('button', { class: mode === 'add' ? 'on' : '', onclick: () => setMode('add') }, 'Add'), addSel,
    h('button', { class: snap ? 'on' : '', onclick: () => { snap = !snap; renderToolbar(); } }, 'Snap'),
    h('button', { title: 'Make a left/right mirrored copy of the selected hardpoint(s) (key M)', onclick: () => { const hs = selection.filter(o => kindOf(o) === 'hardpoint'); if (!hs.length) return status('Select hardpoint(s) to mirror first'); const c = doc.mirror(hs); select([...hs, ...c]); status(`Mirrored ${c.length} hardpoint(s) to the other side`); } }, 'Mirror'),
    h('button', { onclick: () => showIssues(validate(doc, profile).length ? validate(doc, profile) : [{ message: 'No problems found.' }]) }, 'Validate'),
  );
  window.gmApp.toolbarHooks?.forEach((f: any) => f(tb));
}

function renderPanels() {
  const L = $('#left'); L.innerHTML = '';
  // hardpoint lists, one per type
  L.append(h('h3', {}, 'Hardpoints'));
  const tabs = h('div', { class: 'tabs' });
  HARDPOINT_TYPES.forEach(t => tabs.append(h('button', {
    class: t === listType ? 'on' : '', style: `border-left:4px solid #${new THREE.Color(TYPE_COLORS[t]).getHexString()}`,
    onclick: () => { listType = t; if (mode === 'add') setMode('add'); else { renderPanels(); renderToolbar(); } },
  }, `${t} ${doc.hardpoints(t).length}`)));
  L.append(tabs);
  // add a point of this type: it sticks to the hull under the mouse until left-click; optional mirrored copies
  const mirBtn = (k: 'lr' | 'ud', label: string, tip: string) => {
    const b = h('button', { class: mirrorAdd[k] ? 'on' : '', title: tip, onclick: () => { mirrorAdd[k] = !mirrorAdd[k]; b.classList.toggle('on', mirrorAdd[k]); } }, label); return b;
  };
  L.append(h('div', { class: 'row' },
    h('button', { id: 'addHpBtn', class: mode === 'add' ? 'on' : '', onclick: () => setMode(mode === 'add' ? 'select' : 'add') }, mode === 'add' ? `Adding ${listType}… (Esc)` : `+ Add ${listType}`),
    mirBtn('lr', 'Mirror L/R', 'Also add a copy mirrored left/right (across the centreline)'),
    mirBtn('ud', 'Mirror U/D', 'Also add a copy mirrored up/down (across the model\'s middle)')));
  const list = h('div', { class: 'list', id: 'hpList' });
  for (const o of doc.hardpoints(listType)) list.append(h('div', { class: selection.includes(o) ? 'sel' : '', onclick: (e: MouseEvent) => select([o], e.shiftKey || e.ctrlKey) }, `${gm(o).id}${'bay' in gm(o) ? ' · Bay ' + gm(o).bay : ''}${gm(o).label ? ' · ' + gm(o).label : ''}${gm(o).name ? ' – ' + gm(o).name : ''}${gm(o).floating ? ' (floating)' : ''}`));
  L.append(list);
  // parts
  L.append(h('h3', {}, 'Parts & turrets'));
  const pl = h('div', { class: 'list' });
  const swatch = (o: THREE.Object3D) => show.parts ? h('span', { class: 'sw', style: `background:#${partColourOf(o).getHexString()}` }) : '';
  for (const p of doc.parts()) pl.append(h('div', { class: selection.includes(p) ? 'sel' : '', onclick: (e: MouseEvent) => {
    if (e.ctrlKey) select([...p.children.filter(c => (c as any).isMesh)], false); else select([p], e.shiftKey);
  } }, swatch(p), `${kindOf(p) === 'turret' ? '⟳ ' + gm(p).id + ' ' : ''}${gm(p).name} (${(p as any).isMesh ? 'mesh' : p.children.length})`));
  // pieces not in any part yet
  const loose = loosePieces();
  for (const m of loose) pl.append(h('div', { class: (selection.includes(m) ? 'sel ' : '') + 'loose', onclick: (e: MouseEvent) => select([m], e.shiftKey || e.ctrlKey) },
    swatch(m), `${m.name || 'piece'} · ${triCount(m).toLocaleString()} tris`));
  if (!doc.parts().length && !loose.length) pl.append(h('div', { class: 'hint' }, 'Open a model first.'));
  L.append(pl);
  const pieces = selection.filter(o => (o as any).isMesh || (kindOf(o) !== 'hardpoint'));
  L.append(h('div', { class: 'hint' }, pieces.length ? `${pieces.length} piece(s) selected.` : loose.length === 1 && !doc.parts().length ? 'This model is one piece: split it first.' : 'Click pieces (Shift-click for more), then Group.'));
  // split one-piece models into pieces you can group
  L.append(h('div', { class: 'row' },
    h('button', { title: 'Split the selected mesh (or every loose piece) into its separate connected pieces', onclick: () => splitSel('connected') }, 'Split into pieces'),
    h('button', { title: 'Split the selected mesh (or every loose piece) by texture/material', onclick: () => splitSel('material') }, 'Split by texture')));
  const nameIn = h('input', { placeholder: 'part name', list: 'partnames' }) as HTMLInputElement;
  const dl = h('datalist', { id: 'partnames' }); profile.partNames.forEach(n => dl.append(h('option', { value: n })));
  L.append(h('div', { class: 'row' }, nameIn, dl,
    h('button', { title: 'Make the selected pieces one named part', onclick: () => { if (!pieces.length) return status('Click the pieces first (Shift-click for more)'); select([doc.groupPart(pieces, nameIn.value || 'Part')]); } }, 'Group'),
    h('button', { title: 'Make the selected pieces a turret (it turns toward the target when Track is on)', onclick: () => { if (!pieces.length) return status('Click the pieces first'); select([doc.groupPart(pieces, nameIn.value || 'Turret', 'turret')]); } }, 'Turret')));
  const curPart = doc.parts().find(p => selection.some(s => s.parent === p));
  L.append(h('div', { class: 'row' },
    h('button', { onclick: () => { if (curPart) doc.reapplyPart(curPart, selection); } }, 'Re-apply'),
    h('button', { onclick: () => { selection.filter(o => kindOf(o) === 'part' || kindOf(o) === 'turret').forEach(p => doc.ungroup(p)); select([]); } }, 'Ungroup'),
    h('button', { onclick: () => { doc.delete(selection); select([]); } }, 'Delete')));
  // attach to
  const att = h('select', {}) as HTMLSelectElement; att.append(h('option', { value: '' }, '(model root)'));
  doc.parts().forEach(p => att.append(h('option', { value: p.uuid }, gm(p).name)));
  L.append(h('div', { class: 'row' }, h('label', {}, 'Attach to'), att, h('button', { onclick: () => {
    const target = doc.parts().find(p => p.uuid === att.value) ?? doc.root; doc.attach(selection, target); renderPanels();
  } }, 'Attach')));
  window.gmApp.leftHooks?.forEach((f: any) => f(L));
  decorateSections(L);
  renderProps();
}

function loosePieces(): THREE.Mesh[] {
  const out: THREE.Mesh[] = [];
  const walk = (o: THREE.Object3D) => { for (const c of o.children) { const k = kindOf(c); if (k === 'part' || k === 'turret' || k === 'lod' || k === 'hardpoint') continue; if ((c as THREE.Mesh).isMesh) out.push(c as THREE.Mesh); walk(c); } };
  walk(doc.root); return out;
}
function triCount(m: THREE.Object3D) { let n = 0; m.traverse(o => { const g = (o as THREE.Mesh).geometry; if (g && (o as THREE.Mesh).isMesh) n += (g.index ? g.index.count : g.attributes.position.count) / 3; }); return Math.round(n); }
function splitSel(how: 'connected' | 'material') {
  let targets = selection.filter(o => (o as THREE.Mesh).isMesh) as THREE.Mesh[];
  if (!targets.length) targets = loosePieces();
  if (!targets.length) return status('Nothing to split');
  const made = doc.splitMeshes(targets, how);
  if (made.length <= targets.length) return status(how === 'material' ? 'Each selected piece uses only one texture: try "Split into pieces".' : 'The selected piece is all one connected surface: try "Split by texture".');
  if (!show.parts) { show.parts = true; syncShowButtons(); }
  select([]); status(`Split into ${made.length} pieces (part colours on). Click pieces (Shift-click for more), type a name and press Group. Undo reverts.`);
}

// ---------------- part colours: every part / loose piece in its own colour (render-time only) ----------------
const PART_PALETTE = [0xe6194b, 0x3cb44b, 0xffe119, 0x4363d8, 0xf58231, 0x911eb4, 0x46f0f0, 0xf032e6, 0xbcf60c, 0xfabebe, 0x008080, 0xe6beff, 0x9a6324, 0xfffac8, 0x800000, 0xaaffc3, 0x808000, 0xffd8b1, 0x000075, 0x808080];
const partColourMats = new Map<number, THREE.MeshLambertMaterial>();
function partColourOf(o: THREE.Object3D) {
  const groups: THREE.Object3D[] = [...doc.parts().filter(p => !doc.parts().some(q => q !== p && q.children.includes(p))), ...loosePieces()];
  const i = Math.max(0, groups.indexOf(o)); return new THREE.Color(PART_PALETTE[i % PART_PALETTE.length]);
}
function withPartColours(fn: () => void) {
  if (!show.parts) return fn();
  const groups: THREE.Object3D[] = [...doc.parts().filter(p => !doc.parts().some(q => q !== p && q.children.includes(p))), ...loosePieces()];
  const swapped: [THREE.Mesh, any][] = [];
  groups.forEach((g, i) => {
    let mat = partColourMats.get(i % PART_PALETTE.length);
    if (!mat) { mat = new THREE.MeshLambertMaterial({ color: PART_PALETTE[i % PART_PALETTE.length] }); partColourMats.set(i % PART_PALETTE.length, mat); }
    mat.wireframe = show.wire;
    const set = (m: THREE.Mesh) => { swapped.push([m, m.material]); m.material = mat!; };
    if ((g as THREE.Mesh).isMesh && kindOf(g) !== 'part' && kindOf(g) !== 'turret') set(g as THREE.Mesh);
    else g.traverse(o => { if ((o as THREE.Mesh).isMesh) set(o as THREE.Mesh); });
  });
  try { fn(); } finally { for (const [m, mat] of swapped) m.material = mat; }
}
let showButtons: Record<string, HTMLElement> = {};
function syncShowButtons() { for (const [k, b] of Object.entries(showButtons)) b.classList.toggle('on', (show as any)[k]); renderPanels(); }

// ---------------- help: a "?" on every panel section, sections fold ----------------
const HELP: Record<string, string> = {
  'Hardpoints': 'Points on the hull where things happen. Pick a type with the tabs (only that type is drawn). <b>+ Add</b>: move over the model, the point sticks to the hull, left-click places it (Esc stops). <b>Mirror L/R</b> / <b>U/D</b> also place mirrored copies. Click a point to select it; Up/Down arrows step through the list, Left/Right change type. Drag a selected point in a small view to move it (Alt-drag in Main). Delete removes it.<br><b>Launch / Recover / Balcony</b>: fighter and shuttle launch, landing and balcony points. Each has a <b>bay</b> number (on the right); new points keep the bay of the last one. Saved as <code>Bay_1_Launch_1</code>, <code>Bay_1_Recover_2</code>… <b>Hatch</b>: set a <b>label</b> (e.g. T_Bomb) and it saves as <code>T_Bomb_Hatch</code>. Files with these names (also <code>Bay1_Recover_1</code>) are recognised on open. <b>Tractor</b>: tractor beam points, saved as <code>Tractor_1</code>, <code>Tractor_2</code>…',
  'Parts & turrets': 'Parts are named pieces of the model (saucer, nacelle, turret...) that can move, animate or break off in game. A model that arrives as one piece must be split first: <b>Split into pieces</b> (separate surfaces) or <b>Split by texture</b>. Turn on <b>part colours</b> (Main view bar) to see them. Click pieces (Shift-click for more), type a name, press <b>Group</b>. <b>Turret</b> makes a part that turns to follow the target when Track is on. <b>Attach to</b> puts the selection inside another part so it moves with it.',
  'Weapons': 'Every Weapon point fires something. Points with nothing assigned fire the <b>Default</b> weapon, so you can test at once with <b>Fire</b> / <b>Fire All</b> on the toolbar (drag the pink ball to aim). To give points their own weapon: select them, pick a weapon, <b>Assign to selected</b>. <b>Make emitter</b> joins several selected points into one weapon (first selected = the main point): a strip beam that sweeps, a pair, converging feeds, a ripple array or missile cells.',
  'LODs': 'Levels of detail: simpler copies of the model the game shows when the ship is far away. <b>LOD from file…</b> loads a lower-poly version from another file. <b>LOD from selection</b> moves the selected pieces into a new LOD. <b>Show</b> switches which level you see. Select an LOD to set the distance it switches at (right panel). Saved in the .glb as LOD1, LOD2...',
  'Animations': 'Simple moving parts, e.g. bay doors or a rotating dish. 1) Select a part. 2) Name the animation (e.g. Bay Open). 3) Pick rotate/translate, axis, amount (degrees or units) and seconds, and once / loop / reversible. 4) <b>Add to animation</b> plays it. Add more parts with the same name to move them together. ▶ replays, ✕ deletes, Stop / reset puts parts back.',
  'Texture remap': 'Replaces the texture coordinates of the selected part with a simple projection and applies a new texture: use it when a model has no or broken UVs. Select a part or pieces, choose how to project (Planar front/top/right, Cylindrical along an axis, Box), then <b>Choose texture + apply</b>. <b>Re-project only</b> changes the projection, keeping the texture. Undo reverts.',
  'Texture upscale': 'Makes every texture of the model sharper and bigger with an AI upscaler (Real-ESRGAN, run on the graphics card). Pick <b>General</b> (best for ship hulls), <b>Anime</b> or <b>x2 (fast)</b> and 2x or 4x, then <b>Upscale</b>. Results stay at 4096 pixels or under (bigger textures are capped or skipped). Transparency and black glow areas are kept. The new textures show at once: <b>Before</b> / <b>After</b> compares, <b>Keep</b> accepts, <b>Revert</b> (or Undo) puts the originals back. Nothing is written until you <b>Save .glb</b>.',
};
const folded = new Set<string>(JSON.parse((() => { try { return localStorage.getItem('gm.folded') ?? '[]'; } catch { return '[]'; } })()));
const helpOpen = new Set<string>();
function decorateSections(L: HTMLElement) {
  const kids = [...L.children] as HTMLElement[]; let i = 0;
  while (i < kids.length) {
    const hd = kids[i]; if (hd.tagName !== 'H3') { i++; continue; }
    const key = Object.keys(HELP).find(k => hd.textContent!.startsWith(k)) ?? hd.textContent!.replace(/\s*\(.*$/, '');
    const body = h('div', { class: 'secBody' }); let j = i + 1;
    while (j < kids.length && kids[j].tagName !== 'H3') body.append(kids[j++]);
    hd.after(body);
    const title = hd.textContent!; hd.textContent = '';
    hd.append(h('span', { class: 'fold' }, folded.has(key) ? '▸ ' : '▾ '), title);
    if (HELP[key]) {
      const tip = h('div', { class: 'help', style: helpOpen.has(key) ? '' : 'display:none' }); tip.innerHTML = HELP[key];
      body.prepend(tip);
      hd.append(h('button', { class: 'qhelp' + (helpOpen.has(key) ? ' on' : ''), title: 'How to use ' + key, onclick: (e: MouseEvent) => { e.stopPropagation(); helpOpen.has(key) ? helpOpen.delete(key) : helpOpen.add(key); renderPanels(); } }, '?'));
    }
    body.style.display = folded.has(key) ? 'none' : '';
    hd.style.cursor = 'pointer'; hd.title = 'Click to fold / unfold';
    hd.onclick = () => { folded.has(key) ? folded.delete(key) : folded.add(key); try { localStorage.setItem('gm.folded', JSON.stringify([...folded])); } catch { } renderPanels(); };
    i = j;
  }
}

function renderProps() {
  const R = $('#right'); R.innerHTML = '';
  const o = selection[0];
  if (!o) {
    const qs = h('div', { class: 'help' }); qs.innerHTML = `<b>Quick start</b><ol style="padding-left:18px;margin:4px 0">
<li><b>Open</b> a model, or browse folders with <b>Explorer</b>.</li>
<li>Hardpoints: pick a type tab, <b>+ Add</b>, click on the hull (Mirror L/R for pairs).</li>
<li>Test weapons: <b>Fire All</b> or <b>Salvo</b> in <b>Weapons Test</b> (lower right); drag the pink ball to aim.</li>
<li>Parts: <b>Split into pieces</b>, click pieces, name them, <b>Group</b>.</li>
<li><b>Save .glb</b>.</li></ol>
<b>Mouse</b>: left-drag turns Main, right-drag pans, wheel zooms. Click selects; Shift-click adds. Drag a selected item in a small view to move it (Alt-drag in Main). Double-click a small view to look from that side in Main.<br><br>
Every panel on the left has a <b>?</b> with how to use it.`;
    R.append(h('h3', {}, 'Nothing selected'), qs); window.gmApp.rightHooks?.forEach((f: any) => f(R, null)); return;
  }
  const g = gm(o) ?? {};
  R.append(h('h3', {}, `${g.id ?? g.name ?? o.name ?? 'object'}${selection.length > 1 ? ` (+${selection.length - 1})` : ''}`));
  // transform (world)
  const wp = o.getWorldPosition(new THREE.Vector3()), wq = o.getWorldQuaternion(new THREE.Quaternion());
  const eul = new THREE.Euler().setFromQuaternion(wq);
  const num = (v: number) => h('input', { type: 'number', step: 'any', value: +v.toFixed(5) }) as HTMLInputElement;
  const P = [num(wp.x), num(wp.y), num(wp.z)], E = [num(THREE.MathUtils.radToDeg(eul.x)), num(THREE.MathUtils.radToDeg(eul.y)), num(THREE.MathUtils.radToDeg(eul.z))];
  const Q = [num(wq.x), num(wq.y), num(wq.z), num(wq.w)];
  const applyT = (fromQ: boolean) => {
    const p = new THREE.Vector3(+P[0].value, +P[1].value, +P[2].value);
    const q = fromQ ? new THREE.Quaternion(+Q[0].value, +Q[1].value, +Q[2].value, +Q[3].value).normalize() : new THREE.Quaternion().setFromEuler(new THREE.Euler(...E.map(e => THREE.MathUtils.degToRad(+e.value)) as [number, number, number]));
    doc.setTransform(o, p, q); renderProps();
  };
  P.concat(E).forEach(i => i.onchange = () => applyT(false)); Q.forEach(i => i.onchange = () => applyT(true));
  R.append(h('div', { class: 'row' }, h('label', {}, 'Position'), ...P), h('div', { class: 'row' }, h('label', {}, 'Rot (deg)'), ...E), h('div', { class: 'row' }, h('label', {}, 'Quat'), ...Q));
  if (g.kind) {
    // generic field editor for gm data
    for (const [k, v] of Object.entries(g)) {
      if (['v', 'kind', 'type'].includes(k)) continue;
      let input: HTMLInputElement | HTMLTextAreaElement;
      if (typeof v === 'boolean') { input = h('input', { type: 'checkbox', checked: v }) as HTMLInputElement; input.onchange = () => doc.setData(o, { [k]: (input as HTMLInputElement).checked }); }
      else if (typeof v === 'object') { input = h('textarea', { rows: 3, cols: 30 }) as HTMLTextAreaElement; input.value = JSON.stringify(v); input.onchange = () => { try { doc.setData(o, { [k]: JSON.parse(input.value) }); } catch { status('Bad JSON in ' + k); } }; }
      else { input = h('input', { type: typeof v === 'number' ? 'number' : (/^#[0-9a-f]{6}$/i.test(String(v)) ? 'color' : 'text'), step: 'any', value: v }) as HTMLInputElement; input.onchange = () => doc.setData(o, { [k]: typeof v === 'number' ? +input.value : input.value }); }
      R.append(h('div', { class: 'row' }, h('label', {}, k), input));
    }
    if (g.kind === 'hardpoint' && !('floating' in g)) R.append(h('div', { class: 'row' }, h('label', {}, 'floating'), h('input', { type: 'checkbox', onchange: (e: any) => doc.setData(o, { floating: e.target.checked }) })));
    if (g.kind === 'hardpoint' && !('name' in g)) R.append(h('div', { class: 'row' }, h('label', {}, 'long name'), h('input', { onchange: (e: any) => doc.setData(o, { name: e.target.value }) })));
  }
  window.gmApp.rightHooks?.forEach((f: any) => f(R, o));
}

async function testAddMode() {
  const assert = (c: any, m: string) => { if (!c) throw new Error(m); };
  const frames = (n = 2) => new Promise<void>(r => { const f = () => (--n <= 0 ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); });
  const g = new THREE.Group(); const box = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 4), new THREE.MeshStandardMaterial()); box.name = 'hull'; g.add(box);
  doc.load(g, [], DEFAULT_PROFILE); profile = DEFAULT_PROFILE;
  vp.frame(new THREE.Box3().setFromObject(doc.root)); select([]); await frames();
  const front = vp.view('front'); const b = front.el.getBoundingClientRect();
  assert(b.width > 10, 'front view has no size');
  // up-right of the middle of the Front view -> on the box's front face (z = -2) at x > 0, y > 0
  const ev = new MouseEvent('mousemove', { clientX: b.left + b.width * 0.5 + 8, clientY: b.top + b.height * 0.5 - 6 });
  listType = 'Weapon'; mirrorAdd.lr = true; mirrorAdd.ud = true; setMode('add');
  updateGhost(front, ev);
  assert(ghost.visible && ghost.children.filter(c => c.visible).length === 4, 'ghost shows the point + 3 mirror copies');
  const undoBefore = (doc as any).undoStack.length;
  click(front, ev);
  const added = doc.hardpoints('Weapon');
  assert(added.length === 4, `added ${added.length} weapon points, expected 4`);
  const ps = added.map(o => o.getWorldPosition(new THREE.Vector3()));
  assert(ps.every(p => Math.abs(p.z + 2) < 1e-3), 'points stick to the hull: ' + ps.map(p => p.toArray().map(x => x.toFixed(2))).join(' '));
  const signs = new Set(ps.map(p => `${Math.sign(p.x)},${Math.sign(p.y)}`));
  assert(signs.size === 4, 'one point in each quadrant (L/R and U/D mirrors): ' + [...signs].join(' '));
  assert(Math.abs(ps[0].x + ps[1].x) < 1e-3 || ps.some((p, i) => i > 0 && Math.abs(p.x + ps[0].x) < 1e-3 && Math.abs(p.y - ps[0].y) < 1e-3), 'L/R copy is exactly mirrored');
  assert((doc as any).undoStack.length === undoBefore + 1, 'point + mirrors are one undo step');
  // only one type drawn at a time
  doc.addHardpoint('Damage', new THREE.Vector3(0, 0.5, 0)); select([]); listType = 'Weapon'; renderPanels(); await frames();
  const vis = [...markers.values()].filter(m => m.visible).map(m => m.userData.type);
  assert(vis.length === 4 && vis.every(t => t === 'Weapon'), 'only Weapon markers visible: ' + vis.join(','));
  assert(HARDPOINT_COLOURS.Weapon !== HARDPOINT_COLOURS.Damage, 'distinct colours');
  // arrow keys
  setMode('select'); stepList('ArrowDown'); assert(selection[0] === added[0], 'Down selects first');
  stepList('ArrowDown'); assert(selection[0] === added[1], 'Down selects next');
  stepList('ArrowUp'); assert(selection[0] === added[0], 'Up selects previous');
  stepList('ArrowRight'); assert(listType === 'Thrust', 'Right goes to the next type');
  doc.undo(); doc.undo(); assert(doc.hardpoints().length === 0, 'one undo removed all four');
  mirrorAdd.lr = mirrorAdd.ud = false; listType = 'Weapon'; select([]);
  host.log(`   added 4 points in one click (L/R + U/D mirrors), hull-stuck; ${vis.length} Weapon markers shown, Damage hidden`);
}

// ---------------- boot ----------------
window.gmApp = { profiles: () => profiles, doc, vp, scene, overlay, get profile() { return profile; }, get selection() { return selection; }, select, openModel, frameHooks, renderPanels, status, h, leftHooks: [], rightHooks: [], toolbarHooks: [], readModel, rebuildMarkers };
doc.listeners.add(() => { rebuildMarkers(); renderPanels(); });
(async () => {
  status(`GameModeler ${__GM_VERSION__} (build ${__GM_BUILD__}, built ${__GM_BUILT_AT__})`);
  const bt = document.createElement('span'); bt.id = 'buildNo'; bt.textContent = `build ${__GM_BUILD__}`;
  bt.style.cssText = 'position:fixed;right:8px;bottom:2px;font-size:11px;color:#8a93a0;pointer-events:none;z-index:5';
  document.body.append(bt);
  await loadProfiles();
  profile = profiles[0];
  try { await import('./effects-ui'); } catch (e) { console.warn('effects UI not loaded', e); }
  try { await import('./lod-anim-ui'); } catch (e) { console.warn('LOD/animation UI not loaded', e); }
  try { await import('./upscale-ui'); } catch (e) { console.warn('texture upscale UI not loaded', e); }
  try { await import('./explorer'); } catch (e) { console.warn('explorer not loaded', e); }
  try { await import('./ui-flow-test'); } catch (e) { console.warn('ui flow test not loaded', e); }
  renderToolbar(); renderPanels(); installMouse(); vp.frame(new THREE.Box3()); loop();
  (window.gmApp.extraTests ??= []).push({ name: '11. Add mode: hull-sticking point + mirrored copies, one type shown, arrow keys', fn: testAddMode });
  const q = new URLSearchParams(location.search);
  if (q.get('useProfile')) { const i = profiles.findIndex(p => p.profile === q.get('useProfile')); if (i >= 0) { profile = profiles[i]; doc.profile = profile; await window.gmApp.onProfile?.(profile); renderToolbar(); } }
  if (q.get('open')) await openModel(q.get('open')!);
  if (q.get('upscale')) await (window.gmApp as any).runUpscale?.(q.get('upscale'));   // --upscale [general|anime|fast]: for --shot checks
  if (q.get('explorer') !== null) { const x = (window.gmApp as any).explorer; await x.show(); if (q.get('explorer')) await x.reveal(q.get('explorer')); if (q.get('partColours')) x.toggleColours(); if (q.get('hardpoints')) x.toggleHardpoints(); }
  if (q.get('demoFire')) {
    const only = q.get('demoFire') !== '1' ? q.get('demoFire')! : null;
    const ws = doc.hardpoints('Weapon'); const ids = profile.weapons.map(w => w.id); ws.forEach((w, i) => { if (only || !gm(w).weapon) gm(w).weapon = only ?? ids[i % ids.length] ?? 'laser'; });
    const t = (window.gmApp as any).fxTarget as THREE.Object3D; if (t) { vp.main.target.lerpVectors(vp.center, t.position, 0.5); vp.main.dist *= 2.2; vp.main.yaw = 2.6; vp.main.pitch = 0.9; } select(ws.slice(0, 1)); const m = await import('./effects-ui'); setInterval(() => ws.forEach((w: any) => m.fireHardpoint(w)), 700); }
  // plain start: back to where the last session was (last model, Explorer open at its last folder)
  if (![...q.keys()].length) {
    const st = await host.getState();
    if (st.restore) {
      if (st.lastModel && await host.exists(st.lastModel)) await openModel(st.lastModel);
      if (st.explorerOpen) await (window.gmApp as any).explorer?.show();
    }
  }
  if (q.get('test')) runTests(window.gmApp, host);
  else if (q.get('batch')) { const { runBatch } = await import('./batch'); runBatch(window.gmApp, host, q.get('batch')!, q.get('useProfile') ?? '', q.get('out') ?? undefined); }
})();
export { doc, profiles };
