// Test 12: drive the real buttons and mouse events the way a user does (on F-DN when present, else a box ship).
import * as THREE from 'three';
import { gm } from '../core/doc';

const app = (window as any).gmApp; const host = (window as any).host;
const frames = (n = 2) => new Promise<void>(r => { const f = () => (--n <= 0 ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); });
export const button = (text: string | RegExp) => [...document.querySelectorAll('button')].find(b => typeof text === 'string' ? b.textContent?.trim() === text : text.test(b.textContent ?? '')) as HTMLButtonElement | undefined;
export function press(text: string | RegExp) { const b = button(text); if (!b) throw new Error(`no "${text}" button`); b.click(); return b; }
/** a real mouse click at a world point, as seen in a view */
export async function clickAt(kind: string, world: THREE.Vector3, opts: MouseEventInit = {}) {
  const v = app.vp.view(kind); const r = v.el.getBoundingClientRect(); v.camera.updateMatrixWorld();
  const p = world.clone().project(v.camera); const x = r.left + (p.x + 1) / 2 * r.width, y = r.top + (1 - p.y) / 2 * r.height;
  const ev = (t: string) => new MouseEvent(t, { clientX: x, clientY: y, button: 0, bubbles: true, ...opts });
  const target = document.elementFromPoint(x, y) ?? v.el;
  target.dispatchEvent(ev('mousemove')); target.dispatchEvent(ev('mousedown')); window.dispatchEvent(ev('mouseup'));
  await frames(1);
}

(app.extraTests ??= []).push({
  name: '12. User flow: open, add mirrored points, fire, parts colours, split into parts', fn: async () => {
    const assert = (c: any, m: string) => { if (!c) throw new Error(m); };
    const fdn = 'C:\\claudesfc\\newsfc\\game\\models\\federation\\F-DN.glb';
    if (await host.exists(fdn)) assert(await app.openModel(fdn), 'open F-DN');
    else { const { exportGlb } = await import('../core/gltf-io'); throw new Error('F-DN not found' + typeof exportGlb); }
    await frames(3);
    const doc = app.doc; const log: string[] = [];
    // --- add a Weapon point with Mirror L/R, by clicking on the hull in the Top view
    const beforeSet = new Set(doc.hardpoints('Weapon')); const before = beforeSet.size;
    press(/^Weapon \d+$/); press('Mirror L/R'); press(/^\+ Add Weapon/);
    const box = new THREE.Box3(); doc.meshes().forEach((m: any) => box.expandByObject(m));
    const c = box.getCenter(new THREE.Vector3()); const s = box.getSize(new THREE.Vector3());
    // a point on the saucer, right of the centreline: cast down from above to find the hull
    const rc = new THREE.Raycaster(new THREE.Vector3(c.x + s.x * 0.2, box.max.y + 1, box.min.z + s.z * 0.15), new THREE.Vector3(0, -1, 0));
    const hit = rc.intersectObjects(doc.meshes(), false)[0]; assert(hit, 'no hull under test point');
    await clickAt('top', hit.point);
    const after = doc.hardpoints('Weapon').length;
    log.push(`add+mirror: ${after - before} points`);
    assert(after - before === 2, `Mirror L/R add made ${after - before} points (want 2); status: ${document.getElementById('status')?.textContent}; add button: ${button(/Add Weapon|Adding/)?.textContent}; mirror on: ${button('Mirror L/R')?.className}`);
    const added = doc.hardpoints('Weapon').filter((o: any) => !beforeSet.has(o)).map((o: any) => o.getWorldPosition(new THREE.Vector3()));
    assert(Math.abs(added[0].x + added[1].x) < s.x * 0.02, 'mirrored x: ' + added.map((p: any) => p.x.toFixed(3)).join(' ') + ` (box centre x ${c.x.toFixed(3)}, size x ${s.x.toFixed(3)})`);
    press('Mirror L/R'); app.select([]);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    // --- Fire with nothing assigned: uses the default weapon
    app.fx.clear(); app.select([doc.hardpoints('Weapon')[0]]); press('Fire'); app.fx.update(0.05);
    const live = app.fx.liveCount; log.push('fire: ' + JSON.stringify(live));
    assert(live.beams + live.particles + live.missiles > 0, 'Fire spawned nothing: ' + JSON.stringify(live) + ' status: ' + document.getElementById('status')?.textContent);
    app.fx.clear(); press('Fire All'); app.fx.update(0.05);
    assert(app.fx.liveCount.beams + app.fx.liveCount.particles + app.fx.liveCount.missiles > 0, 'Fire All spawned nothing');
    app.fx.clear(); app.select([]);
    // --- the weapon test controls live in the lower-right "Weapons Test" panel, not the toolbar
    const wt = document.getElementById('wtest')!;
    assert(/Weapons Test/i.test(wt.querySelector('h3')?.textContent ?? ''), 'Weapons Test heading');
    for (const t of ['Fire', 'Salvo', 'Fire All', 'Slow-mo', 'Track', 'Clear FX', 'Stress']) assert([...wt.querySelectorAll('button')].some(b => b.textContent === t), 'Weapons Test missing ' + t);
    assert(wt.querySelector('input[type=range]') && ![...document.querySelectorAll('#toolbar button')].some(b => /^(Salvo|Fire All|Stress)$/.test(b.textContent!)), 'weapon buttons still on the toolbar');
    const wr = wt.getBoundingClientRect(); assert(wr.left > innerWidth * 0.6 && wr.bottom > innerHeight * 0.6, 'Weapons Test not at lower right: ' + JSON.stringify(wr));
    // --- Salvo: one shot per Weapon point, 0.5 s apart
    const nW = doc.hardpoints('Weapon').length; const st = () => document.getElementById('status')!.textContent!;
    const t0 = performance.now(); press('Salvo');
    assert(st().includes(`${nW} weapon point`), 'salvo status: ' + st());
    await new Promise(r => setTimeout(r, 100)); assert(/\(1 of /.test(st()), 'salvo first shot: ' + st());
    await new Promise(r => setTimeout(r, 550)); assert(/\(2 of /.test(st()), 'salvo second shot after 0.5 s: ' + st() + ' at ' + (performance.now() - t0).toFixed(0) + ' ms');
    press('Clear FX'); await new Promise(r => setTimeout(r, 600)); assert(!/\(3 of /.test(st()), 'Clear FX did not stop the salvo');
    log.push(`salvo ${nW} points, 0.5 s apart`);
    // --- small views: side buttons, Tex, Reset back to defaults
    const fv = app.vp.view('front'); const fbtn = (t: string) => [...fv.el.querySelectorAll('button')].find((b: any) => b.textContent === t) as HTMLButtonElement;
    for (const t of ['Front', 'Right', 'Left', 'Aft', 'Top', 'Bottom', 'Tex', 'Reset']) assert(fbtn(t), 'front view missing ' + t);
    fbtn('Aft').click(); fbtn('Tex').click(); fv.zoom = 3;
    assert(fv.dir === 'aft' && !fv.textured && fbtn('Aft').classList.contains('on'), 'Aft/Tex');
    fbtn('Reset').click();
    assert(fv.dir === 'front' && fv.textured && fv.zoom === 1 && fbtn('Front').classList.contains('on'), 'Reset to defaults');
    assert(app.vp.view('top').dir === 'top' && app.vp.view('right').dir === 'right', 'other views default sides');
    // --- every button has a mouse-over tip
    const noTip = [...document.querySelectorAll('button')].filter(b => !b.title.trim()).map(b => b.textContent);
    assert(!noTip.length, 'buttons without a tip: ' + noTip.join(', '));
    // --- parts: split the one-piece hull, colour the pieces, group two of them
    //     (a model that already comes in pieces gives "Nothing to split": then check it changed nothing and go on)
    const meshesBefore = doc.meshes().length;
    press('Split into pieces'); await frames(1);
    const pieces = doc.meshes().length; const statusText = document.getElementById('status')?.textContent ?? '';
    const alreadySplit = /Nothing to split/.test(statusText);
    log.push(alreadySplit ? `split: already ${pieces} pieces, nothing to split` : `split: ${meshesBefore} -> ${pieces} pieces`);
    if (alreadySplit) {
      assert(pieces === meshesBefore, `"Nothing to split" but meshes went ${meshesBefore} -> ${pieces}`);
      press('part colours');
    } else {
      assert(pieces > meshesBefore, `split made no pieces; status: ${statusText}`);
    }
    assert(button('part colours')?.classList.contains('on'), 'part colours should be on after a split');
    const loose = [...document.querySelectorAll('#left .list div.loose')];
    // a model that already comes in named parts has no loose pieces to group: check it has parts and skip Group
    const grouped = !(alreadySplit && loose.length === 0);
    if (grouped) {
      assert(loose.length === pieces, `parts list shows ${loose.length} pieces, want ${pieces}`);
      (loose[0] as HTMLElement).click(); (loose[1] as HTMLElement).dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true }));
      assert(app.selection.length === 2, 'select two pieces: ' + app.selection.length);
      (document.querySelector('#left input[placeholder="part name"]') as HTMLInputElement).value = 'Saucer';
      press('Group');
      assert(doc.parts().some((p: any) => gm(p).name === 'Saucer'), 'Group made no part');
    } else {
      assert(doc.parts().length > 0, 'model already in pieces but has no parts and no loose pieces');
      log.push(`already in ${doc.parts().length} parts, Group skipped`);
    }
    // help: every section has a ? that opens a how-to
    for (const s of ['Hardpoints', 'Parts & turrets', 'Weapons', 'LODs', 'Animations', 'Texture remap']) {
      const hd = [...document.querySelectorAll('#left h3')].find(e => e.textContent!.includes(s)) as HTMLElement; assert(hd, 'section ' + s);
      (hd.querySelector('.qhelp') as HTMLElement).click();
      const hd2 = [...document.querySelectorAll('#left h3')].find(e => e.textContent!.includes(s)) as HTMLElement;
      assert((hd2.nextElementSibling?.querySelector('.help') as HTMLElement)?.style.display !== 'none', 'help did not open for ' + s);
      (hd2.querySelector('.qhelp') as HTMLElement).click();
    }
    if (grouped) doc.undo(); if (!alreadySplit) doc.undo(); assert(doc.meshes().length === meshesBefore, 'undo split');
    press('part colours'); app.select([]);
    host.log('   ' + log.join('; '));
  },
});
