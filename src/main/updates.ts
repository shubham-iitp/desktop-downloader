// V4: app updates through electron-updater, with GitHub Releases as the feed.
//
// Nothing installs on its own: a new version downloads in the background (or on Download update)
// and installs on Restart now, or when the app quits (autoInstallOnAppQuit). Hide to tray never
// installs. The renderer only shows the UpdateStatus it is sent.

import { app } from 'electron';
import type { AppUpdater, CancellationToken, UpdateInfo } from 'electron-updater';
import type { Settings, UpdateProgress, UpdateState, UpdateStatus } from '@shared/types';
import { releaseNoteBullets, shouldAutoCheck } from '@shared/updates';
import type { Db } from './db';
import type { SettingsStore } from './settings';
import { log } from './log';

const OWNER = 'shubham-iitp';
const REPO = 'desktop-downloader';
const RELEASES = `https://github.com/${OWNER}/${REPO}/releases`;

/** First automatic check after launch, once startup work has settled. */
const LAUNCH_CHECK_DELAY = 15_000;
/** How often the daily check looks at the clock. */
const TICK = 3_600_000;

const KEY_LAST_CHECKED = 'updatesLastChecked';
/** Written when an update is downloaded; read on the next launch to show "Updated to X". */
const KEY_PENDING = 'pendingUpdate';
/** Jobs that were running when Restart now was clicked; resumed after the restart whatever the settings say. */
const KEY_RESUME = 'resumeAfterUpdate';

interface PendingUpdate {
  from: string;
  to: string;
  /** Restart now was clicked (not just a normal quit). */
  restart: boolean;
  notes: string[];
  releaseDate?: string;
  sizeBytes?: number;
}

interface Hooks {
  /** Ids of jobs downloading or waiting to (they resume after the restart). */
  liveJobIds: () => string[];
  /** Quits the app the normal way (its cleanup stops every engine), then the update installs. */
  quit: () => void;
}

type Own = Omit<UpdateStatus, 'currentVersion' | 'canInstall' | 'websiteUrl' | 'releaseUrl'>;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** electron-updater's release notes: HTML from GitHub, or a list of per-version notes. */
function notesOf(info: UpdateInfo): string[] {
  const n = info.releaseNotes;
  if (Array.isArray(n)) return releaseNoteBullets(n.find((x) => x.version === info.version)?.note ?? n[0]?.note);
  return releaseNoteBullets(n);
}

export class Updates {
  private st: Own = { state: 'idle' };
  private updater?: AppUpdater;
  private loading?: Promise<AppUpdater | undefined>;
  private token?: CancellationToken;
  private cancelled = false;
  private lastAttempt = 0;
  private lastProgressSent = 0;
  private timer?: NodeJS.Timeout;
  /** Restart now: install once the quit cleanup has finished. */
  private installOnExit = false;
  /** The portable exe and Linux .deb can't replace themselves: they only report a new version. */
  readonly canInstall: boolean;

  constructor(
    private db: Db,
    private settings: SettingsStore,
    private send: (s: UpdateStatus) => void,
    private hooks: Hooks
  ) {
    const portable = !!process.env.PORTABLE_EXECUTABLE_FILE;
    const deb = process.platform === 'linux' && !process.env.APPIMAGE;
    this.canInstall = app.isPackaged && !portable && !deb;
    this.st.lastChecked = db.getSetting<string>(KEY_LAST_CHECKED) ?? undefined;
  }

  /**
   * Call once at startup, before jobs load. Turns a finished (or failed) Restart now into the
   * "Updated to X" or "couldn't be installed" screen, and returns the ids of jobs to resume.
   */
  takeLaunchState(): string[] {
    const pending = this.db.getSetting<PendingUpdate | null>(KEY_PENDING);
    const resume = this.db.getSetting<string[] | null>(KEY_RESUME) ?? [];
    if (pending) this.db.setSetting(KEY_PENDING, null);
    if (resume.length) this.db.setSetting(KEY_RESUME, null);
    const now = app.getVersion();
    if (pending && now === pending.to) {
      this.st = {
        ...this.st,
        state: 'updated',
        newVersion: pending.to,
        releaseNotes: pending.notes,
        releaseDate: pending.releaseDate,
        sizeBytes: pending.sizeBytes,
        showOnLaunch: pending.restart
      };
      log.info(`updated ${pending.from} → ${pending.to}`);
    } else if (pending?.restart && now === pending.from) {
      this.st = { ...this.st, state: 'failed', error: `The update couldn’t be installed. You’re still on ${now}.`, showOnLaunch: true };
      log.warn(`update to ${pending.to} didn't install; still on ${now}`);
    }
    return resume;
  }

  /** Launch check (when on) and the daily check while the app is open. */
  start(): void {
    this.lastAttempt = Date.now();
    if (this.settings.get().checkUpdatesOnLaunch && this.st.state !== 'updated') {
      setTimeout(() => void this.check(false), LAUNCH_CHECK_DELAY);
    }
    this.timer = setInterval(() => {
      if (shouldAutoCheck(this.st.state, this.settings.get().checkUpdatesOnLaunch, this.lastAttempt, Date.now())) void this.check(false);
    }, TICK);
    this.timer.unref?.();
  }

  status(): UpdateStatus {
    const version = app.getVersion();
    return {
      ...this.st,
      currentVersion: version,
      canInstall: this.canInstall,
      websiteUrl: `${RELEASES}/latest`,
      releaseUrl: `${RELEASES}/tag/v${version}`
    };
  }

  applySettings(prev: Settings, next: Settings): void {
    // Turned on while an update is waiting to be downloaded: start it now.
    if (!prev.autoDownloadUpdates && next.autoDownloadUpdates && this.st.state === 'available') void this.download();
  }

  /** Check again / Try again (manual) or the launch / daily check. */
  async check(manual: boolean): Promise<void> {
    const s = this.st.state;
    if (s === 'checking' || s === 'downloading' || s === 'ready' || s === 'readyLater' || s === 'restarting') return;
    if (!manual && s === 'later') return;
    this.lastAttempt = Date.now();
    this.set({ state: 'checking', error: undefined, showOnLaunch: false });
    const u = await this.load();
    if (!u) {
      this.set({
        state: 'failed',
        error: app.isPackaged ? 'The updater couldn’t start. You can download the new version from the website instead.' : 'Updates work only in the installed app.'
      });
      return;
    }
    try {
      const r = await u.checkForUpdates();
      if (!r) throw new Error('updater inactive');
      const now = new Date().toISOString();
      this.db.setSetting(KEY_LAST_CHECKED, now);
      if (!r.isUpdateAvailable) {
        this.set({ state: 'upToDate', lastChecked: now, newVersion: undefined, releaseNotes: undefined, progress: undefined });
        return;
      }
      const info = r.updateInfo;
      this.set({
        state: 'available',
        lastChecked: now,
        newVersion: info.version,
        releaseNotes: notesOf(info),
        releaseDate: info.releaseDate,
        sizeBytes: info.files?.[0]?.size,
        progress: undefined
      });
      if (this.canInstall && this.settings.get().autoDownloadUpdates) void this.download();
    } catch (e) {
      log.warn('update check failed', message(e));
      this.set({ state: 'failed', error: undefined });
    }
  }

  /** Download update / Try again after a failed download. A retry downloads the file again. */
  async download(): Promise<void> {
    const s = this.st.state;
    if (!this.canInstall || !this.updater || !this.st.newVersion) return;
    if (s !== 'available' && s !== 'later' && s !== 'downloadFailed') return;
    const mod = await import('electron-updater');
    const { CancellationToken } = (mod as unknown as { default?: typeof mod }).default ?? mod;
    this.token = new CancellationToken();
    this.cancelled = false;
    this.set({ state: 'downloading', progress: { percent: 0, transferred: 0, total: this.st.sizeBytes ?? 0, bytesPerSecond: 0 } });
    try {
      await this.updater.downloadUpdate(this.token);
      if (this.st.state !== 'downloading') return;
      this.set({ state: 'ready', progress: undefined });
      this.savePending(false);
    } catch (e) {
      if (this.cancelled) {
        this.set({ state: 'available', progress: undefined });
        return;
      }
      log.warn('update download failed', message(e));
      this.set({ state: 'downloadFailed' });
    }
  }

  cancel(): void {
    if (this.st.state !== 'downloading') return;
    this.cancelled = true;
    this.token?.cancel();
  }

  /** Not now (available → later) or Restart later (ready → readyLater). */
  later(): void {
    if (this.st.state === 'available') this.set({ state: 'later' });
    else if (this.st.state === 'ready') this.set({ state: 'readyLater' });
  }

  /** Restart now: remember the running jobs, quit the normal way, install, relaunch. */
  restart(): void {
    if (this.st.state !== 'ready' && this.st.state !== 'readyLater') return;
    this.set({ state: 'restarting' });
    this.db.setSetting(KEY_RESUME, this.hooks.liveJobIds());
    this.savePending(true);
    this.installOnExit = true;
    this.hooks.quit();
  }

  /** True while Restart now is quitting the app (the window stays up showing Restarting…). */
  get restarting(): boolean {
    return this.installOnExit;
  }

  /**
   * Called by the quit cleanup once every engine has stopped (aria2c's files are free).
   * Restart now: runs the installer silently and relaunches. Otherwise a downloaded update
   * installs through autoInstallOnAppQuit as the app quits.
   * Returns false when the app should quit on its own.
   */
  installNow(): boolean {
    if (!this.installOnExit || !this.updater) return false;
    try {
      // Quits the app itself once the installer has started. If it couldn't start, it only logs an
      // error: quit anyway, and the next launch says the update wasn't installed.
      this.updater.quitAndInstall(true, true);
      setTimeout(() => app.quit(), 3000);
      return true;
    } catch (e) {
      log.error('quitAndInstall failed', e);
      return false;
    }
  }

  private savePending(restart: boolean): void {
    if (!this.st.newVersion) return;
    const p: PendingUpdate = {
      from: app.getVersion(),
      to: this.st.newVersion,
      restart,
      notes: this.st.releaseNotes ?? [],
      releaseDate: this.st.releaseDate,
      sizeBytes: this.st.sizeBytes
    };
    this.db.setSetting(KEY_PENDING, p);
  }

  private set(patch: Partial<Own> & { state?: UpdateState }): void {
    this.st = { ...this.st, ...patch };
    this.lastProgressSent = Date.now();
    this.send(this.status());
  }

  private onProgress(p: UpdateProgress): void {
    if (this.st.state !== 'downloading') return;
    this.st.progress = { percent: p.percent, transferred: p.transferred, total: p.total, bytesPerSecond: p.bytesPerSecond };
    // A few updates a second are plenty for the bar.
    if (p.percent < 100 && Date.now() - this.lastProgressSent < 250) return;
    this.lastProgressSent = Date.now();
    this.send(this.status());
  }

  /** electron-updater is loaded on first use, not at startup. */
  private load(): Promise<AppUpdater | undefined> {
    if (!app.isPackaged) return Promise.resolve(undefined);
    this.loading ??= (async () => {
      try {
        // electron-updater is CommonJS and exports autoUpdater through a getter, which import()
        // doesn't see as a named export (it comes back undefined): read it off module.exports.
        const mod = await import('electron-updater');
        const { autoUpdater } = (mod as unknown as { default?: typeof mod }).default ?? mod;
        if (!autoUpdater) throw new Error('electron-updater has no autoUpdater');
        autoUpdater.logger = { info: (m) => log.info('updater:', m), warn: (m) => log.warn('updater:', m), error: (m) => log.error('updater:', m), debug: () => {} };
        // Downloads are started here (Download update, or the setting), so Cancel always has a token.
        autoUpdater.autoDownload = false;
        autoUpdater.autoInstallOnAppQuit = this.canInstall;
        autoUpdater.allowPrerelease = false;
        autoUpdater.allowDowngrade = false;
        // The portable exe may have no app-update.yml: point it at the feed directly.
        if (!this.canInstall) autoUpdater.setFeedURL({ provider: 'github', owner: OWNER, repo: REPO });
        autoUpdater.on('download-progress', (p: UpdateProgress) => this.onProgress(p));
        // Failures are handled where checkForUpdates / downloadUpdate reject; an unhandled 'error' event would throw.
        autoUpdater.on('error', (e: Error) => log.warn('updater error', message(e)));
        this.updater = autoUpdater;
        return autoUpdater;
      } catch (e) {
        log.warn('electron-updater unavailable', e);
        this.loading = undefined;
        return undefined;
      }
    })();
    return this.loading;
  }
}
