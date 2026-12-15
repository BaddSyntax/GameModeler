import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'fs';

// Every build gets the next build number: package.json version 0.1.<build> (also names the EXE),
// shown in the window title and the status bar.
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const [maj, min, patch] = pkg.version.split('.').map(Number);
const buildNo = (pkg.buildNumber ?? patch) + 1;
pkg.buildNumber = buildNo; pkg.version = `${maj}.${min}.${buildNo}`;
writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
const builtAt = new Date().toISOString().slice(0, 16).replace('T', ' ');
const define = { __GM_BUILD__: String(buildNo), __GM_VERSION__: JSON.stringify(pkg.version), __GM_BUILT_AT__: JSON.stringify(builtAt) };

const common = { bundle: true, sourcemap: true, logLevel: 'warning', define };
await Promise.all([
  build({ ...common, entryPoints: ['src/main/main.ts'], outfile: 'dist/main.js', platform: 'node', external: ['electron'], format: 'cjs' }),
  build({ ...common, entryPoints: ['src/main/preload.ts'], outfile: 'dist/preload.js', platform: 'node', external: ['electron'], format: 'cjs' }),
  build({ ...common, entryPoints: ['src/renderer/app.ts'], outfile: 'dist/renderer.js', platform: 'browser', format: 'esm' }),
  // Reference runtime loader, shipped as a standalone ES module (three is external).
  build({ ...common, entryPoints: ['src/runtime/gm-loader.ts'], outfile: 'dist/runtime/gm-loader.js', platform: 'browser', format: 'esm', external: ['three', 'three/*'] }),
  build({ ...common, entryPoints: ['src/runtime/index.ts'], outfile: 'dist/runtime/gamemodeler-runtime.js', platform: 'browser', format: 'esm', external: ['three', 'three/*'] }),
]);
console.log(`build ok: GameModeler ${pkg.version} (build ${buildNo})`);
