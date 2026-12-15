import { app, BrowserWindow, ipcMain, dialog, shell } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { spawnSync, spawn } from 'child_process';
import * as os from 'os';

declare const __GM_BUILD__: number, __GM_VERSION__: string, __GM_BUILT_AT__: string;
const TITLE = `GameModeler ${__GM_VERSION__} (build ${__GM_BUILD__}, ${__GM_BUILT_AT__})`;
const runTests = process.argv.includes('--run-tests');
const batchIdx = process.argv.indexOf('--batch');
// --shot renders in a hidden window (no pop-up); keep Chromium painting it while hidden.
const shotRun = process.argv.includes('--shot');
if (shotRun) { app.commandLine.appendSwitch('disable-renderer-backgrounding'); app.commandLine.appendSwitch('disable-backgrounding-occluded-windows'); }

// Remembered between runs (last model, last Explorer folder, Explorer open). Written straight to disk on each
// change so it survives a crash; test/batch/screenshot runs keep it in memory only.
const persistState = !runTests && batchIdx < 0 && !process.argv.includes('--shot');
const statePath = () => path.join(app.getPath('userData'), 'gm-state.json');
let state: Record<string, any> | null = null;
const loadState = () => { if (!state) { try { state = persistState ? JSON.parse(fs.readFileSync(statePath(), 'utf8')) : {}; } catch { state = {}; } } return state!; };
ipcMain.handle('state:get', () => ({ ...loadState(), restore: persistState }));
ipcMain.handle('state:set', (_e, key: string, value: any) => {
  const s = loadState(); if (value === null || value === undefined) delete s[key]; else s[key] = value;
  if (persistState) { try { fs.mkdirSync(path.dirname(statePath()), { recursive: true }); fs.writeFileSync(statePath(), JSON.stringify(s, null, 1)); } catch { } }
  return true;
});

function kitCandidates(): string[] {
  return [process.env.GM_KIT ?? '', 'C:\\GameModeler\\kit', 'C:\\GameModeler\\GameModelerKit\\kit'].filter(Boolean);
}

ipcMain.handle('fs:read', (_e, p: string) => { const b = fs.readFileSync(p); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); });
ipcMain.handle('fs:readText', (_e, p: string) => fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
ipcMain.handle('fs:write', (_e, p: string, data: ArrayBuffer | string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof data === 'string' ? data : Buffer.from(data)); return true; });
ipcMain.handle('fs:exists', (_e, p: string) => fs.existsSync(p));
ipcMain.handle('fs:list', (_e, p: string) => fs.existsSync(p) ? fs.readdirSync(p) : []);
ipcMain.handle('app:paths', () => ({ appDir: app.getAppPath(), kit: kitCandidates().find(k => fs.existsSync(path.join(k, 'profile_sfc.json'))) ?? '', models: 'C:\\GameModeler\\models', temp: app.getPath('temp'), args: process.argv }));
// file dialogs start in the folder of the last model opened
const lastDir = () => { const m = loadState().lastModel; return m ? path.dirname(m) : undefined; };
ipcMain.handle('dlg:open', async (_e, filters: any[]) => (await dialog.showOpenDialog({ defaultPath: lastDir(), properties: ['openFile'], filters })).filePaths[0] ?? null);
ipcMain.handle('dlg:openDir', async (_e, title?: string, def?: string) => (await dialog.showOpenDialog({ title, defaultPath: def ?? lastDir(), properties: ['openDirectory', 'createDirectory'] })).filePaths[0] ?? null);
ipcMain.handle('dlg:save', async (_e, def: string, filters: any[]) => (await dialog.showSaveDialog({ defaultPath: def, filters })).filePath ?? null);
ipcMain.handle('dlg:confirm', async (_e, msg: string, detail: string) => (await dialog.showMessageBox({ type: 'warning', buttons: ['Save anyway', 'Cancel'], defaultId: 1, message: msg, detail })).response === 0);
// Python bridge for the game-format readers (tools/convert.py -> .glb)
ipcMain.handle('py:convert', (_e, input: string, output: string) => {
  // tools/ is unpacked next to app.asar in the packaged EXE (python cannot read inside the asar)
  const script = path.join(app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked'), 'tools', 'convert.py');
  const r = spawnSync('python', ['-P', script, input, output, '--models', 'C:\\GameModeler\\models'], { encoding: 'utf8' });
  let log = (r.stdout ?? '') + (r.stderr ?? '');
  if (r.error) log = 'Python was not found. Install Python 3 and run: python -m pip install --user numpy pillow olefile';
  const missing = /No module named '([^']+)'/.exec(log);
  if (missing) log = `Python is missing the "${missing[1]}" package. Run: python -m pip install --user numpy pillow olefile`;
  return { ok: r.status === 0 && fs.existsSync(output), log };
});
// ---- explorer ----
ipcMain.handle('fs:realpath', (_e, p: string) => { try { return fs.realpathSync.native(p); } catch { return p; } });
ipcMain.handle('fs:drives', () => 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(l => l + ':\\').filter(d => { try { return fs.existsSync(d); } catch { return false; } }));
ipcMain.handle('fs:listDirs', (_e, p: string) => {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('$') && d.name !== 'System Volume Information')
      .map(d => { let hasChildren = false; try { hasChildren = fs.readdirSync(path.join(p, d.name), { withFileTypes: true }).some(x => x.isDirectory()); } catch { } return { name: d.name, hasChildren }; })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  } catch { return []; }
});
/** Rename a folder and every file inside whose name contains the old folder name. Returns the new folder path. */
ipcMain.handle('fs:renameModelDir', (_e, dir: string, newName: string) => {
  if (!newName || /[\\/:*?"<>|]/.test(newName)) throw new Error('invalid folder name');
  const parent = path.dirname(dir), oldName = path.basename(dir);
  let target = path.join(parent, newName);
  // name taken by another folder/file: append _2, _3, … until free (no prompt)
  if (target.toLowerCase() !== dir.toLowerCase() && fs.existsSync(target)) {
    let i = 2; while (fs.existsSync(path.join(parent, `${newName}_${i}`))) i++;
    newName = `${newName}_${i}`; target = path.join(parent, newName);
  }
  const renamed: string[] = [];
  const esc = oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const f of fs.readdirSync(dir)) {
    if (!new RegExp(esc, 'i').test(f)) continue;
    const nf = f.replace(new RegExp(esc, 'gi'), newName);
    if (nf !== f) { fs.renameSync(path.join(dir, f), path.join(dir, nf)); renamed.push(`${f} -> ${nf}`); }
  }
  if (target !== dir) {
    // case-only rename on Windows needs a temporary name
    if (target.toLowerCase() === dir.toLowerCase()) { const tmp = dir + '.gm_tmp_rename'; fs.renameSync(dir, tmp); fs.renameSync(tmp, target); }
    else fs.renameSync(dir, target);
  }
  return { path: target, name: newName, renamed };
});
/** Move a folder into another folder (rename on the same drive, else copy + delete). Returns the new path. */
ipcMain.handle('fs:moveDir', (_e, dir: string, destParent: string) => {
  const target = path.join(destParent, path.basename(dir));
  if (path.resolve(destParent).toLowerCase().startsWith(path.resolve(dir).toLowerCase() + path.sep) || path.resolve(destParent).toLowerCase() === path.resolve(dir).toLowerCase()) throw new Error('cannot move a folder into itself');
  if (path.resolve(path.dirname(dir)).toLowerCase() === path.resolve(destParent).toLowerCase()) throw new Error('the folder is already there');
  if (fs.existsSync(target)) throw new Error(`"${target}" already exists`);
  try { fs.renameSync(dir, target); }
  catch (err: any) {
    if (err.code !== 'EXDEV') throw err;
    fs.cpSync(dir, target, { recursive: true, errorOnExist: true });
    fs.rmSync(dir, { recursive: true });
  }
  return target;
});
ipcMain.handle('dlg:ask', async (_e, msg: string, detail: string, ok: string) => (await dialog.showMessageBox({ type: 'warning', buttons: [ok, 'Cancel'], defaultId: 1, cancelId: 1, message: msg, detail })).response === 0);
/** Open a folder in Windows Explorer. Returns '' on success, else the error text. */
ipcMain.handle('shell:openFolder', async (_e, p: string) => {
  if (!p || !fs.existsSync(p) || !fs.statSync(p).isDirectory()) return 'not a folder: ' + p;
  return shell.openPath(p);
});
ipcMain.handle('fs:trash',async (_e, p: string) => { await shell.trashItem(p); return !fs.existsSync(p); });

// any image Pillow can read (TGA, DDS, BMP, PCX ...) -> PNG bytes
ipcMain.handle('py:toPng', (_e, input: string) => {
  const out = path.join(app.getPath('temp'), 'gm_' + Date.now() + '.png');
  const r = spawnSync('python', ['-P', '-c', 'import sys;from PIL import Image;Image.open(sys.argv[1]).convert("RGBA").save(sys.argv[2])', input, out], { encoding: 'utf8' });
  if (r.status !== 0 || !fs.existsSync(out)) return { ok: false, log: r.stderr };
  const b = fs.readFileSync(out); fs.unlinkSync(out); return { ok: true, data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) };
});
// ---- AI texture upscaling: Real-ESRGAN ncnn-vulkan (BSD-3), installed beside the app, never bundled ----
const UPSCALE_MODELS = ['realesrgan-x4plus', 'realesrgan-x4plus-anime', 'realesr-animevideov3-x2', 'realesr-animevideov3-x3', 'realesr-animevideov3-x4'];
function upscalerDir(): string {
  const exe = 'realesrgan-ncnn-vulkan.exe';
  const cands = [process.env.GM_REALESRGAN ?? '', path.join(app.getAppPath().replace(/app\.asar$/, ''), '..', 'tools', 'realesrgan'), path.join(path.dirname(process.execPath), 'realesrgan'), 'C:/GameModeler/tools/realesrgan']
    .filter(Boolean).map(c => c.toLowerCase().endsWith('.exe') ? path.dirname(c) : c);
  return cands.find(c => fs.existsSync(path.join(c, exe))) ?? cands[cands.length - 1];
}
ipcMain.handle('tex:upscaleInfo', () => {
  const dir = upscalerDir(); const exe = path.join(dir, 'realesrgan-ncnn-vulkan.exe');
  return { exe, found: fs.existsSync(exe), models: UPSCALE_MODELS.filter(m => fs.existsSync(path.join(dir, 'models', m + '.param'))) };
});
/** Upscale one PNG at the model's own scale. Runs async (the window stays responsive); temp files are always deleted. */
ipcMain.handle('tex:upscale', async (_e, png: ArrayBuffer, model: string, scale: number) => {
  const dir = upscalerDir(); const exe = path.join(dir, 'realesrgan-ncnn-vulkan.exe');
  if (!fs.existsSync(exe)) return { ok: false, log: `Upscaler not found: ${exe}` };
  if (!UPSCALE_MODELS.includes(model)) return { ok: false, log: `Unknown upscale model "${model}"` };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-upscale-'));
  try {
    const inp = path.join(tmp, 'in.png'), out = path.join(tmp, 'out.png');
    fs.writeFileSync(inp, Buffer.from(png));
    const gpu = process.env.GM_UPSCALE_GPU ?? '0';
    const args = ['-i', inp, '-o', out, '-n', model, '-s', String(scale), '-g', gpu, '-m', path.join(dir, 'models')];
    const r = await new Promise<{ code: number | null; log: string }>(resolve => {
      let log = '';
      const p = spawn(exe, args, { cwd: dir, windowsHide: true });
      const timer = setTimeout(() => { log += '\n(stopped after 5 minutes)'; p.kill(); }, 5 * 60 * 1000);
      p.stdout.on('data', d => { log += d; }); p.stderr.on('data', d => { log += d; });
      p.on('error', err => { clearTimeout(timer); resolve({ code: -1, log: log + `\n${err.message}` }); });
      p.on('close', code => { clearTimeout(timer); resolve({ code, log }); });
    });
    const tail = `"${exe}" ${args.join(' ')}\nexit code ${r.code}\n${r.log.trim()}`;
    if (r.code !== 0 || !fs.existsSync(out) || fs.statSync(out).size === 0) return { ok: false, log: tail };
    const b = fs.readFileSync(out);
    return { ok: true, data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), log: tail };
  } catch (err: any) {
    return { ok: false, log: `Upscale failed: ${err?.message ?? err}` };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (err: any) { process.stdout.write(`could not delete ${tmp}: ${err?.message}\n`); }
  }
});
ipcMain.on('test:done', (_e, code: number, report: string) => { process.stdout.write(report + '\n'); app.exit(code); });
ipcMain.on('log', (_e, s: string) => process.stdout.write(s + '\n'));

app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1600, height: 1000, show: !runTests && batchIdx < 0 && !shotRun, paintWhenInitiallyHidden: true, title: TITLE,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, backgroundThrottling: false },
  });
  win.setMenuBarVisibility(false);
  win.on('page-title-updated', e => e.preventDefault());   // keep the build number in the title
  const q: Record<string, string> = {};
  if (runTests) q.test = '1';
  if (batchIdx >= 0) {
    q.batch = process.argv[batchIdx + 1] ?? '';
    const pf = process.argv.indexOf('--profile'); if (pf >= 0) q.useProfile = process.argv[pf + 1];
    const of = process.argv.indexOf('--out'); if (of >= 0) q.out = process.argv[of + 1];
  }
  const oi = process.argv.indexOf('--open'); if (oi >= 0) q.open = process.argv[oi + 1];
  const xi = process.argv.indexOf('--explorer'); if (xi >= 0) q.explorer = process.argv[xi + 1] ?? '';
  if (process.argv.includes('--part-colours')) q.partColours = '1';
  if (process.argv.includes('--hardpoints')) q.hardpoints = '1';
  const ui = process.argv.indexOf('--upscale'); if (ui >= 0) q.upscale = process.argv[ui + 1] && !process.argv[ui + 1].startsWith('--') ? process.argv[ui + 1] : 'general';
  const pi = process.argv.indexOf('--use-profile'); if (pi >= 0) q.useProfile = process.argv[pi + 1];
  const di = process.argv.indexOf('--demo-fire'); if (di >= 0) q.demoFire = process.argv[di + 1] && !process.argv[di + 1].startsWith('--') ? process.argv[di + 1] : '1';
  win.loadFile(path.join(app.getAppPath(), 'index.html'), { query: q });
  // --shot <png> [seconds]: capture the window and exit (used to check the UI)
  const si = process.argv.indexOf('--shot');
  // The window stays hidden and draws slowly, so with --open, after the minimum wait keep waiting (up to 60 s more)
  // until the status bar says the model opened (or failed), then give it 2 s to draw the model.
  if (si >= 0) setTimeout(async () => {
    const until = Date.now() + 60000;
    while (oi >= 0 && Date.now() < until) {
      const done = await win.webContents.executeJavaScript(`/^(Opened|Open failed)/.test(document.getElementById('status')?.textContent ?? '')`).catch(() => true);
      if (done) break;
      await new Promise(r => setTimeout(r, 500));
    }
    await new Promise(r => setTimeout(r, 2000));
    const img = await win.webContents.capturePage(); fs.writeFileSync(process.argv[si + 1], img.toPNG()); app.exit(0);
  }, (+process.argv[si + 2] || 5) * 1000);
});
app.on('window-all-closed', () => app.quit());
