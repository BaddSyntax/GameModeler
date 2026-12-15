// AI texture upscaling: every texture image of the open model goes through Real-ESRGAN (ncnn-vulkan, run by the
// main process), then replaces the original in one undoable edit. Before / After compares, Keep / Revert decide.
// Nothing is written to disk here: the normal Save .glb embeds the bigger PNGs.
import * as THREE from 'three';
import type { GMDocument } from '../core/doc';

export type UpscaleModel = 'general' | 'anime' | 'fast';
export const UPSCALE_MAX = 4096;
export const UPSCALE_MODEL_LABELS: Record<UpscaleModel, string> = { general: 'General', anime: 'Anime', fast: 'x2 (fast)' };
type RunUpscaler = (png: ArrayBuffer, model: string, scale: number) => Promise<{ ok: boolean; data?: ArrayBuffer; log: string }>;

/** Size a w x h texture becomes at this factor, capped so the larger side stays <= 4096. null = skip (less than 1.5x gain). */
export function upscaleTarget(w: number, h: number, factor: number): { w: number; h: number; factor: number } | null {
  const f = Math.min(factor, UPSCALE_MAX / Math.max(w, h));
  if (!(f >= 1.5)) return null;
  return { w: Math.min(UPSCALE_MAX, Math.round(w * f)), h: Math.min(UPSCALE_MAX, Math.round(h * f)), factor: f };
}
/** Real-ESRGAN network and its native scale for a choice; the x4plus networks only work at 4x (bigger results are resized down). */
export function networkFor(model: UpscaleModel, factor: number): { name: string; scale: number } {
  if (model === 'anime') return { name: 'realesrgan-x4plus-anime', scale: 4 };
  if (model === 'fast') { const s = factor <= 2 ? 2 : factor <= 3 ? 3 : 4; return { name: `realesr-animevideov3-x${s}`, scale: s }; }
  return { name: 'realesrgan-x4plus', scale: 4 };
}

export class UpscaleError extends Error { constructor(message: string, public log = '') { super(message); } }

const isDrawable = (img: any) => !!img && (img.width > 0) && (
  (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) || (typeof HTMLImageElement !== 'undefined' && img instanceof HTMLImageElement) ||
  (typeof HTMLCanvasElement !== 'undefined' && img instanceof HTMLCanvasElement) || (typeof OffscreenCanvas !== 'undefined' && img instanceof OffscreenCanvas));
function canvas2d(w: number, h: number) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true })!; ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  return { c, ctx };
}
/** Pixels of an image drawn at w x h (smooth, high quality resize when the size differs). */
function pixels(img: CanvasImageSource, w: number, h: number): ImageData {
  const { ctx } = canvas2d(w, h); ctx.drawImage(img, 0, 0, w, h); return ctx.getImageData(0, 0, w, h);
}
const toPngBytes = (c: HTMLCanvasElement) => new Promise<ArrayBuffer>((res, rej) => c.toBlob(b => b ? b.arrayBuffer().then(res, rej) : rej(new Error('PNG encode failed')), 'image/png'));

interface Slot { mat: THREE.Material; key: string; tex: THREE.Texture }
interface SourcePlan { source: THREE.Source; img: any; w: number; h: number; glowOnly: boolean; target: { w: number; h: number } | null; slots: Slot[]; newImage?: any }

/** Every texture slot of every material on the model's meshes (LODs included; envMap is not a model texture). */
function collectSlots(doc: GMDocument): { meshes: THREE.Mesh[]; slots: Slot[] } {
  const meshes: THREE.Mesh[] = []; const mats = new Set<THREE.Material>(); const slots: Slot[] = [];
  doc.root.traverse(o => { const m = o as THREE.Mesh; if (!m.isMesh || o.userData.gmHelper) return; meshes.push(m); for (const x of ([] as THREE.Material[]).concat(m.material as any)) if (x) mats.add(x); });
  for (const mat of mats) for (const key of Object.keys(mat)) {
    const t = (mat as any)[key]; if (key !== 'envMap' && t?.isTexture && !t.isRenderTargetTexture) slots.push({ mat, key, tex: t });
  }
  return { meshes, slots };
}

/** One image -> upscaled image of the target size. Alpha is upscaled separately (smooth resize) and recombined;
 *  glow-only maps keep pure black where the original is black. Same kind of image as the original so flipY behaves the same. */
async function upscaleImage(p: SourcePlan, model: UpscaleModel, factor: number, run: RunUpscaler) {
  const src = pixels(p.img, p.w, p.h);
  let hasAlpha = false; for (let i = 3; i < src.data.length; i += 4) if (src.data[i] < 255) { hasAlpha = true; break; }
  // the network gets opaque RGB: transparent areas would otherwise upscale as dark fringes
  const opaque = canvas2d(p.w, p.h); const od = new ImageData(new Uint8ClampedArray(src.data), p.w, p.h);
  for (let i = 3; i < od.data.length; i += 4) od.data[i] = 255;
  opaque.ctx.putImageData(od, 0, 0);
  const net = networkFor(model, factor);
  const r = await run(await toPngBytes(opaque.c), net.name, net.scale);
  if (!r.ok || !r.data) throw new UpscaleError(`The upscaler failed on a ${p.w}x${p.h} texture.`, r.log);
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(new Blob([r.data], { type: 'image/png' }), { premultiplyAlpha: 'none', imageOrientation: 'none' } as any); }
  catch (err: any) { throw new UpscaleError('The upscaler wrote an image that could not be read: ' + (err?.message ?? err), r.log); }
  const { w, h } = p.target!;
  const out = canvas2d(w, h); out.ctx.drawImage(bmp, 0, 0, w, h); bmp.close?.();
  const od2 = out.ctx.getImageData(0, 0, w, h); const d = od2.data;
  const needSrcUp = hasAlpha || p.glowOnly; const up = needSrcUp ? pixels(p.img, w, h).data : null;
  for (let i = 0; i < d.length; i += 4) {
    if (p.glowOnly) {
      // glow maps stay crisp black-and-colour. The network treats small lights (a few pixels) as noise and erases
      // them, so each channel takes the brighter of the AI result and a smooth resize of the original; black in the
      // original (or near-black AI noise) is pure black.
      const sMax = Math.max(up![i], up![i + 1], up![i + 2]);
      for (let k = 0; k < 3; k++) d[i + k] = Math.max(d[i + k], up![i + k]);
      if (sMax < 6 || Math.max(d[i], d[i + 1], d[i + 2]) < 12) d[i] = d[i + 1] = d[i + 2] = 0;
    }
    d[i + 3] = hasAlpha ? up![i + 3] : 255;
  }
  out.ctx.putImageData(od2, 0, 0);
  // GLTF textures are ImageBitmaps (flipY ignored by WebGL); other images (HTMLImage / canvas) honour flipY, so keep a canvas
  if (typeof ImageBitmap !== 'undefined' && p.img instanceof ImageBitmap)
    return createImageBitmap(out.c, { premultiplyAlpha: 'none', imageOrientation: 'none' } as any);
  return out.c;
}

/** A finished upscale: which materials replaced which, for Before / After and Revert. */
export class UpscaleSession {
  showing: 'before' | 'after' = 'after';
  constructor(public doc: GMDocument, public matPairs: Map<THREE.Material, THREE.Material>, public swaps: { mat: THREE.Material; key: string; before: THREE.Texture; after: THREE.Texture }[],
    public summary: string) { }
  /** the upscaled materials are on the model now (false after Undo, a Revert or opening another model) */
  live(): boolean { let on = false; this.doc.root.traverse(o => { const m = (o as THREE.Mesh).material; if (m && !on) on = ([] as any[]).concat(m).some(x => this.matPairs.has(x)); }); return on; }
  /** view-only switch of the textures on the upscaled materials (not an edit; Save always switches back to After) */
  show(which: 'before' | 'after') {
    this.showing = which;
    for (const s of this.swaps) (s.mat as any)[s.key] = which === 'after' ? s.after : s.before;
  }
  /** put the original materials back, as one undoable edit */
  revert() {
    this.show('after');
    this.doc.edit('Revert upscale', () => this.doc.root.traverse(o => {
      const m = o as THREE.Mesh; if (!m.isMesh) return;
      if (Array.isArray(m.material)) m.material = m.material.map(x => this.matPairs.get(x) ?? x);
      else if (this.matPairs.has(m.material)) m.material = this.matPairs.get(m.material)!;
    }));
  }
}

export interface UpscaleResult { session: UpscaleSession | null; upscaled: number; skipped: string[]; message: string }

/**
 * Upscale every texture image of the document once (shared images stay shared). All images are done first; the model
 * changes only if every one succeeded, in one doc.edit (Undo restores the originals). Throws UpscaleError on failure.
 */
export async function upscaleDocTextures(doc: GMDocument, opts: { model: UpscaleModel; factor: 2 | 4; run: RunUpscaler; onProgress?: (done: number, total: number, line: string) => void; cancelled?: () => boolean }): Promise<UpscaleResult> {
  const { slots } = collectSlots(doc);
  const plans = new Map<THREE.Source, SourcePlan>(); const skipped: string[] = [];
  for (const s of slots) {
    const src = s.tex.source; let p = plans.get(src);
    if (!p) {
      const img = src.data;
      p = { source: src, img, w: img?.width ?? 0, h: img?.height ?? 0, glowOnly: true, target: null, slots: [] };
      plans.set(src, p);
      if (!isDrawable(img)) skipped.push(`${s.tex.name || s.key}: not an image the upscaler can read`);
      else { p.target = upscaleTarget(p.w, p.h, opts.factor); if (!p.target) skipped.push(`${s.tex.name || s.key} ${p.w}x${p.h}: already ${Math.max(p.w, p.h) > UPSCALE_MAX / 2 ? 'too large' : 'at the limit'} (results stay at ${UPSCALE_MAX} or under)`); }
    }
    p.slots.push(s); if (s.key !== 'emissiveMap') p.glowOnly = false;
  }
  const todo = [...plans.values()].filter(p => p.target && isDrawable(p.img));
  if (!todo.length) return { session: null, upscaled: 0, skipped, message: slots.length ? 'No texture to upscale: ' + skipped.join('; ') : 'This model has no textures.' };
  for (let i = 0; i < todo.length; i++) {
    if (opts.cancelled?.()) throw new UpscaleError('Upscale cancelled; the model was not changed.');
    const p = todo[i]; const name = p.slots[0].tex.name || p.slots[0].key;
    opts.onProgress?.(i, todo.length, `Upscaling ${i + 1}/${todo.length}: ${name} ${p.w}x${p.h} -> ${p.target!.w}x${p.target!.h}${p.glowOnly ? ' (glow)' : ''}`);
    p.newImage = await upscaleImage(p, opts.model, opts.factor, opts.run);
  }
  opts.onProgress?.(todo.length, todo.length, 'Applying the upscaled textures');
  // build every new object first; the edit itself only swaps materials, so it cannot stop half way
  const newSource = new Map<THREE.Source, THREE.Source>(); for (const p of todo) newSource.set(p.source, new THREE.Source(p.newImage));
  const newTex = new Map<THREE.Texture, THREE.Texture>();
  const texFor = (t: THREE.Texture) => {
    let n = newTex.get(t); if (n) return n;
    n = t.clone();                          // same UV channel, flipY, colour space, wrap, filters, anisotropy, offset/repeat
    n.source = newSource.get(t.source)!;    // clone() shares the Source: give it the new one, the original stays untouched
    n.needsUpdate = true; newTex.set(t, n); return n;
  };
  const matPairs = new Map<THREE.Material, THREE.Material>(); const oldToNew = new Map<THREE.Material, THREE.Material>();
  const swaps: UpscaleSession['swaps'] = [];
  for (const s of slots) {
    if (!newSource.has(s.tex.source)) continue;
    let nm = oldToNew.get(s.mat);
    if (!nm) { nm = s.mat.clone(); nm.needsUpdate = true; oldToNew.set(s.mat, nm); matPairs.set(nm, s.mat); }
    const nt = texFor(s.tex); (nm as any)[s.key] = nt; swaps.push({ mat: nm, key: s.key, before: s.tex, after: nt });
  }
  let stillThere = false; doc.root.traverse(o => { const m = (o as THREE.Mesh).material; if (m && ([] as any[]).concat(m).some(x => oldToNew.has(x))) stillThere = true; });
  if (!stillThere) throw new UpscaleError('The model changed while upscaling (another model was opened?); nothing was applied.');
  const factorTxt = `${opts.factor}x ${UPSCALE_MODEL_LABELS[opts.model]}`;
  doc.edit(`Upscale textures (${factorTxt})`, () => doc.root.traverse(o => {
    const m = o as THREE.Mesh; if (!m.isMesh || o.userData.gmHelper) return;
    if (Array.isArray(m.material)) m.material = m.material.map(x => oldToNew.get(x) ?? x);
    else if (oldToNew.has(m.material)) m.material = oldToNew.get(m.material)!;
  }));
  const sizes = todo.map(p => `${p.w}->${p.target!.w}`).join(', ');
  const summary = `Upscaled ${todo.length} texture(s) ${factorTxt} (${sizes})${skipped.length ? `; skipped ${skipped.length}` : ''}`;
  return { session: new UpscaleSession(doc, matPairs, swaps, summary), upscaled: todo.length, skipped, message: summary };
}

// ---------------- panel (only when loaded inside the editor) ----------------
const app = (window as any).gmApp; const host = (window as any).host;
const job = { running: false, done: 0, total: 0, line: '', cancel: false, error: '', log: '' };
let session: UpscaleSession | null = null;
let model: UpscaleModel = 'general'; let factor: 2 | 4 = 4;

function refreshProgress() {
  const bar = document.getElementById('upscaleProg') as HTMLProgressElement | null; if (bar) { bar.max = Math.max(1, job.total); bar.value = job.done; }
  const ln = document.getElementById('upscaleLine'); if (ln) ln.textContent = job.line;
}
export async function runUpscale(m: UpscaleModel = model, f: 2 | 4 = factor): Promise<UpscaleResult | null> {
  if (job.running) return null;
  if (session?.live() && session.showing === 'before') session.show('after');
  Object.assign(job, { running: true, done: 0, total: 0, line: 'Starting the upscaler…', cancel: false, error: '', log: '' });
  app.renderPanels(); app.status(job.line);
  try {
    const info = await host.upscaleInfo();
    if (!info.found) throw new UpscaleError(`The upscaler is not installed: ${info.exe} was not found.`);
    const r = await upscaleDocTextures(app.doc, {
      model: m, factor: f, run: host.upscale, cancelled: () => job.cancel,
      onProgress: (done, total, line) => { Object.assign(job, { done, total, line }); refreshProgress(); app.status(line); },
    });
    if (r.session) session = r.session;
    job.line = r.session ? `${r.message}. Compare with Before / After, then Keep or Revert. Save .glb writes them.` : r.message;
    app.status(job.line);
    return r;
  } catch (err: any) {
    job.error = err?.message ?? String(err); job.log = err?.log ?? ''; job.line = 'Upscale failed: ' + job.error + ' The model was not changed.';
    app.status(job.line); if (!(err instanceof UpscaleError)) console.error(err);
    return null;
  } finally { job.running = false; app.renderPanels(); }
}
function keep() { if (!session) return; session.show('after'); session = null; job.line = 'Upscale kept. Save .glb writes the bigger textures into the file (Undo still reverts).'; app.status(job.line); app.renderPanels(); }
function revert() { if (!session) return; const s = session; session = null; s.revert(); job.line = 'Upscale reverted: the original textures are back (Undo re-applies it).'; app.status(job.line); app.renderPanels(); }

if (app) {
  (app.beforeSaveHooks ??= []).push(() => { if (session?.showing === 'before') { session.show('after'); app.renderPanels(); } });
  app.runUpscale = runUpscale;
  app.upscaleSession = () => session;
  app.leftHooks.push((L: HTMLElement) => {
    const h = app.h;
    L.append(h('h3', {}, 'Texture upscale'));
    const ms = h('select', { title: 'Upscaler network: General suits ship hull textures', onchange: (e: any) => { model = e.target.value; } }) as HTMLSelectElement;
    for (const k of Object.keys(UPSCALE_MODEL_LABELS) as UpscaleModel[]) ms.append(h('option', { value: k, selected: k === model }, UPSCALE_MODEL_LABELS[k]));
    const fs = h('select', { title: 'How much bigger: results are capped at 4096 pixels', onchange: (e: any) => { factor = +e.target.value as 2 | 4; } }) as HTMLSelectElement;
    for (const v of [2, 4]) fs.append(h('option', { value: String(v), selected: v === factor }, `${v}x`));
    const go = h('button', { title: 'Run every texture of the model through the AI upscaler (one undo step; nothing is saved until Save .glb)', onclick: () => runUpscale() }, job.running ? 'Upscaling…' : 'Upscale') as HTMLButtonElement;
    go.disabled = job.running;
    const row = h('div', { class: 'row' }, ms, fs, go);
    if (job.running) row.append(h('button', { title: 'Stop after the current texture; the model is not changed', onclick: () => { job.cancel = true; job.line = 'Cancelling after this texture…'; refreshProgress(); } }, 'Cancel'));
    L.append(row);
    if (job.running) { const bar = h('progress', { id: 'upscaleProg', style: 'width:100%' }) as HTMLProgressElement; bar.max = Math.max(1, job.total); bar.value = job.done; L.append(bar); }
    if (job.line) L.append(h('div', { id: 'upscaleLine', class: job.error ? 'warn' : 'hint' }, job.line));
    if (job.log) { const pre = h('pre', { style: 'white-space:pre-wrap;max-height:140px;overflow:auto;font-size:11px;background:#0c0f13;border:1px solid #2b313b;padding:4px;margin:2px 0', title: 'Upscaler output' }); pre.textContent = job.log; L.append(pre); }
    if (session && !session.live()) session = null;   // undone, or another model opened
    if (session && !job.running) {
      const s = session;
      const before = h('button', { class: s.showing === 'before' ? 'on' : '', title: 'Show the original textures (view only)', onclick: () => { s.show('before'); app.status('Showing the ORIGINAL textures'); app.renderPanels(); } }, 'Before');
      const after = h('button', { class: s.showing === 'after' ? 'on' : '', title: 'Show the upscaled textures', onclick: () => { s.show('after'); app.status('Showing the UPSCALED textures'); app.renderPanels(); } }, 'After');
      L.append(h('div', { class: 'row' }, before, after,
        h('button', { title: 'Keep the upscaled textures (Save .glb writes them)', onclick: keep }, 'Keep'),
        h('button', { title: 'Put the original textures back', onclick: revert }, 'Revert')));
    }
  });
}
