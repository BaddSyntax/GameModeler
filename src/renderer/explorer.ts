// Model explorer: a folder tree like Windows Explorer; clicking a folder previews its first .glb (skipping "_brk" files).
// A list on the right shows every .glb in the folder when there is more than one.
// Open (into the editor), Rename (folder + the files named after it, stays in place), Move, Delete (to the Recycle Bin), Refresh.
// Shows the triangle count, texture resolutions, part colours and hardpoints.
import * as THREE from 'three';
import { parseGlb } from '../core/gltf-io';
import { GMDocument, gm, kindOf } from '../core/doc';
import { detectProfile, HARDPOINT_COLOURS, HARDPOINT_TYPES } from '../core/profile';

const app = (window as any).gmApp; const host = (window as any).host; const h = app.h;

const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
const isBrk = (f: string) => /_brk/i.test(f);
/** First .glb in a file list that is not a break-apart ("_brk") or temporary file. */
export function firstModel(files: string[]): string | null {
  return files.filter(f => /\.glb$/i.test(f) && !isBrk(f) && !/\.gm_tmp/i.test(f)).sort(natural)[0] ?? null;
}

const TYPE_COLOURS = HARDPOINT_COLOURS;

const css = `
#gmx{position:fixed;inset:0;z-index:20;background:var(--bg);display:none;grid-template-columns:320px 1fr auto;grid-template-rows:34px 1fr}
#gmx .bar{grid-column:1/4;display:flex;gap:4px;align-items:center;padding:4px;border-bottom:1px solid var(--line);background:var(--panel)}
#gmx .path{flex:1;color:var(--dim);overflow:hidden;white-space:nowrap;text-overflow:ellipsis;margin:0 8px}
#gmx .tree{overflow:auto;background:var(--panel);border-right:1px solid var(--line);padding:4px 0;outline:none}
#gmx .node{display:flex;align-items:center;gap:2px;padding:1px 4px;cursor:pointer;white-space:nowrap}
#gmx .node:hover,#gmx .file:hover{background:#252b35}#gmx .node.sel,#gmx .file.sel{background:#2a4a70}#gmx .files:focus{outline:1px solid #4a8ad0;outline-offset:-1px}#gmx .files:focus .file.sel{background:#3a6aa8}
#gmx .tw{width:14px;text-align:center;color:var(--dim);flex:none}
#gmx .files{width:240px;overflow:auto;background:var(--panel);border-left:1px solid var(--line);padding:4px 0;display:none}
#gmx .files h3{margin:4px 8px}#gmx .file{padding:3px 8px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#gmx .view{position:relative;overflow:hidden}#gmx canvas{position:absolute;inset:0;width:100%;height:100%}
#gmx .ov{position:absolute;padding:6px 10px;background:#0009;border-radius:4px;pointer-events:none;font-size:13px}
#gmx .tl{left:8px;top:8px}#gmx .tr{right:8px;top:8px;text-align:right}#gmx .bl{left:8px;bottom:8px;font-size:15px;font-weight:600}
#gmx .br{right:8px;bottom:8px;max-height:60%;overflow:auto;pointer-events:auto}
#gmx .sw{display:inline-block;width:10px;height:10px;margin-right:5px;border-radius:2px;vertical-align:middle}
#gmx button:disabled{opacity:.4}
#gmx .msg{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--dim);font-size:15px;pointer-events:none}`;

interface TNode { path: string; name: string; depth: number; hasChildren: boolean; open: boolean; kids: TNode[] | null; el?: HTMLElement }

class Explorer {
  root = h('div', { id: 'gmx' }); tree = h('div', { class: 'tree', tabindex: '0' }); view = h('div', { class: 'view' }); files = h('div', { class: 'files', tabindex: '0' });
  canvas = document.createElement('canvas'); renderer!: THREE.WebGLRenderer;
  scene = new THREE.Scene(); cam = new THREE.PerspectiveCamera(40, 1, 0.001, 1e5); model: THREE.Object3D | null = null; doc: GMDocument | null = null;
  ov = { tl: h('div', { class: 'ov tl' }), tr: h('div', { class: 'ov tr' }), bl: h('div', { class: 'ov bl' }), br: h('div', { class: 'ov br' }), msg: h('div', { class: 'msg' }) };
  pathEl = h('span', { class: 'path' }); colourBtn!: HTMLElement; hpBtn!: HTMLElement;
  nodes: TNode[] = []; sel: TNode | null = null; folder = ''; glbs: string[] = []; current: string | null = null;
  get file() { return this.current ? this.folder + '\\' + this.current : null; }
  colours = false; showHp = false;
  partMats = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>(); colourMats = new Map<THREE.Mesh, THREE.Material>();
  partLegend: HTMLElement[] = []; hpLegend: HTMLElement[] = [];
  markers = new THREE.Group(); markerGeo = new THREE.SphereGeometry(1, 10, 8);
  orbit = { yaw: 2.4, pitch: 0.45, dist: 3, target: new THREE.Vector3(), r: 1 }; loadToken = 0; running = false;

  constructor() {
    document.head.append(h('style', {}, css));
    this.colourBtn = h('button', { onclick: () => this.toggleColours(), title: 'Each part in its own colour (C)' }, 'Part colours');
    this.hpBtn = h('button', { onclick: () => this.toggleHardpoints(), title: 'Show the hardpoints (H)' }, 'Hardpoints');
    const bar = h('div', { class: 'bar' },
      h('b', {}, 'Explorer'), this.pathEl,
      h('button', { onclick: () => this.open(), title: 'Open this model in the editor (Enter)' }, 'Open'),
      h('button', { onclick: () => this.rename(), title: 'Rename the folder and the files named after it; it stays where it is in the list (F2)' }, 'Rename…'),
      h('button', { onclick: () => this.move(), title: 'Move the folder into another folder (M)' }, 'Move…'),
      h('button', { onclick: () => this.remove(), title: 'Move the folder to the Recycle Bin (Delete)' }, 'Delete…'),
      h('button', { onclick: () => this.refresh(), title: 'Re-read the selected folder and everything below it from disk (F5)' }, 'Refresh'),
      this.colourBtn, this.hpBtn,
      h('button', { onclick: () => this.showInWindows(), title: 'Open the selected folder in Windows Explorer (W)' }, 'Open in Windows'),
      h('button', { onclick: () => this.close() }, 'Close'));
    this.view.append(this.canvas, this.ov.tl, this.ov.tr, this.ov.bl, this.ov.br, this.ov.msg);
    this.root.append(bar, this.tree, this.view, this.files);
    document.body.append(this.root);
    this.scene.background = new THREE.Color(0x0b0d12);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x404050, 1.3)); const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(3, 5, 4); this.scene.add(sun);
    this.markers.renderOrder = 10; this.scene.add(this.markers);
    this.installOrbit(); this.installKeys();
  }

  // ---------- show / hide ----------
  async show() {
    if (!this.renderer) { this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true }); this.renderer.outputColorSpace = THREE.SRGBColorSpace; this.renderer.setPixelRatio(devicePixelRatio); }
    this.root.style.display = 'grid'; host.setState('explorerOpen', true);
    if (!this.nodes.length) await this.buildRoots();
    this.tree.focus();
    if (!this.running) { this.running = true; this.loop(); }
  }
  close() { this.root.style.display = 'none'; this.running = false; host.setState('explorerOpen', false); }
  loop = () => {
    if (!this.running) return;
    const r = this.view.getBoundingClientRect(); const w = Math.max(1, r.width | 0), hh = Math.max(1, r.height | 0);
    if (this.canvas.width !== Math.floor(w * this.renderer.getPixelRatio())) this.renderer.setSize(w, hh, false);
    const o = this.orbit; this.cam.aspect = w / hh;
    this.cam.position.copy(o.target).add(new THREE.Vector3(Math.sin(o.yaw) * Math.cos(o.pitch), Math.sin(o.pitch), Math.cos(o.yaw) * Math.cos(o.pitch)).multiplyScalar(o.dist));
    this.cam.near = o.dist / 1000; this.cam.far = o.dist * 1000; this.cam.lookAt(o.target); this.cam.updateProjectionMatrix();
    this.updateMarkers();
    this.renderer.render(this.scene, this.cam);
    requestAnimationFrame(this.loop);
  };

  // ---------- tree ----------
  async buildRoots() {
    let last = ''; try { last = (await host.getState()).explorerLast ?? localStorage.getItem('gm.explorer.last') ?? ''; } catch { }
    const drives: string[] = await host.drives();
    this.nodes = drives.map(d => ({ path: d, name: d, depth: 0, hasChildren: true, open: false, kids: null }));
    if (last && await host.exists(last)) await this.reveal(last); else if (await host.exists('C:\\GameModeler')) await this.reveal('C:\\GameModeler'); else this.renderTree();
  }
  async loadKids(n: TNode) {
    if (n.kids) return;
    const ds: { name: string; hasChildren: boolean }[] = await host.listDirs(n.path);
    n.kids = ds.map(d => ({ path: n.path.replace(/\\$/, '') + '\\' + d.name, name: d.name, depth: n.depth + 1, hasChildren: d.hasChildren, open: false, kids: null }));
    n.hasChildren = n.kids.length > 0;
  }
  visible(): TNode[] { const out: TNode[] = []; const walk = (ns: TNode[]) => { for (const n of ns) { out.push(n); if (n.open && n.kids) walk(n.kids); } }; walk(this.nodes); return out; }
  renderTree() {
    this.tree.innerHTML = '';
    for (const n of this.visible()) {
      const tw = h('span', { class: 'tw', onclick: async (e: MouseEvent) => { e.stopPropagation(); await this.toggle(n); } }, n.hasChildren ? (n.open ? '▾' : '▸') : '');
      n.el = h('div', { class: 'node' + (n === this.sel ? ' sel' : ''), style: `padding-left:${4 + n.depth * 14}px`, onclick: () => this.select(n), ondblclick: () => this.toggle(n), title: n.path }, tw, '📁 ' + n.name);
      this.tree.append(n.el);
    }
    this.sel?.el?.scrollIntoView({ block: 'nearest' });
  }
  async toggle(n: TNode, open = !n.open) { if (open) await this.loadKids(n); n.open = open && !!n.kids?.length; this.renderTree(); }
  /** expand the tree down to a path and select it */
  async reveal(p: string) {
    p = await host.realpath(p);   // long names, real case (8.3 short names would not match the tree)
    const parts = p.replace(/\\$/, '').split('\\'); let list = this.nodes; let node: TNode | undefined; let cur = '';
    for (let i = 0; i < parts.length; i++) {
      cur = i === 0 ? parts[0] + '\\' : cur.replace(/\\$/, '') + '\\' + parts[i];
      node = list.find(n => n.path.toLowerCase() === cur.toLowerCase()); if (!node) break;
      if (i < parts.length - 1) { await this.loadKids(node); node.open = true; list = node.kids!; }
    }
    this.renderTree(); if (node) await this.select(node);
  }
  parentOf(n: TNode): TNode | null { for (const v of this.visible()) if (v.kids?.includes(n)) return v; return null; }

  // ---------- folder + file list ----------
  async select(n: TNode) {
    this.sel = n; this.pathEl.textContent = n.path; this.renderTree();
    host.setState('explorerLast', n.path);
    this.folder = n.path.replace(/\\$/, '');
    const all: string[] = await host.list(n.path);
    if (this.sel !== n) return;
    this.glbs = all.filter(f => /\.glb$/i.test(f) && !/\.gm_tmp/i.test(f)).sort(natural);
    const pick = firstModel(this.glbs) ?? (this.glbs.length ? this.glbs[0] : null);
    this.renderFiles();
    if (!pick) { this.clearModel(); this.current = null; this.ov.tl.textContent = ''; this.ov.msg.textContent = 'No .glb in this folder'; this.renderFiles(); return; }
    await this.loadFile(pick);
  }
  renderFiles() {
    this.files.style.display = this.glbs.length > 1 ? 'block' : 'none';
    this.files.replaceChildren(h('h3', {}, `${this.glbs.length} models`), ...this.glbs.map(f =>
      h('div', { class: 'file' + (f === this.current ? ' sel' : ''), title: f, onclick: () => { this.files.focus(); this.loadFile(f); } }, f)));
    this.files.querySelector('.file.sel')?.scrollIntoView({ block: 'nearest' });
  }
  /** Up/Down in the model list on the right (folders with several models). */
  async stepFile(d: number) {
    if (this.glbs.length < 2) return false;
    const i = this.current ? this.glbs.indexOf(this.current) : -1;
    const j = Math.max(0, Math.min(this.glbs.length - 1, i + d));
    if (j !== i) await this.loadFile(this.glbs[j]);
    return true;
  }
  async showInWindows() {
    const p = this.sel?.path ?? this.folder; if (!p) return app.status('No folder selected');
    const err = await host.openFolder(p);
    app.status(err ? 'Could not open: ' + err : 'Opened in Windows Explorer: ' + p);
  }

  // ---------- preview ----------
  async loadFile(name: string) {
    const token = ++this.loadToken;
    this.current = name; this.renderFiles();
    this.clearModel(); this.ov.msg.textContent = 'Loading…';
    try {
      const data = await host.read(this.folder + '\\' + name);
      const { scene, animations } = await parseGlb(data);
      if (token !== this.loadToken) { dispose(scene); return; }
      const doc = new GMDocument(); doc.load(scene, animations, detectProfile(scene, app.profiles(), app.profile));
      this.setModel(doc, name);
    } catch (e: any) { if (token === this.loadToken) this.ov.msg.textContent = 'Could not read ' + name + ': ' + e.message; }
  }
  clearModel() {
    if (this.model) { this.scene.remove(this.model); dispose(this.model); }
    this.model = null; this.doc = null; this.partMats.clear(); this.colourMats.forEach(m => m.dispose()); this.colourMats.clear();
    this.markers.clear(); this.partLegend = []; this.hpLegend = [];
    this.ov.tr.textContent = ''; this.ov.bl.textContent = ''; this.ov.br.innerHTML = ''; this.ov.br.style.display = 'none';
  }
  setModel(doc: GMDocument, name: string) {
    const root = doc.root; this.model = root; this.doc = doc; this.scene.add(root); this.ov.msg.textContent = '';
    doc.lods().forEach(l => l.visible = false);   // the main model is what is shown and measured
    const meshes = doc.meshes();
    const tris = meshes.reduce((s, m) => s + triCount(m), 0);
    this.ov.bl.textContent = `${Math.round(tris).toLocaleString()} triangles`;
    this.ov.tl.textContent = name;
    this.ov.tr.innerHTML = textureSummary(meshes);
    // colour groups: named parts, else each mesh
    const parts = doc.parts();
    const groups: { name: string; meshes: THREE.Mesh[] }[] = parts.length
      ? parts.map(p => { const ms: THREE.Mesh[] = []; p.traverse(o => { if ((o as THREE.Mesh).isMesh) ms.push(o as THREE.Mesh); }); return { name: gm(p).name, meshes: ms }; })
      : meshes.map((m, i) => ({ name: m.name || `mesh ${i + 1}`, meshes: [m] }));
    const inPart = new Set(groups.flatMap(g => g.meshes));
    const rest = meshes.filter(m => !inPart.has(m)); if (parts.length && rest.length) groups.push({ name: '(not in a part)', meshes: rest });
    this.partLegend = [h('div', { style: 'color:var(--dim);margin-bottom:3px' }, parts.length ?`${parts.length} parts` : `no parts: ${meshes.length} meshes`)];
    groups.forEach((g, i) => {
      const c = g.name === '(not in a part)' ? new THREE.Color(0x777777) : partColour(i);
      const mat = new THREE.MeshLambertMaterial({ color: c });
      for (const m of g.meshes) { this.partMats.set(m, m.material); this.colourMats.set(m, mat); }
      this.partLegend.push(h('div', {}, h('span', { class: 'sw', style: `background:#${c.getHexString()}` }), `${g.name}  `, h('span', { style: 'color:var(--dim)' }, Math.round(g.meshes.reduce((s, m) => s + triCount(m), 0)).toLocaleString())));
    });
    this.buildMarkers(doc);
    this.applyColours(); this.applyHardpoints();
    this.frame();
  }
  frame() {
    const box = new THREE.Box3(); this.doc?.meshes().forEach(m => box.expandByObject(m)); if (box.isEmpty()) box.setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3(1, 1, 1));
    box.getCenter(this.orbit.target); this.orbit.r = box.getSize(new THREE.Vector3()).length() / 2 || 1; this.orbit.dist = this.orbit.r * 2.6;
  }
  renderLegend() {
    const kids: HTMLElement[] = [];
    if (this.colours) kids.push(...this.partLegend);
    if (this.showHp) { if (kids.length) kids.push(h('div', { style: 'height:6px' })); kids.push(...this.hpLegend); }
    this.ov.br.replaceChildren(...kids);
    this.ov.br.style.display = kids.length ? 'block' : 'none';
  }
  toggleColours() { this.colours = !this.colours; this.colourBtn.classList.toggle('on', this.colours); this.applyColours(); }
  applyColours() { for (const [m, orig] of this.partMats) m.material = this.colours ? this.colourMats.get(m)! : orig; this.renderLegend(); }

  // ---------- hardpoints ----------
  buildMarkers(doc: GMDocument) {
    this.markers.clear();
    const counts = new Map<string, number>();
    for (const o of doc.hardpoints()) {
      const t = gm(o).type; counts.set(t, (counts.get(t) ?? 0) + 1);
      const col = TYPE_COLOURS[t] ?? 0xffffff;
      const g = new THREE.Group(); g.userData.target = o; g.userData.type = t;
      g.add(new THREE.Mesh(this.markerGeo, new THREE.MeshBasicMaterial({ color: col, depthTest: false, transparent: true, opacity: gm(o).floating ? 0.55 : 0.95 })));
      g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -4)]), new THREE.LineBasicMaterial({ color: col, depthTest: false })));
      this.markers.add(g);
      o.children.filter(c => kindOf(c) === 'subpoint').forEach(c => {
        const s = new THREE.Mesh(this.markerGeo, new THREE.MeshBasicMaterial({ color: new THREE.Color(col).lerp(new THREE.Color(0xffffff), 0.45), depthTest: false, transparent: true }));
        s.userData.target = c; s.userData.sub = true; s.userData.type = t; this.markers.add(s);
      });
    }
    this.hpCounts = counts;
    this.hpTypes = HARDPOINT_TYPES.filter(t => counts.has(t));
    if (!this.hpTypes.includes(this.hpType as any)) this.hpType = this.hpTypes[0] ?? 'Weapon';
    this.renderHpLegend();
  }
  hpType = 'Weapon'; hpTypes: string[] = []; hpCounts = new Map<string, number>();
  /** Only one hardpoint type is shown at a time; click a legend row (or press T) to pick another. */
  setHpType(t: string) {
    this.hpType = t;
    for (const m of this.markers.children) m.visible = m.userData.type === t;
    this.renderHpLegend(); this.renderLegend();
  }
  nextHpType(step = 1) { if (!this.hpTypes.length) return; const i = this.hpTypes.indexOf(this.hpType); this.setHpType(this.hpTypes[(i + step + this.hpTypes.length) % this.hpTypes.length]); }
  renderHpLegend() {
    for (const m of this.markers.children) m.visible = m.userData.type === this.hpType;
    const total = [...this.hpCounts.values()].reduce((a, b) => a + b, 0);
    this.hpLegend = [h('div', { style: 'color:var(--dim);margin-bottom:3px' }, total ? `${total} hardpoints: click a type (or T)` : 'no hardpoints'),
      ...this.hpTypes.map(t => h('div', { class: 'hpRow', style: `cursor:pointer;opacity:${t === this.hpType ? 1 : 0.45};${t === this.hpType ? 'font-weight:600' : ''}`, onclick: () => this.setHpType(t) },
        h('span', { class: 'sw', style: `background:#${new THREE.Color(TYPE_COLOURS[t] ?? 0xffffff).getHexString()};border-radius:50%` }), `${t}  `, h('span', { style: 'color:var(--dim)' }, String(this.hpCounts.get(t)))))];
  }
  updateMarkers() {
    if (!this.markers.visible) return;
    const s = this.orbit.dist * 0.008;
    for (const m of this.markers.children) {
      const t = m.userData.target as THREE.Object3D; t.updateWorldMatrix(true, false);
      t.matrixWorld.decompose(m.position, m.quaternion, new THREE.Vector3());
      m.scale.setScalar(s * (m.userData.sub ? 0.7 : 1));
    }
  }
  toggleHardpoints() { this.showHp = !this.showHp; this.hpBtn.classList.toggle('on', this.showHp); this.applyHardpoints(); }
  applyHardpoints() { this.markers.visible = this.showHp; this.renderLegend(); }

  // ---------- actions ----------
  async open() { if (!this.file) return app.status('No model in this folder'); const f = this.file; this.close(); await app.openModel(f); }
  async rename(name?: string) {
    const n = this.sel; if (!n || n.depth === 0) return;
    name ??= await askText(`Rename folder "${n.name}"`, n.name, 'Files whose names contain the folder name are renamed too. If the name is taken, _2, _3… is added.') ?? undefined;
    // the dialog took the keyboard: give it back to the tree (renamed folder stays selected), so Down goes to the next folder
    try { await this.renameFolder(n, name); } finally { this.tree.focus(); }
  }
  private async renameFolder(n: TNode, name: string | undefined) {
    if (!name || name === n.name) return;
    try {
      this.clearModel();
      const r = await host.renameModelDir(n.path, name);
      // rename the tree entry in place: it keeps its position, so the arrow keys carry on from here
      // (Refresh re-sorts). Sub-folders are re-read when opened.
      const taken = r.name !== name; name = r.name as string;
      n.name = name; n.path = r.path; n.kids = null; n.open = false;
      await this.select(n);
      app.status(`Renamed to ${name}` + (taken ? ' (name was taken, number added)' : '') +(r.renamed.length ? `: ${r.renamed.length} file(s) renamed (${r.renamed.slice(0, 4).join(', ')}${r.renamed.length > 4 ? ', …' : ''})` : ''));
    } catch (e: any) { await host.ask('Rename failed', String(e.message ?? e).replace(/^Error invoking remote method[^:]*: (Error: )?/, ''), 'OK'); if (this.sel) await this.select(this.sel); }
  }
  /** Move the folder into another folder; the selection moves on to the next folder in the list. */
  async move(dest?: string) {
    const n = this.sel; if (!n || n.depth === 0) return;
    dest ??= await host.openDir(`Move "${n.name}" into…`); if (!dest) return;
    const vis = this.visible(); const idx = vis.indexOf(n);
    this.clearModel(); this.current = null;
    try {
      const to: string = await host.moveDir(n.path, dest);
      this.dropNode(n);
      this.renderTree();
      const next = this.visible()[Math.min(idx, this.visible().length - 1)];
      if (next) await this.select(next);
      app.status(`Moved ${n.name} to ${to}`);
    } catch (e: any) { await host.ask('Move failed', String(e.message ?? e).replace(/^Error invoking remote method[^:]*: (Error: )?/, ''), 'OK'); await this.select(n); }
  }
  /** take a node out of the tree without re-reading (keeps every other position) */
  dropNode(n: TNode) {
    const parent = this.parentOf(n);
    if (parent?.kids) { parent.kids = parent.kids.filter(k => k !== n); parent.hasChildren = parent.kids.length > 0; parent.open = parent.hasChildren; }
  }
  /**
   * Re-read the selected folder and everything below it from disk (sub-folder names, the model list and the
   * preview), keeping what is open. The rest of the tree is left as it is.
   */
  async refresh() {
    let n = this.sel;
    if (!n) return app.status('Select a folder to refresh');
    // the folder itself is gone (renamed/deleted outside): refresh its parent instead
    while (n.depth > 0 && !(await host.exists(n.path))) { const p = this.parentOf(n); if (!p) break; n = p; }
    const open = new Set(this.visible().filter(v => v.open).map(v => v.path.toLowerCase()));
    let count = 0;
    const reload = async (m: TNode) => {
      m.kids = null; await this.loadKids(m); count++;
      m.open = open.has(m.path.toLowerCase()) && !!m.kids?.length;
      for (const k of m.kids ?? []) if (open.has(k.path.toLowerCase())) await reload(k);
    };
    await reload(n);
    if (n !== this.sel) { this.renderTree(); await this.select(n); }
    else {
      // same folder: re-read its models, keep the one being previewed if it is still there
      this.renderTree();
      const keep = this.current;
      const all: string[] = await host.list(n.path);
      this.glbs = all.filter(f => /\.glb$/i.test(f) && !/\.gm_tmp/i.test(f)).sort(natural);
      if (keep && this.glbs.includes(keep)) { this.renderFiles(); await this.loadFile(keep); } else await this.select(n);
    }
    app.status(`Refreshed ${n.path} (${count} folder${count === 1 ? '' : 's'} re-read)`);
  }
  async remove() {
    const n = this.sel; if (!n || n.depth === 0) return;
    const files: string[] = await host.list(n.path);
    if (!await host.ask(`Delete folder "${n.name}"?`, `${n.path}\n${files.length} item(s). The folder goes to the Recycle Bin, so it can be restored from there.`, 'Delete')) return;
    const vis = this.visible(); const idx = vis.indexOf(n);
    this.clearModel(); this.current = null;
    if (!await host.trash(n.path)) return app.status('Could not delete ' + n.path);
    this.dropNode(n);
    this.renderTree();
    const next = this.visible()[Math.min(idx, this.visible().length - 1)];
    if (next) await this.select(next);
    app.status('Moved to the Recycle Bin: ' + n.path);
  }

  // ---------- input ----------
  installKeys() {
    // model list on the right: Up/Down pick the model, Left (or Esc) goes back to the folder tree;
    // other keys (Enter, F2, C, H, T…) work as in the tree
    this.files.addEventListener('keydown', async (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); await this.stepFile(e.key === 'ArrowDown' ? 1 : -1); }
      else if (e.key === 'ArrowLeft' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.tree.focus(); }
      else if (e.key !== 'ArrowRight') { this.tree.dispatchEvent(new KeyboardEvent('keydown', { key: e.key, shiftKey: e.shiftKey })); e.preventDefault(); }
    });
    this.tree.addEventListener('keydown', async (e: KeyboardEvent) => {
      const vis = this.visible(); const i = this.sel ? vis.indexOf(this.sel) : -1;
      if (e.key === 'ArrowDown' && i < vis.length - 1) { e.preventDefault(); await this.select(vis[i + 1]); }
      else if (e.key === 'ArrowUp' && i > 0) { e.preventDefault(); await this.select(vis[i - 1]); }
      else if (e.key === 'ArrowRight' && this.sel) {
        e.preventDefault();
        if (!this.sel.open && this.sel.hasChildren) await this.toggle(this.sel, true);
        else if (this.sel.kids?.[0]) await this.select(this.sel.kids[0]);
        else if (this.glbs.length > 1) this.files.focus();   // no sub-folders: Right moves into the model list
      }
      else if (e.key === 'ArrowLeft' && this.sel) { e.preventDefault(); if (this.sel.open) await this.toggle(this.sel, false); else { const p = this.parentOf(this.sel); if (p) await this.select(p); } }
      else if (e.key === 'Enter') this.open();
      else if (e.key === 'F2') this.rename();
      else if (e.key === 'Delete') this.remove();
      else if (e.key.toLowerCase() === 'c') this.toggleColours();
      else if (e.key.toLowerCase() === 'h') this.toggleHardpoints();
      else if (e.key.toLowerCase() === 't') { if (!this.showHp) this.toggleHardpoints(); this.nextHpType(e.shiftKey ? -1 : 1); }
      else if (e.key.toLowerCase() === 'm') this.move();
      else if (e.key.toLowerCase() === 'w') this.showInWindows();
      else if (e.key === 'F5') { e.preventDefault(); this.refresh(); }
      else if (e.key === 'Escape') this.close();
    });
  }
  installOrbit() {
    let drag: { b: number; x: number; y: number } | null = null; const o = this.orbit;
    this.view.addEventListener('contextmenu', e => e.preventDefault());
    this.view.addEventListener('mousedown', e => { if ((e.target as HTMLElement).tagName === 'INPUT') return; drag = { b: e.button, x: e.clientX, y: e.clientY }; });
    window.addEventListener('mouseup', () => { drag = null; });
    window.addEventListener('mousemove', e => {
      if (!drag || this.root.style.display === 'none') return; const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.x = e.clientX; drag.y = e.clientY;
      if (drag.b === 0) { o.yaw -= dx * 0.008; o.pitch = Math.max(-1.55, Math.min(1.55, o.pitch + dy * 0.008)); }
      else { this.cam.updateMatrixWorld(); const u = 2 * o.dist * Math.tan(THREE.MathUtils.degToRad(20)) / (this.view.clientHeight || 1);
        o.target.addScaledVector(new THREE.Vector3().setFromMatrixColumn(this.cam.matrixWorld, 0), -dx * u).addScaledVector(new THREE.Vector3().setFromMatrixColumn(this.cam.matrixWorld, 1), dy * u); }
    });
    this.view.addEventListener('wheel', e => { e.preventDefault(); o.dist *= Math.exp(e.deltaY * 0.0015); }, { passive: false });
    this.canvas.addEventListener('dblclick', () => this.open());
  }
}

const triCount = (m: THREE.Mesh) => { const g = m.geometry; return (g.index ? g.index.count : g.attributes.position.count) / 3; };
function partColour(i: number) { return new THREE.Color().setHSL((i * 0.618034) % 1, 0.75, 0.55); }

export function textureSummary(meshes: THREE.Mesh[]): string {
  const seen = new Map<any, string>();
  for (const m of meshes) for (const mat of (Array.isArray(m.material) ? m.material : [m.material]) as any[])
    for (const k of ['map', 'emissiveMap', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap']) {
      const img = mat?.[k]?.image; if (img?.width && !seen.has(img)) seen.set(img, `${img.width}×${img.height}`);
    }
  if (!seen.size) return 'No textures';
  const counts = new Map<string, number>(); for (const s of seen.values()) counts.set(s, (counts.get(s) ?? 0) + 1);
  const area = (s: string) => +s.split('×')[0] * +s.split('×')[1];
  const sorted = [...counts.entries()].sort((a, b) => area(b[0]) - area(a[0]));
  return `${seen.size} texture${seen.size > 1 ? 's' : ''}<br>` + sorted.map(([s, n]) => `${s}${n > 1 ? ` ×${n}` : ''}`).join('<br>');
}

function dispose(o: THREE.Object3D) {
  o.traverse((c: any) => {
    c.geometry?.dispose?.();
    for (const m of (Array.isArray(c.material) ? c.material : c.material ? [c.material] : [])) {
      for (const k of Object.keys(m)) { const t = m[k]; if (t?.isTexture) { t.image?.close?.(); t.dispose(); } }
      m.dispose();
    }
  });
}

/** Small text-input dialog (Electron has no window.prompt). */
function askText(title: string, value: string, note = ''): Promise<string | null> {
  return new Promise(res => {
    const body = document.getElementById('modalBody')!; const modal = document.getElementById('modal')!;
    const inp = h('input', { value, style: 'width:100%;margin:8px 0' }) as HTMLInputElement;
    const done = (v: string | null) => { modal.style.display = 'none'; modal.style.zIndex = ''; res(v); };
    inp.onkeydown = (e: KeyboardEvent) => { if (e.key === 'Enter') done(inp.value.trim()); if (e.key === 'Escape') done(null); e.stopPropagation(); };
    body.replaceChildren(h('h3', {}, title), inp, h('div', { style: 'color:var(--dim);margin-bottom:8px' }, note),
      h('div', { class: 'row' }, h('button', { onclick: () => done(inp.value.trim()) }, 'Rename'), h('button', { onclick: () => done(null) }, 'Cancel')));
    modal.style.zIndex = '30'; modal.style.display = 'flex'; inp.focus(); inp.select();
  });
}

export const explorer = new Explorer();
app.explorer = explorer;
app.toolbarHooks.unshift((tb: HTMLElement) => tb.prepend(h('button', { onclick: () => explorer.show(), title: 'Browse folders of models' }, 'Explorer')));

// ---------------- test 10 ----------------
(app.extraTests ??= []).push({
  name: '10. Explorer: model pick + list, stats, hardpoints; rename stays in place, move, refresh', fn: async () => {
    const assert = (c: any, m: string) => { if (!c) throw new Error(m); };
    assert(firstModel(['ship_brk.glb', 'b.glb', 'a.glb', 'a.glb.gm_tmp.glb', 'x.png']) === 'a.glb', 'firstModel order');
    const paths = await host.paths(); const base = `${paths.temp}\\gm_explorer_test_${Date.now()}`;   // OS temp folder
    const data = await host.read(paths.appDir + '\\tests\\out\\all_types.glb');
    const dirA = base + '\\federation_CA', dirB = base + '\\fed_CA2';
    await host.write(dirA + '\\federation_CA.glb', data); await host.write(dirA + '\\other.glb', data); await host.write(dirA + '\\notes.txt', 'x');
    for (const n of ['b_ship', 'k_ship', 'z_ship']) await host.write(`${base}\\${n}\\${n}.glb`, data);
    const r = await host.renameModelDir(dirA, 'fed_CA2');
    const files: string[] = (await host.list(r.path)).sort();
    assert(r.path === dirB && !(await host.exists(dirA)), 'folder not renamed');
    assert(JSON.stringify(files) === JSON.stringify(['fed_CA2.glb', 'notes.txt', 'other.glb']), 'files: ' + files.join(','));
    let bad = false; try { await host.renameModelDir(dirB, 'a:b'); } catch { bad = true; } assert(bad, 'invalid name accepted');
    // name already taken: a number is appended, no prompt
    await host.write(base + '\\dup\\dup.glb', data);
    const d1 = await host.renameModelDir(base + '\\dup', 'fed_CA2');
    assert(d1.name === 'fed_CA2_2' && await host.exists(base + '\\fed_CA2_2\\fed_CA2_2.glb'), 'clash rename: ' + d1.name);
    let keep: string | null = null; try { keep = localStorage.getItem('gm.explorer.last'); } catch { }
    const wait = async (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) await new Promise(r => setTimeout(r, 20)); };
    await explorer.show(); await explorer.reveal(dirB); await wait(() => !!explorer.doc);
    assert(explorer.file?.endsWith('fed_CA2.glb'), 'preview picked ' + explorer.file);
    assert(explorer.files.style.display === 'block' && explorer.files.querySelectorAll('.file').length === 2, 'model list not shown');
    // Right (no sub-folders) moves into the model list; Down/Up pick the model there; Left goes back to the tree
    explorer.tree.focus(); explorer.tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    assert(document.activeElement === explorer.files, 'Right did not focus the model list');
    explorer.files.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' })); await wait(() => explorer.current === 'other.glb' && !!explorer.doc);
    assert(explorer.current === 'other.glb' && explorer.sel?.name === 'fed_CA2', 'Down in model list: ' + explorer.current + ' / ' + explorer.sel?.name);
    explorer.files.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' })); await wait(() => explorer.current === 'fed_CA2.glb' && !!explorer.doc);
    assert(explorer.current === 'fed_CA2.glb', 'Up in model list: ' + explorer.current);
    explorer.files.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    assert(document.activeElement === explorer.tree, 'Left did not return to the tree');
    assert((await host.openFolder(base + '\\no_such_folder')).length > 0, 'openFolder accepted a missing folder');
    assert(/\d triangles/.test(explorer.ov.bl.textContent ?? ''), 'triangle count: ' + explorer.ov.bl.textContent);
    assert(explorer.ov.tr.innerHTML.length > 0, 'texture info');
    explorer.toggleColours(); assert(explorer.ov.br.style.display === 'block' && explorer.partLegend.length > 1, 'part legend'); explorer.toggleColours();
    explorer.toggleHardpoints();
    const hps = explorer.doc!.hardpoints().length;
    assert(explorer.markers.visible && explorer.markers.children.length >= hps && hps > 0, `markers ${explorer.markers.children.length} for ${hps} hardpoints`);
    assert(/hardpoints/.test(explorer.ov.br.textContent ?? ''), 'hardpoint legend');
    explorer.toggleHardpoints();
    // rename "k_ship" to "a_ship": it keeps its place in the list (no jump to the top)
    const names = () => explorer.parentOf(explorer.sel!)!.kids!.map(k => k.name).join(',');
    await explorer.reveal(base + '\\k_ship'); const idx = explorer.visible().indexOf(explorer.sel!);
    (document.activeElement as HTMLElement | null)?.blur();   // the rename dialog has the keyboard
    await explorer.rename('a_ship');
    assert(explorer.sel?.name === 'a_ship' && explorer.visible().indexOf(explorer.sel!) === idx, `rename moved the selection: ${names()}`);
    assert(await host.exists(base + '\\a_ship\\a_ship.glb'), 'renamed file');
    // after a rename the tree has the keyboard again: Down goes to the next folder, Up comes back
    assert(document.activeElement === explorer.tree, 'tree not focused after rename: ' + document.activeElement?.tagName);
    explorer.tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' })); await wait(() => explorer.sel?.name === 'z_ship');
    assert(explorer.sel?.name === 'z_ship', 'Down after rename: ' + explorer.sel?.name);
    // wait for Up's own preview load (the old a_ship preview is still shown until it starts), so Move below does not race it
    const tok = explorer.loadToken;
    explorer.tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' })); await wait(() => explorer.sel?.name === 'a_ship' && explorer.loadToken > tok && !!explorer.doc);
    assert(explorer.sel?.name === 'a_ship' && !!explorer.doc, `Up after rename: ${explorer.sel?.name}, preview ${explorer.file} loaded ${!!explorer.doc}`);
    // move "a_ship" into "z_ship": the next folder is selected, at the same index
    await explorer.move(base + '\\z_ship');
    assert(await host.exists(base + '\\z_ship\\a_ship\\a_ship.glb') && !(await host.exists(base + '\\a_ship')), 'move on disk');
    assert(explorer.sel?.name === 'z_ship' && explorer.visible().indexOf(explorer.sel!) === idx, 'after move: ' + explorer.sel?.name);
    // refresh re-reads only the selected folder and below (sub-folders + model list), keeping the selection
    await host.write(base + '\\c_new\\c_new.glb', data);
    await host.write(base + '\\z_ship\\new_sub\\new_sub.glb', data); await host.write(base + '\\z_ship\\z_ship_b.glb', data);
    await explorer.refresh();
    const zs = explorer.sel!;
    assert(zs.name === 'z_ship' && zs.kids?.map(k => k.name).join(',') === 'a_ship,new_sub', 'refresh below: ' + zs.kids?.map(k => k.name));
    assert(names() === 'b_ship,fed_CA2,fed_CA2_2,z_ship', 'refresh touched siblings: ' + names());
    assert(explorer.glbs.length === 2 && explorer.files.querySelectorAll('.file').length === 2, 'refresh model list: ' + explorer.glbs);
    // refreshing the parent picks up the new sibling
    await explorer.select(explorer.parentOf(zs)!); await explorer.refresh();
    assert(explorer.sel?.kids?.map(k => k.name).join(',') === 'b_ship,c_new,fed_CA2,fed_CA2_2,z_ship', 'refresh parent: ' + explorer.sel?.kids?.map(k => k.name));
    host.log(`   preview: ${explorer.ov.bl.textContent}; ${hps} hardpoints; rename kept index ${idx}; move + refresh ok`);
    explorer.close();
    try { if (keep) localStorage.setItem('gm.explorer.last', keep); else localStorage.removeItem('gm.explorer.last'); } catch { }
    explorer.nodes = [];   // rebuild the tree from the user's folder next time
  },
});
