import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CAPTURE_TYPES, type ExtensionBrowser, type ExtensionStatus } from '@shared/types';
import { compareVersions } from '@shared/updates';
import { bridgeDir, extensionDir } from './setup';

/** Browsers the extension supports, in Settings order, with their extensions page. */
export const EXT_BROWSERS: { id: string; name: string; page: string; devHint: string }[] = [
  { id: 'chrome', name: 'Google Chrome', page: 'chrome://extensions', devHint: 'The switch is in the top-right corner.' },
  { id: 'brave', name: 'Brave', page: 'brave://extensions', devHint: 'The switch is in the top-right corner.' },
  { id: 'edge', name: 'Microsoft Edge', page: 'edge://extensions', devHint: 'The switch is in the left sidebar.' },
  { id: 'vivaldi', name: 'Vivaldi', page: 'vivaldi://extensions', devHint: 'The switch is in the top-right corner.' },
  { id: 'chromium', name: 'Chromium', page: 'chrome://extensions', devHint: 'The switch is in the top-right corner.' }
];

interface Seen {
  version: string;
  at: number;
}

export interface ExtensionSettingsFile {
  enabled: boolean;
  changedAt: number;
  captureDownloads: boolean;
  captureTypes: string[];
  [k: string]: unknown;
}

/**
 * extension.json (the on/off switch shared with every browser through the helper) and
 * bridge/browsers.json (which browsers' extensions have said hello). Both are also written by the
 * helper, so they're watched. Emits 'change' when either changes.
 */
export class ExtensionState extends EventEmitter {
  private watchers: fs.FSWatcher[] = [];
  private timer?: NodeJS.Timeout;
  /** Hellos received over the pipe this session (the helper writes the same to browsers.json). */
  private live = new Map<string, Seen>();

  constructor(
    private userData: string,
    private version: string,
    /** Installed Chromium browsers (id → exe), detected on demand. */
    private installed: () => Promise<{ id: string; path: string }[]>
  ) {
    super();
  }

  get file() {
    return path.join(this.userData, 'extension.json');
  }

  read(): ExtensionSettingsFile {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<ExtensionSettingsFile>;
      return {
        ...v,
        enabled: v.enabled !== false,
        changedAt: typeof v.changedAt === 'number' ? v.changedAt : 0,
        captureDownloads: v.captureDownloads !== false,
        captureTypes: cleanTypes(v.captureTypes) ?? [...DEFAULT_CAPTURE_TYPES]
      };
    } catch {
      return { enabled: true, changedAt: 0, captureDownloads: true, captureTypes: [...DEFAULT_CAPTURE_TYPES] };
    }
  }

  /** The app's switch: written with the time, so the latest change (app or extension) wins. */
  setEnabled(on: boolean): void {
    this.write({ enabled: on });
  }

  /** V5.1: Send browser downloads to Downloader, and the file types (edited only in the app). */
  setCapture(patch: { captureDownloads?: boolean; captureTypes?: string[] }): void {
    const p: Partial<ExtensionSettingsFile> = {};
    if (typeof patch.captureDownloads === 'boolean') p.captureDownloads = patch.captureDownloads;
    if (patch.captureTypes) p.captureTypes = cleanTypes(patch.captureTypes) ?? [];
    this.write(p);
  }

  private write(p: Partial<ExtensionSettingsFile>): void {
    const next = { ...this.read(), ...p, changedAt: Date.now() };
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.changed();
  }

  hello(browser: string | undefined, version: string | undefined): void {
    if (!browser) return;
    this.live.set(browser, { version: version ?? '', at: Date.now() });
    this.changed();
  }

  private seen(): Record<string, Seen> {
    let fromHelper: Record<string, Seen> = {};
    try {
      fromHelper = JSON.parse(fs.readFileSync(path.join(bridgeDir(this.userData), 'browsers.json'), 'utf8'));
    } catch {
      /* none yet */
    }
    const out: Record<string, Seen> = { ...fromHelper };
    for (const [k, v] of this.live) if (!out[k] || out[k].at < v.at) out[k] = v;
    return out;
  }

  async status(): Promise<ExtensionStatus> {
    const supported = process.platform === 'win32';
    const seen = this.seen();
    const installed = supported ? await this.installed().catch(() => []) : [];
    const browsers: ExtensionBrowser[] = EXT_BROWSERS.filter((b) => installed.some((i) => i.id === b.id) || seen[b.id]).map((b) => {
      const s = seen[b.id];
      const state: ExtensionBrowser['state'] = !s ? 'none' : s.version && compareVersions(s.version, this.version) < 0 ? 'old' : 'connected';
      return { id: b.id, name: b.name, page: b.page, devHint: b.devHint, state, version: s?.version || undefined, lastSeen: s?.at };
    });
    const f = this.read();
    return { supported, enabled: f.enabled, folder: extensionDir(this.userData), version: this.version, browsers, captureDownloads: f.captureDownloads, captureTypes: f.captureTypes };
  }

  /** The browser's own extensions page, opened in that browser. */
  async openPage(id: string, open: (exe: string, url: string) => void): Promise<boolean> {
    const b = EXT_BROWSERS.find((x) => x.id === id);
    const exe = (await this.installed()).find((i) => i.id === id)?.path;
    if (!b || !exe) return false;
    open(exe, b.page);
    return true;
  }

  watch(): void {
    const onChange = () => this.changed();
    for (const [dir, name] of [
      [this.userData, 'extension.json'],
      [bridgeDir(this.userData), 'browsers.json']
    ]) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        this.watchers.push(fs.watch(dir, (_e, f) => f === name && onChange()));
      } catch {
        /* watching is a convenience: Settings also re-reads when opened */
      }
    }
  }

  close(): void {
    for (const w of this.watchers) w.close();
    this.watchers = [];
  }

  /** Something outside changed extension.json (the helper): tell Settings. */
  notify(): void {
    this.changed();
  }

  private changed(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.emit('change'), 150);
  }
}

/** Lower-case extensions without the dot, letters and digits only, no repeats; undefined if not a list. */
export function cleanTypes(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const x of v) {
    const t = String(x).trim().toLowerCase().replace(/^\.+/, '');
    if (/^[a-z0-9]{1,10}$/.test(t) && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 200);
}
