import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { net } from 'electron';
import type { EngineInfo, EnginesStatus } from '@shared/types';
import { binDir, bundledYtdlp, denoPath, ffmpegPath, updatedYtdlp, ytdlpPath, ytdlpUpdateDir } from '../bin';
import { runHelper } from '../proc';
import { log } from '../log';
import { isBotCheck, type YtInfo } from '../capture/classify';

/** Arguments every yt-dlp call gets (tech doc: ignore user config, bundled Deno and ffmpeg). */
export function baseArgs(): string[] {
  return ['--ignore-config', '--no-color', '--js-runtimes', `deno:${denoPath()}`, '--ffmpeg-location', binDir];
}

const MAX_ENTRIES = 25;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function dumpJson(
  url: string,
  cookieFile: string | undefined,
  flat: boolean,
  timeoutMs: number,
  extra: string[] = [],
  /** Receives yt-dlp's ERROR line when the read fails. */
  failed?: (message: string) => void
): Promise<YtInfo | undefined> {
  const args = [...baseArgs(), '-J', '--no-progress', ...(flat ? ['--flat-playlist'] : []), ...(cookieFile ? ['--cookies', cookieFile] : []), ...extra, '--', url];
  const { promise } = runHelper(ytdlpPath(), args, { timeoutMs, lowPriority: true });
  const r = await promise;
  if (r.code !== 0 || !r.stdout.trim()) {
    const msg = r.stderr.split(/\r?\n/).find((l) => l.startsWith('ERROR:'));
    if (msg) log.info(`yt-dlp scan: ${msg.slice(0, 300)}`);
    failed?.(msg ?? '');
    return undefined;
  }
  try {
    return JSON.parse(r.stdout) as YtInfo;
  } catch {
    return undefined;
  }
}

/**
 * Reads a captured playlist the app's own request couldn't open, with the browser's headers as the
 * download will send them (cookies go through the cookies file): its qualities, bitrates and length.
 */
export async function readStream(url: string, cookieFile: string | undefined, headers: string[]): Promise<YtInfo | undefined> {
  const extra = headers.filter((h) => !/^cookie\s*:/i.test(h)).flatMap((h) => ['--add-header', h.replace(/\s*:\s*/, ':')]);
  return dumpJson(url, cookieFile, false, 45_000, ['--no-playlist', ...extra]);
}

/**
 * Scans a page: `-J --flat-playlist`, then `-J` per entry for its formats. Unsupported pages,
 * private or geo-blocked videos simply return nothing (the popup never shows them).
 */
export async function scanPage(url: string, cookieFile?: string): Promise<YtInfo[]> {
  const top = await dumpJson(url, cookieFile, true, 90_000);
  if (!top) return [];
  if (top._type !== 'playlist' || !top.entries) return top.formats?.length || top.url ? [top] : [];
  const out: YtInfo[] = [];
  for (const e of top.entries.slice(0, MAX_ENTRIES)) {
    if (!e) continue;
    if (e.formats?.length) {
      out.push(e);
      continue;
    }
    const link = e.webpage_url || e.url;
    if (!link || !/^https?:\/\//i.test(link)) continue;
    const full = await dumpJson(link, cookieFile, false, 90_000);
    if (full?.formats?.length || full?.url) out.push({ ...full, original_url: url });
  }
  return out;
}

/** Videos read from one playlist link (Videos › Fetch videos on a direct link). */
export const LINK_MAX_ENTRIES = 200;
/**
 * Videos of a playlist read at once, and the pause each reader takes between videos: reading
 * many videos quickly makes YouTube ask "confirm you're not a bot" for hours.
 */
const LINK_CONCURRENCY = 3;
const LINK_PAUSE_MS = 2_000;

export interface LinkHooks {
  /** The link was listed: its title, and how many videos will be read (1 for a single video). */
  listed(title: string | undefined, total: number): void;
  /** One video read, at its place in the playlist (`info` undefined: private, removed or unreadable). */
  entry(index: number, info: YtInfo | undefined): void;
  /** YouTube answered with its bot check: reading stops (more requests only prolong the block). */
  blocked(): void;
  /** Whether to keep going (false once the popup is closed). */
  alive(): boolean;
}

/**
 * Reads a link yt-dlp supports directly: one video, or a playlist's videos one by one with their
 * formats (LINK_CONCURRENCY at a time, at most LINK_MAX_ENTRIES). `playlist` picks between the two for a video
 * opened inside a playlist; undefined lets yt-dlp decide from the link.
 */
export async function readLink(url: string, playlist: boolean | undefined, hooks: LinkHooks): Promise<void> {
  const mode = playlist === undefined ? [] : [playlist ? '--yes-playlist' : '--no-playlist'];
  let bot = false;
  const failed = (msg: string) => {
    if (bot || !isBotCheck(msg)) return;
    bot = true;
    hooks.blocked();
  };
  const top = await dumpJson(url, undefined, true, 120_000, [...mode, '--playlist-end', String(LINK_MAX_ENTRIES)], failed);
  if (!top) {
    hooks.listed(undefined, 0);
    return;
  }
  if (top._type !== 'playlist' || !top.entries) {
    hooks.listed(top.title, 1);
    hooks.entry(0, top.formats?.length || top.url ? top : undefined);
    return;
  }
  const entries = top.entries.slice(0, LINK_MAX_ENTRIES);
  hooks.listed(top.title, entries.length);
  let next = 0;
  const worker = async (n: number) => {
    // Readers start a moment apart, and pause between videos.
    await sleep(n * 700);
    while (next < entries.length && hooks.alive() && !bot) {
      const i = next++;
      const e = entries[i];
      const link = e && (e.webpage_url || e.url);
      let info: YtInfo | undefined;
      if (e?.formats?.length) info = e;
      else if (link && /^https?:\/\//i.test(link)) {
        const full = await dumpJson(link, undefined, false, 90_000, ['--no-playlist'], failed);
        if (full?.formats?.length || full?.url) info = full;
      }
      if (bot) break; // not "unreadable": YouTube refused, the video may be fine
      if (hooks.alive()) hooks.entry(i, info);
      if (next < entries.length) await sleep(LINK_PAUSE_MS);
    }
  };
  await Promise.all(Array.from({ length: LINK_CONCURRENCY }, (_, n) => worker(n)));
}

// ---------------------------------------------------------------- versions and updates

const DAY = 86_400_000;

async function versionOf(bin: string, args: string[], pick: (out: string) => string | undefined): Promise<string | undefined> {
  if (!fs.existsSync(bin)) return undefined;
  try {
    const r = await runHelper(bin, args, { timeoutMs: 20_000 }).promise;
    return r.code === 0 ? pick(r.stdout) : undefined;
  } catch {
    return undefined;
  }
}

const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

/** The asset name of yt-dlp's standalone build for this platform. */
function releaseAsset(): string | undefined {
  if (process.platform === 'win32') return process.arch === 'arm64' ? 'yt-dlp_arm64.exe' : 'yt-dlp.exe';
  if (process.platform === 'darwin') return 'yt-dlp_macos';
  if (process.platform === 'linux') return process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
  return undefined;
}

/**
 * Tracks the yt-dlp / ffmpeg / Deno versions for Settings › Engines, and keeps yt-dlp current:
 * at most once a day it downloads the latest release into userData/bin, checks its SHA-256
 * against the release's SHA2-256SUMS, and uses it in preference to the bundled copy.
 */
export class Engines {
  private cache?: EnginesStatus;
  private checking = false;
  private note = 'Checks for a new release once a day and verifies its SHA-256 before using it.';

  constructor(
    private getLastCheck: () => number,
    private setLastCheck: (t: number) => void,
    private onChange: (s: EnginesStatus) => void
  ) {}

  async status(refresh = false): Promise<EnginesStatus> {
    if (this.cache && !refresh) return { ...this.cache, ytdlp: { ...this.cache.ytdlp, checking: this.checking, note: this.note } };
    const yt = ytdlpPath();
    const [ytv, ffv, dv] = await Promise.all([
      versionOf(yt, ['--version'], (o) => o.trim().split(/\s+/)[0]),
      versionOf(ffmpegPath(), ['-version'], (o) => o.match(/ffmpeg version (\S+)/)?.[1]?.replace(/-essentials.*$/, '')),
      versionOf(denoPath(), ['--version'], (o) => o.match(/deno (\S+)/)?.[1])
    ]);
    const info = (name: string, p: string, v: string | undefined, updated = false): EngineInfo => ({
      name,
      version: v ?? '—',
      source: updated ? 'Updated copy' : 'Bundled',
      ready: !!v,
      path: p
    });
    this.cache = {
      ytdlp: { ...info('yt-dlp', yt, ytv, yt === updatedYtdlp()), checking: this.checking, note: this.note },
      ffmpeg: info('ffmpeg', ffmpegPath(), ffv),
      deno: info('Deno', denoPath(), dv)
    };
    return this.cache;
  }

  /** Daily background check, run shortly after startup. */
  maybeAutoUpdate(): void {
    if (Date.now() - this.getLastCheck() < DAY) return;
    setTimeout(() => void this.checkNow().catch((e) => log.warn('yt-dlp update check failed', e)), 60_000);
  }

  async checkNow(): Promise<EnginesStatus> {
    if (this.checking) return this.status();
    this.checking = true;
    this.onChange(await this.status());
    try {
      const msg = await this.update();
      this.note = msg;
      this.setLastCheck(Date.now());
    } catch (e) {
      this.note = `Couldn’t check for a new release: ${(e as Error).message}`;
    } finally {
      this.checking = false;
    }
    const s = await this.status(true);
    this.onChange(s);
    return s;
  }

  private async update(): Promise<string> {
    const asset = releaseAsset();
    if (!asset) return 'Updates aren’t available for this platform.';
    const res = await net.fetch('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'DesktopDownloader' }
    });
    if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`);
    const rel = (await res.json()) as { tag_name: string; assets: { name: string; browser_download_url: string }[] };
    const current = (await this.status(true)).ytdlp.version;
    if (current === rel.tag_name) return 'Up to date · checked just now';
    const bin = rel.assets.find((a) => a.name === asset);
    const sums = rel.assets.find((a) => a.name === 'SHA2-256SUMS');
    if (!bin || !sums) throw new Error('the release has no build for this platform');
    const sumText = await (await net.fetch(sums.browser_download_url)).text();
    const expected = sumText
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/))
      .find(([, n]) => n === asset)?.[0];
    if (!expected) throw new Error('no checksum listed for this build');
    const data = Buffer.from(await (await net.fetch(bin.browser_download_url)).arrayBuffer());
    if (sha256(data) !== expected.toLowerCase()) throw new Error('the download didn’t match its published SHA-256');
    fs.mkdirSync(ytdlpUpdateDir(), { recursive: true });
    const dest = updatedYtdlp();
    const tmp = `${dest}.download`;
    fs.writeFileSync(tmp, data, { mode: 0o755 });
    try {
      fs.renameSync(tmp, dest);
    } catch {
      // Windows can't replace an exe that's running: try again on the next check.
      fs.rmSync(tmp, { force: true });
      return `${rel.tag_name} is available · it installs once no video downloads are running`;
    }
    log.info(`yt-dlp updated to ${rel.tag_name} (${path.basename(dest)})`);
    return `Updated to ${rel.tag_name} just now · SHA-256 verified`;
  }
}

export { bundledYtdlp };
