// Service worker: records each tab's media requests, talks to the app through the native helper,
// and keeps the settings the content scripts read (chrome.storage.local).
import {
  DEFAULT_CAPTURE_TYPES,
  HANDOFF_TIMEOUT_MS,
  HOST,
  RECENT_MS,
  browserDownloadPayload,
  takeoverSkip,
  PROTOCOL,
  SEND_TIMEOUT_MS,
  capturePayload,
  classifyRequest,
  connection,
  cookieUrls,
  nativeErrorCode,
  remember,
  replayHeaders,
  sizeFrom,
  toAppCookie,
  uniqueCookies
} from './lib.js';

const VERSION = chrome.runtime.getManifest().version;
const REFRESH_MINUTES = 5;
let seq = 0;

// ---------------------------------------------------------------- settings and status

/** storage.local: { enabled, changedAt, captureDownloads, captureTypes, hiddenSites: string[], status: {...} } */
async function local() {
  return chrome.storage.local.get({ enabled: true, changedAt: 0, captureDownloads: true, captureTypes: DEFAULT_CAPTURE_TYPES, hiddenSites: [], status: null });
}

function native(msg, timeout = SEND_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ ok: false, error: { code: 'NO_ANSWER', message: 'Couldn’t open Downloader.' } }), timeout);
    try {
      chrome.runtime.sendNativeMessage(HOST, { v: PROTOCOL, id: `${Date.now()}-${++seq}`, ...msg }, (reply) => {
        clearTimeout(t);
        const err = chrome.runtime.lastError;
        if (err || !reply) {
          const code = nativeErrorCode(err?.message);
          resolve({ ok: false, error: { code, message: err?.message || 'No reply' } });
        } else resolve(reply);
      });
    } catch (e) {
      clearTimeout(t);
      resolve({ ok: false, error: { code: nativeErrorCode(String(e)), message: String(e) } });
    }
  });
}

/** Takes the newer of the browser's copy and the app's (extension.json): the latest change wins. */
async function adoptSettings(r) {
  if (!r?.ok) return;
  const s = await local();
  const next = {};
  if ((r.changedAt ?? 0) > s.changedAt) Object.assign(next, { enabled: r.enabled !== false, captureDownloads: r.captureDownloads !== false, changedAt: r.changedAt });
  // The file-type list is edited only in the app: always take its copy.
  if (Array.isArray(r.captureTypes) && r.captureTypes.join() !== s.captureTypes.join()) next.captureTypes = r.captureTypes;
  if (Object.keys(next).length) await chrome.storage.local.set(next);
}

/** hello + settings: on browser start, install, every few minutes and when the settings page opens. */
async function refresh() {
  const r = await native({ type: 'hello', extVersion: VERSION });
  const status = r.ok
    ? { ok: true, appVersion: r.appVersion, appRunning: !!r.appRunning, at: Date.now() }
    : { ok: false, error: r.error?.code === 'NOT_CONNECTED' ? 'NOT_CONNECTED' : 'NO_ANSWER', at: Date.now() };
  await chrome.storage.local.set({ status });
  await adoptSettings(r);
  return status;
}

chrome.runtime.onInstalled.addListener(() => void refresh());
chrome.runtime.onStartup.addListener(() => void refresh());
chrome.alarms.create('refresh', { periodInMinutes: REFRESH_MINUTES });
chrome.alarms.onAlarm.addListener((a) => a.name === 'refresh' && void refresh());
chrome.action.onClicked.addListener(() => void chrome.runtime.openOptionsPage());

// ---------------------------------------------------------------- recording media requests

// Kept in storage.session (memory only) so a service worker that the browser stopped while idle
// doesn't lose the tab's list. Cleared when the tab loads a new page or closes.
const pending = new Map(); // requestId -> { headers, frameUrl }
const logKey = (tabId) => `log:${tabId}`;
let enabledCache = true;
void local().then((s) => (enabledCache = s.enabled));
chrome.storage.onChanged.addListener((c, area) => {
  if (area === 'local' && c.enabled) enabledCache = c.enabled.newValue !== false;
});

const filter = { urls: ['http://*/*', 'https://*/*'] };

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    // A form submission that turns into a download is left to the browser (it can't be repeated).
    if (d.method && d.method !== 'GET') recent(postUrls, d.url);
    if (d.type === 'main_frame' && d.tabId >= 0) void chrome.storage.session.remove(logKey(d.tabId));
  },
  { ...filter, types: ['main_frame', 'sub_frame'] }
);

chrome.webRequest.onSendHeaders.addListener(
  (d) => {
    if (d.tabId < 0 || !enabledCache) return;
    pending.set(d.requestId, { headers: replayHeaders(d.requestHeaders), frameUrl: d.documentUrl || d.initiator || '' });
    if (pending.size > 2000) pending.delete(pending.keys().next().value);
  },
  filter,
  ['requestHeaders', 'extraHeaders']
);

chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    const req = pending.get(d.requestId);
    pending.delete(d.requestId);
    if (d.tabId < 0 || !enabledCache) return;
    const headers = d.responseHeaders || [];
    const mime = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value || '';
    const size = sizeFrom(headers);
    const kind = classifyRequest({ url: d.url, mime, size, status: d.statusCode, type: d.type });
    if (!kind) return;
    const entry = { url: d.url, kind, mime, size, headers: req?.headers || {}, frameUrl: req?.frameUrl || d.documentUrl || '', at: Date.now() };
    void chrome.storage.session.get(logKey(d.tabId)).then((s) =>
      chrome.storage.session.set({ [logKey(d.tabId)]: remember(s[logKey(d.tabId)] || [], entry) })
    );
  },
  filter,
  ['responseHeaders']
);
chrome.webRequest.onErrorOccurred.addListener((d) => pending.delete(d.requestId), filter);
chrome.tabs.onRemoved.addListener((tabId) => void chrome.storage.session.remove(logKey(tabId)));

// ---------------------------------------------------------------- V5.1: taking over browser downloads

/** URL → time: links Alt-clicked (the browser keeps those) and form submissions, just now. */
const altUrls = new Map();
const postUrls = new Map();
function recent(map, url) {
  const now = Date.now();
  map.set(url, now);
  for (const [k, t] of map) if (now - t > RECENT_MS) map.delete(k);
}
const fresh = (map) => new Set([...map].filter(([, t]) => Date.now() - t <= RECENT_MS).map(([k]) => k));
/** Downloads being handed over, so the browser's own events for them are ignored. */
const handing = new Set();

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  // The browser's file name is held back until the app has answered: once named, the browser can
  // open its Save As dialog, which cancelling the download afterwards doesn't close. suggest() with
  // no name keeps the browser's own choice.
  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    try {
      suggest();
    } catch {
      /* the download is gone */
    }
  };
  takeOver(item).then(release, release);
  return true; // suggest() is called later
});

async function takeOver(item) {
  if (handing.has(item.id)) return;
  const s = await local();
  const why = takeoverSkip(item, s, { alt: fresh(altUrls), post: fresh(postUrls) });
  if (why) return;
  handing.add(item.id);
  try {
    await chrome.downloads.pause(item.id).catch(() => {});
    // A small file can finish before the pause lands: then the browser has it and we stay out.
    const [now] = await chrome.downloads.search({ id: item.id });
    if (!now || now.state !== 'in_progress') return;
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    const page = tab && item.referrer && sameSite(tab.url, item.referrer) ? tab : undefined;
    const urls = [...new Set([item.finalUrl, item.url, item.referrer].filter((u) => u && /^https?:/i.test(u)))];
    const cookies = uniqueCookies((await Promise.all(urls.map((url) => chrome.cookies.getAll({ url }).catch(() => [])))).flat()).map(toAppCookie);
    // The browser may not have settled on a file name yet: fall back to the one it suggested.
    const named = now.filename ? now : { ...now, filename: item.filename };
    const payload = browserDownloadPayload({ id: `${Date.now()}-${++seq}`, item: named, tab: page, cookies, userAgent: navigator.userAgent });
    const r = await native(payload, HANDOFF_TIMEOUT_MS);
    if (r.ok) {
      await chrome.downloads.cancel(item.id).catch(() => {});
      await chrome.downloads.erase({ id: item.id }).catch(() => {});
    } else {
      // Not handed over: the browser finishes it, nothing is lost.
      await chrome.downloads.resume(item.id).catch(() => {});
      if (r.error?.code === 'NOT_CONNECTED') await chrome.storage.local.set({ status: { ok: false, error: 'NOT_CONNECTED', at: Date.now() } });
    }
  } finally {
    handing.delete(item.id);
  }
}

function sameSite(a, b) {
  try {
    const h = (u) => new URL(u).hostname.replace(/^www\./, '');
    return h(a) === h(b);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- messages from pages and settings

async function capture(msg, sender) {
  const tab = sender.tab;
  if (!tab?.id) return { ok: false, error: { code: 'NO_TAB' } };
  const log = (await chrome.storage.session.get(logKey(tab.id)))[logKey(tab.id)] || [];
  const frameUrl = sender.url || tab.url;
  const urls = cookieUrls(tab.url, frameUrl, log);
  const cookies = uniqueCookies((await Promise.all(urls.map((url) => chrome.cookies.getAll({ url }).catch(() => [])))).flat()).map(toAppCookie);
  const payload = capturePayload({ id: `${Date.now()}-${++seq}`, tab, frameUrl, video: msg.video || {}, streams: log, cookies });
  const r = await native(payload);
  if (!r.ok && r.error?.code === 'NOT_CONNECTED') await chrome.storage.local.set({ status: { ok: false, error: 'NOT_CONNECTED', at: Date.now() } });
  return r;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const run = async () => {
    switch (msg?.type) {
      case 'download':
        return capture(msg, sender);
      case 'refresh':
        return { ok: true, status: await refresh(), ...(await local()) };
      case 'setEnabled': {
        const changedAt = Date.now();
        await chrome.storage.local.set({ enabled: !!msg.enabled, changedAt });
        const r = await native({ type: 'setEnabled', enabled: !!msg.enabled });
        await adoptSettings(r);
        return { ok: true };
      }
      case 'hideSite':
      case 'unhideSite': {
        const { hiddenSites } = await local();
        const site = String(msg.site || '');
        const next = msg.type === 'hideSite' ? [...new Set([...hiddenSites, site])] : hiddenSites.filter((h) => h !== site);
        await chrome.storage.local.set({ hiddenSites: next.filter(Boolean) });
        return { ok: true };
      }
      case 'openOptions':
        await chrome.runtime.openOptionsPage();
        return { ok: true };
      case 'reload':
        setTimeout(() => chrome.runtime.reload(), 50);
        return { ok: true };
      case 'altClick':
        // Alt+click on a link: the browser downloads it itself (tech doc: Hold Alt while clicking).
        if (typeof msg.url === 'string') recent(altUrls, msg.url);
        return { ok: true };
      case 'setCapture': {
        const changedAt = Date.now();
        await chrome.storage.local.set({ captureDownloads: !!msg.on, changedAt });
        await adoptSettings(await native({ type: 'setSettings', patch: { captureDownloads: !!msg.on } }));
        return { ok: true };
      }
      case 'updates':
        // Settings page › Updates: the app runs its own update check (V4) and reports back.
        return native({ type: 'updates', action: msg.action });
      case 'connection': {
        const { status } = await local();
        return { ok: true, connection: connection(status, VERSION), status, version: VERSION };
      }
      default:
        return { ok: false, error: { code: 'UNKNOWN' } };
    }
  };
  run().then(reply, (e) => reply({ ok: false, error: { code: 'FAILED', message: String(e) } }));
  return true; // async reply
});
