// LODs, animations and texture remap panels.
import * as THREE from 'three';
import { gm, kindOf, GM_V, inLod } from '../core/doc';
import { buildClip, SimpleAnim } from '../core/anim';
import { projectUVs, Projection } from '../core/remap';

const app = (window as any).gmApp; const host = (window as any).host; const h = app.h; const doc = app.doc;

// ---------------- LODs ----------------
let lodPreview = 0; // 0 = main model
function applyLodPreview() {
  for (const c of doc.root.children) {
    if (kindOf(c) === 'lod') c.visible = gm(c).level === lodPreview;
    else if (!(kindOf(c) === 'hardpoint')) c.visible = lodPreview === 0;
  }
}
doc.listeners.add(() => { if (!doc.lods().some((l: any) => gm(l).level === lodPreview)) lodPreview = 0; applyLodPreview(); });
const tris = (o: THREE.Object3D) => { let n = 0; o.traverse(c => { const g = (c as THREE.Mesh).geometry; if (g && !(c === o && kindOf(o) === 'lod' ? false : false)) n += (g.index ? g.index.count : g.attributes.position.count) / 3; }); return Math.round(n); };
const mainTris = () => doc.meshes().reduce((s: number, m: THREE.Mesh) => s + tris(m), 0);

function newLod(content: THREE.Object3D[], fromFile: boolean) {
  const level = (doc.lods().map((l: any) => gm(l).level).reduce((a: number, b: number) => Math.max(a, b), 0)) + 1;
  return doc.edit(`Add LOD${level}`, () => {
    const g = new THREE.Group(); g.name = `LOD${level}`;
    g.userData.gm = { v: GM_V, kind: 'lod', level, distance: Math.round(app.vp.size * 20 * level * 100) / 100 };
    doc.root.add(g);
    for (const c of content) fromFile ? g.add(c) : g.attach(c);
    return g;
  });
}
async function lodFromFile() {
  const f = await host.openFile([{ name: 'Models', extensions: ['glb', 'gltf', 'obj', 'stl', 'fbx', 'dae', 'mod', 'pof', 'sod', 'peo', 'geo', 'mesh', 'x', 'lwo', '3ds', 'cob', 'blend', 'max'] }]);
  if (!f) return;
  const { scene } = await app.readModel(f);
  const meshes: THREE.Object3D[] = []; scene.updateMatrixWorld(true);
  scene.traverse((o: any) => { if (o.isMesh) meshes.push(o); });
  // keep world placement, drop hardpoints/other nodes
  const content = meshes.map(m => { const c = (m as THREE.Mesh).clone(); m.matrixWorld.decompose(c.position, c.quaternion, c.scale); return c; });
  const g = newLod(content, true); app.select([g]); app.status(`LOD${gm(g).level}: ${tris(g)} triangles (main ${mainTris()})`);
}

// ---------------- animations ----------------
let mixer: THREE.AnimationMixer | null = null; let saved: Map<THREE.Object3D, [THREE.Vector3, THREE.Quaternion, THREE.Vector3]> | null = null;
app.frameHooks.push((dt: number) => mixer?.update(dt));
function stopAnim() {
  if (!mixer) return; mixer.stopAllAction(); mixer = null;
  if (saved) for (const [o, [p, q, s]] of saved) { o.position.copy(p); o.quaternion.copy(q); o.scale.copy(s); }
  saved = null;
}
function playAnim(clip: THREE.AnimationClip) {
  stopAnim();
  saved = new Map(); doc.root.traverse((o: THREE.Object3D) => saved!.set(o, [o.position.clone(), o.quaternion.clone(), o.scale.clone()]));
  mixer = new THREE.AnimationMixer(doc.root);
  const mode = modeOf(clip.name); const act = mixer.clipAction(clip);
  if (mode === 'loop') act.setLoop(THREE.LoopRepeat, Infinity);
  else if (mode === 'reversible') act.setLoop(THREE.LoopPingPong, 2);
  else { act.setLoop(THREE.LoopOnce, 1); act.clampWhenFinished = true; }
  act.play();
}
const modeOf = (name: string) => doc.meta.animations.find((a: any) => a.name === name)?.mode ?? 'once';
function setMode(name: string, mode: string) { doc.setMeta((m: any) => { const a = m.animations.find((x: any) => x.name === name); if (a) a.mode = mode; else m.animations.push({ name, mode }); }); }
function uniqueNames(parts: THREE.Object3D[]) {
  const seen = new Map<string, number>(); doc.root.traverse((o: THREE.Object3D) => { if (o.name) seen.set(o.name, (seen.get(o.name) ?? 0) + 1); });
  return parts.filter(p => !p.name || (seen.get(p.name) ?? 0) > 1);
}
export function addSimpleAnim(parts: THREE.Object3D[], a: SimpleAnim, mode: string) {
  const dup = uniqueNames(parts);
  doc.edit(`Animation ${a.name}`, () => {
    // nodes that animations drive need unique names
    dup.forEach((p, i) => { p.name = `${p.name || 'Part'}_${i + 1}`; if (gm(p)?.kind === 'part') gm(p).name = p.name; });
    const clip = buildClip(parts, a);
    const old = doc.animations.findIndex((c: THREE.AnimationClip) => c.name === a.name);
    // same name: add the tracks to the existing clip (several parts moving together)
    if (old >= 0) { const prev = doc.animations[old]; doc.animations = doc.animations.map((c: any, i: number) => i === old ? new THREE.AnimationClip(a.name, Math.max(prev.duration, a.duration), [...prev.tracks.filter((t: any) => !clip.tracks.some(n => n.name === t.name)), ...clip.tracks]) : c); }
    else doc.animations = [...doc.animations, clip];
    const m = doc.meta.animations.find((x: any) => x.name === a.name); if (m) m.mode = mode; else doc.meta.animations.push({ name: a.name, mode });
  });
}

// ---------------- texture remap ----------------
async function loadTexture(file: string): Promise<THREE.Texture | null> {
  const ext = file.split('.').pop()!.toLowerCase();
  let data: ArrayBuffer;
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg') data = await host.read(file);
  else { const r = await host.toPng(file); if (!r.ok) { app.status('Texture convert failed: ' + r.log); return null; } data = r.data; }
  const bmp = await createImageBitmap(new Blob([data]), { imageOrientation: 'none' } as any);
  const t = new THREE.Texture(bmp as any); t.flipY = false; t.colorSpace = THREE.SRGBColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping; t.name = file.split(/[\\/]/).pop()!; t.needsUpdate = true;
  return t;
}
export function remap(targets: THREE.Object3D[], proj: Projection, tex: THREE.Texture | null, cylAxis: 'x' | 'y' | 'z' = 'z') {
  const meshes: THREE.Mesh[] = []; targets.forEach(t => t.traverse((o: any) => { if (o.isMesh) meshes.push(o); }));
  if (!meshes.length) return 0;
  const box = new THREE.Box3(); meshes.forEach(m => box.expandByObject(m));
  doc.edit('Texture remap', () => meshes.forEach(m => {
    m.geometry = projectUVs(m, proj, box, cylAxis);
    if (tex) {
      const mats = (Array.isArray(m.material) ? m.material : [m.material]).map((x: any) => { const c = x.clone(); c.map = tex; c.color?.set(0xffffff); delete c.userData.missingTexture; c.needsUpdate = true; return c; });
      m.material = Array.isArray(m.material) ? mats : mats[0];
    }
  }));
  return meshes.length;
}

// ---------------- panel ----------------
let lastTex: THREE.Texture | null = null;
app.leftHooks.push((L: HTMLElement) => {
  // LODs
  L.append(h('h3', {}, 'LODs'));
  const lods = doc.lods();
  const sel = h('select', { onchange: (e: any) => { lodPreview = +e.target.value; applyLodPreview(); } }) as HTMLSelectElement;
  sel.append(h('option', { value: '0' }, `Main (${mainTris()} tris)`));
  for (const l of lods) sel.append(h('option', { value: String(gm(l).level), selected: gm(l).level === lodPreview }, `LOD${gm(l).level} (${tris(l)} tris, ${gm(l).distance})`));
  L.append(h('div', { class: 'row' }, h('label', {}, 'Show'), sel));
  L.append(h('div', { class: 'row' },
    h('button', { onclick: () => { const ms = app.selection.filter((o: any) => !inLod(o) && kindOf(o) !== 'hardpoint'); if (!ms.length) return app.status('Select meshes/parts for the LOD (they are moved into it)'); app.select([newLod(ms, false)]); } }, 'LOD from selection'),
    h('button', { onclick: lodFromFile }, 'LOD from file…')));
  const curLod = app.selection.find((o: any) => kindOf(o) === 'lod');
  if (curLod) L.append(h('div', { style: 'color:#8b94a3' }, `Selected LOD${gm(curLod).level}: edit "distance" in the properties panel.`));
  // Animations
  L.append(h('h3', {}, `Animations (${doc.animations.length})`));
  const al = h('div', { class: 'list' });
  for (const c of doc.animations as THREE.AnimationClip[]) {
    const ms = h('select', { onchange: (e: any) => setMode(c.name, e.target.value), onclick: (e: any) => e.stopPropagation() }) as HTMLSelectElement;
    for (const m of ['once', 'loop', 'reversible']) ms.append(h('option', { selected: modeOf(c.name) === m }, m));
    al.append(h('div', {}, h('button', { onclick: () => playAnim(c) }, '▶'), ' ', `${c.name} (${c.duration.toFixed(1)}s) `, ms,
      h('button', { onclick: () => { stopAnim(); doc.edit('Delete animation', () => { doc.animations = doc.animations.filter((x: any) => x !== c); doc.meta.animations = doc.meta.animations.filter((x: any) => x.name !== c.name); }); } }, '✕')));
  }
  L.append(al, h('div', { class: 'row' }, h('button', { onclick: stopAnim }, 'Stop / reset')));
  const nm = h('input', { placeholder: 'name, e.g. Bay Open', list: 'animnames' }) as HTMLInputElement;
  const dl = h('datalist', { id: 'animnames' }); app.profile.animationNames.forEach((n: string) => dl.append(h('option', { value: n })));
  const kind = h('select', {}, h('option', {}, 'rotate'), h('option', {}, 'translate')) as HTMLSelectElement;
  const axis = h('select', {}, h('option', {}, 'x'), h('option', { selected: true }, 'y'), h('option', {}, 'z')) as HTMLSelectElement;
  const amt = h('input', { type: 'number', value: '90', title: 'degrees or units' }) as HTMLInputElement;
  const dur = h('input', { type: 'number', value: '2', step: '0.1', title: 'seconds' }) as HTMLInputElement;
  const mode = h('select', {}, h('option', {}, 'once'), h('option', {}, 'loop'), h('option', {}, 'reversible')) as HTMLSelectElement;
  L.append(h('div', { class: 'row' }, nm, dl), h('div', { class: 'row' }, kind, axis, amt, dur, mode),
    h('div', { class: 'row' }, h('button', { onclick: () => {
      const parts = app.selection.filter((o: any) => kindOf(o) === 'part' || kindOf(o) === 'turret' || o.isMesh);
      if (!parts.length || !nm.value) return app.status('Select parts and give the animation a name');
      const ax: [number, number, number] = axis.value === 'x' ? [1, 0, 0] : axis.value === 'y' ? [0, 1, 0] : [0, 0, 1];
      addSimpleAnim(parts, { name: nm.value, kind: kind.value as any, axis: ax, amount: +amt.value, duration: +dur.value }, mode.value);
      playAnim(doc.animations.find((c: any) => c.name === nm.value));
    } }, 'Add to animation'), h('span', { style: 'color:#8b94a3' }, ' same name = parts move together')));
  // Texture remap
  L.append(h('h3', {}, 'Texture remap'));
  const pj = h('select', {}) as HTMLSelectElement;
  for (const [v, t] of [['planarFront', 'Planar (front)'], ['planarTop', 'Planar (top)'], ['planarRight', 'Planar (right)'], ['cylindrical', 'Cylindrical'], ['box', 'Box']]) pj.append(h('option', { value: v }, t));
  const ca = h('select', { title: 'cylinder axis' }, h('option', {}, 'z'), h('option', {}, 'y'), h('option', {}, 'x')) as HTMLSelectElement;
  L.append(h('div', { class: 'row' }, pj, ca),
    h('div', { class: 'row' },
      h('button', { onclick: async () => {
        if (!app.selection.length) return app.status('Select a part or mesh pieces first');
        const f = await host.openFile([{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'tga', 'dds', 'bmp', 'pcx'] }]); if (!f) return;
        const t = await loadTexture(f); if (!t) return; lastTex = t;
        app.status(`Remapped ${remap(app.selection, pj.value as Projection, t, ca.value as any)} mesh(es) with ${t.name}. Undo reverts.`);
      } }, 'Choose texture + apply'),
      h('button', { onclick: () => { if (!app.selection.length) return; app.status(`Re-projected ${remap(app.selection, pj.value as Projection, lastTex, ca.value as any)} mesh(es)`); } }, 'Re-project only')));
});

// ---------------- tests ----------------
(app.extraTests ??= []).push({
  name: '7. LOD, animation builder and texture remap (with undo)', fn: async () => {
    const assert = (c: any, m: string) => { if (!c) throw new Error(m); };
    const { exportGlb, parseGlb } = await import('../core/gltf-io');
    const { readGameModel } = await import('../runtime/gm-loader');
    doc.load(new THREE.Group(), [], app.profile);
    const hull = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 4, 4, 4, 4), new THREE.MeshStandardMaterial()); hull.name = 'hullmesh';
    const bay = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.2, 0.5), new THREE.MeshStandardMaterial()); bay.position.set(0, -0.6, 0); bay.name = 'baymesh';
    const low = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 4), new THREE.MeshStandardMaterial()); low.name = 'low';
    doc.root.add(hull, bay, low); doc.register(doc.root);
    const lod = newLod([low], false);
    assert(!doc.meshes().includes(low), 'LOD mesh counted as main mesh');
    const door = doc.groupPart([bay], 'BayDoor');
    addSimpleAnim([door], { name: 'Bay Open', kind: 'translate', axis: [0, 1, 0], amount: -0.3, duration: 1 }, 'reversible');
    assert(doc.animations.length === 1 && doc.animations[0].tracks.length === 1, 'clip not built');
    doc.undo(); assert(doc.animations.length === 0, 'animation undo'); doc.redo(); assert(doc.animations.length === 1, 'animation redo');
    playAnim(doc.animations[0]); mixer!.update(0.5); assert(Math.abs(door.position.y - (-0.6 - 0.15)) < 0.02, 'anim preview position ' + door.position.y); stopAnim();
    assert(Math.abs(door.position.y + 0.6) < 1e-6, 'stop restores');
    const before = hull.geometry;
    const tex = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]), 2, 2); tex.needsUpdate = true;
    for (const p of ['planarFront', 'planarTop', 'planarRight', 'cylindrical', 'box'] as Projection[]) {
      remap([hull], p, tex);
      const uv = (hull.geometry.attributes.uv.array as Float32Array); let mn = 9, mx = -9; for (const v of uv) { mn = Math.min(mn, v); mx = Math.max(mx, v); }
      assert(mn >= -1e-4 && mx <= 1 + 1e-4 && mx - mn > 0.5, `${p}: uv range ${mn}..${mx}`);
      assert((hull.material as any).map === tex, p + ': texture not applied');
    }
    for (let i = 0; i < 5; i++) doc.undo();
    assert(hull.geometry === before && !(hull.material as any).map, 'remap undo');
    for (let i = 0; i < 5; i++) doc.redo();
    const back = await parseGlb(await exportGlb(doc, app.profile));
    const m = readGameModel(back);
    assert(m.lods.length === 1 && m.lods[0].node.name === 'LOD1', 'LOD lost');
    assert(m.animations[0]?.name === 'Bay Open' && m.animations[0].mode === 'reversible' && m.animations[0].clip, 'animation lost');
    let img = false; back.scene.traverse((o: any) => { if (o.material?.map?.image) img = true; }); assert(img, 'remapped texture not embedded');
    void lod;
  },
});
