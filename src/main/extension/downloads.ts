import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import type { BrowserDownloadItem, BrowserDownloadType, ProbeResult } from '@shared/types';
import { sanitizeFilename } from '../probeParse';
import { log } from '../log';
import type { BrowserDownloadMessage } from './server';

const BROWSER_NAMES: Record<string, string> = { chrome: 'Google Chrome', edge: 'Microsoft Edge', brave: 'Brave', vivaldi: 'Vivaldi', chromium: 'Chromium' };

const TYPES: [BrowserDownloadType, RegExp][] = [
  ['video', /^(mp4|mkv|webm|mov|avi|m4v|wmv|flv|ts)$/],
  ['audio', /^(mp3|m4a|flac|wav|ogg|opus|aac|wma)$/],
  ['archive', /^(zip|rar|7z|iso|tar|gz|tgz|bz2|xz|img)$/],
  ['installer', /^(exe|msi|dmg|pkg|deb|rpm|apk|appimage|msix)$/]
];

export function typeOf(name: string): BrowserDownloadType {
  const ext = /\.([a-z0-9]{1,10})$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  return TYPES.find(([, re]) => re.test(ext))?.[0] ?? 'other';
}

const urlName = (u: string) => {
  try {
    return decodeURIComponent(new URL(u).pathname.split('/').pop() || '');
  } catch {
    return '';
  }
};

const siteOf = (u?: string) => {
  try {
    return u ? new URL(u).hostname.replace(/^www\./, '') : '';
  } catch {
    return '';
  }
};

/** True when a cookie would be sent to this URL (domain, path, secure). */
export function cookieMatches(c: { domain: string; path: string; secure: boolean }, url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  const d = c.domain.toLowerCase().replace(/^\./, '');
  if (host !== d && !host.endsWith(`.${d}`)) return false;
  if (c.secure && u.protocol !== 'https:') return false;
  const p = c.path || '/';
  return u.pathname === p || u.pathname.startsWith(p.endsWith('/') ? p : `${p}/`);
}

/** The headers aria2 sends: the page as Referer, the browser's User-Agent and its cookies for the file. */
export function headerLines(m: BrowserDownloadMessage): string[] {
  const out: string[] = [];
  if (m.headers.referer) out.push(`Referer: ${m.headers.referer}`);
  if (m.headers['user-agent']) out.push(`User-Agent: ${m.headers['user-agent']}`);
  const url = m.download.finalUrl;
  const cookies = m.cookies.filter((c) => cookieMatches(c, url) && !/[\r\n;]/.test(c.name + c.value));
  if (cookies.length) out.push(`Cookie: ${cookies.map((c) => `${c.name}=${c.value}`).join('; ')}`);
  return out.filter((l) => !/[\r\n]/.test(l));
}

interface Entry {
  item: BrowserDownloadItem;
  url: string;
  headers: string[];
  /** The browser didn't report a file name, so `item.name` is a guess from the URL. */
  guessedName: boolean;
}

/**
 * Downloads taken over from browsers (V5.1), listed in the "Download from your browser" popup until
 * they're added to the queue or the popup is closed. Each link is checked with the browser's
 * cookies first (the v1 link check); if that fails the row keeps what the browser reported.
 * Emits 'update' with the rows (headers and cookies never leave the main process).
 */
export class BrowserDownloads extends EventEmitter {
  private entries = new Map<string, Entry>();

  constructor(private probe: (url: string, headers: string[]) => Promise<ProbeResult>) {
    super();
  }

  list(): BrowserDownloadItem[] {
    return [...this.entries.values()].map((e) => e.item);
  }

  add(m: BrowserDownloadMessage): void {
    const d = m.download;
    // The same file sent twice (a site retrying): one row.
    for (const e of this.entries.values()) if (e.url === d.finalUrl) return;
    const browserName = sanitizeFilename(d.filename);
    const name = browserName || sanitizeFilename(urlName(d.finalUrl)) || 'download';
    const id = crypto.randomUUID();
    const item: BrowserDownloadItem = {
      id,
      name,
      type: typeOf(name),
      size: d.size ?? null,
      site: siteOf(d.tabUrl) || siteOf(d.finalUrl),
      mime: d.mime,
      resumable: null,
      checking: true,
      browserName: (m.browser && BROWSER_NAMES[m.browser]) || 'your browser',
      at: Date.now()
    };
    const entry = { item, url: d.finalUrl, headers: headerLines(m), guessedName: !browserName };
    this.entries.set(id, entry);
    this.changed();
    void this.check(entry);
  }

  private async check(e: Entry): Promise<void> {
    let r: ProbeResult | undefined;
    try {
      r = await this.probe(e.url, e.headers);
    } catch (err) {
      log.warn('browser download: link check failed', err);
    }
    if (!this.entries.has(e.item.id)) return;
    const it = { ...e.item, checking: false };
    if (r && !r.error) {
      if (r.size) it.size = r.size;
      it.resumable = r.resumable;
      if (r.finalUrl) e.url = r.finalUrl;
      // The server's name (Content-Disposition) beats one taken from the URL.
      if (e.guessedName && r.filename && r.filename !== it.name) {
        it.name = r.filename;
        it.type = typeOf(r.filename);
      }
    } else {
      it.note =
        r?.error?.status && [401, 403, 404, 410].includes(r.error.status)
          ? 'The site didn’t allow a second request for this link. If adding it fails, download it in the browser (hold Alt while clicking).'
          : 'Couldn’t check this link. You can still add it.';
    }
    e.item = it;
    this.changed();
  }

  /** A row being added to the queue: its URL and headers (main process only). */
  get(id: string): { url: string; headers: string[]; item: BrowserDownloadItem } | undefined {
    const e = this.entries.get(id);
    return e && { url: e.url, headers: e.headers, item: e.item };
  }

  /** Added to the queue: it leaves the popup. */
  remove(id: string): void {
    if (this.entries.delete(id)) this.changed();
  }

  /** Closing the popup: everything not added is dropped (the browser's downloads were cancelled). */
  clear(): void {
    if (!this.entries.size) return;
    this.entries.clear();
    this.changed();
  }

  private changed(): void {
    this.emit('update', this.list());
  }
}
