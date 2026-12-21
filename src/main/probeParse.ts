import type { ProbeResult } from '@shared/types';

/* Pure helpers for job:probe. No Electron imports, so they run under Vitest. */

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Strips path separators, control and reserved characters, and reserved Windows names. */
export function sanitizeFilename(name: string): string {
  let n = name
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]/g, '_')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/, '');
  if (n === '.' || n === '..') n = '';
  if (RESERVED.test(n)) n = `_${n}`;
  return n.slice(0, 240);
}

/**
 * Shortens a file name so `dir\name` plus `reserve` more characters stays under Windows' 260-character
 * path limit (aria2 and yt-dlp can't create longer paths: "The system cannot find the path specified",
 * "[Errno 2] No such file or directory"). The default reserve is aria2's `.aria2`. Keeps the extension.
 */
export function fitFilename(dir: string, name: string, maxPath = 250, reserve = '.aria2'.length): string {
  const room = Math.max(16, maxPath - dir.replace(/[\\/]+$/, '').length - 1 - reserve);
  if (name.length <= room) return name;
  const ext = /\.[a-z0-9]{1,10}$/i.exec(name)?.[0] ?? '';
  const stem = name.slice(0, Math.max(1, room - ext.length)).replace(/[. ]+$/, '');
  return `${stem || 'download'}${ext}`;
}

/** "Title [1080p].mp4" → "title [1080p]": names compared the way Windows does, without the extension. */
export const nameStem = (name: string) => name.replace(/\.[a-z0-9]{1,10}$/i, '').toLowerCase();

/** A finished video named `stem.<ext>` is in this folder listing. */
export function videoOnDisk(entries: string[], stem: string): boolean {
  const s = stem.toLowerCase();
  // Only "stem.mp4"-like names: yt-dlp's leftovers ("stem.mp4.part", "stem.f303.webm") are resumed instead.
  return entries.some((e) => {
    const l = e.toLowerCase();
    return l.startsWith(`${s}.`) && /^\.[a-z0-9]{2,4}$/.test(l.slice(s.length));
  });
}

/** "file.mp4" → "file.1.mp4" → "file.2.mp4": the first name not taken (aria2's own numbering). */
export function numberedName(name: string, taken: (n: string) => boolean): string {
  if (!taken(name)) return name;
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; i < 10_000; i++) {
    const n = `${base}.${i}${ext}`;
    if (!taken(n)) return n;
  }
  return `${base}.${Date.now()}${ext}`;
}

/**
 * The name a new download saves to: `name`, or "name.1.ext", "name.2.ext" when `taken` says it is
 * (by another job in the folder, or by a file already there). Shortened first so the number
 * survives `fitFilename` (which the engines apply again).
 */
export function freeName(dir: string, name: string, taken: (n: string) => boolean, reserve: number): string {
  if (!taken(name)) return name;
  const short = fitFilename(dir, name, 250, reserve + 6);
  // Always numbered, even when shortening alone made the name free: "name.1.ext", like aria2.
  return numberedName(short, (n) => n === short || taken(n));
}

/** Filename from a Content-Disposition header (RFC 6266, incl. filename*=UTF-8''...). */
export function filenameFromDisposition(header: string | null | undefined): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[2].trim().replace(/^"|"$/g, ''));
    } catch {
      /* fall through */
    }
  }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(header);
  if (plain) return (plain[2] ?? plain[1]).trim();
  return undefined;
}

export function filenameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop() ?? '';
    return decodeURIComponent(last);
  } catch {
    return '';
  }
}

export function isAttachment(disposition: string | null | undefined): boolean {
  return !!disposition && /^\s*attachment/i.test(disposition);
}

export type LinkRoute = 'torrent' | 'metalink' | 'ftp' | 'http' | 'invalid';

/** Decides how job:probe handles a link before any network request. */
export function routeLink(url: string): LinkRoute {
  const lower = url.trim().toLowerCase();
  if (lower.startsWith('magnet:')) return 'torrent';
  const pathPart = lower.split(/[?#]/)[0];
  const isLocal = !/^[a-z][a-z0-9+.-]*:\/\//.test(lower) || lower.startsWith('file://');
  if (pathPart.endsWith('.torrent')) return 'torrent';
  if (pathPart.endsWith('.metalink') || pathPart.endsWith('.meta4')) return 'metalink';
  if (isLocal) return 'invalid';
  if (lower.startsWith('ftp://') || lower.startsWith('sftp://')) return 'ftp';
  if (lower.startsWith('http://') || lower.startsWith('https://')) return 'http';
  return 'invalid';
}

export interface ProbeResponse {
  status: number;
  finalUrl: string;
  headers: { get(name: string): string | null };
}

/** Turns the HEAD (or ranged GET) response into a ProbeResult, per the tech doc's rules. */
export function interpretResponse(url: string, res: ProbeResponse): ProbeResult {
  const finalUrl = res.finalUrl || url;
  let host: string | undefined;
  let protocol: string | undefined;
  try {
    const u = new URL(finalUrl);
    host = u.hostname.replace(/^www\./, '');
    protocol = u.protocol.replace(':', '').toUpperCase();
  } catch {
    /* ignore */
  }
  const disposition = res.headers.get('content-disposition');
  const name = sanitizeFilename(filenameFromDisposition(disposition) || filenameFromUrl(finalUrl) || host || 'download');
  const base: ProbeResult = { kind: 'file', url, finalUrl, filename: name, host, protocol, resumable: false, size: null };

  if (res.status === 401 || res.status === 403) {
    return {
      ...base,
      error: {
        code: 'AUTH_REQUIRED',
        status: res.status,
        message: 'This file needs credentials. Add a cookie or Authorization header from your browser, then check again. Headers are stored encrypted.'
      }
    };
  }
  if (res.status >= 400) {
    return {
      ...base,
      error: {
        code: 'HTTP_ERROR',
        status: res.status,
        message:
          res.status === 404
            ? 'The server says there is nothing at this address. Check the link for typos, or ask whoever shared it for a fresh one.'
            : `The server answered with HTTP ${res.status}. Try again later, or check the link.`
      }
    };
  }

  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (type.startsWith('text/html') && !isAttachment(disposition)) {
    return {
      ...base,
      error: { code: 'NOT_A_FILE', message: 'This link opens a web page, not a file.' }
    };
  }

  let size: number | null = null;
  const range = res.headers.get('content-range');
  if (res.status === 206 && range) {
    const m = /\/(\d+)\s*$/.exec(range);
    if (m) size = Number(m[1]);
  } else {
    const len = res.headers.get('content-length');
    if (len && /^\d+$/.test(len.trim())) size = Number(len);
  }
  const resumable = res.status === 206 || (res.headers.get('accept-ranges') || '').toLowerCase().includes('bytes');

  const kind = /\.(meta4|metalink)$/i.test(name) || type.includes('metalink') ? 'metalink' : 'file';
  return { ...base, kind, size, resumable };
}
