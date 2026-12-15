// Read and write GameModeler .glb files (browser / Electron renderer APIs).
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { GMDocument, gm, kindOf, GM_V } from './doc';
import { Profile, exportName, partExportName, axisMatrix, BAY_POINT_TYPES, bayExportNames } from './profile';

export async function parseGlb(data: ArrayBuffer, path = ''): Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }> {
  const loader = new GLTFLoader();
  const gltf = await loader.parseAsync(data, path);
  return { scene: gltf.scene, animations: gltf.animations };
}

export async function loadGlbIntoDoc(doc: GMDocument, data: ArrayBuffer, profile: Profile) {
  const { scene, animations } = await parseGlb(data);
  doc.load(scene, animations, profile);
  return doc;
}

/** Build the export tree: rename nodes per profile, add KHR lights, axes and scale on the Model node. */
export function buildExportScene(doc: GMDocument, profile: Profile): { scene: THREE.Scene; animations: THREE.AnimationClip[] } {
  const scene = new THREE.Scene();
  const model = doc.root.clone(true);
  const renames = new Map<string, string>();
  // bay launch/recover/balcony points and hatches: Bay_<bay>_<Type>_<slot>, <label>_Hatch
  const bayObjs: THREE.Object3D[] = [];
  model.traverse(o => { const g = gm(o); if (g?.kind === 'hardpoint' && (BAY_POINT_TYPES.includes(g.type) || g.type === 'Hatch')) bayObjs.push(o); });
  const bayNames = new Map<THREE.Object3D, string>();
  bayExportNames(bayObjs.map(o => { const g = gm(o); return { type: g.type, num: +(/_(\d+)$/.exec(g.id)?.[1] ?? 0), bay: Math.round(Number(g.bay) || 1), slot: Number(g.slot) || undefined, label: String(g.label ?? '').trim() }; }))
    .forEach((n, i) => bayNames.set(bayObjs[i], n));
  model.traverse(o => {
    const g = gm(o); if (!g) return;
    const old = o.name;
    if (g.kind === 'hardpoint') {
      const m = /^([A-Za-z]+)_(\d+)$/.exec(g.id);
      if (bayNames.has(o)) o.name = bayNames.get(o)!;
      else if (m) o.name = exportName(profile, m[1], +m[2], g.facing);
      if (g.type === 'Light') addPunctual(o, g);
    } else if (g.kind === 'part') o.name = partExportName(profile, g.name);
    else if (g.kind === 'turret') o.name = g.id;
    else if (g.kind === 'subpoint') o.name = g.id;
    else if (g.kind === 'lod') { o.name = `LOD${g.level}`; o.visible = true; }
    if (old && old !== o.name) renames.set(old, o.name);
    // textures always go out as PNG
  });
  model.traverse(o => {
    const mats = (o as THREE.Mesh).material; if (!mats) return;
    for (const m of (Array.isArray(mats) ? mats : [mats]) as any[])
      for (const k of ['map', 'emissiveMap', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'alphaMap'])
        if (m[k]) m[k].userData.mimeType = 'image/png';
  });
  // axes: editor works in glTF axes (forward -Z, up +Y, right +X); rotate into profile axes
  const m = new THREE.Matrix4().compose(model.position, model.quaternion, model.scale);
  m.premultiply(axisMatrix(profile.axes, profile.scale.factor));
  m.decompose(model.position, model.quaternion, model.scale);
  model.name = 'Model';
  scene.add(model);
  const lods = doc.lods().map(l => ({ level: gm(l).level, node: l.name || `LOD${gm(l).level}`, distance: gm(l).distance }));
  scene.userData.gm = { ...doc.meta, lods, v: GM_V, generator: 'GameModeler 0.1', profile: profile.profile, axes: profile.axes, scaleFactor: profile.scale.factor };
  const animations = doc.animations.map(c => {
    const cc = c.clone();
    for (const t of cc.tracks) { const i = t.name.lastIndexOf('.'); const n = t.name.slice(0, i); if (renames.has(n)) t.name = renames.get(n) + t.name.slice(i); }
    return cc;
  });
  return { scene, animations };
}

function addPunctual(o: THREE.Object3D, g: any) {
  const color = new THREE.Color(g.color ?? '#ffffff');
  const l = g.cone > 0 ? new THREE.SpotLight(color, g.intensity ?? 1, g.range ?? 0, THREE.MathUtils.degToRad(g.cone / 2)) : new THREE.PointLight(color, g.intensity ?? 1, g.range ?? 0);
  l.name = o.name + '_light';
  if ((l as THREE.SpotLight).isSpotLight) { const t = new THREE.Object3D(); t.position.set(0, 0, -1); l.add(t); (l as THREE.SpotLight).target = t; }
  o.add(l);
}

export async function exportGlb(doc: GMDocument, profile: Profile): Promise<ArrayBuffer> {
  const { scene, animations } = buildExportScene(doc, profile);
  const exporter = new GLTFExporter();
  const r = await exporter.parseAsync(scene, { binary: true, animations, onlyVisible: false, embedImages: true, includeCustomExtensions: true } as any);
  return r as ArrayBuffer;
}

/** Strip the editor's helpers count: number of each hardpoint type, parts etc (used by tests and UI). */
export function summarise(doc: GMDocument) {
  const s: Record<string, number> = {};
  doc.root.traverse(o => { const g = gm(o); if (!g) return; const k = g.kind === 'hardpoint' ? g.type : g.kind; s[k] = (s[k] ?? 0) + 1; });
  s.meshes = doc.meshes().length;
  return s;
}
export { kindOf };
