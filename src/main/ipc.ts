import path from 'node:path';
import fs from 'node:fs';
import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { folderFor, type Browser, type CloseChoice, type JobError, type ProbeResult, type Result, type Settings } from '@shared/types';
import { AppError, type JobManager } from './jobs/JobManager';
import type { SettingsStore } from './settings';
import { settingsPatchSchema } from './settings';
import type { Aria2Daemon } from './aria2/daemon';
import { probeFtp, probeHttp } from './probe';
import { routeLink } from './probeParse';
import { log } from './log';
import type { CaptureManager } from './capture/session';
import { verifyBrowser } from './capture/browsers';
import type { Engines } from './ytdlp/ytdlp';
import { getDefaults, setDefaults } from './defaults';
import type { TelegramService } from './telegram/service';
import type { Updates } from './updates';
import type { ExtensionState } from './extension/state';
import type { BrowserDownloads } from './extension/downloads';

export interface IpcDeps {
  jobs: JobManager;
  settings: SettingsStore;
  daemon: Aria2Daemon;
  capture: CaptureManager;
  engines: Engines;
  telegram: TelegramService;
  updates: Updates;
  extension: ExtensionState;
  browserDl: BrowserDownloads;
  openBrowserPage: (exe: string, url: string) => void;
  getWindow: () => BrowserWindow | undefined;
  onCloseChoice: (choice: CloseChoice) => void;
  onSettingsChanged: (prev: Settings, next: Settings) => void;
  quit: () => void;
  takePendingLink: () => string | null;
  firstRunAsk: () => Promise<boolean>;
  firstRunDone: () => void;
  appInfo: () => { platform: string; version: string; isMac: boolean };
}

const id = z.string().uuid();
const headers = z.array(z.string().max(8192).regex(/^[A-Za-z0-9-]+\s*:/)).max(50);
const jobKind = z.enum(['file', 'torrent', 'metalink', 'media']);
const linkUrl = z.string().min(1).max(65_536);

const addSchema = z
  .object({
    url: linkUrl,
    kind: jobKind,
    dir: z.string().max(4096).optional(),
    filename: z.string().max(1024).optional(),
    probeId: z.string().uuid().optional(),
    resumable: z.boolean().optional(),
    size: z.number().nonnegative().nullable().optional(),
    force: z.boolean().optional(),
    media: z.object({ sessionId: z.string().uuid(), itemId: z.string().max(32), quality: z.string().max(32), name: z.string().max(240).optional() }).strict().optional(),
    /** V5.1: a row of the "Download from your browser" popup; the URL and cookies stay in the main process. */
    browserDl: z.object({ itemId: z.string().uuid() }).strict().optional(),
    options: z
      .object({
        connections: z.number().int().min(1).max(200).optional(),
        speedLimitKBps: z.number().int().min(1).max(10_000_000).optional(),
        headers: headers.optional(),
        selectFiles: z.array(z.number().int().min(1)).max(100_000).optional(),
        overwrite: z.boolean().optional()
      })
      .strict()
      .optional()
  })
  .strict();

const probeOpts = z.object({ headers: headers.optional(), dir: z.string().max(4096).optional() }).strict().optional();

const ALLOWED_EXTERNAL = /^(https:\/\/|windowsdefender:|x-apple\.systempreferences:)/i;

function toError(e: unknown): JobError {
  if (e instanceof AppError) return e.toJobError();
  return { code: 'UNKNOWN', message: e instanceof Error ? e.message : String(e) };
}

async function wrap<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    if (!(e instanceof AppError)) log.warn('ipc handler failed', e);
    return { ok: false, error: toError(e) };
  }
}

export function registerIpc(d: IpcDeps): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL;

  /** Only the app's own page may call privileged handlers. */
  const trusted = (e: IpcMainInvokeEvent) => {
    const url = e.senderFrame?.url ?? '';
    return devUrl ? url.startsWith(devUrl) : url.startsWith('file://');
  };

  const handle = <S extends z.ZodType<unknown[]>, R>(channel: string, schema: S | null, fn: (...args: z.output<S>) => R | Promise<R>) => {
    ipcMain.handle(channel, async (e, ...raw) => {
      if (!trusted(e)) throw new Error('Untrusted sender');
      const args = (schema ? schema.parse(raw) : []) as z.output<S>;
      return fn(...args);
    });
  };

  // ---- jobs
  handle('job:probe', z.tuple([linkUrl, probeOpts]), (url, opts) =>
    wrap<ProbeResult>(async () => {
      const route = routeLink(url);
      const s = d.settings.get();
      if (route === 'torrent') return d.jobs.probeTorrent(url.trim(), opts?.dir || folderFor(s, 'torrent'));
      if (route === 'metalink') {
        const local = !/^[a-z]+:\/\//i.test(url);
        const name = path.basename(url.split(/[?#]/)[0]);
        if (local && !d.jobs.allowedLocal.has(url)) throw new AppError('PROBE_FAILED', 'Choose the file with a dialog first.');
        return { kind: 'metalink', url, filename: name.replace(/\.(meta4|metalink)$/i, ''), resumable: true, size: null, protocol: 'METALINK' };
      }
      if (route === 'ftp') return probeFtp(url);
      if (route === 'http') {
        const res = await probeHttp(url, opts?.headers);
        if (!res.error && res.filename) {
          const dir = opts?.dir || folderFor(s, 'normal');
          const target = path.join(dir, res.filename);
          res.exists = fs.existsSync(target) && !fs.existsSync(`${target}.aria2`);
        }
        return res;
      }
      throw new AppError('PROBE_FAILED', 'Links need to start with http://, https://, ftp://, sftp:// or magnet:');
    })
  );
  handle('job:add', z.tuple([addSchema]), (req) =>
    wrap(async () => {
      if (req.browserDl) {
        const b = d.browserDl.get(req.browserDl.itemId);
        if (!b) throw new AppError('PROBE_FAILED', 'This download is no longer in the list.');
        const job = await d.jobs.add({
          url: b.url,
          kind: 'file',
          dir: req.dir,
          filename: b.item.name,
          resumable: b.item.resumable ?? undefined,
          size: b.item.size ?? undefined,
          force: req.force,
          options: b.headers.length ? { headers: b.headers } : {}
        });
        d.browserDl.remove(req.browserDl.itemId);
        return job;
      }
      if (req.kind !== 'media') return d.jobs.add(req);
      // Video jobs: the URL and captured headers come from the main process's own session, never the renderer.
      const m = req.media;
      const item = m && d.capture.item(m.sessionId, m.itemId);
      if (!m || !item) throw new AppError('PROBE_FAILED', 'This list of videos has closed. Fetch the page again.');
      return d.jobs.addMedia(item, m.quality, req.dir, { name: m.name });
    })
  );
  handle('job:pause', z.tuple([id]), (i) => wrap(() => d.jobs.pause(i)));
  handle('job:resume', z.tuple([id]), (i) => wrap(() => d.jobs.resume(i)));
  handle('job:retry', z.tuple([id]), (i) => wrap(() => d.jobs.retry(i)));
  handle('job:cancel', z.tuple([id, z.boolean()]), (i, del) => wrap(() => d.jobs.cancel(i, del)));
  handle('job:cancelMany', z.tuple([z.array(id).max(100_000), z.boolean()]), (ids, del) => wrap(() => d.jobs.cancelMany(ids, del)));
  // V4.1: drag-to-reorder. The target is a job id, not an index, so a list that changed meanwhile can't misplace it.
  const moveTarget = z.union([z.object({ start: z.literal(true) }).strict(), z.object({ before: id.nullable() }).strict()]);
  handle('job:move', z.tuple([id, moveTarget]), (i, target) => wrap(() => d.jobs.move(i, target)));
  handle('job:undoMove', z.tuple([z.string().uuid()]), (moveId) => wrap(() => d.jobs.undoMove(moveId)));
  handle('job:setConnections', z.tuple([id, z.number().int().min(1).max(200)]), (i, n) => wrap(() => d.jobs.setConnections(i, n)));
  const tabSchema = z.enum(['torrent', 'normal', 'videos', 'telegram']);
  handle('job:pauseAll', z.tuple([tabSchema]), (tab) => wrap(() => d.jobs.pauseAll(tab)));
  handle('job:resumeAll', z.tuple([tabSchema]), (tab) => wrap(() => d.jobs.resumeAll(tab)));
  handle('job:clearCompleted', z.tuple([z.enum(['torrent', 'normal', 'videos', 'telegram'])]), (tab) => wrap(() => d.jobs.clearCompleted(tab)));
  handle('job:list', null, () => d.jobs.list().map((j) => ({ ...j, options: { ...j.options, headers: undefined } })));
  handle('job:reveal', z.tuple([id]), (i) => {
    const job = d.jobs.list().find((j) => j.id === i);
    if (!job) return;
    const target = job.files[0] ?? (job.outName ? path.join(job.dir, job.outName) : undefined);
    if (target && fs.existsSync(target)) shell.showItemInFolder(target);
    else void shell.openPath(job.dir);
  });

  // ---- settings
  handle('settings:get', null, () => d.settings.get());
  handle('settings:set', z.tuple([settingsPatchSchema]), (patch) => {
    const prev = d.settings.get();
    const next = d.settings.update(patch as Partial<Settings>);
    d.onSettingsChanged(prev, next);
    return next;
  });

  // ---- dialogs
  handle('dialog:pickFolder', z.tuple([z.string().max(4096).optional()]), async (start) => {
    const win = d.getWindow();
    const opts: Electron.OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'], defaultPath: start };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  handle('dialog:pickTorrent', null, async () => {
    const win = d.getWindow();
    const opts: Electron.OpenDialogOptions = {
      properties: ['openFile'],
      filters: [
        { name: 'Torrent or Metalink', extensions: ['torrent', 'metalink', 'meta4'] },
        { name: 'All files', extensions: ['*'] }
      ]
    };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    const file = r.canceled ? null : (r.filePaths[0] ?? null);
    if (file) d.jobs.allowedLocal.add(file);
    return file;
  });

  // ---- V2: video capture
  const browserId = z.string().min(1).max(64);
  const iconCache = new Map<string, string>();
  const exeIcon = async (exe: string) => {
    if (!iconCache.has(exe)) iconCache.set(exe, (await app.getFileIcon(exe, { size: 'normal' })).toDataURL());
    return iconCache.get(exe);
  };
  handle('capture:browsers', null, () => d.capture.browsersWithIcons(exeIcon));
  handle('capture:addBrowser', null, async (): Promise<Browser | { error: 'NOT_CHROMIUM' } | null> => {
    const win = d.getWindow();
    const opts: Electron.OpenDialogOptions = {
      title: 'Choose a Chromium-based browser',
      properties: ['openFile'],
      filters: process.platform === 'win32' ? [{ name: 'Programs', extensions: ['exe'] }] : []
    };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    let file = r.canceled ? undefined : r.filePaths[0];
    if (!file) return null;
    // A macOS .app bundle: use the executable inside it.
    if (process.platform === 'darwin' && file.endsWith('.app')) file = path.join(file, 'Contents', 'MacOS', path.basename(file, '.app'));
    const known = d.settings.get().customBrowsers.find((b) => path.resolve(b.path) === path.resolve(file!));
    if (known) return { ...known, custom: true, icon: await exeIcon(known.path).catch(() => undefined) };
    const ok = await verifyBrowser(file);
    if (!ok) return { error: 'NOT_CHROMIUM' };
    d.settings.update({ customBrowsers: [...d.settings.get().customBrowsers, ok] });
    return { ...ok, custom: true, icon: await exeIcon(ok.path).catch(() => undefined) };
  });
  handle('capture:removeBrowser', z.tuple([browserId]), (bid) => {
    const s = d.settings.get();
    d.settings.update({ customBrowsers: s.customBrowsers.filter((b) => b.id !== bid), captureBrowser: s.captureBrowser === bid ? '' : s.captureBrowser });
    return d.settings.get();
  });
  handle('capture:start', z.tuple([z.object({ url: z.string().min(1).max(8192), browserId }).strict()]), (req) => d.capture.start(req.url, req.browserId));
  handle('capture:fetchLink', z.tuple([z.object({ url: z.string().min(1).max(8192), playlist: z.boolean().optional() }).strict()]), (req) =>
    d.capture.fetchLink(req.url, req.playlist)
  );
  handle('capture:end', z.tuple([z.string().uuid()]), (sid) => d.capture.end(sid));
  handle('capture:discard', z.tuple([z.string().uuid()]), (sid) => d.capture.discard(sid));
  handle('capture:current', null, () => d.capture.current());
  handle('capture:clearData', null, () => d.capture.clearData());
  handle('engines:status', null, () => d.engines.status());

  // ---- V3: Telegram
  const tg = d.telegram;
  handle('telegram:status', null, () => tg.status());
  handle('telegram:loginQr', null, () => void tg.loginQr());
  handle('telegram:loginPhone', z.tuple([z.string().min(5).max(32).regex(/^[+\d\s()-]+$/)]), (phone) => void tg.loginPhone(phone));
  handle('telegram:resendCode', null, () => tg.resendCode());
  handle('telegram:submitCode', z.tuple([z.string().min(1).max(16)]), (code) => tg.submitCode(code));
  // The cloud password passes through once for sign-in and is never stored or logged.
  handle('telegram:submitPassword', z.tuple([z.string().min(1).max(256)]), (pw) => tg.submitPassword(pw));
  handle('telegram:cancelLogin', null, () => tg.cancelLogin());
  handle('telegram:logout', null, () => tg.logout());
  handle('telegram:chats', null, () => wrap(() => tg.listChats()));
  handle('telegram:setDropGroup', z.tuple([z.string().min(3).max(64)]), (key) => wrap(async () => tg.setDropGroup(key)));
  handle('telegram:fetch', z.tuple([z.number().min(1).max(720)]), (hours) => wrap(() => tg.fetch(hours)));
  handle('telegram:closeFetch', z.tuple([z.string().uuid()]), (fid) => tg.closeFetch(fid));
  handle(
    'telegram:add',
    z.tuple([
      z
        .object({
          fetchId: z.string().uuid(),
          picks: z.array(z.object({ itemId: z.string().max(80), quality: z.string().max(32).optional() }).strict()).max(2000),
          dir: z.string().min(1).max(4096)
        })
        .strict()
    ]),
    (req) => wrap(() => tg.add(req))
  );
  handle('engines:checkYtdlp', null, () => d.engines.checkNow());

  // ---- engine
  handle('engine:status', null, () => d.daemon.status);
  handle('engine:restart', null, () => d.daemon.restart());
  handle('engine:openLog', null, async () => {
    if (fs.existsSync(d.daemon.logFile)) await shell.openPath(d.daemon.logFile);
    else await shell.openPath(path.dirname(d.daemon.logFile));
  });
  handle('engine:logTail', null, () => d.daemon.readLogTail(20));

  // ---- app / window
  handle('app:info', null, () => d.appInfo());
  // ---- V4: app updates
  handle('updates:get', null, () => d.updates.status());
  handle('updates:check', null, () => d.updates.check(true));
  handle('updates:download', null, () => d.updates.download());
  handle('updates:cancel', null, () => d.updates.cancel());
  handle('updates:later', null, () => d.updates.later());
  handle('updates:restart', null, () => d.updates.restart());

  // V5: Settings › Browser extension.
  handle('extension:status', null, () => d.extension.status());
  handle('extension:setEnabled', z.tuple([z.boolean()]), async (on) => {
    d.extension.setEnabled(on);
    return d.extension.status();
  });
  handle('extension:openPage', z.tuple([z.enum(['chrome', 'edge', 'brave', 'vivaldi', 'chromium'])]), (b) =>
    d.extension.openPage(b, d.openBrowserPage)
  );
  handle(
    'extension:setCapture',
    z.tuple([z.object({ captureDownloads: z.boolean().optional(), captureTypes: z.array(z.string().max(20)).max(200).optional() }).strict()]),
    async (patch) => {
      d.extension.setCapture(patch);
      return d.extension.status();
    }
  );
  handle('bdl:list', null, () => d.browserDl.list());
  handle('bdl:close', null, () => d.browserDl.clear());
  handle('extension:openFolder', null, async () => {
    const st = await d.extension.status();
    await shell.openPath(st.folder);
  });
  handle('app:closeChoice', z.tuple([z.enum(['hide', 'quit', 'cancel'])]), (c) => d.onCloseChoice(c));
  handle('app:quit', null, () => d.quit());
  handle('app:takePendingLink', null, () => d.takePendingLink());
  // ---- magnet: links / .torrent files
  handle('defaults:get', null, () => getDefaults());
  handle('defaults:set', z.tuple([z.object({ magnet: z.boolean().optional(), torrent: z.boolean().optional() }).strict()]), (w) => setDefaults(w));
  handle('firstRun:ask', null, () => d.firstRunAsk());
  handle('firstRun:done', null, () => d.firstRunDone());
  handle('app:openExternal', z.tuple([z.string().max(2048)]), async (url) => {
    if (ALLOWED_EXTERNAL.test(url)) await shell.openExternal(url);
  });
  handle('win:minimize', null, () => d.getWindow()?.minimize());
  handle('win:toggleMaximize', null, () => {
    const w = d.getWindow();
    if (!w) return;
    if (w.isMaximized()) w.unmaximize();
    else w.maximize();
  });
  handle('win:isMaximized', null, () => !!d.getWindow()?.isMaximized());
  handle('win:close', null, () => d.getWindow()?.close());
}
