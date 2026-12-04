// The extension's settings page (toolbar icon): connection, on/off, updates, hidden sites.
import { DEFAULT_CAPTURE_TYPES, connection } from './lib.js';

const VERSION = chrome.runtime.getManifest().version;
const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg).catch((e) => ({ ok: false, error: { message: String(e) } }));

$('ext-version').textContent = `Extension ${VERSION} · loaded unpacked`;

// ---------------------------------------------------------------- connection

function renderStatus(status) {
  const c = connection(status, VERSION);
  const app = status?.appVersion ? `Downloader ${status.appVersion}` : 'Downloader app';
  const badge = $('status-badge');
  badge.className = 'pill';
  $('reload').hidden = c !== 'update';
  if (c === 'connected') {
    $('status-title').textContent = app;
    badge.textContent = 'Connected';
    badge.classList.add('ok');
    $('status-sub').textContent = 'Clicking Download on a video opens Downloader, or starts it in the background if it’s closed.';
  } else if (c === 'update') {
    $('status-title').textContent = app;
    badge.textContent = 'Update ready';
    badge.classList.add('warn');
    $('status-sub').textContent = `${app} ships extension ${status.appVersion}. Reload to start using it; your hidden sites are kept.`;
  } else if (c === 'notConnected') {
    $('status-title').textContent = 'Downloader app';
    badge.textContent = 'Not connected';
    $('status-sub').textContent = 'Downloader isn’t set up for this browser yet. In the app, open Settings › Browser extension and follow the steps for this browser.';
  } else {
    $('status-title').textContent = 'Downloader app';
    badge.textContent = status ? 'No answer' : 'Checking…';
    $('status-sub').textContent = status ? 'Downloader didn’t answer. It starts on its own the next time you click Download.' : 'Looking for the Downloader app on this computer…';
  }
}
$('reload').addEventListener('click', () => void send({ type: 'reload' }));

// ---------------------------------------------------------------- switch and hidden sites

let cur = { enabled: true, captureDownloads: true, captureTypes: DEFAULT_CAPTURE_TYPES };
function renderCapture() {
  const on = cur.enabled && cur.captureDownloads !== false;
  const c = $('capture');
  c.setAttribute('aria-checked', String(on));
  c.disabled = !cur.enabled;
  const t = cur.captureTypes || [];
  const first = t.slice(0, 3).map((x) => `.${x}`).join(', ');
  $('cap-sub').textContent = !cur.enabled
    ? 'Off while the Download button is switched off.'
    : on
      ? `${first}${t.length > 3 ? ` and ${t.length - 3} more types` : ''} open in Downloader instead of downloading here. Change the list in Downloader › Settings › Browser extension. Hold Alt while clicking to skip.`
      : 'Off. This browser downloads every file itself.';
}
$('capture').addEventListener('click', () => {
  if (!cur.enabled) return;
  cur.captureDownloads = cur.captureDownloads === false;
  renderCapture();
  void send({ type: 'setCapture', on: cur.captureDownloads });
});

function renderEnabled(on) {
  cur.enabled = on;
  renderCapture();
  $('enabled').setAttribute('aria-checked', String(on));
  $('switch-sub').textContent = on
    ? 'Same switch as in Downloader › Settings › Browser extension. Changing it in either place changes both.'
    : 'Off in every browser and in the app. No button is drawn and no video requests are recorded.';
}
$('enabled').addEventListener('click', () => {
  const on = $('enabled').getAttribute('aria-checked') !== 'true';
  renderEnabled(on);
  void send({ type: 'setEnabled', enabled: on });
});

function renderSites(list) {
  const box = $('sites');
  box.replaceChildren(
    ...list.map((host) => {
      const row = document.createElement('div');
      row.className = 'site';
      const name = document.createElement('span');
      name.textContent = host;
      const btn = document.createElement('button');
      btn.className = 'secondary';
      btn.textContent = 'Remove';
      btn.setAttribute('aria-label', `Show the Download button on ${host} again`);
      btn.addEventListener('click', () => void send({ type: 'unhideSite', site: host }));
      row.append(name, btn);
      return row;
    })
  );
  $('no-sites').hidden = list.length > 0;
}

chrome.storage.local.get({ enabled: true, captureDownloads: true, captureTypes: DEFAULT_CAPTURE_TYPES, hiddenSites: [], status: null }).then((s) => {
  cur.captureDownloads = s.captureDownloads;
  cur.captureTypes = s.captureTypes;
  renderEnabled(s.enabled !== false);
  renderSites(s.hiddenSites);
  renderStatus(s.status);
});
chrome.storage.onChanged.addListener((c, area) => {
  if (area !== 'local') return;
  if (c.captureDownloads) cur.captureDownloads = c.captureDownloads.newValue;
  if (c.captureTypes) cur.captureTypes = c.captureTypes.newValue || [];
  if (c.captureDownloads || c.captureTypes) renderCapture();
  if (c.enabled) renderEnabled(c.enabled.newValue !== false);
  if (c.hiddenSites) renderSites(c.hiddenSites.newValue || []);
  if (c.status) renderStatus(c.status.newValue);
});
// Opening this page asks the app again (and picks up a switch changed in the app).
void send({ type: 'refresh' });

// ---------------------------------------------------------------- updates (asked of the app)

let poll = 0;
let lastAction = null;
function renderUpdate(r) {
  const btn = $('upd-check');
  const act = $('upd-act');
  const bar = $('upd-bar');
  if (!r?.ok || !r.update) {
    const code = r?.error?.code;
    $('upd-line').textContent =
      code === 'NOT_CONNECTED' || code === 'NOT_INSTALLED'
        ? 'Set Downloader up for this browser first (Settings › Browser extension in the app).'
        : 'Couldn’t reach Downloader. Try again in a moment.';
    btn.disabled = false;
    act.hidden = true;
    bar.hidden = true;
    return;
  }
  const u = r.update;
  $('upd-line').textContent = u.line;
  btn.disabled = !!u.busy;
  btn.textContent = u.busy ? 'Checking…' : 'Check for updates';
  if (u.state === 'downloading') btn.textContent = 'Downloading…';
  bar.hidden = u.percent == null;
  if (u.percent != null) bar.firstElementChild.style.width = `${Math.round(u.percent)}%`;
  lastAction = u.action ? u : null;
  act.hidden = !u.action;
  act.textContent = u.actionLabel || '';
  clearTimeout(poll);
  if (u.busy) poll = setTimeout(() => void send({ type: 'updates', action: 'status' }).then(renderUpdate), 1500);
}
$('upd-check').addEventListener('click', () => {
  $('upd-check').disabled = true;
  $('upd-check').textContent = 'Checking…';
  $('upd-line').textContent = 'Asking Downloader to check for a new version…';
  void send({ type: 'updates', action: 'check' }).then(renderUpdate);
});
$('upd-act').addEventListener('click', () => {
  if (!lastAction) return;
  if (lastAction.action === 'website' && lastAction.url) window.open(lastAction.url, '_blank', 'noopener');
  else void send({ type: 'updates', action: lastAction.action }).then(renderUpdate);
});
// Show where things stand without starting the app.
chrome.storage.local.get({ status: null }).then((s) => {
  if (s.status?.ok && s.status.appRunning) void send({ type: 'updates', action: 'status' }).then(renderUpdate);
});
