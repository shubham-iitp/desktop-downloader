import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { CaptureUpdate, UpdateStatus } from '@shared/types';
import { compareVersions, extensionUpdateSummary } from '@shared/updates';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => os.tmpdir() } }));
// yt-dlp: one video for pages under /video, nothing elsewhere.
vi.mock('../src/main/ytdlp/ytdlp', () => ({
  scanPage: vi.fn(async (url: string) =>
    url.includes('/video') ? [{ title: 'Clip', webpage_url: url, duration: 60, formats: [{ format_id: '18', height: 360, vcodec: 'avc1', acodec: 'mp4a', ext: 'mp4', filesize: 1e6 }] }] : []
  )
}));

// @ts-expect-error plain browser JS, no types
const lib = await import('../extension/lib.js');
const { handleLine } = await import('../src/main/extension/server');
const { hostManifest, pipeName, regFile, syncFolder, REGISTRY_KEYS, EXTENSION_ID } = await import('../src/main/extension/setup');
const { ExtensionState } = await import('../src/main/extension/state');
const { CaptureManager } = await import('../src/main/capture/session');

/** extension/rules.js is a classic content script: it sets globalThis.DownloaderRules. */
function loadRules() {
  const ctx: { DownloaderRules?: Record<string, (...a: never[]) => unknown>; URL: typeof URL } = { URL };
  (ctx as Record<string, unknown>).globalThis = ctx;
  vm.runInNewContext(fs.readFileSync(path.join(import.meta.dirname, '../extension/rules.js'), 'utf8'), ctx);
  return ctx.DownloaderRules as unknown as {
    skipReason(f: { width: number; height: number; muted: boolean; autoplayedBeforeInteraction: boolean; encrypted: boolean }): string;
    siteOf(u: string): string;
    isHidden(site: string, hidden: string[]): boolean;
    pageKey(u: string): string;
  };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-ext-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('extension rules (content script)', () => {
  const R = loadRules();
  const base = { width: 640, height: 360, muted: false, autoplayedBeforeInteraction: false, encrypted: false };
  it('shows the button on a played video, and skips DRM, tiny and muted background videos', () => {
    expect(R.skipReason(base)).toBe('');
    expect(R.skipReason({ ...base, encrypted: true })).toBe('drm');
    expect(R.skipReason({ ...base, width: 150 })).toBe('small');
    expect(R.skipReason({ ...base, muted: true, autoplayedBeforeInteraction: true })).toBe('background');
    // Muted after the user clicked play: still a real video.
    expect(R.skipReason({ ...base, muted: true })).toBe('');
  });
  it('matches hidden sites with their subdomains', () => {
    expect(R.siteOf('https://www.example.com/a?b#c')).toBe('example.com');
    expect(R.isHidden('m.example.com', ['example.com'])).toBe(true);
    expect(R.isHidden('notexample.com', ['example.com'])).toBe(false);
    expect(R.pageKey('https://a.com/x?y=1#t=5')).toBe('https://a.com/x?y=1');
  });
});

describe('extension lib (service worker)', () => {
  it('records manifests and big files, not segments', () => {
    expect(lib.classifyRequest({ url: 'https://c.com/v/master.m3u8', mime: '', size: null, status: 200, type: 'xmlhttprequest' })).toBe('hls');
    expect(lib.classifyRequest({ url: 'https://c.com/v/manifest.mpd', mime: '', size: null, status: 200, type: 'xmlhttprequest' })).toBe('dash');
    expect(lib.classifyRequest({ url: 'https://c.com/v/seg-12.ts', mime: 'video/mp2t', size: 2e6, status: 200, type: 'xmlhttprequest' })).toBe('');
    expect(lib.classifyRequest({ url: 'https://c.com/v/movie.mp4', mime: 'video/mp4', size: 5e7, status: 200, type: 'media' })).toBe('file');
    expect(lib.classifyRequest({ url: 'https://c.com/v/tiny.mp4', mime: 'video/mp4', size: 1000, status: 200, type: 'media' })).toBe('');
  });
  it('keeps at most 50 requests per tab, newest last, without repeats', () => {
    let list: { url: string }[] = [];
    for (let i = 0; i < 60; i++) list = lib.remember(list, { url: `https://c.com/${i}.m3u8` });
    list = lib.remember(list, { url: 'https://c.com/55.m3u8' });
    expect(list.length).toBe(50);
    expect(list.at(-1)!.url).toBe('https://c.com/55.m3u8');
    expect(list.filter((x) => x.url === 'https://c.com/55.m3u8').length).toBe(1);
  });
  it('compares versions the way the app does', () => {
    for (const [a, b] of [
      ['0.5.0', '0.5.1'],
      ['0.10.0', '0.9.9'],
      ['1.0', '1.0.0']
    ])
      expect(lib.compareVersions(a, b)).toBe(compareVersions(a, b));
  });
  it('says whether the app is connected, and whether the extension is behind it', () => {
    expect(lib.connection(null, '0.5.0')).toBe('unknown');
    expect(lib.connection({ ok: false, error: 'NOT_CONNECTED' }, '0.5.0')).toBe('notConnected');
    expect(lib.connection({ ok: true, appVersion: '0.5.0' }, '0.5.0')).toBe('connected');
    expect(lib.connection({ ok: true, appVersion: '0.5.1' }, '0.5.0')).toBe('update');
    expect(lib.nativeErrorCode('Specified native messaging host not found.')).toBe('NOT_CONNECTED');
    expect(lib.nativeErrorCode('Native host has exited.')).toBe('NO_ANSWER');
  });
  it('builds a capture message the app accepts', async () => {
    const msg = lib.capturePayload({
      id: 'm1',
      tab: { url: 'https://site.com/video/1', title: 'A video' },
      frameUrl: 'https://player.com/embed/1',
      video: { src: 'blob:https://site.com/x', width: 1280, height: 720, duration: 60, key: 'k' },
      streams: [{ url: 'https://cdn.com/a.m3u8', kind: 'hls', headers: { referer: 'https://site.com/' } }],
      cookies: [{ name: 'a', value: 'b', domain: '.site.com', path: '/', expires: 0, secure: true, httpOnly: true, session: true }]
    });
    expect(msg.video.src).toBeNull(); // blob: URLs mean nothing outside the page
    const calls: unknown[] = [];
    const h = { hello() {}, settingsChanged() {}, capture: (m: unknown) => calls.push(m), updates: async () => ({}) };
    const r = await handleLine(JSON.stringify({ secret: 's'.repeat(64), msg: { ...msg, browser: 'brave' } }), 's'.repeat(64), h);
    expect(r).toMatchObject({ ok: true, status: 'accepted' });
    await new Promise((res) => setImmediate(res));
    expect(calls).toHaveLength(1);
  });
});

describe('the app end of the pipe', () => {
  const secret = 'a'.repeat(64);
  const h = { hello: vi.fn(), settingsChanged: vi.fn(), capture: vi.fn(), updates: vi.fn(async () => ({ line: 'ok' })) };
  it('refuses a wrong secret', async () => {
    expect(await handleLine(JSON.stringify({ secret: 'b'.repeat(64), msg: { v: 1, id: '1', type: 'hello' } }), secret, h)).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    expect(await handleLine('nope', secret, h)).toMatchObject({ ok: false, error: { code: 'BAD_MESSAGE' } });
  });
  it('rejects captures of non-web pages', async () => {
    const r = await handleLine(JSON.stringify({ secret, msg: { v: 1, id: '1', type: 'capture', page: { url: 'file:///C:/x.html', title: '' } } }), secret, h);
    expect(r).toMatchObject({ ok: false, error: { code: 'BAD_MESSAGE' } });
  });
  it('answers hello and update requests', async () => {
    expect(await handleLine(JSON.stringify({ secret, msg: { v: 1, id: '1', type: 'hello', browser: 'edge', extVersion: '0.5.0' } }), secret, h)).toMatchObject({ ok: true });
    expect(h.hello).toHaveBeenCalledWith('edge', '0.5.0');
    expect(await handleLine(JSON.stringify({ secret, msg: { v: 1, id: '2', type: 'updates', action: 'check' } }), secret, h)).toMatchObject({ ok: true, update: { line: 'ok' } });
  });
});

describe('setup', () => {
  it('registers one manifest for every browser, allowing only this extension', () => {
    const m = hostManifest('C:\\Users\\me\\AppData\\Roaming\\Desktop Downloader\\bridge\\downloader-bridge.exe');
    expect(m.allowed_origins).toEqual([`chrome-extension://${EXTENSION_ID}/`]);
    const reg = regFile('C:\\x "y"\\host.json');
    expect(reg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
    const text = reg.subarray(2).toString('utf16le');
    for (const k of REGISTRY_KEYS) expect(text).toContain(`[${k}]`);
    expect(text).toContain('@="C:\\\\x \\"y\\"\\\\host.json"');
  });
  it('gives each data folder its own pipe', () => {
    expect(pipeName('C:\\A')).toBe(pipeName('c:\\a'));
    expect(pipeName('C:\\A')).not.toBe(pipeName('C:\\B'));
    expect(pipeName('C:\\A')).toMatch(/^\\\\\.\\pipe\\desktop-downloader-[0-9a-f]{12}$/);
  });
  it('copies the extension only when it changed, and drops removed files', () => {
    const from = path.join(tmp, 'from');
    const to = path.join(tmp, 'to');
    fs.mkdirSync(path.join(from, 'icons'), { recursive: true });
    fs.writeFileSync(path.join(from, 'a.js'), '1');
    fs.writeFileSync(path.join(from, 'icons', 'i.png'), 'p');
    expect(syncFolder(from, to)).toBe(true);
    expect(syncFolder(from, to)).toBe(false);
    fs.writeFileSync(path.join(to, 'old.js'), 'x');
    expect(syncFolder(from, to)).toBe(true);
    expect(fs.existsSync(path.join(to, 'old.js'))).toBe(false);
    expect(fs.readFileSync(path.join(to, 'icons', 'i.png'), 'utf8')).toBe('p');
  });
});

describe('the shared switch and connected browsers', () => {
  it('keeps the latest change and lists browsers that said hello', async () => {
    const dir = path.join(tmp, 'state');
    fs.mkdirSync(path.join(dir, 'bridge'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'extension.json'), JSON.stringify({ enabled: true, changedAt: 5, hiddenNote: 'kept' }));
    const st = new ExtensionState(dir, '0.5.0', async () => [
      { id: 'chrome', path: 'chrome.exe' },
      { id: 'edge', path: 'msedge.exe' }
    ]);
    st.setEnabled(false);
    const f = JSON.parse(fs.readFileSync(path.join(dir, 'extension.json'), 'utf8'));
    expect(f).toMatchObject({ enabled: false, hiddenNote: 'kept' });
    expect(f.changedAt).toBeGreaterThan(5);
    fs.writeFileSync(path.join(dir, 'bridge', 'browsers.json'), JSON.stringify({ edge: { version: '0.4.9', at: 1 } }));
    st.hello('brave', '0.5.0');
    const s = await st.status();
    expect(s.enabled).toBe(false);
    expect(s.browsers.map((b) => [b.id, b.state])).toEqual([
      ['chrome', 'none'],
      ['brave', 'connected'],
      ['edge', 'old']
    ]);
  });
});

describe('extension update line', () => {
  const base: UpdateStatus = { state: 'idle', currentVersion: '0.5.0', canInstall: true, websiteUrl: 'https://w', releaseUrl: 'https://r' } as UpdateStatus;
  it('turns the app’s update status into one line and an action', () => {
    expect(extensionUpdateSummary({ ...base, state: 'upToDate' }).line).toContain('0.5.0 is up to date');
    expect(extensionUpdateSummary({ ...base, state: 'available', newVersion: '0.5.1' })).toMatchObject({ action: 'download', line: 'Downloader 0.5.1 is available.' });
    expect(extensionUpdateSummary({ ...base, state: 'available', newVersion: '0.5.1', canInstall: false })).toMatchObject({ action: 'website', url: 'https://w' });
    expect(extensionUpdateSummary({ ...base, state: 'downloading', progress: { percent: 40 } } as UpdateStatus)).toMatchObject({ busy: true, percent: 40 });
    expect(extensionUpdateSummary({ ...base, state: 'ready', newVersion: '0.5.1' })).toMatchObject({ action: 'restart' });
  });
});

describe('Videos found from the extension', () => {
  const capture = { v: 1 as const, id: 'x', type: 'capture' as const, video: {}, streams: [], cookies: [] };
  const next = (m: InstanceType<typeof CaptureManager>) => new Promise<CaptureUpdate>((res) => m.once('update', res));
  const settle = async (m: InstanceType<typeof CaptureManager>) => {
    for (;;) {
      const u = await next(m);
      if (u.phase === 'done') return u;
    }
  };
  it('lists each page as a group, and highlights a page clicked again', async () => {
    const m = new CaptureManager(path.join(tmp, 'cap'), {} as never);
    m.fromExtension({ ...capture, browser: 'brave', page: { url: 'https://site.com/video/1', title: 'First  video' }, video: { key: 'a' } });
    let u = await settle(m);
    expect(u.fromExtension).toBe(true);
    expect(u.groups).toEqual([expect.objectContaining({ title: 'First video', site: 'site.com', via: 'Download button in Brave', scanning: false, empty: false })]);
    expect(u.items).toHaveLength(1);
    expect(u.items[0].group).toBe(u.groups![0].key);

    m.fromExtension({ ...capture, browser: 'brave', page: { url: 'https://site.com/video/1#t=3', title: 'First video' }, video: { key: 'a' } });
    u = await next(m);
    expect(u.groups).toHaveLength(1);
    expect(u.groups![0].highlight).toBe(true);

    m.fromExtension({ ...capture, browser: 'chrome', page: { url: 'https://other.com/home', title: 'Other' }, video: { key: 'b' } });
    u = await settle(m);
    expect(u.groups!.map((g) => [g.site, g.empty])).toEqual([
      ['site.com', false],
      ['other.com', true]
    ]);
    expect(u.progress).toEqual({ done: 2, total: 2 });
  });
});

describe('a video in an embedded player', () => {
  it('is named after the page in the address bar, not the player’s site', async () => {
    const m = new CaptureManager(path.join(tmp, 'cap2'), {} as never);
    const done = new Promise<CaptureUpdate>((res) => m.on('update', (u: CaptureUpdate) => u.phase === 'done' && res(u)));
    m.fromExtension({
      v: 1,
      id: 'e',
      type: 'capture',
      browser: 'brave',
      page: { url: 'https://drama.example/episode-24', title: 'Episode 24 English Sub' },
      frameUrl: 'https://fpgvjbo5k8c8rd.org/video/oscxlys8ajhz',
      video: { key: 'k' },
      streams: [],
      cookies: []
    });
    const u = await done;
    expect(u.groups![0]).toMatchObject({ site: 'drama.example', title: 'Episode 24 English Sub' });
    expect(u.items).toHaveLength(1);
    expect(u.items[0]).toMatchObject({ title: 'Episode 24 English Sub', source: 'drama.example/episode-24' });
  });
});
