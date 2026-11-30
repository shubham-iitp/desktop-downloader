import type { Tab, TelegramItemSrc, TelegramItemType } from '@shared/types';

/*
 * V3 Telegram: turning drop-group messages into downloadable things. Pure functions over a
 * plain message shape (service.ts converts GramJS messages into it), so they are unit tested.
 */

/** The parts of a Telegram message Fetch looks at. */
export interface RawMessage {
  id: number;
  /** Unix seconds. */
  date: number;
  text: string;
  /** MessageEntityUrl (offset/length into text, in UTF-16 units) or MessageEntityTextUrl (a hyperlink). */
  entities: ({ kind: 'url'; offset: number; length: number } | { kind: 'textUrl'; url: string })[];
  /** MessageMediaDocument: video, audio, or any file. Photos, stickers, polls never get here. */
  document?: { name?: string; mime?: string; size: number; kind: 'video' | 'audio' | 'file' };
  /** Album: messages sent together share this id. */
  groupedId?: string;
  /** "forwarded from CS Lectures" */
  forwardedFrom?: string;
}

/** What one message yields: files, links and magnets, in message order. */
export type Found =
  | { kind: 'file'; msgId: number; date: number; name: string; size: number; mime?: string; type: TelegramItemType; src: 'tg' | 'tgtorrent'; groupedId?: string; forwardedFrom?: string }
  | { kind: 'magnet'; msgId: number; date: number; url: string; name: string }
  | { kind: 'link'; msgId: number; date: number; url: string };

const MAGNET = /magnet:\?xt=urn:[a-z0-9]+:[a-z0-9]{32,40}[^\s<>"']*/gi;
const HTTP = /https?:\/\/[^\s<>"'`]+/gi;

const EXT: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/x-matroska': 'mkv',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
  'application/pdf': 'pdf',
  'application/zip': 'zip'
};

export function isTorrentDoc(name: string | undefined, mime: string | undefined): boolean {
  return mime === 'application/x-bittorrent' || /\.torrent$/i.test(name ?? '');
}

/** File type for the popup's filter, from the MIME type (and the document's own video/audio flag). */
export function typeOf(mime: string | undefined, docKind: 'video' | 'audio' | 'file', name?: string): TelegramItemType {
  if (isTorrentDoc(name, mime)) return 'torrent';
  if (docKind === 'video' || mime?.startsWith('video/')) return 'video';
  if (docKind === 'audio' || mime?.startsWith('audio/')) return 'audio';
  return 'doc';
}

/** A file name for a document without one (videos sent from a phone usually have none). */
export function fallbackName(mime: string | undefined, docKind: 'video' | 'audio' | 'file', date: number): string {
  const d = new Date(date * 1000);
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}.${String(d.getMinutes()).padStart(2, '0')}`;
  const ext = (mime && EXT[mime]) || (docKind === 'video' ? 'mp4' : docKind === 'audio' ? 'mp3' : 'bin');
  const word = docKind === 'video' ? 'Video' : docKind === 'audio' ? 'Audio' : 'File';
  return `${word} ${stamp}.${ext}`;
}

/** A magnet's display name (dn=), else its info-hash. */
export function magnetName(url: string): string {
  try {
    const q = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    const dn = q.get('dn');
    if (dn) return dn;
    const xt = q.get('xt') ?? '';
    return xt.split(':').pop() || 'Magnet link';
  } catch {
    return 'Magnet link';
  }
}

/** Trailing punctuation that is part of the sentence, not the link ("see https://x.org/a."). */
function trimUrl(u: string): string {
  let out = u.replace(/[.,;:!?]+$/, '');
  // A closing bracket only belongs to the link when the link opened one.
  while (/[)\]}]$/.test(out)) {
    const close = out.slice(-1);
    const open = close === ')' ? '(' : close === ']' ? '[' : '{';
    if (out.split(open).length >= out.split(close).length) break;
    out = out.slice(0, -1);
  }
  return out;
}

/** Everything downloadable in one message. Plain text, stickers, polls and service messages give nothing. */
export function extract(m: RawMessage): Found[] {
  const out: Found[] = [];
  if (m.document) {
    const d = m.document;
    const name = d.name?.trim() || fallbackName(d.mime, d.kind, m.date);
    const type = typeOf(d.mime, d.kind, name);
    out.push({
      kind: 'file',
      msgId: m.id,
      date: m.date,
      name,
      size: d.size,
      mime: d.mime,
      type,
      src: type === 'torrent' ? 'tgtorrent' : 'tg',
      groupedId: m.groupedId,
      forwardedFrom: m.forwardedFrom
    });
  }
  const seen = new Set<string>();
  const push = (raw: string) => {
    const url = trimUrl(raw.trim());
    if (!url || seen.has(url)) return;
    seen.add(url);
    if (/^magnet:/i.test(url)) out.push({ kind: 'magnet', msgId: m.id, date: m.date, url, name: magnetName(url) });
    else if (/^https?:\/\/[^/\s]+\.[^/\s]+/i.test(url)) out.push({ kind: 'link', msgId: m.id, date: m.date, url });
  };
  for (const e of m.entities) {
    if (e.kind === 'textUrl') push(e.url);
    else {
      const s = m.text.slice(e.offset, e.offset + e.length);
      push(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
    }
  }
  // Magnets are never marked as links by Telegram; plain http(s) text normally is, but forwarded or
  // edited text sometimes isn't.
  for (const mm of m.text.matchAll(MAGNET)) push(mm[0]);
  for (const mm of m.text.matchAll(HTTP)) push(mm[0]);
  return out;
}

/** Messages newer than the cutoff; `iterMessages` goes newest first, so the first older one ends the walk. */
export function cutoffSeconds(hours: number, now = Date.now()): number {
  return Math.floor(now / 1000) - Math.round(hours * 3600);
}

/** Where each kind of popup row goes: the engine label shown on the row, and the queue tab. */
export const ROUTES: Record<TelegramItemSrc, { label: string; tab: Tab }> = {
  tg: { label: 'Telegram', tab: 'telegram' },
  tgtorrent: { label: 'Telegram → aria2', tab: 'torrent' },
  magnet: { label: 'aria2 · Torrent tab', tab: 'torrent' },
  aria2: { label: 'aria2 · Normal tab', tab: 'normal' },
  ytdlp: { label: 'yt-dlp · Videos tab', tab: 'videos' }
};

/** Album position labels ("album, 1 of 2"), keyed by message id, for files that share a groupedId. */
export function albumLabels(found: Found[]): Map<number, string> {
  const groups = new Map<string, number[]>();
  for (const f of found) if (f.kind === 'file' && f.groupedId) groups.set(f.groupedId, [...(groups.get(f.groupedId) ?? []), f.msgId]);
  const out = new Map<number, string>();
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    const sorted = [...new Set(ids)].sort((a, b) => a - b);
    sorted.forEach((id, i) => out.set(id, `album, ${i + 1} of ${sorted.length}`));
  }
  return out;
}

/** Number to a "1.2 MB" style size. */
export function sizeText(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** "+91 98765 •••10" from a phone number with digits only. */
export function maskPhone(phone: string | undefined): string | undefined {
  const d = (phone ?? '').replace(/\D/g, '');
  if (d.length < 6) return undefined;
  const cc = d.length > 10 ? `+${d.slice(0, d.length - 10)} ` : '';
  return `${cc}${d.slice(-10, -5)} •••${d.slice(-2)}`;
}

/** The engine's resume point: whole 512 KB chunks only (Telegram's offsets must be chunk-aligned). */
export const CHUNK = 512 * 1024;
export function resumeOffset(partSize: number, total: number): number {
  if (partSize <= 0 || partSize > total) return 0;
  return Math.floor(partSize / CHUNK) * CHUNK;
}

/** "file.mp4" → "file.1.mp4" → "file.2.mp4": the first name not taken. */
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
