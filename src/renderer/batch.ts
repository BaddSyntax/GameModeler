// Batch mode: GameModeler --batch <folder> [--profile <name>] [--out <folder>]
// Converts every model in the folder to .glb (with the profile) and writes a view sheet PNG per model:
// front / top / side / 3-4 view, textured, with a hardpoint overlay.
import * as THREE from 'three';
import { exportGlb } from '../core/gltf-io';
import { gm } from '../core/doc';

const MODEL_RE = /\.(glb|gltf|obj|stl|fbx|dae|mod|pof|sod|peo|geo|mesh|x|lwo|3ds|cob|scn|blend|max)$/i;
const TYPE_CSS: Record<string, string> = { Weapon: '#ff4040', Thrust: '#40c0ff', Bay: '#ffc040', Navigation: '#40ff40', Light: '#ffffa0', Damage: '#ff8000', Docking: '#c080ff', View: '#80ffff', Name: '#ffffff', Launch: '#00e0c0', Recover: '#b4ff3c', Balcony: '#d2a064', Hatch: '#4a6bff', Tractor: '#ff9cc8' };

/** Render a 2x2 view sheet of the document; returns PNG bytes. */
export async function renderViewSheet(doc: any, title: string, tile = 768): Promise<ArrayBuffer> {
  const r = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, alpha: false });
  r.setSize(tile, tile, false); r.outputColorSpace = THREE.SRGBColorSpace;
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0x1b1f26);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x404050, 1.2)); const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(3, 5, 4); scene.add(sun);
  const parent = doc.root.parent; scene.add(doc.root);
  doc.root.updateMatrixWorld(true);
  const box = new THREE.Box3(); doc.meshes().forEach((m: THREE.Mesh) => box.expandByObject(m));
  if (box.isEmpty()) box.setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3(1, 1, 1));
  const c = box.getCenter(new THREE.Vector3()); const rad = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1e-3);
  const ortho = (dir: THREE.Vector3, up: THREE.Vector3) => { const cam = new THREE.OrthographicCamera(-rad * 1.1, rad * 1.1, rad * 1.1, -rad * 1.1, -rad * 100, rad * 100); cam.position.copy(c).addScaledVector(dir, rad * 10); cam.up.copy(up); cam.lookAt(c); return cam; };
  const persp = new THREE.PerspectiveCamera(35, 1, rad / 100, rad * 100); persp.position.copy(c).add(new THREE.Vector3(1.6, 1.1, -1.9).normalize().multiplyScalar(rad * 3.4)); persp.lookAt(c);
  const views: [string, THREE.Camera][] = [
    ['Front', ortho(new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 1, 0))],
    ['Top', ortho(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, -1))],
    ['Side (right)', ortho(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0))],
    ['3/4', persp],
  ];
  const head = 40;
  const sheet = document.createElement('canvas'); sheet.width = tile * 2; sheet.height = tile * 2 + head;
  const g = sheet.getContext('2d')!; g.fillStyle = '#101318'; g.fillRect(0, 0, sheet.width, sheet.height);
  g.fillStyle = '#d8dde6'; g.font = 'bold 22px sans-serif'; g.fillText(title, 12, 28);
  const hps = doc.hardpoints();
  const counts: Record<string, number> = {}; hps.forEach((o: any) => counts[gm(o).type] = (counts[gm(o).type] ?? 0) + 1);
  g.font = '15px sans-serif'; g.fillStyle = '#8b94a3'; g.fillText(Object.entries(counts).map(([k, v]) => `${k} ${v}`).join('   '), 420, 28);
  views.forEach(([label, cam], i) => {
    r.render(scene, cam);
    const x = (i % 2) * tile, y = head + Math.floor(i / 2) * tile;
    g.drawImage(r.domElement, x, y);
    g.strokeStyle = '#2b313b'; g.strokeRect(x + 0.5, y + 0.5, tile - 1, tile - 1);
    g.fillStyle = '#d8dde6'; g.font = '16px sans-serif'; g.fillText(label, x + 8, y + 20);
    // hardpoint overlay
    g.font = '11px sans-serif';
    for (const o of hps) {
      const p = o.getWorldPosition(new THREE.Vector3()).project(cam);
      const px = x + (p.x + 1) / 2 * tile, py = y + (1 - p.y) / 2 * tile;
      const col = TYPE_CSS[gm(o).type] ?? '#fff';
      g.fillStyle = col; g.strokeStyle = '#000'; g.beginPath(); g.arc(px, py, 4, 0, Math.PI * 2); g.fill(); g.stroke();
      const d = new THREE.Vector3(0, 0, -1).applyQuaternion(o.getWorldQuaternion(new THREE.Quaternion())).multiplyScalar(rad * 0.08).add(o.getWorldPosition(new THREE.Vector3())).project(cam);
      g.strokeStyle = col; g.beginPath(); g.moveTo(px, py); g.lineTo(x + (d.x + 1) / 2 * tile, y + (1 - d.y) / 2 * tile); g.stroke();
      g.fillStyle = col; g.fillText(gm(o).id.replace(/^(\w)\w*_/, '$1' + (gm(o).facing ?? '')), px + 5, py - 4);
    }
  });
  if (parent) parent.add(doc.root);
  r.dispose();
  const blob: Blob = await new Promise(res => sheet.toBlob(b => res(b!), 'image/png'));
  return blob.arrayBuffer();
}

export async function runBatch(app: any, host: any, folder: string, _profileName: string, outDir?: string) {
  const out = outDir || folder.replace(/[\\/]$/, '') + '\\out';
  const files = (await host.list(folder)).filter((f: string) => MODEL_RE.test(f) && !f.includes('.gm_tmp'));
  host.log(`batch: ${files.length} model(s) in ${folder}, profile ${app.profile.profile}, output ${out}`);
  let ok = 0;
  for (const f of files) {
    try {
      if (!await app.openModel(folder + '\\' + f)) throw new Error(document.getElementById('status')?.textContent ?? 'open failed');
      if (!app.doc.meshes().length) throw new Error('no meshes loaded');
      const stem = f.replace(/\.[^.]+$/, '');
      await host.write(`${out}\\${stem}.glb`, await exportGlb(app.doc, app.profile));
      await host.write(`${out}\\${stem}_sheet.png`, await renderViewSheet(app.doc, `${f}  (${app.profile.profile})`));
      ok++; host.log(`OK   ${f}  (${app.doc.hardpoints().length} hardpoints)`);
    } catch (e: any) { host.log(`FAIL ${f}: ${String(e.message).split('\n')[0]}`); }
  }
  host.testDone(ok === files.length ? 0 : 1, `batch: ${ok}/${files.length} converted`);
}
