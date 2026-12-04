import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { log } from '../log';

/** The native-messaging host name the extension calls (extension/lib.js HOST). */
export const HOST_NAME = 'com.desktopdownloader.bridge';
/** The extension's fixed ID (from the key in extension/manifest.json). */
export const EXTENSION_ID = 'fbeencbphlbdghiepmccmebldpefhaii';

/**
 * Registry keys each supported browser reads native-messaging hosts from (current user).
 * Brave and Vivaldi also read Chrome's key; their own keys cover installs that don't.
 */
export const REGISTRY_KEYS = [
  'Software\\Google\\Chrome\\NativeMessagingHosts',
  'Software\\Microsoft\\Edge\\NativeMessagingHosts',
  'Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts',
  'Software\\Chromium\\NativeMessagingHosts',
  'Software\\Vivaldi\\NativeMessagingHosts'
].map((k) => `HKEY_CURRENT_USER\\${k}\\${HOST_NAME}`);

export interface SetupPaths {
  userData: string;
  /** Bundled extension folder (resources/extension, or dist/extension in development). */
  bundledExtension: string;
  /** Bundled helper exe. */
  bundledBridge: string;
  /** What the helper starts when the app is closed. */
  launch: { exe: string; args: string[]; env?: Record<string, string> };
  version: string;
}

export const bridgeDir = (userData: string) => path.join(userData, 'bridge');
/** The folder users load in their browser: stable, unlike a portable exe's temp folder. */
export const extensionDir = (userData: string) => path.join(userData, 'extension');
export const pipeName = (userData: string) =>
  `\\\\.\\pipe\\desktop-downloader-${crypto.createHash('sha256').update(path.resolve(userData).toLowerCase()).digest('hex').slice(0, 12)}`;

/** Copies a folder's files when any differ (by size and content), and drops files no longer shipped. */
export function syncFolder(from: string, to: string): boolean {
  let changed = false;
  const want = new Set<string>();
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else want.add(path.relative(from, p));
    }
  };
  walk(from);
  for (const rel of want) {
    const src = path.join(from, rel);
    const dst = path.join(to, rel);
    const a = fs.readFileSync(src);
    let same = false;
    try {
      same = fs.readFileSync(dst).equals(a);
    } catch {
      /* missing */
    }
    if (!same) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, a);
      changed = true;
    }
  }
  const prune = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) prune(p);
      else if (!want.has(path.relative(to, p))) {
        fs.rmSync(p, { force: true });
        changed = true;
      }
    }
  };
  prune(to);
  return changed;
}

/** A .reg file (UTF-16LE with BOM, as reg import expects) pointing every browser at the manifest. */
export function regFile(manifestPath: string): Buffer {
  const esc = manifestPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const body = ['Windows Registry Editor Version 5.00', '', ...REGISTRY_KEYS.flatMap((k) => [`[${k}]`, `@="${esc}"`, '']), ''].join('\r\n');
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]);
}

/** The host manifest the browsers read (same for every browser). */
export function hostManifest(bridgeExe: string) {
  return {
    name: HOST_NAME,
    description: 'Desktop Downloader browser extension helper',
    path: bridgeExe,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`]
  };
}

function writeIfChanged(file: string, data: string | Buffer, mode = 0o600): boolean {
  try {
    const cur = fs.readFileSync(file);
    if (cur.equals(Buffer.isBuffer(data) ? data : Buffer.from(data))) return false;
  } catch {
    /* new file */
  }
  fs.writeFileSync(file, data, { mode });
  return true;
}

function regImport(file: string): Promise<void> {
  return new Promise((resolve, reject) =>
    execFile('reg', ['import', file], { windowsHide: true, timeout: 15_000 }, (err) => (err ? reject(err) : resolve()))
  );
}

/**
 * Runs on every launch (idempotent): copies the extension and the helper to the app's data folder,
 * writes the helper's app.json, the shared secret and the host manifest, and registers the host
 * with every supported browser. Windows only.
 */
export async function setupExtension(p: SetupPaths): Promise<{ secret: string; pipe: string }> {
  const dir = bridgeDir(p.userData);
  fs.mkdirSync(dir, { recursive: true });
  const pipe = pipeName(p.userData);

  // Per-install secret: only the helper (same user, the app's data folder) can read it.
  const secretFile = path.join(dir, 'secret');
  let secret = '';
  try {
    secret = fs.readFileSync(secretFile, 'utf8').trim();
  } catch {
    /* first run */
  }
  if (!/^[0-9a-f]{64}$/.test(secret)) {
    secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  }

  writeIfChanged(
    path.join(dir, 'app.json'),
    JSON.stringify({ exe: p.launch.exe, args: p.launch.args, env: p.launch.env, version: p.version, pipe }, null, 2)
  );

  if (process.platform !== 'win32') return { secret, pipe };

  try {
    if (fs.existsSync(p.bundledExtension)) {
      if (syncFolder(p.bundledExtension, extensionDir(p.userData))) log.info('extension: copied the bundled extension');
    } else log.warn(`extension: bundled extension missing at ${p.bundledExtension}`);
  } catch (e) {
    log.warn('extension: copying the extension failed', e);
  }

  const bridgeExe = path.join(dir, 'downloader-bridge.exe');
  try {
    if (fs.existsSync(p.bundledBridge)) {
      const want = fs.readFileSync(p.bundledBridge);
      let have: Buffer | undefined;
      try {
        have = fs.readFileSync(bridgeExe);
      } catch {
        /* first run */
      }
      // A helper still running (a browser mid-message) can't be replaced; it's tried again next launch.
      if (!have || !have.equals(want)) fs.writeFileSync(bridgeExe, want);
    } else log.warn(`extension: bundled helper missing at ${p.bundledBridge}`);
  } catch (e) {
    log.warn('extension: copying the helper failed', e);
  }

  const manifestPath = path.join(dir, `${HOST_NAME}.json`);
  writeIfChanged(manifestPath, JSON.stringify(hostManifest(bridgeExe), null, 2));
  const reg = path.join(dir, 'register.reg');
  const data = regFile(manifestPath);
  // One `reg import` writes all five keys; skipped when nothing changed since the last launch.
  const marker = path.join(dir, 'registered');
  const stamp = crypto.createHash('sha256').update(data).digest('hex');
  let done = '';
  try {
    done = fs.readFileSync(marker, 'utf8');
  } catch {
    /* never registered */
  }
  if (done !== stamp || !(await registered(REGISTRY_KEYS[0], manifestPath))) {
    fs.writeFileSync(reg, data);
    try {
      await regImport(reg);
      fs.writeFileSync(marker, stamp);
      log.info('extension: registered the helper with Chrome, Edge, Brave, Chromium and Vivaldi');
    } catch (e) {
      log.warn('extension: registering the helper failed', e);
    } finally {
      fs.rmSync(reg, { force: true });
    }
  }
  return { secret, pipe };
}

/** True when a host key exists and points at this manifest. */
function registered(key: string, manifestPath: string): Promise<boolean> {
  return new Promise((resolve) =>
    execFile('reg', ['query', key, '/ve'], { windowsHide: true, timeout: 5000 }, (err, out) => {
      if (err) return resolve(false);
      resolve(out.toLowerCase().includes(manifestPath.toLowerCase()));
    })
  );
}

/** Removes the host from every browser (used by tests; the uninstaller has its own copy). */
export function unregister(): Promise<void> {
  return Promise.all(
    REGISTRY_KEYS.map(
      (k) => new Promise<void>((resolve) => execFile('reg', ['delete', k, '/f'], { windowsHide: true, timeout: 5000 }, () => resolve()))
    )
  ).then(() => undefined);
}
