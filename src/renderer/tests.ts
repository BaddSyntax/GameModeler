// Automated tests (spec section 10), run inside Electron: `npm test`.
import * as THREE from 'three';
import { GMDocument, gm } from '../core/doc';
import { DEFAULT_PROFILE, normaliseProfile, HARDPOINT_TYPES } from '../core/profile';
import { parseGlb, exportGlb, summarise } from '../core/gltf-io';
import { validate } from '../core/validate';
import { readGameModel } from '../runtime/gm-loader';

type T = { name: string; fn: () => Promise<void> };
const tests: T[] = [];
const test = (name: string, fn: () => Promise<void>) => tests.push({ name, fn });
function assert(c: any, msg: string) { if (!c) throw new Error(msg); }
const names = (o: THREE.Object3D) => { const s: string[] = []; o.traverse(c => { if (c.name) s.push(c.name); }); return s; };
const imageCount = (o: THREE.Object3D) => { const s = new Set<any>(); o.traverse(c => { const m: any = (c as any).material; if (m) for (const mm of Array.isArray(m) ? m : [m]) for (const k of ['map', 'emissiveMap']) if (mm[k]?.image) s.add(mm[k].image); }); return s.size; };

/** Save a .glb plus what the TypeScript loader reads from it, for the C# reader's cross-check (csharp/). */
async function saveForCs(host: any, appDir: string, name: string, glb: ArrayBuffer) {
  const g = await parseGlb(glb); g.scene.updateMatrixWorld(true);
  const m = readGameModel(g); const r = (v: number) => +v.toFixed(5);
  const expected = {
    profile: m.profile,
    hardpoints: m.all.map(h => { const p = h.node.getWorldPosition(new THREE.Vector3()); return { id: h.id, type: h.type, floating: h.floating, subpoints: h.subpoints.length, pos: [r(p.x), r(p.y), r(p.z)] }; }),
    parts: Object.keys(m.parts).sort(), turrets: m.turrets.map(t => t.id), lods: m.lods.map(l => ({ level: l.level, distance: l.distance })),
    animations: m.animations.map(a => ({ name: a.name, mode: a.mode })), weapons: Object.keys(m.weapons).sort(), effects: Object.keys(m.effects).sort(), sounds: Object.keys(m.sounds).sort(),
  };
  await host.write(`${appDir}\\tests\\out\\${name}.glb`, glb);
  await host.write(`${appDir}\\tests\\out\\${name}.expected.json`, JSON.stringify(expected, null, 1));
}

export async function runTests(app: any, host: any) {
  const paths = await host.paths();
  const kit = paths.kit;
  const sfc = kit ? normaliseProfile(JSON.parse(await host.readText(kit + '\\profile_sfc.json')), kit) : null;

  test('1. Kit samples round-trip with SFC profile', async () => {
    assert(sfc, 'kit not found');
    const files = (await host.list(kit + '\\samples')).filter((f: string) => f.endsWith('.glb'));
    assert(files.length, 'no sample GLBs');
    for (const f of files) {
      const raw = await parseGlb(await host.read(kit + '\\samples\\' + f));
      const before = names(raw.scene).filter(n => /^(hp_\d+|dmgx?_[a-f]?\d+)$/.test(n) || sfc!.partNames.includes(n)).sort();
      const imgs = imageCount(raw.scene);
      const posBefore = new Map(before.filter(n => n.startsWith('hp_')).map(n => [n, raw.scene.getObjectByName(n)!.getWorldPosition(new THREE.Vector3())]));
      const doc = new GMDocument(); doc.load(raw.scene, raw.animations, sfc!);
      const out = await exportGlb(doc, sfc!);
      if (f === 'klingon_D7.glb') await saveForCs(host, paths.appDir, 'sfc_d7', out);   // private kit data: tests/out is never packaged
      const back = await parseGlb(out);
      const after = names(back.scene).filter(n => /^(hp_\d+|dmgx?_[a-f]?\d+)$/.test(n) || sfc!.partNames.includes(n)).sort();
      assert(JSON.stringify(before) === JSON.stringify(after), `${f}: names differ\n before ${before}\n after  ${after}`);
      assert(imageCount(back.scene) >= imgs, `${f}: textures ${imgs} -> ${imageCount(back.scene)}`);
      // positions preserved
      for (const [n, a] of posBefore) {
        const b = back.scene.getObjectByName(n)!.getWorldPosition(new THREE.Vector3());
        assert(a.distanceTo(b) < 1e-4, `${f}: ${n} moved`);
      }
      host.log(`   ${f}: ${before.length} named nodes, ${imgs} textures OK`);
    }
  });

  test('2. Import one model of each format and save as .glb with textures embedded', async () => {
    const { importAny } = await import('../core/importers');
    const base = paths.appDir + '\\tests\\';
    // companion files (textures, Homeworld .mex/.shp, Sins II .mesh_material) are read by the importer, not opened
    const skip = /\.(tga|dds|png|jpg|jpeg|bmp|pcx|lif|mtl|txt|json|py|glb|mex|shp|mesh_material)$/i;
    const files: string[] = [];
    for (const d of ['samples_generic', 'samples']) for (const f of await host.list(base + d)) if (!skip.test(f) && !f.includes('.gm_tmp')) files.push(base + d + '\\' + f);
    assert(files.length, 'no samples (run tests/make_generic_samples.py and tests/make_samples.py)');
    const fails: string[] = [];
    for (const f of files) {
      const ext = f.split('.').pop()!.toLowerCase(); const name = f.split('\\').pop();
      try {
        const r = await importAny(f, host);
        const mats: string[] = []; r.scene.traverse((o: any) => { if (o.material) for (const m of [].concat(o.material)) mats.push(`${(m as any).type}:${(m as any).map ? ((m as any).map.image ? 'img' : 'noimg') : 'nomap'}`); });
        if (ext !== 'stl') host.log(`     materials ${mats.join(',')}`);
        const doc = new GMDocument(); doc.load(r.scene, r.animations, DEFAULT_PROFILE);
        const back = await parseGlb(await exportGlb(doc, DEFAULT_PROFILE));
        let meshes = 0; back.scene.traverse(o => { if ((o as any).isMesh) meshes++; });
        const imgs = imageCount(back.scene); const hps = doc.hardpoints().length;
        host.log(`   ${name}: ${meshes} meshes, ${imgs} textures, ${hps} hardpoints`);
        if (!meshes) fails.push(name + ': no meshes');
        // STL has no textures; the reference LWO reader has no UV/image support (flat surface colours only)
        if (ext !== 'stl' && ext !== 'lwo' && !imgs) fails.push(name + ': no embedded texture');
      } catch (e: any) { fails.push(`${name}: ${String(e.stack ?? e.message).split('\n').slice(0, 4).join(' | ')}`); }
    }
    assert(!fails.length, fails.join('\n   '));
  });

  test('3. Every hardpoint type, part, turret, LOD, animation, weapon survives save/reload', async () => {
    const doc = new GMDocument();
    const box = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 4), new THREE.MeshStandardMaterial()); box.name = 'hull'; doc.root.add(box);
    const nac = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 2), new THREE.MeshStandardMaterial()); nac.position.set(1.5, 0, 0); nac.name = 'nac'; doc.root.add(nac);
    doc.register(doc.root);
    const part = doc.groupPart([nac], 'Nacelle_1');
    const tur = doc.groupPart([], 'Turret', 'turret');
    for (const t of HARDPOINT_TYPES) doc.addHardpoint(t, new THREE.Vector3(0, 0.5, 0), undefined, t === 'Weapon' ? tur : undefined, t === 'Light' ? { cone: 30 } : {});
    doc.addHardpoint('Weapon', new THREE.Vector3(0, 3, 0), undefined, undefined, { floating: true, weapon: 'phaser' });
    const lod = new THREE.Group(); lod.name = 'LOD1'; lod.userData.gm = { v: 1, kind: 'lod', level: 1, distance: 50 }; doc.root.add(lod);
    doc.animations = [new THREE.AnimationClip('Bay Open', 1, [new THREE.VectorKeyframeTrack(part.name + '.position', [0, 1], [1.5, 0, 0, 2, 0, 0])])];
    doc.setMeta(m => { m.weapons.phaser = { id: 'phaser', effect: 'phaser' }; m.effects.phaser = { id: 'phaser', type: 'beam' }; m.animations = [{ name: 'Bay Open', mode: 'reversible' }]; m.sounds.custom = 'data:audio/wav;base64,AAAA'; });
    const before = summarise(doc);
    const out = await exportGlb(doc, DEFAULT_PROFILE);
    await saveForCs(host, paths.appDir, 'all_types', out);
    const back = await parseGlb(out);
    const d2 = new GMDocument(); d2.load(back.scene, back.animations, DEFAULT_PROFILE);
    const after = summarise(d2);
    assert(JSON.stringify(before) === JSON.stringify(after), `summary differs ${JSON.stringify(before)} vs ${JSON.stringify(after)}`);
    const back2 = await parseGlb(out);
    const gmm = readGameModel(back2);
    for (const t of HARDPOINT_TYPES) assert(gmm.hardpoints[t]?.length, 'loader missing ' + t);
    assert(gmm.parts['Nacelle_1'], 'loader missing part'); assert(gmm.turrets.length === 1, 'loader missing turret');
    assert(gmm.lods.length === 1, 'loader missing LOD'); assert(gmm.animations[0]?.name === 'Bay Open' && gmm.animations[0].mode === 'reversible' && gmm.animations[0].clip, 'loader missing animation');
    assert(gmm.weapons.phaser && gmm.effects.phaser && gmm.sounds.custom, 'loader missing weapon/effect/sound');
    assert(gmm.byId('Weapon_2')!.floating, 'floating flag lost');
    let light = false; back2.scene.traverse(o => { if ((o as any).isSpotLight) light = true; }); assert(light, 'KHR light missing');
    assert(gmm.hardpoints.Weapon.some(w => w.node.parent?.userData.gm?.kind === 'turret'), 'weapon parent turret lost');
    // bay launch/recover/balcony points and hatches from plain node names, and back out with the same names
    {
      const names = ['Bay_1_Launch_1', 'Bay_1_Launch_2', 'Bay_2_Launch_1', 'Bay1_Recover_1', 'Bay1_Recover_2', 'Bay1_Balcony_1', 'Bay1_Balcony_2', 'T_Bomb_Hatch', 'TRACTOR_1', 'Tractor_2'];
      const g = new THREE.Group(); const hull = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 4), new THREE.MeshStandardMaterial()); hull.name = 'hull'; g.add(hull);
      names.forEach((n, i) => { const o = new THREE.Object3D(); o.name = n; o.position.set(i * 0.1, 0, 0); g.add(o); });
      const bd = new GMDocument(); bd.load(g, [], DEFAULT_PROFILE);
      const cnt = (t: string) => bd.hardpoints(t as any).length;
      assert(cnt('Launch') === 3 && cnt('Recover') === 2 && cnt('Balcony') === 2 && cnt('Hatch') === 1 && cnt('Tractor') === 2, `bay types ${['Launch', 'Recover', 'Balcony', 'Hatch'].map(cnt)}`);
      assert(bd.hardpoints('Launch' as any).filter(o => gm(o).bay === 2).length === 1 && gm(bd.hardpoints('Hatch' as any)[0]).label === 'T_Bomb', 'bay number / hatch label');
      // a new point in bay 1 and a mirrored copy take the next free slots
      bd.addHardpoint('Launch' as any, new THREE.Vector3(0, 1, 0), undefined, undefined, { bay: 1 });
      bd.mirror([bd.hardpoints('Recover' as any)[0]]);
      const outB = await exportGlb(bd, DEFAULT_PROFILE); const sb = await parseGlb(outB);
      const got: string[] = []; sb.scene.traverse(o => { if (o.userData?.gm?.kind === 'hardpoint') got.push(o.name); });
      const want = ['Bay_1_Launch_1', 'Bay_1_Launch_2', 'Bay_2_Launch_1', 'Bay_1_Recover_1', 'Bay_1_Recover_2', 'Bay_1_Balcony_1', 'Bay_1_Balcony_2', 'T_Bomb_Hatch', 'Tractor_1', 'Tractor_2', 'Bay_1_Launch_3', 'Bay_1_Recover_3'];
      assert(JSON.stringify(got.sort()) === JSON.stringify(want.sort()), 'bay export names: ' + got.join(','));
    }
    // undo/redo sanity
    const n = doc.hardpoints().length; doc.delete([doc.hardpoints()[0]]); assert(doc.hardpoints().length === n - 1, 'delete'); doc.undo(); assert(doc.hardpoints().length === n, 'undo'); doc.redo(); assert(doc.hardpoints().length === n - 1, 'redo');
  });

  test('9. Profile with other axes and scale: correct on save, no double turn on reload', async () => {
    // a right-handed Z-up game: forward +Y, up +Z, right +X, units x2
    const zup = normaliseProfile({ profile: 'ZUp', axes: { forward: '+Y', up: '+Z', right: '+X' }, scale: { factor: 2 } });
    const doc = new GMDocument();
    doc.root.add(new THREE.Mesh(new THREE.BoxGeometry(1, 0.5, 2), new THREE.MeshStandardMaterial())); doc.register(doc.root);
    const bow = doc.addHardpoint('Weapon', new THREE.Vector3(0, 0, -1));      // editor: bow is -Z
    const top = doc.addHardpoint('Light', new THREE.Vector3(0, 0.25, 0));     // editor: dorsal is +Y
    const stb = doc.addHardpoint('Thrust', new THREE.Vector3(0.5, 0, 0));     // editor: starboard +X
    const wp = (o: THREE.Object3D) => o.getWorldPosition(new THREE.Vector3());
    const near = (a: THREE.Vector3, b: number[]) => a.distanceTo(new THREE.Vector3(...b)) < 1e-4;
    const before = [bow, top, stb].map(wp);
    // 1. saved file is in game axes and units
    const out1 = await exportGlb(doc, zup); const g1 = await parseGlb(out1);
    await saveForCs(host, paths.appDir, 'zup_x2', out1);
    g1.scene.updateMatrixWorld(true);
    assert(near(wp(g1.scene.getObjectByName('Weapon_1')!), [0, 2, 0]), 'bow should be +Y x2: ' + wp(g1.scene.getObjectByName('Weapon_1')!).toArray());
    assert(near(wp(g1.scene.getObjectByName('Light_1')!), [0, 0, 0.5]), 'dorsal should be +Z x2');
    assert(near(wp(g1.scene.getObjectByName('Thrust_1')!), [1, 0, 0]), 'starboard should be +X x2');
    // 2. reload: editor sees the original positions again
    const d2 = new GMDocument(); d2.load(g1.scene, g1.animations, zup); d2.root.updateMatrixWorld(true);
    ['Weapon_1', 'Light_1', 'Thrust_1'].forEach((id, i) => assert(wp(d2.byId(id)).distanceTo(before[i]) < 1e-4, `${id} moved on reload: ${wp(d2.byId(id)).toArray()}`));
    // 3. re-save gives the same file positions (no second turn / scale)
    const g3 = await parseGlb(await exportGlb(d2, zup)); g3.scene.updateMatrixWorld(true);
    assert(near(wp(g3.scene.getObjectByName('Weapon_1')!), [0, 2, 0]), 'double conversion on re-save: ' + wp(g3.scene.getObjectByName('Weapon_1')!).toArray());
    // 4. a file saved with ZUp, opened with the Default profile, still shows correctly (the file records its axes)
    const g4 = await parseGlb(out1); const d4 = new GMDocument(); d4.load(g4.scene, [], DEFAULT_PROFILE); d4.root.updateMatrixWorld(true);
    assert(wp(d4.byId('Weapon_1')).distanceTo(before[0]) < 1e-4, 'axes in file not honoured with another profile');
    // 5. a raw game file (no GameModeler data) in ZUp axes is converted on import
    const raw = new THREE.Group(); const n = new THREE.Object3D(); n.name = 'Weapon_7'; n.position.set(0, 2, 0); raw.add(n);
    const d5 = new GMDocument(); d5.load(raw, [], zup); d5.root.updateMatrixWorld(true);
    assert(wp(d5.byId('Weapon_7')).distanceTo(new THREE.Vector3(0, 0, -1)) < 1e-4, 'raw ZUp file not converted: ' + wp(d5.byId('Weapon_7')).toArray());
  });

  test('5. Validation catches a broken model', async () => {
    const doc = new GMDocument();
    const g = new THREE.BoxGeometry(1, 1, 1); const idx = g.index!; for (let i = 0; i < idx.count; i += 3) { const a = idx.getX(i + 1); idx.setX(i + 1, idx.getX(i + 2)); idx.setX(i + 2, a); }
    const mat = new THREE.MeshStandardMaterial(); mat.userData.missingTexture = 'hull.tga';
    doc.root.add(new THREE.Mesh(g, mat)); doc.register(doc.root);
    doc.addHardpoint('Weapon', new THREE.Vector3(0, 5, 0));
    const codes = new Set(validate(doc, DEFAULT_PROFILE).map(i => i.code));
    for (const c of ['missingTexture', 'insideOut', 'offHull', 'noWeaponDef']) assert(codes.has(c), 'validation missed ' + c);
  });

  test('6. Runs with no kit (Default profile only)', async () => {
    const p = normaliseProfile({});
    assert(p.profile === 'Default' && p.exportNames.Weapon === 'Weapon_#', 'default profile');
    const doc = new GMDocument(); doc.root.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial())); doc.register(doc.root);
    doc.addHardpoint('Weapon', new THREE.Vector3(0, 0.5, 0));
    const back = await parseGlb(await exportGlb(doc, p)); assert(back.scene.getObjectByName('Weapon_1'), 'Weapon_1 node');
    const lib = (app.builtinEffects ?? null); if (lib) assert(Object.keys(lib).length > 0, 'built-in presets');
  });

  test('13. Texture upscale: bigger texture with alpha kept, glow stays black, undo, revert, save + reopen', async () => {
    const up = await import('./upscale-ui');
    // size caps: results stay at 4096 or under
    const t1 = up.upscaleTarget(2048, 1024, 4), t2 = up.upscaleTarget(256, 128, 2);
    assert(t1 && t1.w === 4096 && t1.h === 2048, 'cap 2048 x4 -> ' + JSON.stringify(t1));
    assert(t2 && t2.w === 512 && t2.h === 256, '256x128 x2 -> ' + JSON.stringify(t2));
    assert(up.upscaleTarget(4096, 4096, 4) === null && up.upscaleTarget(3000, 512, 4) === null, 'textures past 2730 px should be skipped');
    // a tiny model: 16x16 colour map (left half transparent), 8x8 glow map (black with a coloured centre)
    const bitmap = async (w: number, hgt: number, px: (x: number, y: number) => number[]) => {
      const d = new ImageData(w, hgt); for (let y = 0; y < hgt; y++) for (let x = 0; x < w; x++) d.data.set(px(x, y), (y * w + x) * 4);
      return createImageBitmap(d, { premultiplyAlpha: 'none', imageOrientation: 'none' } as any);
    };
    const colour = new THREE.Texture(await bitmap(16, 16, (x, y) => x < 8 ? [40, 200, 40, 0] : [200 + (y & 1) * 40, 40, 40, 255]));
    colour.flipY = false; colour.colorSpace = THREE.SRGBColorSpace; colour.wrapS = THREE.RepeatWrapping; colour.wrapT = THREE.MirroredRepeatWrapping;
    colour.magFilter = THREE.NearestFilter; colour.anisotropy = 4; colour.name = 'hull_c'; colour.needsUpdate = true;
    const glow = new THREE.Texture(await bitmap(8, 8, (x, y) => x >= 3 && x <= 4 && y >= 3 && y <= 4 ? [255, 180, 40, 255] : [0, 0, 0, 255]));
    glow.flipY = false; glow.colorSpace = THREE.SRGBColorSpace; glow.name = 'hull_glow'; glow.needsUpdate = true;
    const mkDoc = () => {
      const d = new GMDocument();
      const mat = new THREE.MeshStandardMaterial({ map: colour, emissiveMap: glow, emissive: 0xffffff, transparent: true }); mat.name = 'hullmat';
      const a = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 4), mat); a.name = 'hull';
      const b = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat); b.name = 'pod'; b.position.set(2, 0, 0);
      d.root.add(a, b); d.register(d.root);
      d.addHardpoint('Weapon', new THREE.Vector3(0, 0.5, -1), undefined, undefined, { weapon: 'phaser' });
      d.addHardpoint('Launch' as any, new THREE.Vector3(0, -0.5, 1), undefined, undefined, { bay: 2 });
      d.setMeta(m => { m.weapons.phaser = { id: 'phaser', effect: 'phaser' }; m.animations = [{ name: 'Bay Open', mode: 'loop' }]; });
      return { d, a, b, mat };
    };
    const px = (img: any, x: number, y: number) => { const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const ctx = c.getContext('2d')!; ctx.drawImage(img, 0, 0); return [...ctx.getImageData(x, y, 1, 1).data]; };
    // a failing upscaler leaves the model untouched (no half change, no undo step)
    {
      const { d, a, mat } = mkDoc(); const undoBefore = d.canUndo; let calls = 0;
      let threw = '';
      try { await up.upscaleDocTextures(d, { model: 'general', factor: 4, run: async () => {
        // the first texture "succeeds" (a real 64x64 PNG), the second fails: nothing may change
        if (++calls > 1) return { ok: false, log: 'boom' };
        const c = document.createElement('canvas'); c.width = c.height = 64;
        return { ok: true, data: await new Promise<ArrayBuffer>(res => c.toBlob(bl => bl!.arrayBuffer().then(res), 'image/png')), log: '' };
      } }); }
      catch (e: any) { threw = e.message; }
      assert(threw && calls === 2 && a.material === mat && mat.map === colour && mat.emissiveMap === glow, 'failed upscale changed the model: ' + threw);
      assert(d.canUndo === undoBefore, 'failed upscale left an undo step');
    }
    const info = await host.upscaleInfo();
    if (!info.found) { host.log(`   SKIP: upscaler not found at ${info.exe}; only the size caps and the failure path were tested`); return; }
    const { d, a, b, mat } = mkDoc();
    const hpBefore = JSON.stringify(d.hardpoints().map(o => o.userData.gm));
    const t0 = performance.now();
    const r = await up.upscaleDocTextures(d, { model: 'general', factor: 4, run: host.upscale });
    assert(r.session && r.upscaled === 2, 'upscaled ' + r.upscaled + ' ' + r.message);
    const nm = a.material as THREE.MeshStandardMaterial;
    assert(nm !== mat && b.material === nm, 'meshes sharing a material should share the new one');
    assert(nm.map!.image.width === 64 && nm.map!.image.height === 64 && nm.emissiveMap!.image.width === 32, `sizes ${nm.map!.image.width} / ${nm.emissiveMap!.image.width}`);
    for (const k of ['flipY', 'colorSpace', 'wrapS', 'wrapT', 'magFilter', 'minFilter', 'anisotropy', 'channel', 'name'] as const)
      assert((nm.map as any)[k] === (colour as any)[k], `texture setting ${k} changed: ${(nm.map as any)[k]} vs ${(colour as any)[k]}`);
    assert(colour.image.width === 16 && mat.map === colour, 'original texture was modified');
    const left = px(nm.map!.image, 10, 32), right = px(nm.map!.image, 54, 32);
    assert(left[3] < 10 && right[3] > 245 && right[0] > 150 && right[1] < 100, `alpha / colour lost: left ${left} right ${right}`);
    const corner = px(nm.emissiveMap!.image, 1, 1), centre = px(nm.emissiveMap!.image, 16, 16);
    assert(corner[0] + corner[1] + corner[2] === 0 && centre[0] > 150, `glow not crisp: corner ${corner} centre ${centre}`);
    // Before / After is view only
    r.session!.show('before'); assert(nm.map === colour, 'Before shows the original'); r.session!.show('after'); assert(nm.map!.image.width === 64, 'After');
    // undo restores the original, redo the upscale
    d.undo(); assert(a.material === mat && b.material === mat && (a.material as any).map.image.width === 16, 'undo did not restore the originals');
    d.redo(); assert(a.material === nm && r.session!.live(), 'redo');
    // save + reopen keeps the bigger images and all hardpoint / scene data
    const back = await parseGlb(await exportGlb(d, DEFAULT_PROFILE));
    let map: any = null, em: any = null; back.scene.traverse((o: any) => { if (o.isMesh && o.material?.map) { map = o.material.map; em = o.material.emissiveMap; } });
    assert(map?.image?.width === 64 && em?.image?.width === 32, `saved sizes ${map?.image?.width} / ${em?.image?.width}`);
    assert(px(map.image, 10, 32)[3] < 10 && px(map.image, 54, 32)[3] > 245, 'alpha lost on save');
    const d2 = new GMDocument(); d2.load(back.scene, back.animations, DEFAULT_PROFILE);
    assert(JSON.stringify(d2.hardpoints().map(o => o.userData.gm)) === hpBefore, 'hardpoint data changed: ' + JSON.stringify(d2.hardpoints().map(o => o.userData.gm)));
    assert(d2.meta.weapons.phaser && d2.meta.animations[0]?.mode === 'loop', 'scene extras.gm changed');
    // Revert = one undoable edit back to the originals
    r.session!.revert(); assert(a.material === mat && mat.map === colour, 'revert'); d.undo(); assert(a.material === nm, 'undo of revert');
    // 2x with the fast network
    const { d: d3, a: a3 } = mkDoc();
    const r3 = await up.upscaleDocTextures(d3, { model: 'fast', factor: 2, run: host.upscale });
    assert(r3.upscaled === 2 && (a3.material as any).map.image.width === 32 && (a3.material as any).emissiveMap.image.width === 16, '2x sizes');
    assert(px((a3.material as any).map.image, 4, 16)[3] < 10, '2x alpha');
    host.log(`   ${r.message}; 2x fast: ${r3.message} (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
  });

  for (const extra of (app.extraTests ?? [])) tests.push(extra);

  // --only=10,12 runs just those test numbers (repeat a test with --repeat=N)
  const args: string[] = (await host.paths()).args ?? [];
  const only = args.find(a => a.startsWith('--only='))?.slice(7).split(',');
  const repeat = +(args.find(a => a.startsWith('--repeat='))?.slice(9) ?? 1);
  const picked = only ? tests.filter(t => only.includes(t.name.split('.')[0])) : [...tests];
  tests.length = 0; for (let i = 0; i < repeat; i++) tests.push(...picked);
  let failed = 0; const lines: string[] = [];
  for (const t of tests) {
    try { await t.fn(); lines.push('PASS ' + t.name); } catch (e: any) { failed++; lines.push('FAIL ' + t.name + '\n   ' + (e?.stack ?? e)); }
    host.log(lines[lines.length - 1]);
  }
  host.testDone(failed ? 1 : 0, `${tests.length - failed}/${tests.length} passed`);
}
