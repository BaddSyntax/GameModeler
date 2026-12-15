// Pre-save checks (spec section 7).
import * as THREE from 'three';
import { GMDocument, gm, kindOf } from './doc';
import { Profile } from './profile';

export interface Issue { code: string; message: string; object?: THREE.Object3D }

export function validate(doc: GMDocument, profile: Profile): Issue[] {
  const out: Issue[] = [];
  const meshes = doc.meshes();
  const box = new THREE.Box3().setFromObject(doc.root);
  const tol = Math.max(box.getSize(new THREE.Vector3()).length() * 0.01, 1e-4);
  // missing textures / unnamed groups
  for (const m of meshes) {
    for (const mat of (Array.isArray(m.material) ? m.material : [m.material]) as any[]) {
      if (mat?.userData?.missingTexture) out.push({ code: 'missingTexture', message: `Missing texture "${mat.userData.missingTexture}" on ${m.name || 'mesh'}`, object: m });
      for (const k of ['map', 'emissiveMap']) if (mat?.[k] && !mat[k].image) out.push({ code: 'missingTexture', message: `Texture ${k} has no image on ${m.name || 'mesh'}`, object: m });
    }
  }
  doc.root.traverse(o => { if (o !== doc.root && !(o as any).isMesh && !o.name && !gm(o)) out.push({ code: 'unnamedGroup', message: 'Unnamed group node', object: o }); });
  for (const p of doc.parts()) if (!gm(p).name) out.push({ code: 'unnamedGroup', message: 'Part without a name', object: p });
  // inside-out faces: the face normal points toward the mesh centre for most faces
  for (const m of meshes) { const f = insideOutFraction(m); if (f > 0.6) out.push({ code: 'insideOut', message: `${m.name || 'mesh'}: ${(f * 100).toFixed(0)}% of faces point inward (inside-out?)`, object: m }); }
  // hardpoints off the hull
  for (const h of doc.hardpoints()) {
    if (gm(h).floating) continue;
    const p = h.getWorldPosition(new THREE.Vector3());
    const d = distanceToMeshes(p, meshes);
    if (d > tol) out.push({ code: 'offHull', message: `${gm(h).id} is ${d.toFixed(3)} off the hull (mark it floating if intended)`, object: h });
  }
  // weapons without definitions
  const known = new Set([...Object.keys(doc.meta.weapons ?? {}), ...profile.weapons.map(w => w.id)]);
  for (const w of doc.hardpoints('Weapon')) { const id = gm(w).weapon; if (!id || !known.has(id)) out.push({ code: 'noWeaponDef', message: `${gm(w).id} has no weapon definition${id ? ` ("${id}" unknown)` : ''}`, object: w }); }
  // turret weapons not parented
  for (const t of doc.all(o => kindOf(o) === 'turret')) {
    const inside = doc.hardpoints('Weapon').filter(w => { let p = w.parent; while (p) { if (p === t) return true; p = p.parent; } return false; });
    if (!inside.length) out.push({ code: 'turretNoWeapon', message: `${gm(t).id} has no Weapon points parented to it`, object: t });
  }
  // animation names
  if (profile.animationNames.length) for (const a of doc.animations) if (!profile.animationNames.includes(a.name)) out.push({ code: 'animName', message: `Animation "${a.name}" is not known by profile ${profile.profile}` });
  // LODs heavier than parent
  const tri = (o: THREE.Object3D) => { let n = 0; o.traverse(c => { const g = (c as THREE.Mesh).geometry; if (g) n += (g.index ? g.index.count : g.attributes.position.count) / 3; }); return n; };
  const lods = doc.all(o => kindOf(o) === 'lod');
  if (lods.length) { const base = tri(doc.root) - lods.reduce((s, l) => s + tri(l), 0); for (const l of lods) if (tri(l) >= base) out.push({ code: 'lodHeavy', message: `LOD${gm(l).level} has ${tri(l)} triangles, not fewer than the main mesh (${base})`, object: l }); }
  return out;
}

function insideOutFraction(m: THREE.Mesh): number {
  const g = m.geometry; const pos = g.attributes.position; if (!pos || pos.count < 9) return 0;
  g.computeBoundingBox(); const c = g.boundingBox!.getCenter(new THREE.Vector3());
  const a = new THREE.Vector3(), b = new THREE.Vector3(), d = new THREE.Vector3(), n = new THREE.Vector3();
  const idx = g.index; const faces = (idx ? idx.count : pos.count) / 3; let inward = 0, total = 0;
  const step = Math.max(1, Math.floor(faces / 2000));
  for (let f = 0; f < faces; f += step) {
    const i0 = idx ? idx.getX(f * 3) : f * 3, i1 = idx ? idx.getX(f * 3 + 1) : f * 3 + 1, i2 = idx ? idx.getX(f * 3 + 2) : f * 3 + 2;
    a.fromBufferAttribute(pos, i0); b.fromBufferAttribute(pos, i1); d.fromBufferAttribute(pos, i2);
    n.subVectors(b, a).cross(d.clone().sub(a)); if (n.lengthSq() === 0) continue;
    const ctr = a.clone().add(b).add(d).divideScalar(3).sub(c);
    total++; if (n.dot(ctr) < 0) inward++;
  }
  return total ? inward / total : 0;
}

/** brute-force closest distance from p to mesh triangles (world space) */
export function distanceToMeshes(p: THREE.Vector3, meshes: THREE.Mesh[]): number {
  let best = Infinity; const tri = new THREE.Triangle(), q = new THREE.Vector3(), lp = new THREE.Vector3();
  for (const m of meshes) {
    m.updateWorldMatrix(true, false); const inv = m.matrixWorld.clone().invert(); lp.copy(p).applyMatrix4(inv);
    const g = m.geometry, pos = g.attributes.position, idx = g.index; const faces = (idx ? idx.count : pos.count) / 3;
    const sc = new THREE.Vector3().setFromMatrixScale(m.matrixWorld); const s = (Math.abs(sc.x) + Math.abs(sc.y) + Math.abs(sc.z)) / 3;
    for (let f = 0; f < faces; f++) {
      const i0 = idx ? idx.getX(f * 3) : f * 3, i1 = idx ? idx.getX(f * 3 + 1) : f * 3 + 1, i2 = idx ? idx.getX(f * 3 + 2) : f * 3 + 2;
      tri.a.fromBufferAttribute(pos, i0); tri.b.fromBufferAttribute(pos, i1); tri.c.fromBufferAttribute(pos, i2);
      tri.closestPointToPoint(lp, q); const d = q.distanceTo(lp) * s; if (d < best) best = d;
    }
  }
  return best;
}
