import path from 'node:path';
import { app, BrowserWindow, Menu, nativeTheme, Notification, session, shell } from 'electron';
import type { AppCommand, CloseChoice, Job, Settings } from '@shared/types';
import { aria2cPath, binDir } from './bin';
import { Db } from './db';
import { SettingsStore } from './settings';
import { Aria2Daemon } from './aria2/daemon';
import { JobManager } from './jobs/JobManager';
import { registerIpc } from './ipc';
import { AppTray, appIcon } from './tray';
import { log, setLogDir } from './log';
import { fetchTorrentFile } from './probe';
import { CaptureManager } from './capture/session';
import { Engines, scanPage } from './ytdlp/ytdlp';
import { clearInstallerAsk, installerAsks, noMagnetHandler, setDefaults } from './defaults';
import { TelegramService } from './telegram/service';
import { Updates } from './updates';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { bridgeDir, setupExtension } from './extension/setup';
import { ExtensionState } from './extension/state';
import { startBridgeServer } from './extension/server';
import { BrowserDownloads } from './extension/downloads';
import { probeHttp } from './probe';
import { detectBrowsers } from './capture/browsers';
import { extensionUpdateSummary } from '@shared/updates';

// Development only: a separate profile (queue, settings, session) so a dev run never
// touches the installed app's data or collides with its single-instance lock.
if (!app.isPackaged && process.env.DD_USER_DATA) app.setPath('userData', process.env.DD_USER_DATA);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// After the single-instance check, so a second copy that quits at once doesn't write to it.
setLogDir(path.join(app.getPath('userData'), 'logs'));
log.info(`Desktop Downloader ${app.getVersion()} starting`);

const startHidden = process.argv.includes('--hidden');
/** Milliseconds since the process started, for the startup timing log. */
const ms = () => `${Math.round(process.uptime() * 1000)} ms`;

/** A .torrent file passed on the command line (double-clicked in Explorer / a file manager). */
function torrentFileFrom(argv: string[]): string | undefined {
  const f = argv.slice(1).find((a) => /\.torrent$/i.test(a) && !a.startsWith('-'));
  try {
    return f && fs.statSync(f).isFile() ? path.resolve(f) : undefined;
  } catch {
    return undefined;
  }
}

/** A magnet link passed on the command line (Windows/Linux protocol launch). Only magnet: is accepted. */
function magnetFrom(argv: string[]): string | undefined {
  const link = argv.find((a) => /^magnet:\?/i.test(a));
  return link && link.length <= 65_536 ? link : undefined;
}

// A magnet link that arrived before the window could take it (cold start).
let pendingLink: string | undefined = magnetFrom(process.argv) ?? torrentFileFrom(process.argv);
/** Fresh install (or first run of the portable exe): ask about magnet links / .torrent files. */
let askDefaults = false;
let askReady: Promise<void> = Promise.resolve();
let win: BrowserWindow | undefined;
let quitting = false;
/** Cleanup after Quit has started (the window is already hidden). */
let shuttingDown = false;
/** Launched again during that cleanup: relaunch when it's done. */
let relaunchAfterQuit = false;
/** A link that came with that launch, passed on to the relaunched copy. */
let pendingLinkOnRelaunch: string | undefined;
let shutdownDone = false;

const db = new Db(app.getPath('userData'));
const settings = new SettingsStore(db);
const daemon = new Aria2Daemon({ bin: aria2cPath(), userData: app.getPath('userData') }, () => settings.get());

const notifier = {
  done(job: Job) {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: 'Download finished', body: job.title, icon: appIcon() });
    n.on('click', () => {
      const f = job.files[0];
      if (f) shell.showItemInFolder(f);
      else void shell.openPath(job.dir);
    });
    n.show();
  },
  failed(job: Job) {
    if (!Notification.isSupported()) return;
    new Notification({ title: 'Download failed', body: `${job.title}\n${job.error?.message ?? ''}`, icon: appIcon() }).show();
  }
};

const jobs = new JobManager(db, settings, notifier, () => daemon.readLogTail(200), fetchTorrentFile, (p) => shell.trashItem(p));

// V2: Fetch videos (capture sessions) and the yt-dlp / ffmpeg / Deno engines.
const capture = new CaptureManager(app.getPath('userData'), settings);
const engines = new Engines(
  () => db.getSetting<number>('ytdlpLastCheck') ?? 0,
  (t) => db.setSetting('ytdlpLastCheck', t),
  (s) => send('engines:update', s)
);
let lastExtractorCheck = 0;
jobs.setMediaServices({
  rescan: (pageUrl, cookieFile) => scanPage(pageUrl, cookieFile),
  // A yt-dlp extractor error is often fixed by a newer yt-dlp: check, at most hourly.
  checkYtdlp: () => {
    if (Date.now() - lastExtractorCheck < 3_600_000) return;
    lastExtractorCheck = Date.now();
    void engines.checkNow().catch(() => {});
  },
  cookieInUse: (f) => capture.cookieInUse(f)
});
// V3: Telegram (the user's own account). Telegram files download through the signed-in client.
const telegram = new TelegramService(db, settings, {
  add: (req) => jobs.add(req, { fromTelegram: true }),
  addMedia: (item, quality, dir) => jobs.addMedia(item, quality, dir, { fromTelegram: true }),
  addTelegram: (file, dir) => jobs.addTelegram(file, dir),
  allowLocal: (file) => jobs.allowedLocal.add(file),
  telegramSignedOut: () => void jobs.telegramSignedOut(),
  telegramSignedIn: () => jobs.telegramSignedIn()
}, app.getPath('userData'));
jobs.setTelegram(telegram, () => telegram.sessionEnded());
telegram.on('status', (s) => send('telegram:status', s));
telegram.on('fetch', (u) => send('telegram:fetch', u));
let lastPhase = '';
capture.on('update', (u: { phase: string } | null) => {
  send('capture:update', u);
  // Session ended (window closed or End session): bring Downloader forward for "Videos found".
  if (u && u.phase === 'scanning' && lastPhase === 'browsing') showWindow();
  lastPhase = u?.phase ?? '';
});

// V5: the browser extension (Settings › Browser extension) and its helper's pipe.
const extension = new ExtensionState(app.getPath('userData'), app.getVersion(), () =>
  detectBrowsers(settings.get().customBrowsers ?? []).then((list) => list.map((b) => ({ id: b.id, path: b.path })))
);
extension.on('change', () => void extension.status().then((st) => send('extension:status', st)));
// V5.1: downloads taken over from browsers ("Download from your browser").
const browserDl = new BrowserDownloads((url, headers) => probeHttp(url, headers));
browserDl.on('update', (list) => send('bdl:update', list));

/** Download was clicked in a browser: Downloader comes forward, above the browser, until it's used. */
function bringForward() {
  showWindow();
  if (!win || win.isDestroyed()) return;
  const w = win;
  w.setAlwaysOnTop(true);
  w.moveTop();
  const off = () => {
    if (!w.isDestroyed()) w.setAlwaysOnTop(false);
  };
  w.once('focus', off);
  setTimeout(off, 8000);
}

/** The helper doesn't start the app while an update installs (it would block the installer). */
function markUpdating() {
  const f = path.join(bridgeDir(app.getPath('userData')), 'app.json');
  try {
    const cur = JSON.parse(fs.readFileSync(f, 'utf8'));
    fs.writeFileSync(f, JSON.stringify({ ...cur, updatingSince: Date.now() }, null, 2));
  } catch {
    /* no extension set up */
  }
}

async function startExtension() {
  if (process.platform !== 'win32') return;
  const userData = app.getPath('userData');
  const portable = process.env.PORTABLE_EXECUTABLE_FILE;
  // The helper adds --hidden: started for the extension, the window opens only for the popup.
  const launch = app.isPackaged
    ? { exe: portable || process.execPath, args: [] }
    : { exe: process.execPath, args: [app.getAppPath()], env: process.env.DD_USER_DATA ? { DD_USER_DATA: process.env.DD_USER_DATA } : undefined };
  const { secret, pipe } = await setupExtension({
    userData,
    bundledExtension: app.isPackaged ? path.join(process.resourcesPath, 'extension') : path.join(app.getAppPath(), 'dist', 'extension'),
    bundledBridge: path.join(binDir, 'downloader-bridge.exe'),
    launch,
    version: app.getVersion()
  });
  startBridgeServer(pipe, secret, {
    hello: (browser, v) => extension.hello(browser, v),
    settingsChanged: () => extension.notify(),
    capture: (m) => {
      capture.fromExtension(m);
      bringForward();
    },
    browserDownload: (m) => {
      browserDl.add(m);
      bringForward();
    },
    updates: async (action) => {
      if (action === 'check') await Promise.race([updates.check(true), new Promise((r) => setTimeout(r, 15_000))]);
      else if (action === 'download') void updates.download();
      else if (action === 'restart') updates.restart();
      return extensionUpdateSummary(updates.status());
    }
  });
  extension.watch();
}

// V4: app updates (Settings › Updates).
const updates = new Updates(db, settings, (s) => send('updates:status', s), {
  liveJobIds: () => jobs.liveIds(),
  quit: () => app.quit()
});

const tray = new AppTray({
  show: () => showWindow(),
  pauseAll: () => void jobs.pauseAll().then(() => tray.refresh()),
  resumeAll: () => void jobs.resumeAll().then(() => tray.refresh()),
  quit: () => app.quit(), // explicit quit: no prompt
  counts: () => {
    const c = jobs.counts();
    return { ...c, anyRunning: c.active + c.queued > 0 };
  }
});

function send(channel: string, ...args: unknown[]) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function sendCommand(cmd: AppCommand) {
  send('app:command', cmd);
}

/** Brings the window forward and hands it a magnet link to show in the Torrent tab. */
function openLink(link: string) {
  if (!/^magnet:/i.test(link)) jobs.allowedLocal.add(link); // a .torrent file the user opened
  showWindow();
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) send('app:openLink', link);
  else pendingLink = link; // the renderer collects it with app:takePendingLink once loaded
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

/** Settings flag that records the first-launch question was answered (per install type). */
function askFlag(): string {
  return process.env.PORTABLE_EXECUTABLE_FILE ? 'defaultsAskedPortable' : 'defaultsAsked';
}

function backgroundFor(s: Settings): string {
  const dark = s.theme === 'dark' || (s.theme === 'system' && nativeTheme.shouldUseDarkColors);
  return dark ? '#121212' : '#F5F5F5';
}

function createWindow() {
  const isMac = process.platform === 'darwin';
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    show: false,
    frame: isMac, // custom title bar on Windows/Linux, as in the design
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    backgroundColor: backgroundFor(settings.get()),
    icon: appIcon(),
    title: 'Downloader',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https:')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  // Electron has no context menu by default: give text fields the usual Cut / Copy / Paste.
  win.webContents.on('context-menu', (_e, params) => {
    const f = params.editFlags;
    const items: Electron.MenuItemConstructorOptions[] = params.isEditable
      ? [
          { role: 'undo', enabled: f.canUndo },
          { role: 'redo', enabled: f.canRedo },
          { type: 'separator' },
          { role: 'cut', enabled: f.canCut },
          { role: 'copy', enabled: f.canCopy },
          { role: 'paste', enabled: f.canPaste },
          { type: 'separator' },
          { role: 'selectAll', enabled: f.canSelectAll }
        ]
      : params.selectionText.trim()
        ? [{ role: 'copy' }]
        : [];
    if (items.length && win) Menu.buildFromTemplate(items).popup({ window: win });
  });

  win.once('ready-to-show', () => {
    log.info(`timing: window ready ${ms()}`);
    if (!startHidden || pendingLink) win?.show();
  });

  // The close button asks Hide to tray / Quit / Cancel (the app's own dialog) only while something is
  // downloading or waiting to; with nothing in progress it just quits.
  // The title bar shows Maximize or Restore.
  win.on('maximize', () => send('win:maximized', true));
  win.on('unmaximize', () => send('win:maximized', false));
  win.on('close', (e) => {
    if (quitting) return; // explicit quit: no prompt
    e.preventDefault();
    if (!win?.isVisible()) return;
    const c = jobs.counts();
    if (c.active + c.queued > 0) sendCommand('ask-close');
    else app.quit();
  });

  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void win.loadFile(path.join(__dirname, '../renderer/index.html'));
}

function onCloseChoice(choice: CloseChoice) {
  if (choice === 'hide') {
    win?.hide();
    tray.notifyFirstHide(settings.getFlag('hideNotified'), () => settings.setFlag('hideNotified', true));
  } else if (choice === 'quit') {
    app.quit();
  }
}

function onSettingsChanged(prev: Settings, next: Settings) {
  void jobs.applySettings(prev, next);
  if (prev.startOnLogin !== next.startOnLogin) applyLoginItem(next.startOnLogin);
  if (prev.theme !== next.theme) nativeTheme.themeSource = next.theme;
  updates.applySettings(prev, next);
}

function applyLoginItem(on: boolean) {
  if (process.platform === 'linux') return; // no login items API; users add an autostart entry
  app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] });
}

function buildMenu() {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null); // the renderer draws its own File menu and handles shortcuts
    return;
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { label: 'Settings…', accelerator: 'Cmd+,', click: () => (showWindow(), sendCommand('settings')) },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { type: 'separator' },
          { label: 'Quit Downloader', accelerator: 'Cmd+Q', click: () => app.quit() }
        ]
      },
      {
        label: 'File',
        submenu: [
          { label: 'Open .torrent file…', accelerator: 'Cmd+O', click: () => (showWindow(), sendCommand('open-torrent')) },
          { type: 'separator' },
          { role: 'close' }
        ]
      },
      { role: 'editMenu' },
      { role: 'windowMenu' }
    ])
  );
}

// ---- engine wiring
daemon.on('status', (s) => send('engine:status', s));
daemon.on('ready', (client) => void jobs.attach(client).then(() => tray.refresh()));
daemon.on('event', (e) => void jobs.onEvent(e).then(() => tray.refresh()));
daemon.on('status', (s) => {
  if (s.state !== 'running') jobs.detach();
});
jobs.on('update', (updates) => {
  send('job:update', updates);
  tray.refresh();
});

registerIpc({
  jobs,
  settings,
  daemon,
  capture,
  engines,
  telegram,
  updates,
  extension,
  browserDl,
  openBrowserPage: (exe: string, url: string) => {
    spawn(exe, [url], { detached: true, stdio: 'ignore' }).on('error', (e) => log.warn('extension: opening the browser failed', e)).unref();
  },
  getWindow: () => win,
  onCloseChoice,
  onSettingsChanged,
  quit: () => app.quit(),
  takePendingLink: () => {
    const link = pendingLink;
    pendingLink = undefined;
    if (link && !/^magnet:/i.test(link)) jobs.allowedLocal.add(link);
    return link ?? null;
  },
  firstRunAsk: () => askReady.then(() => askDefaults),
  firstRunDone: () => {
    askDefaults = false;
    settings.setFlag(askFlag(), true);
    settings.setFlag('defaultsUpgradeChecked', true);
    void clearInstallerAsk();
  },
  appInfo: () => ({ platform: process.platform, version: app.getVersion(), isMac: process.platform === 'darwin' })
});

// Clicking a magnet link while the app runs starts a second instance; it forwards argv here.
app.on('second-instance', (_e, argv) => {
  if (shuttingDown) {
    relaunchAfterQuit = true;
    const link = magnetFrom(argv) ?? torrentFileFrom(argv);
    if (link) pendingLinkOnRelaunch = link;
    return;
  }
  const link = magnetFrom(argv) ?? torrentFileFrom(argv);
  if (link) openLink(link);
  else showWindow();
});
// macOS delivers protocol launches as open-url (before or after ready).
app.on('open-url', (e, url) => {
  e.preventDefault();
  if (!/^magnet:\?/i.test(url)) return;
  if (app.isReady()) openLink(url);
  else pendingLink = url;
});
// macOS: a .torrent file opened from Finder.
app.on('open-file', (e, file) => {
  if (!/\.torrent$/i.test(file)) return;
  e.preventDefault();
  if (app.isReady()) openLink(file);
  else pendingLink = file;
});
app.on('activate', () => showWindow());
app.on('window-all-closed', () => {
  /* keep running in the tray */
});

app.on('before-quit', (e) => {
  quitting = true;
  if (shutdownDone) return;
  e.preventDefault();
  if (shuttingDown) return;
  shuttingDown = true;
  // Gone from the screen at once; the cleanup below finishes out of sight. Restart now keeps
  // the window up on "Restarting…" until the installer takes over.
  if (!updates.restarting) for (const w of BrowserWindow.getAllWindows()) w.hide();
  tray.destroy();
  void (async () => {
    try {
      const t0 = Date.now();
      await capture.shutdown();
      const t1 = Date.now();
      // Telegram downloads stop first (their .part files stay); then the client disconnects.
      // Anything still downloading? aria2c's graceful stop (~4 s) writes their resume files;
      // with nothing running the session is saved and aria2c is stopped straight away.
      const busy = jobs.counts();
      await jobs.shutdown();
      await telegram.shutdown();
      const t2 = Date.now();
      await daemon.stop(busy.active + busy.queued === 0);
      log.info(`timing: quit capture ${t1 - t0} ms, jobs ${t2 - t1} ms, engine ${Date.now() - t2} ms`);
    } catch (err) {
      log.error('shutdown failed', err);
    }
    shutdownDone = true;
    db.close();
    // Downloader was launched again while it was quitting: start fresh once this copy is gone.
    if (relaunchAfterQuit) {
      const args = process.argv.slice(1).filter((a) => a !== '--hidden' && !/^magnet:/i.test(a) && !/\.torrent$/i.test(a));
      app.relaunch({ args: pendingLinkOnRelaunch ? [...args, pendingLinkOnRelaunch] : args });
    }
    // Restart now: every engine has stopped, so the installer can replace aria2c and the rest.
    // quitAndInstall quits the app itself; a normal quit installs a downloaded update on the way out.
    // A downloaded update installs as the app quits (Restart now, or a normal quit).
    if (['ready', 'readyLater', 'restarting'].includes(updates.status().state)) markUpdating();
    if (!updates.installNow()) app.quit();
  })();
});

app.whenReady().then(async () => {
  log.info(`timing: app ready ${ms()}`);
  app.setAppUserModelId('com.desktopdownloader.app');
  nativeTheme.themeSource = settings.get().theme;
  // The UI needs only clipboard access and notifications.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) =>
    cb(['clipboard-read', 'clipboard-sanitized-write', 'notifications'].includes(permission))
  );
  buildMenu();
  // magnet: links and .torrent files. Asked once, on the first launch after a fresh install
  // (the installer leaves a marker; an update doesn't), or on the portable exe's first run.
  // Updates never ask and never take links back. One exception, once: an upgrade from 0.1.x
  // whose registration the old uninstaller removed (nothing handles magnet: at all) gets it back.
  // Runs alongside window creation; the renderer's firstRunAsk waits for it.
  askReady = (async () => {
    const portable = !!process.env.PORTABLE_EXECUTABLE_FILE;
    if (app.isPackaged && (portable ? !settings.getFlag(askFlag()) : await installerAsks())) {
      askDefaults = true;
    } else if (app.isPackaged && !settings.getFlag('defaultsUpgradeChecked')) {
      settings.setFlag('defaultsUpgradeChecked', true);
      const hadIt = settings.getFlag(portable ? 'magnetRegisteredPortable' : 'magnetRegistered');
      if (hadIt && noMagnetHandler()) void setDefaults({ magnet: true }).catch((e) => log.warn('defaults restore failed', e));
      else if (hadIt) void setDefaults({}).catch(() => {}); // lists Downloader in Default apps
    } else if (!app.isPackaged && process.env.DD_FIRST_RUN === '1') {
      askDefaults = true; // development: show the first-launch dialog (it registers nothing)
    }
  })().catch((e) => log.warn('first-run check failed', e));
  // After Restart now installed an update, the jobs that were running resume whatever the settings say.
  jobs.load(updates.takeLaunchState());
  jobs.startMedia(); // video jobs don't wait for aria2
  // Telegram: reconnect a saved session in the background, then its queued jobs start.
  void telegram.checkSession().then(() => {
    if (!telegram.signedIn()) void jobs.telegramSignedOut(); // queued Telegram jobs show "Sign in again"
    else jobs.startTelegram();
  });
  tray.create();
  createWindow();
  void startExtension().catch((e) => log.warn('extension: setup failed', e));
  engines.maybeAutoUpdate();
  log.info(`timing: window created ${ms()}`);
  await daemon.start();
  log.info(`timing: engine started ${ms()}`);
  updates.start();
});
