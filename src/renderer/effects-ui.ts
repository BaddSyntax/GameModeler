// Weapon preview: library, emitter shapes, dummy target, Fire / Salvo / Fire All, slow motion, sounds, turret tracking.
import * as THREE from 'three';
import { FxEngine, EffectDef } from '../core/effects';
import { buildFireRequest, RecoilAnimator } from '../runtime/gm-weapons';
import { Library, builtinLibrary, loadProfileLibrary, WeaponDef, KIT_UNMAPPED } from '../core/presets';
import { gm, kindOf, GM_V } from '../core/doc';

const app = (window as any).gmApp; const host = (window as any).host; const h = app.h;
const doc = app.doc;

export let lib: Library = builtinLibrary();
const fx = new FxEngine(app.scene, {
  loadSound: async (ref: string) => {
    if (ref.startsWith('file:')) { const p = lib.soundDir + ref.slice(5); return (await host.exists(p)) ? host.read(p) : null; }
    if (doc.meta.sounds[ref]) return (await fetch(doc.meta.sounds[ref])).arrayBuffer();
    return null;
  },
});
app.fx = fx; app.builtinEffects = lib.effects;

// ---------------- dummy target ----------------
const target = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 2), new THREE.MeshBasicMaterial({ color: 0xff40ff, wireframe: true }));
target.name = 'GM_Target'; app.overlay.add(target); app.fxTarget = target;
let fxMul = 1, slow = false, track = false;
// Effect sizes are in "ship units": 1 unit = the model's longest side / profile.fxReferenceLength
// (kit: "a frigate is ~1 unit long"; the game normalises models to a longest side of ~1).
let modelLen = 1;
function measure() { const b = new THREE.Box3(); doc.meshes().forEach((m: THREE.Mesh) => b.expandByObject(m)); const s = b.isEmpty() ? new THREE.Vector3(1, 1, 1) : b.getSize(new THREE.Vector3()); modelLen = Math.max(s.x, s.y, s.z, 1e-4); }
doc.listeners.add(measure);
function autoScale() { return modelLen; }   // per-effect refLength converts effect units to model lengths
function placeTarget() { const s = app.vp.size; target.position.copy(app.vp.center).add(new THREE.Vector3(s * 0.4, s * 0.3, -s * 3)); target.scale.setScalar(s * 0.25); }
placeTarget();
doc.listeners.add(() => { if (!doc.dirty) placeTarget(); });

// drag the target in any view (capture phase, before the editor's own handling)
let tDrag: { v: any; start: THREE.Vector3; orig: THREE.Vector3 } | null = null;
for (const v of app.vp.views) v.el.addEventListener('mousedown', (e: MouseEvent) => {
  if (e.button !== 0 || (e.target as HTMLElement).tagName === 'BUTTON') return;
  const hit = app.vp.ray(v, e).intersectObject(target, false)[0];
  if (!hit) return;
  e.stopImmediatePropagation(); e.preventDefault();
  tDrag = { v, start: app.vp.planePoint(v, e, target.position), orig: target.position.clone() };
}, true);
window.addEventListener('mousemove', e => { if (tDrag) target.position.copy(tDrag.orig).add(app.vp.planePoint(tDrag.v, e, tDrag.start).sub(tDrag.start)); });
window.addEventListener('mouseup', () => { tDrag = null; });

// ---------------- frame hook ----------------
const turretBase = new Map<THREE.Object3D, { q: THREE.Quaternion; yaw: number; pitch: number }>();
const recoil = new RecoilAnimator();
app.frameHooks.push((dt: number) => {
  fx.scale = autoScale() * fxMul; fx.timeScale = slow ? 0.2 : 1;
  fx.root.visible = true;
  fx.update(dt);
  fx.audio.setListener(app.vp.main.camera);
  const sdt = dt * fx.timeScale;
  recoil.update(sdt);
  if (track) for (const t of doc.all((o: any) => kindOf(o) === 'turret')) aim(t, sdt);
  const f = $fps(); if (f) f.textContent = `${app.fpsNow?.() ?? ''} ${JSON.stringify(fx.liveCount)}`;
});
// set point-sprite sizing per view
const prevOnRender = app.vp.onRender;
app.vp.onRender = null;
const origRender = app.vp.render.bind(app.vp);
app.vp.render = (scene: any, overlay: any, setTex: any) => {
  const hook = app.vp.onRender;
  app.vp.onRender = (v: any) => { hook?.(v); fx.setViewport(v.camera, v.el.getBoundingClientRect().height * app.vp.renderer.getPixelRatio()); };
  origRender(scene, overlay, setTex); app.vp.onRender = hook;
};

function aim(t: THREE.Object3D, dt: number) {
  const d = gm(t); let st = turretBase.get(t); if (!st) { st = { q: t.quaternion.clone(), yaw: 0, pitch: 0 }; turretBase.set(t, st); }
  const p = t.parent!.worldToLocal(target.position.clone()).sub(t.position).applyQuaternion(st.q.clone().invert());
  const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
  const wantYaw = clamp(Math.atan2(-p.x, -p.z) * 180 / Math.PI, d.rotMin, d.rotMax), wantPitch = clamp(Math.atan2(p.y, Math.hypot(p.x, p.z)) * 180 / Math.PI, d.elevMin, d.elevMax);
  st.yaw += clamp(wantYaw - st.yaw, -d.rotRate * dt, d.rotRate * dt); st.pitch += clamp(wantPitch - st.pitch, -d.elevRate * dt, d.elevRate * dt);
  const qy = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...d.rotAxis).normalize(), THREE.MathUtils.degToRad(st.yaw));
  const qp = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...d.elevAxis).normalize(), THREE.MathUtils.degToRad(st.pitch));
  t.quaternion.copy(st.q).multiply(qy).multiply(qp);
}
function stopTracking() { for (const [t, s] of turretBase) t.quaternion.copy(s.q); turretBase.clear(); }

// ---------------- weapon resolution ----------------
export function weaponDef(id: string): WeaponDef | undefined { return doc.meta.weapons[id] ?? lib.weapons[id]; }
export function effectDef(w: WeaponDef | undefined, id: string): EffectDef | undefined { return (w && (doc.meta.effects[w.effect] ?? lib.effects[w.effect])) ?? lib.effects[id]; }

function partByName(n: string) { return doc.parts().find((p: any) => gm(p).name === n); }

/** Weapon points with no weapon assigned fire this one (so a freshly opened model can be test-fired at once). */
let defaultWeapon = '';
const pickDefault = () => { if (!lib.weapons[defaultWeapon]) defaultWeapon = ['phaser', 'laser'].find(k => lib.weapons[k]) ?? Object.keys(lib.weapons)[0] ?? ''; };
pickDefault();
const labelOf = (id: string) => weaponDef(id)?.label ?? id;

/** Same code path as the game runtime (src/runtime/gm-weapons.ts buildFireRequest + FxEngine). */
export function fireHardpoint(o: THREE.Object3D) {
  const g = gm(o); const unassigned = !g.weapon || !weaponDef(g.weapon);
  if (unassigned) o.userData.gm = { ...g, weapon: defaultWeapon };   // preview only, put back below
  try {
    const req = buildFireRequest(o, target, { weapons: doc.meta.weapons, effects: doc.meta.effects }, {
      fallback: { weapons: lib.weapons, effects: lib.effects }, targetRadius: target.scale.x,
      hullPoints: doc.hardpoints('Damage').map((d: any) => d.getWorldPosition(new THREE.Vector3())),
      findPart: partByName, recoil: (p, r) => recoil.start(p, r),
    });
    if (!req) { app.status(`${g.id}: no weapon definition (pick one in the Weapons panel)`); return 0; }
    return fx.fire(req);
  } finally { if (unassigned) o.userData.gm = g; }
}
const weapons = () => doc.hardpoints('Weapon');
function fired(list: THREE.Object3D[], what: string) {
  if (!weapons().length) return app.status('This model has no Weapon hardpoints yet: pick the Weapon tab and use "+ Add Weapon".');
  if (!list.length) return app.status(what);
  list.forEach(fireHardpoint);
  const un = list.filter(o => !gm(o).weapon).length;
  app.status(`Fired ${list.length} weapon point(s)${un ? `; ${un} with no weapon assigned used the default (${labelOf(defaultWeapon)})` : ''}. Drag the pink target ball to aim.`);
}
const selWeapons = () => app.selection.filter((o: any) => gm(o)?.type === 'Weapon');
const fireSel = () => { const ws = selWeapons(); fired(ws.length ? ws : weapons().slice(0, 1), ''); };
/**
 * Salvo: one shot from each Weapon point in turn, 0.5 s apart (2.5 s in slow motion).
 * Uses the selected Weapon points if two or more are selected, else all of them. Clear FX stops it.
 */
let salvoTimers: number[] = [];
export const SALVO_GAP = 0.5;
const stopSalvo = () => { salvoTimers.forEach(t => clearTimeout(t)); salvoTimers = []; };
const salvo = () => {
  if (!weapons().length) return fired([], '');
  stopSalvo();
  const sel = selWeapons(); const list = sel.length > 1 ? sel : weapons();
  const gap = SALVO_GAP * (slow ? 5 : 1) * 1000;
  list.forEach((o, i) => salvoTimers.push(window.setTimeout(() => {
    fireHardpoint(o); app.status(`Salvo: ${gm(o).id} (${i + 1} of ${list.length})`);
  }, i * gap)));
  app.status(`Salvo: ${list.length} weapon point(s), one every ${gap / 1000} s`);
};
const fireAll = () => fired(weapons(), '');

/** 150 missiles + 100 lasers, from the Weapon hardpoints when the model has them (else random points on it). */
export function stress() {
  const box = new THREE.Box3().setFromObject(doc.root);
  const hps = weapons().map((o: any) => o.getWorldPosition(new THREE.Vector3()));
  const rp = () => hps.length ? hps[Math.floor(Math.random() * hps.length)].clone() : new THREE.Vector3(THREE.MathUtils.lerp(box.min.x, box.max.x, Math.random()), THREE.MathUtils.lerp(box.min.y, box.max.y, Math.random()), THREE.MathUtils.lerp(box.min.z, box.max.z, Math.random()));
  for (let i = 0; i < 100; i++) fx.fireFrom({ effect: { ...lib.effects.laser, duration: 3 }, emitter: { shape: 'point', points: [] }, target }, (() => { const p = rp(); return () => p; })());
  for (let i = 0; i < 150; i++) fx.fireFrom({ effect: { ...lib.effects.missile, missile: { speed: 0.3, homing: 1, trail: 'smoke' } }, emitter: { shape: 'point', points: [] }, target }, (() => { const p = rp(); return () => p; })(), new THREE.Vector3(Math.random() - 0.5, 1, Math.random() - 0.5));
}

// ---------------- library loading ----------------
async function onProfile(p: any) {
  lib = await loadProfileLibrary(p, host.readText);
  app.builtinEffects = lib.effects; defaultWeapon = ''; pickDefault();
  for (const [name, s] of Object.entries(lib.sheets)) { const file = lib.sheetDir + '\\' + s.file; if (await host.exists(file)) fx.addSheet(name, s, 'file:///' + file.replace(/\\/g, '/')); }
  app.renderPanels();
}
app.onProfile = onProfile;
app.lib = () => lib;

// ---------------- UI ----------------
const $fps = () => document.getElementById('fxinfo');
// Weapons Test panel: lower right, under the selection panel (built once; it does not depend on the selection)
function renderWeaponTest() {
  const W = document.getElementById('wtest'); if (!W) return;
  const sl = h('input', { type: 'range', min: '0.1', max: '5', step: '0.1', value: String(fxMul), title: 'Size of the weapon effects (1 = normal). Fire, then drag this to see the change.',
    oninput: (e: any) => { fxMul = +e.target.value; app.status(`Effect size x${fxMul.toFixed(1)}`); } });
  const turrets = () => doc.all((o: any) => kindOf(o) === 'turret').length;
  W.replaceChildren(h('h3', { title: 'Try the weapons on this model against the pink target ball (drag it in any view to aim)' }, 'Weapons Test'),
    h('div', { class: 'row' },
      h('button', { onclick: fireSel, title: 'Fire the selected Weapon point(s) at the pink target ball (or the first one if none is selected)' }, 'Fire'),
      h('button', { onclick: salvo, title: `One shot from each Weapon point in turn, ${SALVO_GAP} s apart (the selected points if two or more are selected)` }, 'Salvo'),
      h('button', { onclick: fireAll, title: 'Every Weapon point fires at once' }, 'Fire All'),
      h('button', { onclick: () => { stress(); app.status(`Stress test: 150 missiles + 100 lasers${weapons().length ? ' from the Weapon points' : ''}`); }, title: '150 missiles + 100 lasers at once (speed check)' }, 'Stress')),
    h('div', { class: 'row' },
      h('button', { class: slow ? 'on' : '', title: 'Play effects at 1/5 speed (Salvo shots also come 5x slower)', onclick: (e: any) => { slow = !slow; e.target.classList.toggle('on', slow); app.status(slow ? 'Slow motion on (1/5 speed)' : 'Slow motion off'); } }, 'Slow-mo'),
      h('button', { class: track ? 'on' : '', title: 'Turrets turn to follow the pink target ball (make turrets in Parts & turrets)',
        onclick: (e: any) => { track = !track; if (!track) stopTracking(); e.target.classList.toggle('on', track); const n = turrets(); app.status(track ? (n ? `${n} turret(s) tracking the target` : 'Tracking on, but this model has no turrets (Parts & turrets → Turret)') : 'Tracking off'); } }, 'Track'),
      h('button', { title: 'Remove all effects in flight and stop a Salvo', onclick: () => { stopSalvo(); fx.clear(); app.status('Effects cleared'); } }, 'Clear FX'),
      h('button', { title: 'Mute / unmute weapon sounds', onclick: (e: any) => { fx.audio.muted = !fx.audio.muted; e.target.textContent = fx.audio.muted ? 'Sound off' : 'Sound on'; app.status(fx.audio.muted ? 'Sound muted' : 'Sound on'); } }, fx.audio.muted ? 'Sound off' : 'Sound on')),
    h('div', { class: 'row' }, h('span', { title: 'Size of the weapon effects (1 = normal)' }, 'Size'), sl,
      h('span', { id: 'fxinfo', style: 'color:#8b94a3;margin-left:4px' })));
}
renderWeaponTest();
let fpsFrames = 0, fpsTime = performance.now(), fpsVal = 0;
app.frameHooks.push(() => { fpsFrames++; const t = performance.now(); if (t - fpsTime > 500) { fpsVal = fpsFrames * 1000 / (t - fpsTime); fpsFrames = 0; fpsTime = t; } });
app.fpsNow = () => `${fpsVal.toFixed(0)} FPS`;

app.leftHooks.push((L: HTMLElement) => {
  L.append(h('h3', {}, 'Weapons'));
  const sel = selWeapons(); const all = { ...lib.weapons, ...doc.meta.weapons } as Record<string, WeaponDef>;
  const opts = (s: HTMLSelectElement, cur: string) => { for (const w of Object.values(all)) s.append(h('option', { value: w.id, selected: cur === w.id }, w.label ?? w.id)); return s; };
  const ws = weapons(); const assigned = ws.filter((o: any) => gm(o).weapon).length;
  L.append(h('div', { class: 'hint' }, ws.length ? `${ws.length} Weapon points, ${assigned} with a weapon assigned.` : 'No Weapon points yet: add some in Hardpoints first.'));
  // default for unassigned points
  const dsel = opts(h('select', { title: 'Weapon points with nothing assigned fire this when you test-fire', onchange: (e: any) => { defaultWeapon = e.target.value; app.status(`Unassigned Weapon points now fire ${labelOf(defaultWeapon)}`); } }) as HTMLSelectElement, defaultWeapon);
  L.append(h('div', { class: 'row' }, h('label', { style: 'width:auto' }, 'Default'), dsel));
  // assign
  const cur = sel.length ? (gm(sel[0]).weapon || '') : '';
  const wsel = opts(h('select', {}) as HTMLSelectElement, cur || defaultWeapon);
  L.append(h('div', { class: 'hint' }, sel.length ? `Selected: ${sel.map((o: any) => gm(o).id).slice(0, 4).join(', ')}${sel.length > 4 ? '…' : ''} — ${cur ? labelOf(cur) : 'no weapon (fires the default)'}` : 'Select Weapon point(s) to assign them a weapon.'));
  L.append(h('div', { class: 'row' }, wsel,
    h('button', { onclick: () => { if (!sel.length) return app.status('Select Weapon points first (click them, or Shift-click for more)'); assignWeapon(sel, wsel.value); fired(sel, ''); } }, 'Assign to selected'),
    h('button', { onclick: () => { if (!ws.length) return app.status('No Weapon points'); assignWeapon(ws, wsel.value); app.status(`All ${ws.length} Weapon points now use ${labelOf(wsel.value)}`); } }, 'Assign to all')));
  // multi-point emitters
  const shapeSel = h('select', {}) as HTMLSelectElement;
  for (const [v, t] of [['strip', 'Strip (beam sweeps along points)'], ['pair', 'Pair (fires from 2 points)'], ['focus', 'Focus (feeds converge)'], ['array', 'Array (ripple fire)'], ['cells', 'Missile cells']]) shapeSel.append(h('option', { value: v }, t));
  L.append(h('div', { class: 'row' }, shapeSel, h('button', { onclick: () => makeEmitter(shapeSel.value), title: 'First selected Weapon point becomes the emitter; the other selected points become its sub-points (in selection order)' }, 'Make emitter')));
});

function assignWeapon(objs: THREE.Object3D[], id: string) {
  if (!objs.length || !id) return app.status('Select Weapon points and a weapon');
  doc.edit('Assign weapon', () => {
    const w = weaponDef(id)!; const e = effectDef(w, id);
    doc.meta.weapons[id] = JSON.parse(JSON.stringify(w)); if (e) doc.meta.effects[w.effect] = JSON.parse(JSON.stringify(e));
    objs.forEach(o => { o.userData.gm = { ...gm(o), weapon: id }; });
  });
}

function makeEmitter(shape: string) {
  const [main, ...rest] = app.selection.filter((o: any) => gm(o)?.type === 'Weapon');
  if (!main || (!rest.length && shape !== 'array')) return app.status('Select the main Weapon point, then the other points');
  doc.edit('Make emitter', () => {
    const g = gm(main); const label = { strip: 'Strip', pair: 'P', focus: 'Feed', array: 'E', cells: 'Cell' }[shape]!;
    const ids: string[] = [];
    rest.forEach((o: THREE.Object3D, i: number) => {
      main.attach(o); const id = `${g.id}_${label}${i + 1}`; o.userData.gm = { v: GM_V, kind: 'subpoint', id, ...(gm(o).floating ? { floating: true } : {}) }; o.name = id; ids.push(id);
    });
    if (shape === 'focus') main.userData.gm = { ...g, emitter: { shape, feeds: ids, charge: 1.2 }, floating: g.floating ?? true };
    else if (shape === 'strip' || shape === 'pair') main.userData.gm = { ...g, emitter: { shape, points: ids } };
    else main.userData.gm = { ...g, emitter: { shape, points: ids, pattern: 'ripple', interval: shape === 'cells' ? 0.08 : 0.04 } };
  });
  app.select([main]);
}

app.rightHooks.push((R: HTMLElement, o: THREE.Object3D | null) => {
  if (!o || gm(o)?.type !== 'Weapon') { if (!o) R.append(h('details', { style: 'margin-top:10px;color:#8b94a3' }, h('summary', {}, 'Kit preset fields not used by GameModeler'), ...KIT_UNMAPPED.map(s => h('div', { style: 'margin:2px 0' }, '• ' + s)))); return; }
  const g = gm(o); const w = weaponDef(g.weapon); const e = effectDef(w, g.weapon);
  R.append(h('h3', {}, 'Effect ' + (w?.effect ?? '(none)')));
  const ta = h('textarea', { rows: 14, style: 'width:100%;font:11px monospace' }) as HTMLTextAreaElement; ta.value = JSON.stringify(e ?? {}, null, 1);
  R.append(ta, h('div', { class: 'row' },
    h('button', { onclick: () => { try { const ne = JSON.parse(ta.value); const wid = g.weapon || 'custom_' + g.id; doc.setMeta((m: any) => { m.effects[ne.id || wid] = ne; m.weapons[wid] = { ...(w ?? { id: wid, label: wid, sounds: {} }), effect: ne.id || wid }; }); if (!g.weapon) doc.setData(o, { weapon: wid }); fireHardpoint(o); } catch (err: any) { app.status('Effect JSON: ' + err.message); } } }, 'Apply + fire'),
    h('button', { onclick: () => fireHardpoint(o) }, 'Fire')));
  R.append(h('h3', {}, 'Sounds'));
  for (const ph of ['charge', 'fire', 'loop', 'end', 'impact'] as const) {
    R.append(h('div', { class: 'row' }, h('label', {}, ph), h('span', { style: 'flex:1;overflow:hidden' }, (w?.sounds as any)?.[ph] ?? '—'),
      h('button', { onclick: async () => {
        const f = await host.openFile([{ name: 'Sound', extensions: ['mp3', 'wav', 'ogg'] }]); if (!f) return;
        const buf = new Uint8Array(await host.read(f)); let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        const ext = f.split('.').pop()!.toLowerCase(); const mime = ext === 'mp3' ? 'audio/mpeg' : ext === 'ogg' ? 'audio/ogg' : 'audio/wav';
        const sid = f.split(/[\\/]/).pop()!; const wid = g.weapon || 'custom_' + g.id;
        doc.setMeta((m: any) => { m.sounds[sid] = `data:${mime};base64,` + btoa(bin); const cur = m.weapons[wid] ?? JSON.parse(JSON.stringify(w ?? { id: wid, label: wid, effect: wid, sounds: {} })); cur.sounds = { ...cur.sounds, [ph]: sid }; m.weapons[wid] = cur; });
        if (!g.weapon) doc.setData(o, { weapon: wid });
      } }, 'Set…')));
  }
});

// ---------------- test 8 ----------------
const test8 = {
  name: '8. Game runtime plays saved weapons exactly as the editor (same requests, effects spawn)', fn: async () => {
    const assert = (c: any, m: string) => { if (!c) throw new Error(m); };
    const sfc = app.profiles().find((p: any) => p.profile === 'SFC'); if (!sfc) throw new Error('SFC profile not loaded');
    await onProfile(sfc);
    const { exportGlb, parseGlb } = await import('../core/gltf-io');
    const rt = await import('../runtime/index');
    doc.load(new THREE.Group(), [], sfc);
    doc.root.add(new THREE.Mesh(new THREE.BoxGeometry(1, 0.3, 2), new THREE.MeshStandardMaterial())); doc.register(doc.root);
    const kitIds = ['phaser', 'photon', 'disruptor', 'hellbore', 'fusion', 'plasma:PL-R'];
    const hps = kitIds.map((_, i) => doc.addHardpoint('Weapon', new THREE.Vector3(-0.4 + i * 0.16, 0.15, -0.5)));
    app.select(hps); kitIds.forEach((id, i) => { app.select([hps[i]]); assignWeapon([hps[i]], id); });
    // a strip emitter and a built-in weapon too
    const s1 = doc.addHardpoint('Weapon', new THREE.Vector3(-0.3, 0.15, 0.5)), s2 = doc.addHardpoint('Weapon', new THREE.Vector3(0, 0.15, 0.5)), s3 = doc.addHardpoint('Weapon', new THREE.Vector3(0.3, 0.15, 0.5));
    app.select([s1, s2, s3]); makeEmitter('strip'); assignWeapon([s1], 'rakingBeam');
    // editor requests
    const editorReq = (o: THREE.Object3D) => buildFireRequest(o, target, { weapons: doc.meta.weapons, effects: doc.meta.effects }, { fallback: { weapons: lib.weapons, effects: lib.effects } });
    const summary = (r: any, root: THREE.Object3D) => { root.updateMatrixWorld(true); return JSON.stringify({ e: r.effect, s: r.sounds, shape: r.emitter.shape, pts: r.emitter.points.map((p: any) => p.getWorldPosition(new THREE.Vector3()).toArray().map((v: number) => +v.toFixed(5))) }); };
    const ids = doc.hardpoints('Weapon').filter((o: any) => gm(o).weapon).map((o: any) => gm(o).id);
    const ed = new Map<string, string>(ids.map((id: string) => [id, summary(editorReq(doc.byId(id))!, doc.root)]));
    // game side: only the saved file + the runtime bundle
    const gltf = await parseGlb(await exportGlb(doc, sfc));
    const ship = rt.readGameModel(gltf);
    const scene = new THREE.Scene(); scene.add(gltf.scene);
    for (const id of ids) {
      const node = ship.byId(id)!.node;
      const req = rt.buildFireRequest(node, target, { weapons: ship.weapons, effects: ship.effects });
      assert(req, id + ': runtime found no weapon definition in the file');
      assert(summary(req, gltf.scene) === ed.get(id), `${id}: runtime request differs from the editor\n editor  ${ed.get(id)!.slice(0, 300)}\n runtime ${summary(req, gltf.scene).slice(0, 300)}`);
    }
    const sheets = lib.sheets; const dir = lib.sheetDir;
    const player = rt.createWeaponPlayer({ scene, model: ship, sheets, sheetUrl: (n: string) => sheets[n] ? 'file:///' + (dir + '\\' + sheets[n].file).replace(/\\/g, '/') : null,
      loadSound: async (ref: string) => ref.startsWith('file:') ? host.read(lib.soundDir + ref.slice(5)) : null });
    const tgt = new THREE.Object3D(); tgt.position.set(0, 0, -6); scene.add(tgt);
    player.fireAll(tgt);
    for (let i = 0; i < 20; i++) player.update(0.05);
    const live = player.fx.liveCount;
    assert(live.beams + live.particles > 0, 'nothing spawned: ' + JSON.stringify(live));
    // the bundle imports nothing but three
    const js: string = await host.readText((await host.paths()).appDir + '\\dist\\runtime\\gamemodeler-runtime.js');
    const imports = [...js.matchAll(/^import .* from ["']([^"']+)["']/gm)].map(m => m[1]);
    assert(imports.length && imports.every(i => i === 'three'), 'bundle imports: ' + imports.join(', '));
    host.log(`   ${ids.length} weapons identical in editor and runtime; runtime live ${JSON.stringify(live)}; bundle ${(js.length / 1024).toFixed(0)} KB`);
    player.dispose();
  },
};

// ---------------- test 4 ----------------
app.extraTests = [{
  name: '4. Kit weapons fire with preset + sound; 150 missiles + 100 lasers > 30 FPS', fn: async () => {
    const paths = await host.paths(); const profs = app.profiles?.() ?? [];
    const sfc = profs.find((p: any) => p.profile === 'SFC'); if (!sfc) throw new Error('SFC profile not loaded');
    await onProfile(sfc);
    const box = new THREE.Mesh(new THREE.BoxGeometry(1, 0.3, 2), new THREE.MeshStandardMaterial()); doc.root.add(box); doc.register(doc.root);
    app.vp.frame(new THREE.Box3().setFromObject(doc.root)); placeTarget(); measure(); fx.scale = autoScale();
    if (Math.abs(fx.scale - 2) > 1e-6) throw new Error('FX scale should equal the model length (2), got ' + fx.scale);
    const hp = doc.addHardpoint('Weapon', new THREE.Vector3(0, 0.15, -1));
    let fired = 0, sounds = 0; const missing: string[] = [];
    for (const pw of sfc.weapons) {
      doc.setData(hp, { weapon: pw.id });
      const w = weaponDef(pw.id); const e = effectDef(w, pw.id);
      if (!e) { missing.push(pw.id + ' (no effect)'); continue; }
      if (e.sprite && !fx.hasSheet(e.sprite.sheet)) missing.push(pw.id + ' sheet ' + e.sprite.sheet);
      const nb = fx.beams.beams.length;
      if (fireHardpoint(hp) > 0) fired++;
      if (e.type === 'beam' && !e.delay && fx.beams.beams.length <= nb) missing.push(pw.id + ' beam not spawned');
      if (w?.sounds.fire) { const b = await fx.audio.buffer(w.sounds.fire); if (b) sounds++; else missing.push(pw.id + ' sound ' + w.sounds.fire); }
      for (let i = 0; i < 3; i++) fx.update(0.05);
    }
    host.log(`   fired ${fired}/${sfc.weapons.length} kit weapons, ${sounds} sounds decoded${missing.length ? '; problems: ' + missing.join(', ') : ''}`);
    if (fired !== sfc.weapons.length || missing.length) throw new Error('kit weapon problems: ' + missing.join(', '));
    // performance: render the 4 views with 150 missiles + 100 lasers live
    fx.clear(); stress(); fx.update(0.3);
    const gl = app.vp.renderer.getContext(); const N = 60; const t0 = performance.now();
    for (let i = 0; i < N; i++) { fx.update(1 / 60); app.vp.render(app.scene, app.overlay, () => { }); gl.finish(); }
    const fpsMeasured = N * 1000 / (performance.now() - t0);
    host.log(`   stress: ${JSON.stringify(fx.liveCount)} -> ${fpsMeasured.toFixed(1)} FPS (4 views)`);
    if (fx.liveCount.missiles < 150 || fx.liveCount.beams < 100) throw new Error('stress did not spawn everything');
    if (fpsMeasured < 30) throw new Error('too slow: ' + fpsMeasured.toFixed(1));
    fx.clear();
  },
}, test8];
