import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  folderFor,
  tabOf,
  type AddJobRequest,
  type ErrorCode,
  type Job,
  type JobError,
  type JobStatus,
  type JobUpdate,
  type MoveResult,
  type MoveTarget,
  type ProbeResult,
  type Settings,
  type Tab,
  type TelegramRef
} from '@shared/types';
import { canTransition } from '@shared/jobState';
import { byRank, groupOf, isRanked, isRunning, planMove, queueNumber, rankOf, tabSections, type SlotGroup } from '@shared/queueOrder';
import { AUTO_RETRY_CODES, RETRY_BACKOFF_MS, TELEGRAM_BUSY_BACKOFF_MS, friendlyError, mapAria2Error } from '@shared/errors';
import { toAria2Limit } from '@shared/limits';
import type { Aria2Client, Aria2Event } from '../aria2/client';
import type { Db } from '../db';
import { globalAria2Options, type SettingsStore } from '../settings';
import { fitFilename, freeName, nameStem, sanitizeFilename, videoOnDisk } from '../probeParse';
import { log } from '../log';
import { infoHashFromMagnet, infoHashFromTorrent } from '../torrentHash';
import { MediaRunner, VIDEO_SLOTS, videoBase, YTDLP_RESERVE } from '../ytdlp/runner';
import { qualityExt, qualityTag, ytdlpQualities, type YtInfo } from '../capture/classify';
import type { ResolvedItem } from '../capture/session';
import { partPath, TelegramRunner, type TelegramSource } from '../telegram/engine';

interface A2File {
  index: string;
  path: string;
  length: string;
  selected?: string;
}

interface A2Status {
  gid: string;
  status: 'active' | 'waiting' | 'paused' | 'error' | 'complete' | 'removed';
  totalLength?: string;
  completedLength?: string;
  downloadSpeed?: string;
  uploadSpeed?: string;
  connections?: string;
  numSeeders?: string;
  followedBy?: string[];
  errorCode?: string;
  errorMessage?: string;
  files?: A2File[];
  bittorrent?: { info?: { name?: string } };
  seeder?: string;
  infoHash?: string;
}

const POLL_KEYS = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'uploadSpeed', 'connections', 'numSeeders'];
const FULL_KEYS = [...POLL_KEYS, 'followedBy', 'errorCode', 'errorMessage', 'files', 'bittorrent', 'seeder', 'infoHash'];

/** What Undo needs to put a queue move back. */
interface MoveSnapshot {
  id: string;
  /** Every ranked job's rank before the move. */
  orders: Map<string, number | undefined>;
  started: string[];
  stopped: string[];
  /** The moved job was paused: Undo leaves it paused again. */
  wasPaused: string[];
}

/** Whole-number percent done, or null when the size is unknown. */
function percent(j: Job): number | null {
  return j.totalBytes && j.totalBytes > 0 ? Math.min(100, Math.floor((j.doneBytes / j.totalBytes) * 100)) : null;
}

export interface Notifier {
  done(job: Job): void;
  failed(job: Job): void;
}

export class AppError extends Error {
  constructor(
    public code: ErrorCode,
    message: string
  ) {
    super(message);
  }
  toJobError(): JobError {
    return { code: this.code, message: this.message };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isRemote = (url: string) => /^(https?|s?ftp|magnet):/i.test(url);
const isTorrentUrl = (url: string) => /^https?:\/\//i.test(url) && /\.torrent$/i.test(url.split(/[?#]/)[0]);
const isVideo = (j: Job) => j.engine === 'ytdlp';
const isTg = (j: Job) => j.engine === 'telegram';
/** yt-dlp and Telegram jobs never touch aria2. */
const offAria2 = (j: Job) => j.engine === 'ytdlp' || j.engine === 'telegram';
/** Statuses that hold a download slot. */
const running = (s: JobStatus) => s === 'active' || s === 'postprocessing';

/** Extra services video jobs need: re-scanning a page after a 403, and a yt-dlp update check. */
export interface MediaServices {
  rescan(pageUrl: string, cookieFile?: string): Promise<YtInfo[]>;
  checkYtdlp(): void;
  /** True while a capture session (or its open popup) still writes or needs this cookies file. */
  cookieInUse(file: string): boolean;
}

/** "~210 MB" / "48 MB" / "1.6 GB" from a popup quality option, in bytes. */
function parseSize(s: string): number | null {
  const m = s.match(/([\d.]+)\s*(B|KB|MB|GB|TB)/i);
  if (!m) return null;
  const mult = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 }[m[2].toUpperCase() as 'B'];
  return Math.round(parseFloat(m[1]) * mult);
}

/**
 * Owns every job and maps each to an aria2 GID. aria2 reports into it; the renderer
 * only ever sees Job objects (pushed as batched `update` events).
 */
export class JobManager extends EventEmitter {
  private jobs = new Map<string, Job>();
  private byGid = new Map<string, string>();
  private probes = new Map<string, string>(); // probeId → gid (paused torrent awaiting file choice)
  private client?: Aria2Client;
  private pollTimer?: NodeJS.Timeout;
  private polling = false;
  private flushTimer?: NodeJS.Timeout;
  private dirty = new Set<string>();
  private removedIds = new Set<string>();
  private persistTimer?: NodeJS.Timeout;
  private persistDirty = new Set<string>();
  private retryTimers = new Map<string, NodeJS.Timeout>();
  /** Local .torrent / .metalink paths the user picked through a native dialog. */
  readonly allowedLocal = new Set<string>();
  private firstAttach = true;
  /** Jobs that were running when Restart now installed an update: they resume whatever resumeOnLaunch says. */
  private resumeAfterUpdate = new Set<string>();
  private media: MediaRunner;
  private services?: MediaServices;
  private tg?: TelegramRunner;
  /** Called when a Telegram download finds the session gone (revoked, logged out elsewhere). */
  private onTgSignedOut?: () => void;
  /** V4.1: the last queue move, kept so it can be undone (only the last one can). */
  private lastMove?: MoveSnapshot;
  /** aria2 jobs being paused only to change places: their pause isn't the user's. */
  private shuffling = new Set<string>();
  private orderSyncTimer?: NodeJS.Timeout;
  /** Serialises moves, so a second drop waits for the first to reach the engines. */
  private moveChain: Promise<unknown> = Promise.resolve();

  constructor(
    private db: Db,
    private settings: SettingsStore,
    private notifier: Notifier,
    private logTail: () => string,
    private fetchTorrent: (url: string) => Promise<Buffer>,
    /** Moves a file to the Recycle Bin / Trash (shell.trashItem in the app). */
    private trashItem: (p: string) => Promise<void> = async (p) => fs.rmSync(p, { force: true })
  ) {
    super();
    this.media = new MediaRunner({
      list: () => this.list(),
      progress: (job) => {
        if (job.speed > 0) job.retries = 0; // bytes arrived: the next failure gets its full set of retries
        this.markDirty(job);
      },
      started: (job) => this.setStatus(job, 'active'),
      postprocessing: (job, note) => {
        job.postNote = note;
        job.speed = 0;
        job.eta = null;
        this.setStatus(job, 'postprocessing');
        this.markDirty(job, true);
      },
      finished: (job, file) => {
        job.postNote = undefined;
        if (file) {
          job.files = [file];
          job.title = path.basename(file);
          job.outName = job.title;
        }
        // The finished file's real size (estimates and merged streams never add up exactly).
        let size = 0;
        try {
          size = file ? fs.statSync(file).size : 0;
        } catch {
          /* moved already */
        }
        if (size) job.totalBytes = job.doneBytes = size;
        else if (job.doneBytes) job.totalBytes = Math.max(job.totalBytes ?? 0, job.doneBytes);
        this.complete(job);
      },
      failed: (job, code, message, detail) => void this.failVideo(job, code, message, detail)
    });
  }

  setMediaServices(m: MediaServices): void {
    this.services = m;
  }

  /** V3: the Telegram engine reads files through the signed-in client. */
  setTelegram(source: TelegramSource, onSignedOut: () => void): void {
    this.onTgSignedOut = onSignedOut;
    this.tg = new TelegramRunner(source, {
      slots: () => this.settings.get().telegramParallel,
      list: () => this.list(),
      existsPolicy: () => this.settings.get().ifExists,
      progress: (job) => {
        job.retries = 0; // bytes arrived: the next failure gets its full set of retries
        this.markDirty(job);
      },
      started: (job) => {
        job.waitUntil = undefined;
        this.setStatus(job, 'active');
        this.markDirty(job, true);
      },
      renamed: (job) => this.markDirty(job, true),
      waiting: (job, seconds) => {
        job.waitUntil = Date.now() + seconds * 1000;
        job.speed = 0;
        job.eta = null;
        this.markDirty(job, true);
      },
      finished: (job, file, skipped) => {
        job.waitUntil = undefined;
        job.files = [file];
        job.skipped = skipped || undefined;
        if (skipped) job.doneBytes = 0;
        this.complete(job, !skipped);
      },
      failed: (job, code, message, detail) => this.failTelegram(job, code, message, detail),
      signedOut: () => this.onTgSignedOut?.()
    });
  }

  /** Telegram jobs start once signed in. */
  startTelegram(): void {
    this.tg?.schedule();
  }

  /**
   * One Telegram file becomes one job on the Telegram tab. It keeps the group and message id, so a
   * fresh file reference can be read after a restart.
   */
  async addTelegram(file: { ref: TelegramRef; name: string; size: number; mime?: string }, dirIn?: string): Promise<Job> {
    const s = this.settings.get();
    const dir = path.resolve(dirIn || folderFor(s, 'telegram'));
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
    } catch {
      throw new AppError('DISK_ERROR', `Can't write to ${dir}. Pick another folder.`);
    }
    const name = freeName(dir, sanitizeFilename(file.name) || 'telegram-file', this.busyName(dir, false), '.part'.length);
    const dup = [...this.jobs.values()].find(
      (j) => isTg(j) && j.telegram?.msgId === file.ref.msgId && j.telegram.peer.id === file.ref.peer.id && j.status !== 'completed'
    );
    if (dup) throw new AppError('FILE_EXISTS', `“${dup.title}” is already in your queue.`);
    const now = Date.now();
    const job: Job = {
      id: crypto.randomUUID(),
      kind: 'telegram',
      url: `telegram:${file.ref.peer.id}/${file.ref.msgId}`,
      title: name,
      outName: name,
      status: 'queued',
      dir,
      files: [],
      totalBytes: file.size,
      doneBytes: 0,
      speed: 0,
      uploadSpeed: 0,
      eta: null,
      connections: 1,
      resumable: true,
      host: 'Telegram',
      engine: 'telegram',
      telegram: file.ref,
      options: {},
      createdAt: now,
      updatedAt: now
    };
    this.jobs.set(job.id, job);
    this.markDirty(job, true);
    this.tg?.schedule();
    return job;
  }

  /** The Telegram session ended: unfinished Telegram jobs pause with "Sign in again to continue". */
  async telegramSignedOut(): Promise<void> {
    for (const j of this.list()) {
      if (!isTg(j) || j.status === 'completed' || j.status === 'cancelled') continue;
      await this.tg?.stop(j.id);
      clearTimeout(this.retryTimers.get(j.id));
      this.retryTimers.delete(j.id);
      j.signedOut = true;
      j.waitUntil = undefined;
      if (j.status === 'error') this.setStatus(j, 'queued'); // error → paused goes through queued
      this.setStatus(j, 'paused');
      this.markDirty(j, true);
    }
  }

  /** Signed in again: the jobs that paused for it carry on. */
  telegramSignedIn(): void {
    for (const j of this.list()) {
      if (isTg(j) && j.signedOut) {
        j.signedOut = undefined;
        if (j.status === 'paused') this.setStatus(j, 'queued');
        this.markDirty(j, true);
      }
    }
    this.tg?.schedule();
  }

  private failTelegram(job: Job, code: ErrorCode, message: string, detail: string): void {
    if (!this.jobs.has(job.id)) return;
    job.waitUntil = undefined;
    const retries = job.retries ?? 0;
    const error: JobError = { code, message: code === 'NETWORK' || code === 'TELEGRAM_BUSY' ? friendlyError(code) : message, detail };
    const backoff = code === 'TELEGRAM_BUSY' ? TELEGRAM_BUSY_BACKOFF_MS : RETRY_BACKOFF_MS;
    log.warn(`telegram job ${job.id} failed (${code}, retry ${retries} of ${backoff.length}): ${detail}`);
    if ((code === 'NETWORK' || code === 'TELEGRAM_BUSY') && retries < backoff.length) {
      job.retries = retries + 1;
      const wait = backoff[retries];
      this.setError(job, { ...error, message: `${code === 'NETWORK' ? 'Network error' : 'Telegram’s server timed out'} · retrying in ${wait >= 60_000 ? `${wait / 60_000} min` : `${wait / 1000} s`}` }, false);
      this.retryTimers.set(
        job.id,
        setTimeout(() => {
          this.retryTimers.delete(job.id);
          void this.retry(job.id, true).catch((e) => log.warn('auto retry failed', e));
        }, wait)
      );
      return;
    }
    this.setError(job, error);
  }

  /** Starts video jobs (they don't wait for aria2). */
  startMedia(): void {
    this.media.schedule();
  }

  // ---------------------------------------------------------------- lifecycle

  load(resumeAfterUpdate: string[] = []): void {
    this.resumeAfterUpdate = new Set(resumeAfterUpdate);
    for (const job of this.db.loadJobs()) {
      if (job.status === 'probing') continue;
      if (job.status === 'active' || job.status === 'postprocessing') job.status = 'queued'; // until reconciled / re-run
      const hold = !this.settings.get().resumeOnLaunch && !this.resumeAfterUpdate.has(job.id);
      if (offAria2(job) && job.status === 'queued' && hold) job.status = 'paused';
      job.waitUntil = undefined;
      job.postNote = undefined;
      job.speed = 0;
      job.uploadSpeed = 0;
      job.eta = null;
      this.jobs.set(job.id, job);
      if (job.status === 'completed') removeSavedMetadata(job); // left by older versions
    }
    this.pruneHistory();
  }

  /** Called whenever the aria2 daemon (re)connects. */
  async attach(client: Aria2Client): Promise<void> {
    this.client = client;
    this.probes.clear();
    try {
      await this.reconcile(client);
    } catch (e) {
      log.error('reconcile failed', e);
    }
    this.firstAttach = false;
    this.resumeAfterUpdate.clear();
    this.ensurePolling();
  }

  detach(): void {
    this.client = undefined;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    for (const job of this.jobs.values()) {
      if (job.speed || job.uploadSpeed) {
        job.speed = 0;
        job.uploadSpeed = 0;
        job.eta = null;
        this.markDirty(job);
      }
    }
  }

  /** Before quit: keep secrets out of the session file, then let the daemon save it. */
  async shutdown(): Promise<void> {
    for (const t of this.retryTimers.values()) clearTimeout(t);
    if (this.pollTimer) clearInterval(this.pollTimer);
    // yt-dlp jobs resume from their .part files next launch.
    await this.media.shutdown();
    await this.tg?.shutdown(); // Telegram jobs resume from their .part files next launch
    for (const j of this.jobs.values()) if (offAria2(j) && running(j.status)) j.status = 'queued';
    await this.clearProbes();
    const client = this.client;
    if (client?.connected) {
      for (const job of this.jobs.values()) {
        if (job.gid && job.options.headers?.length && ['queued', 'active', 'paused'].includes(job.status)) {
          await client.call('aria2.forceRemove', job.gid).catch(() => {});
          await sleep(100);
          await client.call('aria2.removeDownloadResult', job.gid).catch(() => {});
          job.gid = undefined; // re-added from SQLite with continue=true on next launch
        }
      }
    }
    this.flushPersist(true);
  }

  // ---------------------------------------------------------------- queries

  list(): Job[] {
    return [...this.jobs.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Jobs downloading or waiting to (what Restart now resumes after the update). */
  liveIds(): string[] {
    return this.list()
      .filter((j) => running(j.status) || j.status === 'queued')
      .map((j) => j.id);
  }

  counts(): { active: number; queued: number } {
    let active = 0;
    let queued = 0;
    for (const j of this.jobs.values()) {
      if (running(j.status)) active++;
      else if (j.status === 'queued') queued++;
    }
    return { active, queued };
  }

  // ---------------------------------------------------------------- probe (torrents)

  /**
   * Torrents are added to aria2 paused so the file list can be read with getFiles.
   * Magnets (and .torrent URLs) first fetch metadata; `pause-metadata` holds the
   * follow-up download until the user picks files.
   */
  async probeTorrent(url: string, dir: string): Promise<ProbeResult> {
    const client = this.requireClient();
    await this.clearProbes();
    const probeId = crypto.randomUUID();
    const opts = { dir, 'pause-metadata': 'true' };
    let gid: string;
    let peers: number | undefined;
    const fromBytes = !isRemote(url) || isTorrentUrl(url);
    const bytes = fromBytes ? await this.torrentBytes(url) : undefined;
    const hash = bytes ? infoHashFromTorrent(bytes) : infoHashFromMagnet(url);
    if (hash) {
      const owner = [...this.jobs.values()].find((j) => j.infoHash === hash && j.status !== 'cancelled');
      if (owner) {
        throw new AppError('PROBE_FAILED', `This torrent is already in your queue as “${owner.title}”.`);
      }
      // A copy no job owns (e.g. left over from an earlier session) would make aria2 refuse it.
      const stray = await this.findByInfoHash(hash);
      if (stray) {
        await client.call('aria2.forceRemove', stray.gid).catch(() => {});
        await sleep(250);
        await client.call('aria2.removeDownloadResult', stray.gid).catch(() => {});
      }
    }

    if (bytes) {
      gid = await client.call<string>('aria2.addTorrent', bytes.toString('base64'), [], { ...opts, pause: 'true' });
      this.probes.set(probeId, gid);
    } else {
      const metaGid = await client.call<string>('aria2.addUri', [url], opts);
      this.probes.set(probeId, metaGid);
      const deadline = Date.now() + 60_000;
      let followed: string | undefined;
      while (Date.now() < deadline) {
        await sleep(500);
        if (!this.probes.has(probeId)) throw new AppError('PROBE_FAILED', 'Cancelled');
        const s = await client.call<A2Status>('aria2.tellStatus', metaGid, ['status', 'followedBy', 'connections', 'errorCode', 'errorMessage']);
        peers = Number(s.connections) || peers;
        if (s.status === 'error') {
          await client.call('aria2.removeDownloadResult', metaGid).catch(() => {});
          this.probes.delete(probeId);
          throw new AppError(mapAria2Error(s.errorCode), s.errorMessage || 'Could not fetch the torrent');
        }
        if (s.status === 'complete' && s.followedBy?.length) {
          followed = s.followedBy[0];
          await client.call('aria2.removeDownloadResult', metaGid).catch(() => {});
          break;
        }
      }
      if (!followed) {
        await client.call('aria2.forceRemove', metaGid).catch(() => {});
        this.probes.delete(probeId);
        throw new AppError(
          'PROBE_FAILED',
          'No peers sent the file list within a minute. You can still add the magnet; it starts once metadata arrives.'
        );
      }
      gid = followed;
      this.probes.set(probeId, gid);
    }

    const files = await client.call<A2File[]>('aria2.getFiles', gid);
    const st = await client.call<A2Status>('aria2.tellStatus', gid, ['bittorrent', 'totalLength']);
    const name = sanitizeFilename(st.bittorrent?.info?.name || '') || 'Untitled torrent';
    const root = path.join(dir, name);
    return {
      kind: 'torrent',
      url,
      filename: name,
      size: Number(st.totalLength) || files.reduce((n, f) => n + Number(f.length), 0),
      resumable: true,
      peers,
      probeId,
      files: files.map((f) => {
        const rel = path.relative(root, f.path);
        return { index: Number(f.index), name: rel && !rel.startsWith('..') ? rel : path.basename(f.path), size: Number(f.length) };
      })
    };
  }

  async clearProbes(): Promise<void> {
    const gids = [...this.probes.values()];
    this.probes.clear();
    const client = this.client;
    if (!client?.connected) return;
    for (const gid of gids) {
      await client.call('aria2.forceRemove', gid).catch(() => {});
    }
    if (gids.length) await sleep(200);
    for (const gid of gids) await client.call('aria2.removeDownloadResult', gid).catch(() => {});
  }

  // ---------------------------------------------------------------- commands

  async add(req: AddJobRequest, extra: { fromTelegram?: boolean } = {}): Promise<Job> {
    const s = this.settings.get();
    const tab = tabOf(req.kind);
    const dir = path.resolve(req.dir || folderFor(s, tab));
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
    } catch {
      throw new AppError('DISK_ERROR', `Can't write to ${dir}. Pick another folder.`);
    }
    if (!isRemote(req.url) && !this.allowedLocal.has(req.url)) {
      throw new AppError('PROBE_FAILED', 'Links need to start with http://, https://, ftp://, sftp:// or magnet:');
    }

    let filename = req.filename ? fitFilename(dir, sanitizeFilename(req.filename)) : undefined;
    if (req.kind === 'file' && filename && !req.force) {
      const target = path.join(dir, filename);
      if (fs.existsSync(target) && !fs.existsSync(`${target}.aria2`)) {
        if (s.ifExists === 'skip') throw new AppError('FILE_EXISTS', `${filename} is already in this folder, so it was skipped.`);
        if (s.ifExists === 'ask') throw new AppError('FILE_EXISTS', `${filename} is already in this folder.`);
      }
    }
    // Another download in the queue saves to this name: this one gets a number.
    if (req.kind === 'file' && filename) filename = freeName(dir, filename, this.busyName(dir, false), '.aria2'.length);

    const now = Date.now();
    const resumable = req.resumable ?? true;
    const defaultConns = tab === 'torrent' ? s.peersPerTorrent : resumable ? s.connectionsPerFile : 1;
    const options = { ...req.options };
    const job: Job = {
      id: crypto.randomUUID(),
      kind: req.kind,
      url: req.url,
      title: filename || (req.kind === 'torrent' ? 'Torrent' : 'download'),
      outName: req.kind === 'file' ? filename : undefined,
      status: 'queued',
      dir,
      files: [],
      totalBytes: req.size ?? null,
      doneBytes: 0,
      speed: 0,
      uploadSpeed: 0,
      eta: null,
      connections: options.connections ?? defaultConns,
      resumable,
      host: hostOf(req.url),
      options,
      fromTelegram: extra.fromTelegram || undefined,
      createdAt: now,
      updatedAt: now
    };
    if (req.kind === 'torrent' && options.selectFiles?.length && req.probeId) {
      const n = options.selectFiles.length;
      job.selectionNote = `${n} file${n === 1 ? '' : 's'} selected`;
    }

    const probeGid = req.probeId ? this.probes.get(req.probeId) : undefined;
    this.jobs.set(job.id, job); // before aria2 knows the GID, so early events find the job
    try {
      await this.startNew(job, probeGid, req.probeId);
    } catch (e) {
      this.jobs.delete(job.id);
      if (job.gid) this.byGid.delete(job.gid);
      throw e;
    }
    this.markDirty(job, true);
    this.ensurePolling();
    return job;
  }

  private async startNew(job: Job, probeGid: string | undefined, probeId: string | undefined): Promise<void> {
    const options = job.options;
    const dir = job.dir;
    if (probeGid && probeId) {
      // The paused probe download becomes the job.
      this.probes.delete(probeId);
      const client = this.requireClient();
      const change: Record<string, string> = { dir, 'bt-max-peers': String(job.connections), 'check-integrity': 'true' };
      if (options.selectFiles?.length) {
        change['select-file'] = options.selectFiles.join(',');
        // Unselected files that share a piece get created; don't reserve their full size.
        change['file-allocation'] = 'none';
      }
      await client.call('aria2.changeOption', probeGid, change).catch((e) => log.warn('changeOption on probe', e));
      await client.call('aria2.unpause', probeGid);
      job.gid = probeGid;
      this.byGid.set(probeGid, job.id);
    } else {
      await this.submit(job, {});
    }
  }

  async pause(id: string): Promise<Job> {
    const job = this.get(id);
    if (job.status !== 'active' && job.status !== 'queued') return job;
    if (isVideo(job)) {
      await this.media.stop(job.id);
      this.setStatus(job, 'paused');
      this.media.schedule();
      return job;
    }
    if (isTg(job)) {
      await this.tg?.stop(job.id);
      job.waitUntil = undefined;
      this.setStatus(job, 'paused');
      this.tg?.schedule();
      return job;
    }
    if (job.gid && this.client?.connected) {
      await this.client.call('aria2.pause', job.gid).catch(() => this.client?.call('aria2.forcePause', job.gid!).catch(() => {}));
    }
    this.setStatus(job, 'paused');
    return job;
  }

  async resume(id: string): Promise<Job> {
    const job = this.get(id);
    if (job.status !== 'paused') return job;
    if (isVideo(job)) {
      this.setStatus(job, 'queued');
      this.media.schedule();
      return job;
    }
    if (isTg(job)) {
      if (job.signedOut) throw new AppError('TELEGRAM_SIGNED_OUT', 'Sign in to Telegram again to continue.');
      this.setStatus(job, 'queued');
      this.tg?.schedule();
      return job;
    }
    const client = this.requireClient();
    let ok = false;
    if (job.gid) ok = await client.call('aria2.unpause', job.gid).then(() => true, () => false);
    this.setStatus(job, 'queued');
    if (!ok) await this.submit(job, { continue: true });
    this.ensurePolling();
    return job;
  }

  /**
   * Stops every download (one tab's with `tab`). Waiting ones go first, so a slot freed by a
   * stopped download isn't handed to a waiting one that is about to stop too.
   */
  async pauseAll(tab?: Tab): Promise<void> {
    const mine = this.list().filter((j) => !tab || tabOf(j.kind) === tab).sort(byRank);
    for (const j of mine) if (j.status === 'queued') await this.pause(j.id).catch(() => {});
    for (const j of mine) if (j.status === 'active') await this.pause(j.id).catch(() => {});
  }

  /** Starts every stopped download (one tab's with `tab`) in queue order; the slots limit how many run at once. */
  async resumeAll(tab?: Tab): Promise<void> {
    const mine = this.list().filter((j) => (!tab || tabOf(j.kind) === tab) && j.status === 'paused').sort(byRank);
    for (const j of mine) await this.resume(j.id).catch(() => {});
    if (mine.length) this.scheduleOrderSync();
  }

  async retry(id: string, auto = false): Promise<Job> {
    const job = this.get(id);
    if (job.status !== 'error') return job;
    clearTimeout(this.retryTimers.get(id));
    this.retryTimers.delete(id);
    if (isVideo(job) || isTg(job)) {
      if (!auto) job.retries = 0;
      job.error = undefined;
      this.setStatus(job, 'queued');
      if (isTg(job)) this.tg?.schedule();
      else this.media.schedule();
      return job;
    }
    const client = this.requireClient();
    if (job.gid) {
      this.byGid.delete(job.gid);
      await client.call('aria2.removeDownloadResult', job.gid).catch(() => {});
      job.gid = undefined;
    }
    if (!auto) job.retries = 0;
    job.error = undefined;
    if (!job.resumable) job.doneBytes = 0; // starts over: don't show the old progress while it waits
    this.setStatus(job, 'queued');
    await this.submit(job, { continue: job.resumable });
    this.ensurePolling();
    return job;
  }

  /**
   * Removes a job from the list, stopping it first if needed. With `deleteFiles`, everything
   * it wrote goes to the Recycle Bin / Trash: the file(s), the .aria2 resume file, and for
   * torrents also the unselected files aria2 created because they share pieces with selected ones.
   */
  async cancel(id: string, deleteFiles: boolean): Promise<void> {
    const job = this.get(id);
    clearTimeout(this.retryTimers.get(id));
    this.retryTimers.delete(id);
    const client = this.client;
    let paths = job.files.length ? [...job.files] : job.outName ? [path.join(job.dir, job.outName)] : [];
    if (isVideo(job)) {
      await this.media.stop(job.id);
      // yt-dlp's leftovers: Title [720p].f137.mp4.part, Title [720p].mp4.ytdl, Title [720p].temp.mp4 …
      if (deleteFiles && job.status !== 'completed') paths = [...paths, ...videoPartials(job)];
    }
    if (isTg(job)) {
      await this.tg?.stop(job.id);
      // A skipped job never wrote anything: the file on disk is someone else's.
      if (job.skipped) paths = [];
      else if (job.status !== 'completed') paths = [partPath(job)];
    }
    if (deleteFiles && job.kind === 'torrent') {
      let all = job.torrentFiles ?? [];
      if (job.gid && client?.connected) {
        const live = await client.call<A2File[]>('aria2.getFiles', job.gid).catch(() => [] as A2File[]);
        all = [...all, ...live.map((f) => path.normalize(f.path)).filter((p) => p && !p.startsWith('[METADATA]'))];
      }
      paths = [...new Set([...paths, ...all])];
      paths.push(path.join(job.dir, job.title)); // aria2 names the control file after the torrent: <dir>/<name>.aria2
    }
    if (job.gid && client?.connected) {
      await client.call('aria2.forceRemove', job.gid).catch(() => {});
      await this.waitStopped(job.gid); // aria2 must release the files before they can be moved
      await client.call('aria2.removeDownloadResult', job.gid).catch(() => {});
      this.byGid.delete(job.gid);
    }
    if (deleteFiles) await this.trashPaths(job.dir, paths);
    removeSavedMetadata(job); // re-adding a magnet fetches its metadata again anyway
    if (canTransition(job.status, 'cancelled')) job.status = 'cancelled';
    this.jobs.delete(id);
    this.db.deleteJob(id);
    this.removedIds.add(id);
    this.releaseCookies(job);
    this.scheduleFlush();
    if (isVideo(job)) this.media.schedule();
    if (isTg(job)) this.tg?.schedule();
  }

  /**
   * Removes several jobs. Waiting ones go first, so a slot freed by a running one isn't handed to
   * a job that is about to go too. One that fails doesn't stop the rest.
   */
  async cancelMany(ids: string[], deleteFiles: boolean): Promise<void> {
    const jobs = ids.map((id) => this.jobs.get(id)).filter((j): j is Job => !!j);
    const running = jobs.filter((j) => isRunning(j.status));
    for (const j of [...jobs.filter((x) => !running.includes(x)), ...running]) {
      if (!this.jobs.has(j.id)) continue;
      await this.cancel(j.id, deleteFiles).catch((e) => log.warn('could not remove', j.id, e));
    }
  }

  async clearCompleted(tab: Tab): Promise<void> {
    for (const j of this.list()) if (j.status === 'completed' && tabOf(j.kind) === tab) await this.cancel(j.id, false);
  }

  async setConnections(id: string, n: number): Promise<Job> {
    const job = this.get(id);
    if (offAria2(job)) return job; // yt-dlp picks its own connections; Telegram uses one
    const torrent = job.kind === 'torrent';
    const value = torrent ? Math.max(5, Math.min(200, n)) : Math.max(1, Math.min(job.resumable ? 16 : 1, n));
    job.connections = value;
    job.options = { ...job.options, connections: value };
    if (job.gid && this.client?.connected && job.status !== 'completed') {
      const opts = torrent ? { 'bt-max-peers': String(value) } : { split: String(value), 'max-connection-per-server': String(value) };
      await this.client.call('aria2.changeOption', job.gid, opts).catch((e) => log.warn('changeOption', e));
    }
    this.markDirty(job, true);
    return job;
  }

  /** Applies changed settings to aria2 live (no restart needed). */
  async applySettings(prev: Settings, next: Settings): Promise<void> {
    const a = globalAria2Options(prev);
    const b = { ...globalAria2Options(next), dir: next.dirNormal };
    const changed: Record<string, string> = {};
    for (const [k, v] of Object.entries(b)) if ((a as Record<string, string>)[k] !== v || k === 'dir') changed[k] = v;
    if (prev.dirNormal === next.dirNormal) delete changed.dir;
    if (Object.keys(changed).length && this.client?.connected) {
      await this.client.call('aria2.changeGlobalOption', changed).catch((e) => log.warn('changeGlobalOption', e));
    }
    if (prev.historyKeep !== next.historyKeep) this.pruneHistory();
    if (prev.telegramParallel !== next.telegramParallel) await this.fitTelegram();
  }

  /** The Telegram limit changed: the last downloads over it go back to Up next (progress kept), or waiting ones start. */
  private async fitTelegram(): Promise<void> {
    const over = this.ranked()
      .filter((j) => this.tg?.isRunning(j.id))
      .slice(this.settings.get().telegramParallel);
    for (const j of over) {
      await this.tg?.stop(j.id);
      if (j.status !== 'active') continue; // it finished or failed meanwhile
      j.waitUntil = undefined;
      this.setStatus(j, 'queued');
    }
    this.tg?.schedule();
  }

  // ---------------------------------------------------------------- queue order (V4.1)

  /** Ranked jobs (unfinished and failed), first to run first. */
  private ranked(): Job[] {
    return [...this.jobs.values()].filter((j) => isRanked(j.status)).sort(byRank);
  }

  /** A rank above every ranked job: joins the queue at the top. */
  private topRank(): number {
    const first = this.ranked()[0];
    return first ? rankOf(first) - 1024 : Date.now();
  }

  /**
   * Drag-to-reorder: puts a job at the top (Starts now) or before another job in Up next.
   * Moves run one at a time; each one replaces the move Undo would restore.
   */
  move(id: string, target: MoveTarget): Promise<MoveResult> {
    const next = this.moveChain.then(() => this.doMove(id, target));
    this.moveChain = next.catch(() => {});
    return next;
  }

  private async doMove(id: string, target: MoveTarget): Promise<MoveResult> {
    const job = this.get(id);
    const group = groupOf(job);
    const items = this.ranked();
    const plan = planMove(
      items.map((j) => ({ id: j.id, tab: tabOf(j.kind), group: groupOf(j), status: j.status })),
      id,
      target,
      await this.hasFreeSlot(group)
    );
    if (!plan) return { moveId: null, message: '' };
    if (isTg(job) && job.signedOut && plan.start.includes(job.id)) {
      throw new AppError('TELEGRAM_SIGNED_OUT', 'Sign in to Telegram again to start this download.');
    }

    const snapshot: MoveSnapshot = {
      id: crypto.randomUUID(),
      orders: new Map(items.map((j) => [j.id, j.order])),
      started: plan.start,
      stopped: plan.stop,
      wasPaused: job.status === 'paused' ? [job.id] : []
    };
    const pctBefore = new Map(plan.stop.map((sid) => [sid, percent(this.jobs.get(sid)!)]));
    plan.order.forEach((jid, i) => {
      const j = this.jobs.get(jid);
      if (j) j.order = i * 1024;
    });
    // A plain reorder shows at once. One that starts or stops a download waits for the engine,
    // or the window would briefly show the new order with the old running/waiting split.
    if (!plan.start.length && !plan.stop.length) this.showOrder(items);
    try {
      await this.applyRunning(
        group,
        plan.start.map((jid) => this.get(jid)),
        plan.stop.map((jid) => this.get(jid)),
        new Set()
      );
    } catch (e) {
      log.warn('queue move failed', e);
      for (const [jid, o] of snapshot.orders) {
        const j = this.jobs.get(jid);
        if (j) j.order = o;
      }
      this.persistOrder(items);
      this.scheduleOrderSync();
      throw new AppError('UNKNOWN', `Couldn’t move ${job.title}.`);
    }
    this.persistOrder(items);
    this.lastMove = snapshot;

    // The message names what happened, in the words of the tile.
    const upNext = tabSections(this.list(), tabOf(job.kind)).upNext;
    const n = queueNumber(upNext, job.id);
    const stoppedJob = plan.stop.map((sid) => this.jobs.get(sid)).find((j) => j && j.id !== job.id);
    const at = (sid: string) => {
      const p = pctBefore.get(sid);
      return p == null ? '' : ` at ${p}%`;
    };
    let message: string;
    if (plan.start.includes(job.id)) {
      message = `${job.title} started.`;
      if (stoppedJob) message += ` ${stoppedJob.title} stopped${at(stoppedJob.id)} and is now #1; it carries on from there next.`;
    } else if (plan.stop.includes(job.id)) {
      message = `${job.title} stopped${at(job.id)} and is now #${n}.`;
    } else if (job.status === 'paused') {
      message = `${job.title} moved. It stays paused until you resume it.`;
    } else {
      message = `${job.title} is now #${n}.${n === 1 ? ' It starts as soon as a slot frees up.' : ''}`;
    }
    return { moveId: snapshot.id, message };
  }

  /** Undo: puts back the order and, after a Starts now drop, stops the dropped job and resumes the displaced one. */
  undoMove(moveId: string): Promise<MoveResult> {
    const next = this.moveChain.then(() => this.doUndo(moveId));
    this.moveChain = next.catch(() => {});
    return next;
  }

  private async doUndo(moveId: string): Promise<MoveResult> {
    const m = this.lastMove;
    if (!m || m.id !== moveId) throw new AppError('UNKNOWN', 'Only the last move can be undone.');
    this.lastMove = undefined;
    const touched: Job[] = [];
    for (const [jid, o] of m.orders) {
      const j = this.jobs.get(jid);
      if (j && isRanked(j.status)) {
        j.order = o;
        touched.push(j);
      }
    }
    // What the move started stops again; what it stopped starts again (if they're still around).
    const stop = m.started.map((jid) => this.jobs.get(jid)).filter((j): j is Job => !!j && j.status === 'active');
    const start = m.stopped
      .map((jid) => this.jobs.get(jid))
      .filter((j): j is Job => !!j && (j.status === 'queued' || j.status === 'paused'));
    if (start.length) {
      // They held a slot before the move: put them first so the engine picks them.
      let top = this.topRank();
      for (const j of [...start].reverse()) j.order = top -= 1024;
    }
    const group = (stop[0] ?? start[0]) ? groupOf(stop[0] ?? start[0]) : undefined;
    if (group) {
      try {
        await this.applyRunning(group, start, stop, new Set(m.wasPaused));
      } catch (e) {
        log.warn('undo move failed', e);
        throw new AppError('UNKNOWN', 'Couldn’t undo the move.');
      }
    }
    this.persistOrder(touched);
    this.scheduleOrderSync();
    return { moveId: null, message: '' };
  }

  /** Whether a job of this group would start right away. */
  private async hasFreeSlot(group: SlotGroup): Promise<boolean> {
    if (group === 'ytdlp') return this.media.busy < VIDEO_SLOTS;
    if (group === 'telegram') return !this.tg || this.tg.busy < this.settings.get().telegramParallel;
    const client = this.client;
    if (!client?.connected) return true;
    // aria2 counts seeding torrents against max-concurrent-downloads too, so ask it.
    const active = await client.call<A2Status[]>('aria2.tellActive', ['gid']).catch(() => [] as A2Status[]);
    return active.length < this.settings.get().maxConcurrent;
  }

  /**
   * Swaps which jobs hold slots: `stop` jobs stop (progress kept) and wait, `start` jobs start.
   * Every job's `order` is already set, so the engines pick the right ones.
   */
  private async applyRunning(group: SlotGroup, start: Job[], stop: Job[], pauseAfter: Set<string>): Promise<void> {
    if (group !== 'aria2') {
      const runner = group === 'ytdlp' ? this.media : this.tg;
      for (const j of stop) {
        await runner?.stop(j.id);
        j.waitUntil = undefined;
        this.setStatus(j, pauseAfter.has(j.id) ? 'paused' : 'queued');
      }
      for (const j of start) if (j.status === 'paused') this.setStatus(j, 'queued');
      runner?.schedule();
      return;
    }
    if (!start.length && !stop.length) {
      await this.syncOrder();
      return;
    }
    const client = this.requireClient();
    for (const j of start) {
      if (j.status !== 'paused') continue;
      const ok = j.gid ? await client.call('aria2.unpause', j.gid).then(() => true, () => false) : false;
      this.setStatus(j, 'queued');
      if (!ok) await this.submit(j, { continue: true });
    }
    await this.syncOrder(); // the jobs to start are first in aria2's waiting list now
    for (const j of stop) {
      if (!j.gid) continue;
      this.shuffling.add(j.id);
      await client.call('aria2.forcePause', j.gid);
    }
    try {
      if (stop.length) {
        // aria2 hands the freed slots to the head of its waiting list; wait for that before the stopped jobs rejoin it.
        await this.waitFor(stop.map((j) => j.gid).filter((g): g is string => !!g), (s) => s === 'paused');
        await this.waitFor(start.map((j) => j.gid).filter((g): g is string => !!g), (s) => s === 'active');
      }
      for (const j of stop) {
        if (!j.gid) continue;
        if (pauseAfter.has(j.id)) {
          this.setStatus(j, 'paused');
        } else {
          await client.call('aria2.unpause', j.gid);
          this.setStatus(j, 'queued');
        }
        j.speed = 0;
        j.eta = null;
      }
      await this.syncOrder();
    } finally {
      for (const j of stop) this.shuffling.delete(j.id);
    }
    this.ensurePolling();
  }

  /** Polls aria2 until every gid's status passes `ok` (max ~4 s). */
  private async waitFor(gids: string[], ok: (s: A2Status['status']) => boolean): Promise<void> {
    const client = this.client;
    for (let i = 0; i < 20 && client?.connected && gids.length; i++) {
      const res = await Promise.all(gids.map((g) => client.call<A2Status>('aria2.tellStatus', g, ['status']).catch(() => undefined)));
      if (res.every((s) => !s || ok(s.status) || s.status === 'complete' || s.status === 'error' || s.status === 'removed')) return;
      await sleep(200);
    }
  }

  /** Saves new ranks now, in one transaction, so the order survives a restart; and sends them to the window. */
  private persistOrder(jobs: Job[]): void {
    const live = jobs.filter((j) => this.jobs.has(j.id));
    if (!live.length) return;
    const now = Date.now();
    for (const j of live) {
      j.updatedAt = now;
      this.dirty.add(j.id);
      this.persistDirty.delete(j.id);
    }
    this.db.saveJobs(live);
    this.scheduleFlush();
  }

  /** Sends new ranks to the window now, before the engines catch up. */
  private showOrder(jobs: Job[]): void {
    for (const j of jobs) if (this.jobs.has(j.id)) this.dirty.add(j.id);
    this.scheduleFlush();
  }

  private scheduleOrderSync(): void {
    if (this.orderSyncTimer) return;
    this.orderSyncTimer = setTimeout(() => {
      this.orderSyncTimer = undefined;
      void this.syncOrder().catch((e) => log.warn('order sync failed', e));
    }, 300);
  }

  /** Makes aria2's waiting list match the queue order (paused jobs keep their place too). */
  private async syncOrder(): Promise<void> {
    const client = this.client;
    if (!client?.connected) return;
    const waiting = await client.call<A2Status[]>('aria2.tellWaiting', 0, 10_000, ['gid']);
    const ours = waiting.map((s) => ({ gid: s.gid, job: this.jobByGid(s.gid) })).filter((x): x is { gid: string; job: Job } => !!x.job);
    const want = [...ours].sort((a, b) => byRank(a.job, b.job));
    if (want.every((x, i) => x.gid === ours[i].gid)) return;
    await client.multicall(want.map((x, i): [string, ...unknown[]] => ['aria2.changePosition', x.gid, i, 'POS_SET']));
  }

  /**
   * Whether an unfinished job in `dir` saves to this name (two downloads writing one file break each
   * other). yt-dlp picks the extension itself, so video names compare without it.
   */
  private busyName(dir: string, video: boolean): (name: string) => boolean {
    const jobs = [...this.jobs.values()].filter((j) => j.outName && j.status !== 'completed' && j.status !== 'cancelled' && path.resolve(j.dir) === dir);
    return (name) =>
      jobs.some((j) =>
        video || j.engine === 'ytdlp' ? nameStem(j.outName!) === nameStem(name) : j.outName!.toLowerCase() === name.toLowerCase()
      );
  }

  // ---------------------------------------------------------------- video jobs (V2)

  /**
   * One popup row at one quality becomes one job, so two qualities of a video are two jobs.
   * yt-dlp entries and captured HLS / DASH run through yt-dlp; a captured progressive file
   * goes to aria2 with the captured headers, so it gets a segmented multi-connection download.
   */
  async addMedia(item: ResolvedItem, quality: string, dirIn?: string, extra: { fromTelegram?: boolean; name?: string } = {}): Promise<Job> {
    const s = this.settings.get();
    const dir = path.resolve(dirIn || folderFor(s, 'videos'));
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
    } catch {
      throw new AppError('DISK_ERROR', `Can't write to ${dir}. Pick another folder.`);
    }
    const q = item.qualities.find((o) => o.key === quality);
    if (!q) throw new AppError('FORMAT_UNAVAILABLE', 'That quality isn’t offered for this video.');
    const dup = [...this.jobs.values()].find((j) => j.url === item.url && j.media?.quality === q.key && j.status !== 'completed');
    // The same link at the same quality again: Skip and Ask refuse it; Rename and Overwrite add a
    // second copy (numbered below, as the first one still owns its name).
    if (dup && (s.ifExists === 'skip' || s.ifExists === 'ask')) throw new AppError('FILE_EXISTS', `This video is already in your queue as “${dup.title}”.`);

    const captured = item.type !== 'ytdlp';
    const aria2 = item.type === 'progressive';
    const ext = aria2 ? item.ext || 'mp4' : qualityExt(q.key);
    const title = extra.name?.trim() || item.title;
    const reserve = aria2 ? '.aria2'.length : YTDLP_RESERVE;
    const fitted = fitFilename(dir, `${sanitizeFilename(`${title}${qualityTag(q.key, q.label)}`) || 'video'}.${ext}`, 250, reserve);
    // A queued job saving to this name, or with "Rename" a finished file of that name: add a number.
    const busy = this.busyName(dir, !aria2);
    let entries: string[] = [];
    if (s.ifExists === 'rename' && !aria2) {
      try {
        entries = fs.readdirSync(dir);
      } catch {
        /* checked writable above; nothing to compare with */
      }
    }
    const onDisk = (n: string) =>
      s.ifExists === 'rename' && (aria2 ? fs.existsSync(path.join(dir, n)) && !fs.existsSync(path.join(dir, `${n}.aria2`)) : videoOnDisk(entries, nameStem(n)));
    const name = freeName(dir, fitted, (n) => busy(n) || onDisk(n), reserve);
    const now = Date.now();
    const job: Job = {
      id: crypto.randomUUID(),
      kind: 'media',
      url: item.url,
      title: name,
      outName: name,
      status: 'queued',
      dir,
      files: [],
      totalBytes: parseSize(q.size) ?? item.size ?? null,
      doneBytes: 0,
      speed: 0,
      uploadSpeed: 0,
      eta: null,
      connections: aria2 ? s.connectionsPerFile : 1,
      resumable: true,
      host: hostOf(item.type === 'ytdlp' ? item.url : item.pageUrl || item.url),
      engine: aria2 ? 'aria2' : 'ytdlp',
      media: { source: captured ? 'captured' : 'ytdlp', type: item.type, quality: q.key, pageUrl: item.pageUrl, cookieFile: item.cookieFile },
      options: captured && item.headers.length ? { headers: item.headers } : {},
      // Captured links are signed and expire within hours: they join the queue at the top.
      order: captured ? this.topRank() : undefined,
      fromTelegram: extra.fromTelegram || undefined,
      createdAt: now,
      updatedAt: now
    };
    this.jobs.set(job.id, job);
    if (aria2) {
      try {
        await this.submit(job, {});
      } catch (e) {
        this.jobs.delete(job.id);
        if (job.gid) this.byGid.delete(job.gid);
        throw e;
      }
      this.ensurePolling();
    }
    this.markDirty(job, true);
    if (!aria2) this.media.schedule();
    return job;
  }

  private failVideo(job: Job, code: ErrorCode, message: string, detail: string): void {
    if (!this.jobs.has(job.id)) return;
    job.postNote = undefined;
    const m = job.media;
    if (code === 'LINK_EXPIRED' && m?.source === 'captured') {
      void this.expired(job, detail);
      return;
    }
    if (code === 'LINK_EXPIRED') code = 'EXTRACTOR';
    // Format unavailable: yt-dlp re-reads the page on every run, so one retry is a re-fetch.
    if (code === 'FORMAT_UNAVAILABLE' && m && !m.formatRetried) {
      m.formatRetried = true;
      this.setStatus(job, 'queued');
      this.media.schedule();
      return;
    }
    const retries = job.retries ?? 0;
    const error: JobError = { code, message: friendlyError(code, code === 'EXTRACTOR' ? message.slice(0, 160) : undefined), detail };
    if (code === 'NETWORK' && retries < RETRY_BACKOFF_MS.length) {
      job.retries = retries + 1;
      const wait = RETRY_BACKOFF_MS[retries];
      this.setError(job, { ...error, message: `Network error · retrying in ${wait >= 60_000 ? `${wait / 60_000} min` : `${wait / 1000} s`}` }, false);
      this.retryTimers.set(
        job.id,
        setTimeout(() => {
          this.retryTimers.delete(job.id);
          void this.retry(job.id, true).catch((e) => log.warn('auto retry failed', e));
        }, wait)
      );
      return;
    }
    if (code === 'EXTRACTOR') this.services?.checkYtdlp();
    this.setError(job, error);
  }

  /**
   * A captured link answered 403: signed URLs expire within hours. If the page it came from is
   * known, re-scan it once with yt-dlp and download from there; otherwise "Link expired, fetch again".
   */
  private async expired(job: Job, detail: string): Promise<void> {
    const m = job.media;
    if (m?.pageUrl && !m.rescanned && this.services) {
      m.rescanned = true;
      this.setError(job, { code: 'LINK_EXPIRED', message: 'Link expired · fetching the page again…', detail }, false);
      this.markDirty(job, true);
      try {
        const infos = await this.services.rescan(m.pageUrl, m.cookieFile);
        const entry = infos.find((i) => ytdlpQualities(i).length);
        const link = entry && (entry.webpage_url || entry.original_url || entry.url);
        if (link && this.jobs.has(job.id)) {
          if (job.gid) {
            this.byGid.delete(job.gid);
            await this.client?.call('aria2.removeDownloadResult', job.gid).catch(() => {});
            job.gid = undefined;
          }
          job.url = link;
          job.engine = 'ytdlp';
          job.media = { ...m, source: 'ytdlp', type: 'ytdlp', quality: /^\d+$/.test(m.quality) || m.quality === 'm4a' || m.quality === 'mp3' ? m.quality : 'best' };
          job.options = { ...job.options, headers: undefined };
          job.error = undefined;
          this.setStatus(job, 'queued');
          this.markDirty(job, true);
          this.media.schedule();
          return;
        }
      } catch (e) {
        log.warn('re-scan after 403 failed', e);
      }
    }
    if (!this.jobs.has(job.id)) return;
    this.setError(job, { code: 'LINK_EXPIRED', message: friendlyError('LINK_EXPIRED'), detail });
    this.markDirty(job, true);
  }

  /** Deletes a session's cookies.txt once no unfinished job needs it (tech doc: V2 security). */
  private releaseCookies(job: Job): void {
    const f = job.media?.cookieFile;
    if (!f || this.services?.cookieInUse(f)) return;
    const still = [...this.jobs.values()].some((j) => j.id !== job.id && j.media?.cookieFile === f && j.status !== 'completed');
    if (!still) fs.rmSync(f, { force: true });
  }

  // ---------------------------------------------------------------- aria2 events

  async onEvent(e: Aria2Event): Promise<void> {
    const client = this.client;
    const job = this.jobByGid(e.gid);
    if (!job || !client) return;
    try {
      switch (e.type) {
        case 'aria2.onDownloadStart': {
          const s = await client.call<A2Status>('aria2.tellStatus', e.gid, FULL_KEYS);
          this.applyStatus(job, s);
          this.ensurePolling();
          break;
        }
        case 'aria2.onDownloadPause':
          if (this.shuffling.has(job.id)) break; // paused only to change places
          if (job.status === 'active' || job.status === 'queued') this.setStatus(job, 'paused');
          break;
        case 'aria2.onBtDownloadComplete':
          this.complete(job);
          break;
        case 'aria2.onDownloadComplete': {
          const s = await client.call<A2Status>('aria2.tellStatus', e.gid, FULL_KEYS);
          if (s.followedBy?.length) {
            // Metadata (magnet / .torrent URL / metalink) finished: follow the real download.
            const next = s.followedBy[0];
            this.byGid.delete(e.gid);
            this.byGid.set(next, job.id);
            job.gid = next;
            await client.call('aria2.removeDownloadResult', e.gid).catch(() => {});
            const ns = await client.call<A2Status>('aria2.tellStatus', next, FULL_KEYS);
            if (ns.status === 'paused' && job.status !== 'paused') await client.call('aria2.unpause', next).catch(() => {});
            this.applyStatus(job, ns);
            this.markDirty(job, true);
          } else {
            this.applyStatus(job, s);
            this.complete(job);
            job.uploadSpeed = 0;
            this.byGid.delete(e.gid);
            await client.call('aria2.removeDownloadResult', e.gid).catch(() => {});
            if (job.kind === 'torrent' && job.options.selectFiles?.length) this.dropUnselected(job, s);
            removeSavedMetadata(job);
          }
          break;
        }
        case 'aria2.onDownloadError': {
          const s = await client.call<A2Status>('aria2.tellStatus', e.gid, FULL_KEYS);
          this.fail(job, s);
          break;
        }
        case 'aria2.onDownloadStop':
          break; // removals are initiated by the app; cancel() already handled it
      }
    } catch (err) {
      log.warn('event handling failed', e.type, err);
    }
  }

  // ---------------------------------------------------------------- internals

  private async reconcile(client: Aria2Client): Promise<void> {
    const [active, waiting, stopped] = (await client.multicall([
      ['aria2.tellActive', FULL_KEYS],
      ['aria2.tellWaiting', 0, 10_000, FULL_KEYS],
      ['aria2.tellStopped', 0, 10_000, FULL_KEYS]
    ])) as A2Status[][];
    const all = [...(active || []), ...(waiting || []), ...(stopped || [])];
    const known = new Map(all.map((s) => [s.gid, s]));
    const resume = this.settings.get().resumeOnLaunch;
    const holdAll = this.firstAttach && !resume;
    this.byGid.clear();
    const claimed = new Set<string>();

    for (const job of this.list()) {
      if (offAria2(job)) continue; // yt-dlp and Telegram jobs never touch aria2
      const live = job.status === 'queued' || job.status === 'active' || job.status === 'paused';
      const s = job.gid ? known.get(job.gid) : undefined;
      if (!live) {
        // A finished torrent may still be seeding in this aria2 instance.
        if (job.status === 'completed' && s && s.status === 'active') {
          claimed.add(s.gid);
          this.byGid.set(s.gid, job.id);
        }
        continue;
      }
      if (holdAll && job.status !== 'paused' && !this.resumeAfterUpdate.has(job.id)) this.setStatus(job, 'paused');
      if (s && (s.status === 'active' || s.status === 'waiting' || s.status === 'paused')) {
        claimed.add(s.gid);
        this.byGid.set(s.gid, job.id);
        if (job.status === 'paused' && s.status !== 'paused') await client.call('aria2.pause', s.gid).catch(() => {});
        if (job.status !== 'paused' && s.status === 'paused') await client.call('aria2.unpause', s.gid).catch(() => {});
        this.applyStatus(job, s);
      } else if (s && s.status === 'complete' && !s.followedBy?.length) {
        claimed.add(s.gid);
        this.byGid.set(s.gid, job.id);
        this.applyStatus(job, s);
        this.complete(job);
      } else {
        // GID is gone (e.g. secrets kept out of the session): re-add and resume from the .aria2 file.
        job.gid = undefined;
        try {
          await this.submit(job, { continue: true, pause: job.status === 'paused' });
        } catch (e) {
          this.setError(job, { code: 'UNKNOWN', message: (e as Error).message });
        }
      }
    }
    // Downloads aria2 restored that no job owns.
    for (const s of all) {
      if (claimed.has(s.gid) || this.byGid.has(s.gid)) continue;
      if (s.status === 'active' || s.status === 'waiting' || s.status === 'paused') {
        await client.call('aria2.forceRemove', s.gid).catch(() => {});
      }
      await client.call('aria2.removeDownloadResult', s.gid).catch(() => {});
    }
  }

  /** Polls until aria2 has stopped a download it was told to remove (max ~3 s). */
  private async waitStopped(gid: string): Promise<void> {
    const client = this.client;
    for (let i = 0; i < 15 && client?.connected; i++) {
      const s = await client.call<A2Status>('aria2.tellStatus', gid, ['status']).catch(() => undefined);
      if (!s || s.status === 'removed' || s.status === 'complete' || s.status === 'error') return;
      await sleep(200);
    }
  }

  /**
   * Moves the given files (and their .aria2 resume files) inside `dir` to the Recycle Bin,
   * then removes folders under `dir` they leave empty. Falls back to deleting a file only
   * if the trash isn't available (e.g. some network drives).
   */
  private async trashPaths(dir: string, paths: string[]): Promise<void> {
    const root = path.resolve(dir);
    const dirs = new Set<string>();
    for (const p of new Set(paths.map((x) => path.resolve(x)))) {
      if (!p.startsWith(root + path.sep)) continue; // never outside the job's folder
      for (const f of [p, `${p}.aria2`]) {
        let isFile = false;
        try {
          isFile = fs.statSync(f).isFile();
        } catch {
          /* missing */
        }
        if (!isFile) continue;
        let done = false;
        for (let attempt = 0; attempt < 5 && !done; attempt++) {
          try {
            await this.trashItem(f);
            done = true;
          } catch {
            await sleep(300); // the file may still be closing
          }
        }
        if (!done) {
          try {
            fs.rmSync(f, { force: true });
          } catch (e) {
            log.warn('could not remove', f, e);
          }
        }
      }
      for (let d = path.dirname(p); d.startsWith(root + path.sep); d = path.dirname(d)) dirs.add(d);
    }
    for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
      try {
        fs.rmdirSync(d); // only succeeds when empty
      } catch {
        /* not empty or missing */
      }
    }
  }

  /** A live aria2 download (active / waiting / paused) with this info-hash, if any. */
  private async findByInfoHash(hash: string): Promise<A2Status | undefined> {
    const client = this.requireClient();
    const keys = ['gid', 'status', 'infoHash', 'followedBy'];
    const [act, wait] = (await client.multicall([
      ['aria2.tellActive', keys],
      ['aria2.tellWaiting', 0, 10_000, keys]
    ])) as A2Status[][];
    return [...(act || []), ...(wait || [])].find((s) => s.infoHash?.toLowerCase() === hash.toLowerCase());
  }

  /** Points a job at an existing aria2 download and brings its paused/running state in line. */
  private async adopt(job: Job, s: A2Status, pause: boolean): Promise<void> {
    const client = this.requireClient();
    for (const [gid, id] of this.byGid) if (id === job.id) this.byGid.delete(gid);
    job.gid = s.gid;
    this.byGid.set(s.gid, job.id);
    if (pause && s.status !== 'paused') await client.call('aria2.pause', s.gid).catch(() => {});
    if (!pause && s.status === 'paused') await client.call('aria2.unpause', s.gid).catch(() => {});
    this.setStatus(job, pause ? 'paused' : 'queued');
    log.info(`adopted aria2 download ${s.gid} for job ${job.id} by info-hash`);
  }

  /** Adds a job to aria2 (new or re-added). */
  private async submit(job: Job, flags: { continue?: boolean; pause?: boolean }): Promise<void> {
    const client = this.requireClient();
    const s = this.settings.get();
    const o: Record<string, string | string[]> = { dir: job.dir };
    if ((job.kind === 'file' || job.kind === 'media') && job.outName) o.out = job.outName;
    if (job.kind === 'torrent') {
      o['bt-max-peers'] = String(job.connections);
      // Existing data (e.g. files kept from an earlier download) is hash-checked and reused.
      o['check-integrity'] = 'true';
    } else {
      const n = job.resumable ? job.connections : 1;
      o.split = String(n);
      o['max-connection-per-server'] = String(n);
    }
    if (job.options.speedLimitKBps && job.options.speedLimitKBps > 0) o['max-download-limit'] = toAria2Limit(job.options.speedLimitKBps);
    if (job.options.headers?.length) o.header = job.options.headers;
    if (job.options.selectFiles?.length) {
      o['select-file'] = job.options.selectFiles.join(',');
      o['file-allocation'] = 'none';
    }
    if (job.options.overwrite === true) {
      o['allow-overwrite'] = 'true';
      o['auto-file-renaming'] = 'false';
    } else if (job.options.overwrite === false || s.ifExists !== 'overwrite') {
      o['allow-overwrite'] = 'false';
      o['auto-file-renaming'] = 'true';
    }
    if (flags.continue) o.continue = 'true';
    if (flags.pause) o.pause = 'true';

    let gid: string;
    const remote = isRemote(job.url);
    const fromBytes = job.kind === 'torrent' && (!remote || isTorrentUrl(job.url));
    const bytes = fromBytes ? await this.torrentBytes(job.url) : undefined;
    if (job.kind === 'torrent') {
      job.infoHash ??= bytes ? infoHashFromTorrent(bytes) : infoHashFromMagnet(job.url);
      // aria2 may already have this torrent (restored from its session under another GID):
      // take that download over instead of adding a duplicate ("InfoHash … is already registered").
      const existing = job.infoHash ? await this.findByInfoHash(job.infoHash) : undefined;
      if (existing) {
        await this.adopt(job, existing, !!flags.pause);
        return;
      }
    }
    if (bytes) {
      gid = await client.call<string>('aria2.addTorrent', bytes.toString('base64'), [], o);
    } else if (!remote && job.kind === 'metalink') {
      const b64 = fs.readFileSync(job.url).toString('base64');
      const gids = await client.call<string[]>('aria2.addMetalink', b64, o);
      gid = gids[0];
    } else {
      gid = await client.call<string>('aria2.addUri', [job.url], o);
    }
    job.gid = gid;
    this.byGid.set(gid, job.id);
    this.setStatus(job, flags.pause ? 'paused' : 'queued');
    // aria2 appends what it's given; its waiting list follows the queue order (V4.1).
    this.scheduleOrderSync();
  }

  private applyStatus(job: Job, s: A2Status): void {
    const total = Number(s.totalLength) || 0;
    const done = Number(s.completedLength) || 0;
    if (total > 0) job.totalBytes = total;
    // After a restart aria2 restores waiting and paused downloads from its session without reading their
    // .aria2 control files, so it reports 0 bytes done until they start. Keep the saved progress until
    // then; once a download runs, aria2's own count is the truth (a download that can't resume restarts at 0).
    if (s.status === 'active' || done >= job.doneBytes) job.doneBytes = done;
    job.speed = Number(s.downloadSpeed) || 0;
    job.uploadSpeed = Number(s.uploadSpeed) || 0;
    job.eta = job.speed > 0 && total > 0 ? (total - done) / job.speed : null;
    if (job.kind === 'torrent') {
      job.peers = Number(s.connections) || 0;
      if (s.numSeeders != null) job.seeders = Number(s.numSeeders) || 0;
    }
    if (s.files?.length && job.kind === 'torrent') {
      const all = s.files.filter((f) => f.path && !f.path.startsWith('[METADATA]')).map((f) => path.normalize(f.path));
      if (all.length) job.torrentFiles = all;
    }
    if (s.files?.length) {
      const files = s.files.filter((f) => f.selected !== 'false' && f.path && !f.path.startsWith('[METADATA]')).map((f) => path.normalize(f.path)); // aria2 reports C:/... on Windows
      if (files.length) job.files = files;
    }
    if (job.kind === 'torrent' && s.infoHash) job.infoHash = s.infoHash.toLowerCase();
    if (s.bittorrent?.info?.name) job.title = s.bittorrent.info.name;
    else if (job.kind !== 'torrent' && job.files[0]) {
      job.title = path.basename(job.files[0]);
      if (job.kind === 'file' || job.kind === 'media') job.outName = job.title;
    }
    if (job.status !== 'completed') {
      const next: JobStatus | undefined =
        s.status === 'active' ? 'active' : s.status === 'waiting' ? 'queued' : s.status === 'paused' ? 'paused' : undefined;
      if (next && !(next === 'paused' && this.shuffling.has(job.id))) this.setStatus(job, next);
    }
    this.markDirty(job);
  }

  private complete(job: Job, notify = true): void {
    if (job.status === 'completed') return;
    if (job.totalBytes && !job.skipped) job.doneBytes = job.totalBytes;
    job.speed = 0;
    job.eta = null;
    job.error = undefined;
    job.completedAt = Date.now();
    this.setStatus(job, 'completed');
    if (notify && this.settings.get().notifyDone) this.notifier.done(job);
    if (job.kind === 'media') this.releaseCookies(job);
  }

  private fail(job: Job, s: A2Status): void {
    const code = mapAria2Error(s.errorCode);
    const raw = s.errorMessage || '';
    const gid = job.gid ?? '';
    const tail = this.logTail()
      .split('\n')
      .filter((l) => gid && l.includes(gid))
      .slice(-10)
      .join('\n');
    const error: JobError = {
      code,
      message: friendlyError(code, raw),
      detail: `aria2 errorCode ${s.errorCode ?? '?'}: ${raw}${tail ? `\n${tail}` : ''}`
    };
    if (job.media?.source === 'captured' && /status=(403|410)\b/.test(raw)) {
      void this.expired(job, error.detail ?? raw);
      return;
    }
    const retries = job.retries ?? 0;
    // 429 Too Many Requests / 503 Service Unavailable are temporary: back off and retry like network errors.
    const throttled = code === 'HTTP_ERROR' && /status=(429|503)\b/.test(raw);
    if ((AUTO_RETRY_CODES.has(code) || throttled) && retries < RETRY_BACKOFF_MS.length) {
      job.retries = retries + 1;
      const wait = RETRY_BACKOFF_MS[retries];
      this.setError(job, { ...error, message: `${throttled ? 'Server busy' : 'Network error'} · retrying in ${wait >= 60_000 ? `${wait / 60_000} min` : `${wait / 1000} s`}` }, false);
      this.retryTimers.set(
        job.id,
        setTimeout(() => {
          this.retryTimers.delete(job.id);
          void this.retry(job.id, true).catch((e) => log.warn('auto retry failed', e));
        }, wait)
      );
      return;
    }
    this.setError(job, error);
  }

  private setError(job: Job, error: JobError, notify = true): void {
    job.error = error;
    job.speed = 0;
    job.eta = null;
    this.setStatus(job, 'error');
    if (notify && this.settings.get().notifyFail) this.notifier.failed(job);
  }

  private setStatus(job: Job, to: JobStatus): void {
    const from = job.status;
    if (from === to) return;
    if (!canTransition(from, to)) {
      // aria2 can move paused → active between polls; route it through queued as the state machine requires.
      if ((from === 'paused' || from === 'error') && to === 'active') {
        job.status = 'queued';
      } else {
        log.warn(`ignored illegal transition ${from} → ${to} for ${job.id}`);
        return;
      }
    }
    job.status = to;
    if (to !== 'error') job.error = undefined;
    if (to !== 'active') {
      job.speed = 0;
      job.eta = null;
    }
    this.markDirty(job, true);
  }

  private pruneHistory(): void {
    const keep = this.settings.get().historyKeep;
    if (keep === 'forever') return;
    const cutoff = Date.now() - Number(keep) * 86_400_000;
    for (const j of this.list()) {
      if (j.status === 'completed' && (j.completedAt ?? j.updatedAt) < cutoff) {
        this.jobs.delete(j.id);
        this.db.deleteJob(j.id);
        this.removedIds.add(j.id);
      }
    }
    this.scheduleFlush();
  }

  private ensurePolling(): void {
    if (this.pollTimer || !this.client) return;
    this.pollTimer = setInterval(() => void this.poll(), 500);
  }

  /** Progress isn't pushed by aria2: poll active + waiting in one multicall while anything runs. */
  private async poll(): Promise<void> {
    const client = this.client;
    const live = [...this.jobs.values()].some(
      (j) => !offAria2(j) && (j.status === 'active' || j.status === 'queued' || (j.status === 'completed' && j.uploadSpeed > 0))
    );
    if (!live || !client?.connected) {
      if (this.pollTimer) clearInterval(this.pollTimer);
      this.pollTimer = undefined;
      return;
    }
    if (this.polling) return;
    this.polling = true;
    try {
      const [act, wait] = (await client.multicall([
        ['aria2.tellActive', POLL_KEYS],
        ['aria2.tellWaiting', 0, 1000, POLL_KEYS]
      ])) as A2Status[][];
      for (const s of [...(act || []), ...(wait || [])]) {
        const job = this.jobByGid(s.gid);
        if (job) this.applyStatus(job, s);
      }
    } catch {
      /* engine restarting */
    } finally {
      this.polling = false;
    }
  }

  private markDirty(job: Job, statusChange = false): void {
    job.updatedAt = Date.now();
    this.dirty.add(job.id);
    this.scheduleFlush();
    if (statusChange) {
      this.db.saveJob(job); // status changes are written immediately
      this.persistDirty.delete(job.id);
    } else {
      this.persistDirty.add(job.id);
      if (!this.persistTimer) this.persistTimer = setTimeout(() => this.flushPersist(), 1000);
    }
  }

  private flushPersist(final = false): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = undefined;
    const list = [...this.persistDirty].map((id) => this.jobs.get(id)).filter((j): j is Job => !!j);
    this.persistDirty.clear();
    if (final) list.push(...this.jobs.values());
    if (list.length) this.db.saveJobs(list);
  }

  /** Batches renderer updates every 250 ms. */
  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      const updates: JobUpdate[] = [];
      for (const id of this.dirty) {
        const job = this.jobs.get(id);
        if (job) updates.push({ id, job: { ...job, options: { ...job.options, headers: undefined } } });
      }
      for (const id of this.removedIds) updates.push({ id, removed: true });
      this.dirty.clear();
      this.removedIds.clear();
      if (updates.length) this.emit('update', updates);
    }, 250);
  }

  /**
   * After a partial torrent finishes (and seeding has stopped), delete the unselected files
   * aria2 created only because they share a piece with a selected file. On NTFS a single
   * boundary write at the end of a large file allocates the whole file. The torrent's
   * control file goes too, since the download is finished.
   */
  private dropUnselected(job: Job, s: A2Status): void {
    const keep = new Set(job.files.map((f) => path.resolve(f)));
    const fragments = (s.files ?? [])
      .filter((f) => f.selected === 'false' && f.path && !f.path.startsWith('[METADATA]'))
      .map((f) => path.normalize(f.path))
      .filter((p) => !keep.has(path.resolve(p)));
    removePaths(job.dir, [...fragments, path.join(job.dir, job.title)], keep);
  }

  /** .torrent contents: a dialog-picked local file, or fetched by the main process from an http(s) link. */
  private async torrentBytes(url: string): Promise<Buffer> {
    if (isTorrentUrl(url)) {
      try {
        return await this.fetchTorrent(url);
      } catch (e) {
        throw new AppError('PROBE_FAILED', (e as Error).message);
      }
    }
    if (!this.allowedLocal.has(url) && ![...this.jobs.values()].some((j) => j.url === url)) {
      throw new AppError('PROBE_FAILED', 'Choose the .torrent file with Open .torrent file…');
    }
    return fs.readFileSync(url);
  }

  private jobByGid(gid: string): Job | undefined {
    const id = this.byGid.get(gid);
    return id ? this.jobs.get(id) : undefined;
  }

  private get(id: string): Job {
    const job = this.jobs.get(id);
    if (!job) throw new AppError('UNKNOWN', 'That download no longer exists.');
    return job;
  }

  private requireClient(): Aria2Client {
    if (!this.client?.connected) throw new AppError('ENGINE_CRASH', 'The download engine is not running.');
    return this.client;
  }
}

/**
 * Deletes files (and their .aria2 control files) that lie inside `dir`, then removes any
 * folders under `dir` they leave empty. Never touches anything outside `dir` or in `keep`.
 */
function removePaths(dir: string, paths: string[], keep: Set<string> = new Set()): void {
  const root = path.resolve(dir);
  const dirs = new Set<string>();
  for (const p of paths) {
    const abs = path.resolve(p);
    if (!abs.startsWith(root + path.sep)) continue;
    for (const f of [abs, `${abs}.aria2`]) {
      if (keep.has(f)) continue;
      try {
        if (fs.statSync(f).isFile()) fs.rmSync(f, { force: true });
      } catch {
        /* missing */
      }
    }
    for (let d = path.dirname(abs); d.startsWith(root + path.sep); d = path.dirname(d)) dirs.add(d);
  }
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(d); // only succeeds when empty
    } catch {
      /* not empty or missing */
    }
  }
}

/**
 * For magnet downloads aria2 saves the fetched metadata as <dir>/<infohash>.torrent
 * (--bt-save-metadata, so an unfinished magnet can resume without asking peers again).
 * Once the download is finished or removed it's clutter: delete it. Only for magnet jobs,
 * so a .torrent file the user opened themselves is never touched.
 */
function removeSavedMetadata(job: Job): void {
  if (job.kind !== 'torrent' || !/^magnet:/i.test(job.url)) return;
  const hash = job.infoHash ?? infoHashFromMagnet(job.url);
  if (!hash || !/^[0-9a-f]{40}$/i.test(hash)) return;
  for (const name of [`${hash.toLowerCase()}.torrent`, `${hash.toUpperCase()}.torrent`]) {
    try {
      fs.rmSync(path.join(job.dir, name), { force: true });
    } catch {
      /* missing or locked */
    }
  }
}

/** yt-dlp's partial files for a video job: .part, .ytdl, per-format .fNNN files, .temp files. */
function videoPartials(job: Job): string[] {
  const base = videoBase(job);
  try {
    return fs
      .readdirSync(job.dir)
      .filter((f) => f.startsWith(`${base}.`) && (/\.(part|ytdl)$/.test(f) || /\.part-Frag\d+$/.test(f) || /\.temp\.\w+$/.test(f) || /\.f[\w-]+\.\w+$/.test(f)))
      .map((f) => path.join(job.dir, f));
  } catch {
    return [];
  }
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/^www\./, '') || undefined;
  } catch {
    return undefined;
  }
}
