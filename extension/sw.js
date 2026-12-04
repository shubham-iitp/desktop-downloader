// Service worker: records each tab's media requests, talks to the app through the native helper,
// and keeps the settings the content scripts read (chrome.storage.local).
import {
  HOST,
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

/** storage.local: { enabled, changedAt, hiddenSites: string[], status: {...} } */
async function local() {
  return chrome.storage.local.get({ enabled: true, changedAt: 0, hiddenSites: [], status: null });
}

function native(msg) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ ok: false, error: { code: 'NO_ANSWER', message: 'Couldn’t open Downloader.' } }), SEND_TIMEOUT_MS);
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
  if ((r.changedAt ?? 0) > s.changedAt) await chrome.storage.local.set({ enabled: r.enabled !== false, changedAt: r.changedAt });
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
    if (d.type === 'main_frame' && d.tabId >= 0) void chrome.storage.session.remove(logKey(d.tabId));
  },
  { ...filter, types: ['main_frame'] }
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
