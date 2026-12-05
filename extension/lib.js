// Service-worker helpers with no browser APIs, so the unit tests can import them.

/** The native-messaging host the app registers (HKCU\Software\<browser>\NativeMessagingHosts). */
export const HOST = 'com.desktopdownloader.bridge';
export const PROTOCOL = 1;
/** Recorded media requests kept per tab (tech doc: the 50 most recent). */
export const MAX_PER_TAB = 50;
/** Progressive files smaller than this are skipped (sounds, previews). */
export const MIN_FILE_BYTES = 1_000_000;
/** How long a click waits for the app (the helper waits ~20 s for a cold start). */
export const SEND_TIMEOUT_MS = 30_000;

const SEGMENT = /\.(ts|m4s|m4f|m4v?seg|aac|cmfv|cmfa)(\?|$)|[?&](range|bytes)=|\/seg[-_]?\d+|\/chunk[-_]?\d+|\/fragment/i;

/**
 * What a response is, from its URL, content type and length: 'hls', 'dash', 'file' or ''
 * (not kept). Segments and small files are dropped; the app checks manifests itself.
 */
export function classifyRequest({ url, mime = '', size, status = 200, type = '' }) {
  if (!/^https?:/i.test(url) || status >= 400) return '';
  const path = url.split('#')[0];
  const m = mime.toLowerCase().split(';')[0].trim();
  if (/\.m3u8(\?|$)/i.test(path) || m === 'application/vnd.apple.mpegurl' || m === 'application/x-mpegurl' || m === 'audio/mpegurl') return 'hls';
  if (/\.mpd(\?|$)/i.test(path) || m === 'application/dash+xml') return 'dash';
  if (SEGMENT.test(path) || m === 'video/mp2t' || m === 'video/iso.segment') return '';
  if (status === 206 && !(size > MIN_FILE_BYTES)) return '';
  const media = /^(video|audio)\//.test(m) || /\.(mp4|webm|m4a|mp3|mkv|mov|ogg|ogv|opus|flac|wav)(\?|$)/i.test(path);
  if (!media || (type && type !== 'media' && type !== 'xmlhttprequest' && type !== 'other')) return '';
  return size == null || size >= MIN_FILE_BYTES ? 'file' : '';
}

/** Total size from Content-Length, or from Content-Range's "/total" on a 206. */
export function sizeFrom(headers) {
  const get = (n) => headers.find((h) => h.name.toLowerCase() === n)?.value;
  const range = get('content-range');
  const total = range && /\/(\d+)\s*$/.exec(range);
  if (total) return Number(total[1]);
  const len = Number(get('content-length'));
  return len > 0 ? len : undefined;
}

/** The request headers worth replaying (the app sends them with its own requests). */
export function replayHeaders(headers = []) {
  const out = {};
  for (const h of headers) {
    const n = h.name.toLowerCase();
    if ((n === 'referer' || n === 'origin' || n === 'user-agent' || n === 'cookie') && typeof h.value === 'string') out[n] = h.value;
  }
  return out;
}

/** Adds a request to a tab's list: newest last, one entry per URL (query kept), at most 50. */
export function remember(list, entry) {
  const next = list.filter((e) => e.url !== entry.url);
  next.push(entry);
  return next.slice(-MAX_PER_TAB);
}

/** chrome.cookies.Cookie → the app's cookie shape (CDP's, as V2 writes them to cookies.txt). */
export function toAppCookie(c) {
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || '/',
    expires: c.session || !c.expirationDate ? -1 : c.expirationDate,
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
    session: !!c.session
  };
}

/** Cookie URLs for a capture: the page, the frame and every stream host, each once. */
export function cookieUrls(pageUrl, frameUrl, streams) {
  const set = new Set();
  for (const u of [pageUrl, frameUrl, ...streams.map((s) => s.url)]) {
    try {
      const x = new URL(u);
      if (/^https?:$/.test(x.protocol)) set.add(`${x.protocol}//${x.host}/`);
    } catch {
      /* not a URL */
    }
  }
  return [...set];
}

/** Dedupes cookies by name + domain + path. */
export function uniqueCookies(list) {
  const seen = new Map();
  for (const c of list) seen.set(`${c.name}\t${c.domain}\t${c.path}`, c);
  return [...seen.values()];
}

/** -1, 0 or 1, comparing dotted versions numerically ("0.10.0" > "0.9.3"). */
export function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/**
 * How the button and the settings page show the link to the app, from the last hello:
 * 'connected', 'notConnected' (helper missing for this browser), 'update' (the app ships a newer
 * copy of this extension) or 'unknown' (not asked yet).
 */
export function connection(status, ownVersion) {
  if (!status) return 'unknown';
  if (status.error === 'NOT_CONNECTED') return 'notConnected';
  if (status.appVersion && compareVersions(status.appVersion, ownVersion) > 0) return 'update';
  if (status.ok) return 'connected';
  return 'unknown';
}

/** Maps a failed sendNativeMessage to the button's state. */
export function nativeErrorCode(message = '') {
  if (/not found|forbidden|not registered|Invalid native messaging host/i.test(message)) return 'NOT_CONNECTED';
  return 'NO_ANSWER';
}

/** The capture message sent when Download is clicked (tech doc: Message protocol › capture). */
export function capturePayload({ id, tab, frameUrl, video, streams, cookies }) {
  return {
    v: PROTOCOL,
    id,
    type: 'capture',
    page: { url: tab.url, title: tab.title || '' },
    frameUrl: frameUrl && frameUrl !== tab.url ? frameUrl : undefined,
    video: {
      src: video.src && /^https?:/i.test(video.src) ? video.src : null,
      width: video.width || undefined,
      height: video.height || undefined,
      duration: Number.isFinite(video.duration) ? video.duration : undefined,
      key: video.key
    },
    streams: streams.map((s) => ({ url: s.url, kind: s.kind, mime: s.mime || undefined, size: s.size, headers: s.headers, frameUrl: s.frameUrl || undefined })),
    cookies
  };
}

// ---------------------------------------------------------------- V5.1: taking over browser downloads

/** File types taken over by default (the app's Settings › Browser extension edits the list). */
export const DEFAULT_CAPTURE_TYPES = ['mp4', 'mkv', 'webm', 'mov', 'avi', 'mp3', 'm4a', 'flac', 'zip', 'rar', '7z', 'iso', 'exe', 'msi', 'dmg', 'pkg', 'deb', 'apk'];
/**
 * A paused browser download waits this long for the app before the browser finishes it itself.
 * Longer than the helper's worst case (about 20 s to start the app, then up to 25 s for its
 * answer): giving up sooner let the browser finish the file while the app still took it over.
 */
export const HANDOFF_TIMEOUT_MS = 50_000;
/** An Alt-click or a form submission counts for the download that follows within this time. */
export const RECENT_MS = 15_000;

/** "Setup.EXE" → "exe"; "" when there's no extension. */
export function fileExt(name = '') {
  const base = String(name).split(/[\\/]/).pop() || '';
  const m = /\.([a-z0-9]{1,10})$/i.exec(base);
  return m ? m[1].toLowerCase() : '';
}

/**
 * Why a browser download stays in the browser, or '' to take it over.
 * d: { url, finalUrl, filename, incognito, byExtensionId, state }
 * s: { enabled, captureDownloads, captureTypes }
 * recent: { alt: Set<string>, post: Set<string> } URLs Alt-clicked / submitted by a form just now.
 */
export function takeoverSkip(d, s, recent = { alt: new Set(), post: new Set() }) {
  if (!s.enabled || s.captureDownloads === false) return 'off';
  const types = Array.isArray(s.captureTypes) ? s.captureTypes : DEFAULT_CAPTURE_TYPES;
  if (!types.includes(fileExt(d.filename))) return 'type';
  const url = d.finalUrl || d.url || '';
  if (!/^https?:/i.test(url) || !/^https?:/i.test(d.url || url)) return 'local'; // blob:, data:, file:
  if (d.incognito) return 'incognito';
  if (d.byExtensionId) return 'extension';
  if (recent.alt.has(d.url) || recent.alt.has(url)) return 'alt';
  if (recent.post.has(d.url) || recent.post.has(url)) return 'post';
  if (d.state && d.state !== 'in_progress') return 'done';
  return '';
}

/** The browserDownload message (tech doc: Capturing browser downloads). */
export function browserDownloadPayload({ id, item, tab, cookies, userAgent }) {
  const headers = {};
  if (item.referrer && /^https?:/i.test(item.referrer)) headers.referer = item.referrer;
  if (userAgent) headers['user-agent'] = userAgent;
  return {
    v: PROTOCOL,
    id,
    type: 'browserDownload',
    download: {
      url: item.url,
      finalUrl: item.finalUrl || item.url,
      filename: String(item.filename || '').split(/[\\/]/).pop(),
      mime: item.mime || undefined,
      size: item.totalBytes > 0 ? item.totalBytes : item.fileSize > 0 ? item.fileSize : undefined,
      tabUrl: tab?.url && /^https?:/i.test(tab.url) ? tab.url : headers.referer,
      tabTitle: tab?.title || undefined
    },
    headers,
    cookies
  };
}
