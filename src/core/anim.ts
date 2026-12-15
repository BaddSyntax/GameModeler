// Simple animation builder: rotate or translate parts about an axis.
import * as THREE from 'three';

export interface SimpleAnim { name: string; kind: 'rotate' | 'translate'; axis: [number, number, number]; amount: number; duration: number }

/** Build a clip for the given part nodes (tracks bind by node name, which must be unique). */
export function buildClip(parts: THREE.Object3D[], a: SimpleAnim): THREE.AnimationClip {
  const tracks: THREE.KeyframeTrack[] = [];
  const steps = a.kind === 'rotate' ? Math.max(2, Math.ceil(Math.abs(a.amount) / 45) + 1) : 2;
  const times = Array.from({ length: steps }, (_, i) => a.duration * i / (steps - 1));
  const axis = new THREE.Vector3(...a.axis).normalize();
  for (const p of parts) {
    if (a.kind === 'rotate') {
      const vals: number[] = [];
      for (let i = 0; i < steps; i++) {
        const q = p.quaternion.clone().multiply(new THREE.Quaternion().setFromAxisAngle(axis, THREE.MathUtils.degToRad(a.amount * i / (steps - 1))));
        vals.push(q.x, q.y, q.z, q.w);
      }
      tracks.push(new THREE.QuaternionKeyframeTrack(`${p.name}.quaternion`, times, vals));
    } else {
      const d = axis.clone().applyQuaternion(p.quaternion).multiplyScalar(a.amount);
      const s = p.position, e = p.position.clone().add(d);
      tracks.push(new THREE.VectorKeyframeTrack(`${p.name}.position`, times, [s.x, s.y, s.z, e.x, e.y, e.z]));
    }
  }
  return new THREE.AnimationClip(a.name, a.duration, tracks);
}
