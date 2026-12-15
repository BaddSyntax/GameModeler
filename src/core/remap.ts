// Texture remap: project new UVs onto meshes (planar from a view axis, cylindrical, box).
import * as THREE from 'three';

export type Projection = 'planarFront' | 'planarTop' | 'planarRight' | 'cylindrical' | 'box';

/** Returns a NEW geometry with projected UVs; the original is left untouched (so undo can restore it). */
export function projectUVs(mesh: THREE.Mesh, proj: Projection, box: THREE.Box3, cylAxis: 'x' | 'y' | 'z' = 'z'): THREE.BufferGeometry {
  let g = mesh.geometry.clone();
  if (proj === 'box' && g.index) g = g.toNonIndexed();
  const pos = g.attributes.position; const n = pos.count;
  const uv = new Float32Array(n * 2);
  const size = box.getSize(new THREE.Vector3()).max(new THREE.Vector3(1e-6, 1e-6, 1e-6)); const min = box.min; const ctr = box.getCenter(new THREE.Vector3());
  mesh.updateWorldMatrix(true, false);
  const w = new THREE.Vector3(); const nm = new THREE.Vector3(); const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const rel = (v: THREE.Vector3) => new THREE.Vector3((v.x - min.x) / size.x, (v.y - min.y) / size.y, (v.z - min.z) / size.z);
  const planar = (r: THREE.Vector3, axis: 'x' | 'y' | 'z'): [number, number] =>
    axis === 'z' ? [r.x, r.y] : axis === 'y' ? [r.x, 1 - r.z] : [1 - r.z, r.y];
  for (let i = 0; i < n; i++) {
    w.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld); const r = rel(w);
    let u = 0, v = 0;
    switch (proj) {
      case 'planarFront': [u, v] = planar(r, 'z'); break;
      case 'planarTop': [u, v] = planar(r, 'y'); break;
      case 'planarRight': [u, v] = planar(r, 'x'); break;
      case 'cylindrical': {
        const d = w.clone().sub(ctr);
        const [p, q, along] = cylAxis === 'z' ? [d.x, d.y, r.z] : cylAxis === 'y' ? [d.x, -d.z, r.y] : [-d.z, d.y, r.x];
        u = Math.atan2(q, p) / (2 * Math.PI) + 0.5; v = along; break;
      }
      case 'box': {
        // dominant axis of this triangle's world normal
        const t = i - (i % 3);
        a.fromBufferAttribute(pos, t).applyMatrix4(mesh.matrixWorld); b.fromBufferAttribute(pos, t + 1).applyMatrix4(mesh.matrixWorld); c.fromBufferAttribute(pos, t + 2).applyMatrix4(mesh.matrixWorld);
        nm.subVectors(b, a).cross(c.clone().sub(a));
        const ax = Math.abs(nm.x) >= Math.abs(nm.y) && Math.abs(nm.x) >= Math.abs(nm.z) ? 'x' : Math.abs(nm.y) >= Math.abs(nm.z) ? 'y' : 'z';
        [u, v] = planar(r, ax); break;
      }
    }
    // glTF convention (texture.flipY = false): v = 0 is the top of the image
    uv[i * 2] = u; uv[i * 2 + 1] = 1 - v;
  }
  // note: cylindrical mapping does not split the u=0/1 seam (one stretched strip of faces there)
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return g;
}
