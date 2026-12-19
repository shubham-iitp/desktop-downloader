import fs from 'node:fs';
import path from 'node:path';
import type { ErrorCode, ExistsPolicy, Job, TelegramRef } from '@shared/types';
import { CHUNK, numberedName, resumeOffset } from './extract';
import { byRank } from '@shared/queueOrder';
import { log } from '../log';

/** Telegram downloads that run at once (tech doc: at most 2, to stay within Telegram's limits). */
export const TELEGRAM_SLOTS = 2;

/** Where the engine reads files from (the signed-in GramJS client, or a fake in tests). */
export interface TelegramSource {
  signedIn(): boolean;
  /** The file's bytes from `offset` (a multiple of 512 KB) to the end, in order. */
  chunks(ref: TelegramRef, offset: number, total: number): AsyncIterable<Buffer>;
  /** Reads the message again for a fresh file reference. Throws when the message is gone. */
  refresh(ref: TelegramRef): Promise<void>;
}

export interface TelegramHooks {
  list(): Job[];
  existsPolicy(): ExistsPolicy;
  progress(job: Job): void;
  started(job: Job): void;
  /** The job's name changed before download (Rename numbered it). */
  renamed(job: Job): void;
  /** Telegram said wait `seconds` (FLOOD_WAIT); the job keeps its slot and carries on afterwards. */
  waiting(job: Job, seconds: number): void;
  finished(job: Job, file: string, skipped: boolean): void;
  failed(job: Job, code: ErrorCode, message: string, detail: string): void;
  /** The session is gone (revoked, logged out): every Telegram job pauses until sign-in. */
  signedOut(job: Job): void;
}

interface Run {
  stopped: boolean;
  /** Wakes a FLOOD_WAIT sleep early when the job is stopped. */
  wake?: () => void;
  /** Ends the wait for the next chunk when the job is stopped. */
  abort?: () => void;
  done: Promise<void>;
}

/** RPC errors carry `errorMessage`; GramJS's FloodWaitError also carries `seconds`. */
type TgError = Error & { errorMessage?: string; seconds?: number; code?: number };

const AUTH_ERRORS = /^(AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|USER_DEACTIVATED_BAN|AUTH_KEY_PERM_EMPTY)$/;

export const partPath = (job: Job) => path.join(job.dir, `${job.outName ?? job.title}.part`);

export function classifyTgError(e: unknown): { kind: 'auth' | 'flood' | 'fileref' | 'server' | 'network' | 'other'; seconds?: number; message: string } {
  const err = e as TgError;
  const msg = err?.errorMessage ?? '';
  if (AUTH_ERRORS.test(msg)) return { kind: 'auth', message: msg };
  if (/^FLOOD_(PREMIUM_)?WAIT/.test(msg) || typeof err?.seconds === 'number') {
    const n = err.seconds ?? Number(/_(\d+)$/.exec(msg)?.[1]);
    return { kind: 'flood', seconds: Number.isFinite(n) && n > 0 ? n : 30, message: msg };
  }
  if (/FILE_REFERENCE_(EXPIRED|INVALID|EMPTY)|FILEREF_UPGRADE_NEEDED/.test(msg)) return { kind: 'fileref', message: msg };
  // Telegram answered, but its file server gave up on the request (-503 "Timeout"): not a connection problem.
  if (isServerTimeout(e)) return { kind: 'server', message: msg };
  const text = msg || err?.message || String(e);
  if (/TIMEOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|ENETUNREACH|EAI_AGAIN|socket|disconnect|Not connected|connection/i.test(text)) return { kind: 'network', message: text };
  return { kind: 'other', message: text };
}

const isServerTimeout = (e: unknown) => /^timeout$/i.test((e as TgError)?.errorMessage ?? '');

/** `count` requests of `size` bytes from `offset`. */
export type ReadParts = (offset: number, size: number, count: number) => AsyncIterable<Buffer>;

/**
 * What is tried, in order, for a chunk Telegram's server times out on: smaller requests, each size
 * on the usual connection and then by the other route. Sizes never grow, so offsets stay aligned.
 */
const ATTEMPTS: { size: number; other: boolean }[] = [
  { size: 128 * 1024, other: false },
  { size: 128 * 1024, other: true },
  { size: 32 * 1024, other: false },
  { size: 32 * 1024, other: true },
  { size: 4 * 1024, other: true }
];

/**
 * The file from `offset` in 512 KB chunks. Telegram's server can time out on one chunk every time it
 * is asked for, while the rest of the file is fine: that chunk is read in smaller parts instead, also
 * through `other` (a new connection to another server).
 */
export async function* readChunks(read: ReadParts, other: ReadParts, offset: number, total: number): AsyncGenerator<Buffer> {
  while (offset < total) {
    try {
      for await (const chunk of read(offset, CHUNK, Math.ceil((total - offset) / CHUNK))) {
        offset += chunk.length;
        yield chunk;
      }
      return;
    } catch (e) {
      if (!isServerTimeout(e)) throw e;
    }
    const chunk = await readInParts(read, other, offset, Math.min(CHUNK, total - offset));
    offset += chunk.length;
    yield chunk;
  }
}

async function readInParts(read: ReadParts, other: ReadParts, offset: number, length: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let got = 0;
  let last: unknown;
  for (const a of ATTEMPTS) {
    const from = got;
    try {
      for await (const part of (a.other ? other : read)(offset + got, a.size, Math.ceil((length - got) / a.size))) {
        parts.push(part);
        got += part.length;
      }
      last = undefined;
    } catch (e) {
      // The other route is an extra: if it breaks or refuses the key, the next attempt still runs (a real
      // sign-out shows on the usual connection too). A wait or an expired file reference is passed on.
      const kind = classifyTgError(e).kind;
      if (kind !== 'server' && !(a.other && kind !== 'flood' && kind !== 'fileref')) throw e;
      last = e;
    }
    log.info(
      `telegram: slow chunk at ${offset}, ${a.size / 1024} KB parts by ${a.other ? 'the media server' : 'the usual connection'}: ` +
        `got ${got - from} bytes, ${got} of ${length}${last ? ` (${classifyTgError(last).message || 'timeout'}${last instanceof Error ? `, ${last.message}` : ''})` : ''}`
    );
    if (!last) break;
  }
  if (last) throw Object.assign(new Error('Telegram timed out on every attempt'), { errorMessage: 'Timeout' });
  if (got !== length) throw Object.assign(new Error('Telegram ended the file early'), { errorMessage: 'TIMEOUT' });
  return Buffer.concat(parts);
}

/**
 * Runs Telegram file jobs, at most TELEGRAM_SLOTS at a time. Each writes `<name>.part` in 512 KB
 * chunks; pause, quit or a crash keeps the .part, and the next run continues from it.
 */
export class TelegramRunner {
  private runs = new Map<string, Run>();

  constructor(
    private source: TelegramSource,
    private hooks: TelegramHooks
  ) {}

  get busy(): number {
    return this.runs.size;
  }

  isRunning(id: string): boolean {
    return this.runs.has(id);
  }

  schedule(): void {
    if (!this.source.signedIn()) return;
    const waiting = this.hooks
      .list()
      .filter((j) => j.engine === 'telegram' && j.status === 'queued' && !this.runs.has(j.id))
      .sort(byRank);
    for (const job of waiting) {
      if (this.runs.size >= TELEGRAM_SLOTS) break;
      const run: Run = { stopped: false, done: Promise.resolve() };
      this.runs.set(job.id, run);
      run.done = this.run(job, run)
        .catch((e) => log.warn(`telegram job ${job.id} crashed`, e))
        .finally(() => {
          if (this.runs.get(job.id) === run) this.runs.delete(job.id);
          if (!run.stopped) this.schedule();
        });
    }
  }

  /** Stops a running job (pause, remove, quit); its .part stays for resuming. */
  async stop(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (!run) return;
    run.stopped = true;
    run.wake?.();
    run.abort?.();
    await run.done;
    this.runs.delete(id);
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.runs.keys()].map((id) => this.stop(id)));
  }

  private sleep(run: Run, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      run.wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }

  /**
   * Order of checks (tech doc): a .part with a saved offset → resume; the final file exists →
   * apply "If the file already exists"; otherwise download normally.
   */
  private prepare(job: Job): { target: string; skip: boolean; overwrite: boolean } {
    fs.mkdirSync(job.dir, { recursive: true });
    const target = () => path.join(job.dir, job.outName ?? job.title);
    if (fs.existsSync(partPath(job))) return { target: target(), skip: false, overwrite: job.options.overwrite === true };
    if (!fs.existsSync(target())) return { target: target(), skip: false, overwrite: false };
    const policy = job.options.overwrite === true ? 'overwrite' : this.hooks.existsPolicy();
    if (policy === 'skip') return { target: target(), skip: true, overwrite: false };
    if (policy === 'overwrite') {
      job.options = { ...job.options, overwrite: true };
      return { target: target(), skip: false, overwrite: true };
    }
    // Rename, and Ask (nothing to ask in the middle of a queue): keep both, with a number.
    const name = numberedName(job.outName ?? job.title, (n) => fs.existsSync(path.join(job.dir, n)) || fs.existsSync(path.join(job.dir, `${n}.part`)));
    job.outName = name;
    job.title = name;
    this.hooks.renamed(job);
    return { target: target(), skip: false, overwrite: false };
  }

  private async run(job: Job, run: Run): Promise<void> {
    const ref = job.telegram;
    const total = job.totalBytes ?? 0;
    if (!ref || !total) {
      this.hooks.failed(job, 'TELEGRAM', 'This Telegram file is missing its details. Fetch the group again.', 'no telegram ref or size');
      return;
    }
    let prep: ReturnType<TelegramRunner['prepare']>;
    try {
      prep = this.prepare(job);
    } catch (e) {
      this.hooks.failed(job, 'DISK_ERROR', `Can't write to ${job.dir}. Pick another folder.`, String(e));
      return;
    }
    if (prep.skip) {
      this.hooks.finished(job, prep.target, true);
      return;
    }
    const part = partPath(job);
    let offset = 0;
    try {
      offset = resumeOffset(fs.statSync(part).size, total);
    } catch {
      /* no .part yet */
    }

    this.hooks.started(job);
    let refreshed = false;
    let fh: fs.promises.FileHandle | undefined;
    try {
      fh = await fs.promises.open(part, fs.existsSync(part) ? 'r+' : 'w');
      await fh.truncate(offset); // drop a partly written chunk: Telegram offsets are chunk-aligned
      let written = offset;
      job.doneBytes = written;
      let lastAt = Date.now();
      let lastBytes = written;
      while (written < total && !run.stopped) {
        try {
          for await (const chunk of untilStopped(run, this.source.chunks(ref, written, total))) {
            if (run.stopped) break;
            await fh.write(chunk, 0, chunk.length, written);
            written += chunk.length;
            const now = Date.now();
            if (now - lastAt >= 500) {
              job.speed = ((written - lastBytes) * 1000) / (now - lastAt);
              lastAt = now;
              lastBytes = written;
            }
            job.doneBytes = Math.min(written, total);
            job.eta = job.speed > 0 ? (total - written) / job.speed : null;
            this.hooks.progress(job);
          }
          if (!run.stopped && written < total) throw Object.assign(new Error('Telegram ended the file early'), { errorMessage: 'TIMEOUT' });
        } catch (e) {
          if (run.stopped) break;
          const c = classifyTgError(e);
          if (c.kind === 'flood') {
            this.hooks.waiting(job, c.seconds!);
            await this.sleep(run, c.seconds! * 1000);
            if (run.stopped) break;
            this.hooks.started(job);
            continue;
          }
          if (c.kind === 'fileref' && !refreshed) {
            refreshed = true;
            try {
              await this.source.refresh(ref);
            } catch (re) {
              const rc = classifyTgError(re);
              if (rc.kind === 'auth') this.hooks.signedOut(job);
              else this.hooks.failed(job, 'TELEGRAM', 'This file was deleted from the drop group, so it can’t be downloaded any more.', rc.message);
              return;
            }
            continue;
          }
          if (c.kind === 'auth') {
            this.hooks.signedOut(job);
            return;
          }
          if (c.kind === 'server') {
            this.hooks.failed(job, 'TELEGRAM_BUSY', c.message, `telegram: ${c.message} at byte ${written} of ${total}`);
            return;
          }
          if (c.kind === 'network') {
            this.hooks.failed(job, 'NETWORK', c.message, `telegram: ${c.message}`);
            return;
          }
          this.hooks.failed(job, 'TELEGRAM', c.message.slice(0, 160), `telegram: ${c.message}`);
          return;
        }
      }
      await fh.close();
      fh = undefined;
      if (run.stopped) return;
      if (prep.overwrite) fs.rmSync(prep.target, { force: true });
      fs.renameSync(part, prep.target);
      this.hooks.finished(job, prep.target, false);
    } catch (e) {
      if (!run.stopped) this.hooks.failed(job, 'DISK_ERROR', 'Could not write to disk · check free space or pick another folder', String(e));
    } finally {
      await fh?.close().catch(() => {});
    }
  }
}

/**
 * The source's chunks, ending as soon as the job is stopped. A stop doesn't wait for Telegram to
 * answer the request in flight (seconds on a slow link or another data centre): that chunk is
 * thrown away, and the next run carries on from the last chunk written.
 */
async function* untilStopped(run: Run, chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const it = chunks[Symbol.asyncIterator]();
  const stopped = new Promise<'stop'>((resolve) => {
    run.abort = () => resolve('stop');
  });
  try {
    while (!run.stopped) {
      const next = it.next();
      next.catch(() => {}); // an abandoned request may still fail
      const r = await Promise.race([next, stopped]);
      if (r === 'stop' || r.done) return;
      yield r.value;
    }
  } finally {
    run.abort = undefined;
    // Lets the source close its request in the background once Telegram answers.
    void it.return?.()?.catch(() => {});
  }
}
