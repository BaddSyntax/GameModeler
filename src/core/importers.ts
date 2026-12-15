// Non-glTF importers.
// - OBJ (+MTL), STL, FBX, DAE: three.js loaders; TGA/DDS textures handled through the loading manager.
// - Game and legacy formats (.mod .pof .sod Homeworld .x .lwo .3ds .cob .blend .max ...): Python bridge
//   tools/convert.py (ports of the reference readers in C:\GameModeler\models), which writes a .glb with PNG textures.
import * as THREE from 'three';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js';
import { TGALoader } from 'three/examples/jsm/loaders/TGALoader.js';
import { DDSLoader } from 'three/examples/jsm/loaders/DDSLoader.js';
import { parseGlb } from './gltf-io';

export const THREE_FORMATS = ['obj', 'stl', 'fbx', 'dae'];

function manager() {
  const m = new THREE.LoadingManager();
  m.addHandler(/\.tga$/i, new TGALoader(m));
  m.addHandler(/\.dds$/i, new DDSLoader(m));
  let pending = 0; const waiters: (() => void)[] = [];
  m.itemStart = ((orig) => (u: string) => { pending++; orig.call(m, u); })(m.itemStart);
  m.itemEnd = ((orig) => (u: string) => { pending--; orig.call(m, u); if (pending <= 0) waiters.splice(0).forEach(f => f()); })(m.itemEnd);
  m.itemError = ((orig) => (u: string) => { pending--; orig.call(m, u); if (pending <= 0) waiters.splice(0).forEach(f => f()); })(m.itemError);
  const idle = () => new Promise<void>(r => { setTimeout(() => { if (pending <= 0) r(); else waiters.push(r); }, 50); });
  return { m, idle };
}

/** mark materials whose textures failed to load so validation can report them */
function markMissing(root: THREE.Object3D) {
  root.traverse(o => { const ms = (o as THREE.Mesh).material; if (!ms) return; for (const mat of (Array.isArray(ms) ? ms : [ms]) as any[]) for (const k of ['map', 'emissiveMap']) if (mat[k] && !mat[k].image) { mat.userData.missingTexture = mat[k].name || k; mat[k] = null; } });
}

export async function importAny(file: string, host: any): Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }> {
  const ext = file.split('.').pop()!.toLowerCase();
  const dir = file.replace(/[^\\/]+$/, '');
  const url = 'file:///' + dir.replace(/\\/g, '/');
  const wrap = (o: THREE.Object3D, anims: THREE.AnimationClip[] = []) => { const g = new THREE.Group(); g.add(o); markMissing(g); return { scene: g, animations: anims }; };
  if (!THREE_FORMATS.includes(ext)) {
    const out = file + '.gm_tmp.glb';
    const r = await host.pyConvert(file, out);
    if (!r.ok) throw new Error(`Import of .${ext} failed:\n${r.log}`);
    const res = await parseGlb(await host.read(out), dir);
    // the bridge marks missing textures in material extras
    res.scene.traverse(o => { const ms = (o as THREE.Mesh).material; if (ms) for (const m of (Array.isArray(ms) ? ms : [ms]) as any[]) if (m.userData?.gm?.missingTexture) m.userData.missingTexture = m.userData.gm.missingTexture; });
    return res;
  }
  const buf: ArrayBuffer = await host.read(file);
  const text = () => new TextDecoder().decode(buf);
  const { m, idle } = manager();
  switch (ext) {
    case 'obj': {
      const loader = new OBJLoader(m);
      const mtlName = /^mtllib\s+(.+)$/m.exec(text())?.[1]?.trim();
      if (mtlName && await host.exists(dir + mtlName)) {
        const mtl = new MTLLoader(m).setResourcePath(url).parse(await host.readText(dir + mtlName), url);
        mtl.preload(); loader.setMaterials(mtl);
      }
      const o = loader.parse(text()); await idle(); return wrap(o);
    }
    case 'stl': { const g = new STLLoader(m).parse(buf); return wrap(new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: 0xaaaaaa }))); }
    case 'fbx': { const o = new FBXLoader(m).parse(buf, url); await idle(); return wrap(o, (o as any).animations ?? []); }
    default: { const c = new ColladaLoader(m).parse(text(), url); await idle(); return wrap(c.scene, (c as any).animations ?? []); }
  }
}
