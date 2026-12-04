// Builds the native-messaging helper (bridge/, Go) into resources/bin/<platform>-<arch>/, next to
// the other bundled engines, so electron-builder packages it with them.
//   node scripts/build-bridge.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
if (process.platform !== 'win32') {
  console.log('build-bridge: the browser extension helper is Windows-only for now; skipped.');
  process.exit(0);
}
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const arch = process.env.npm_config_arch || process.arch;
const goArch = { x64: 'amd64', arm64: 'arm64', ia32: '386' }[arch];
if (!goArch) throw new Error(`build-bridge: unsupported arch ${arch}`);

/** go on PATH, or the user-folder install (%LOCALAPPDATA%\Programs\go). */
function findGo() {
  const local = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'go', 'bin', 'go.exe');
  for (const candidate of ['go', local]) {
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore' });
      return candidate;
    } catch {
      /* try the next one */
    }
  }
  throw new Error('build-bridge: Go is not installed (https://go.dev/dl/).');
}

const out = path.join(root, 'resources', 'bin', `win32-${arch}`, 'downloader-bridge.exe');
fs.mkdirSync(path.dirname(out), { recursive: true });
execFileSync(findGo(), ['build', '-trimpath', '-buildvcs=false', '-ldflags', `-s -w -X main.version=${pkg.version}`, '-o', out, '.'], {
  cwd: path.join(root, 'bridge'),
  stdio: 'inherit',
  env: { ...process.env, GOOS: 'windows', GOARCH: goArch, CGO_ENABLED: '0' }
});
console.log(`build-bridge: ${path.relative(root, out)} (${Math.round(fs.statSync(out).size / 1024)} KB)`);
