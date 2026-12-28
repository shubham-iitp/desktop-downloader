import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorCode, ExistsPolicy, Job, TelegramRef } from '../src/shared/types';
import { folderFor, tabOf } from '../src/shared/types';
import {
  albumLabels,
  CHUNK,
  cutoffSeconds,
  extract,
  fallbackName,
  magnetName,
  maskPhone,
  numberedName,
  resumeOffset,
  ROUTES,
  typeOf,
  type RawMessage
} from '../src/main/telegram/extract';
import { classifyTgError, TelegramRunner, readChunks, type TelegramSource } from '../src/main/telegram/engine';

const msg = (over: Partial<RawMessage>): RawMessage => ({ id: 1, date: 1_800_000_000, text: '', entities: [], ...over });

describe('extract', () => {
  it('turns a video document into a Telegram file item', () => {
    const f = extract(msg({ document: { name: 'Goa trip.mp4', mime: 'video/mp4', size: 2_100_000_000, kind: 'video' } }));
    expect(f).toEqual([expect.objectContaining({ kind: 'file', name: 'Goa trip.mp4', type: 'video', src: 'tg', size: 2_100_000_000 })]);
  });

  it('sends a .torrent document to aria2 through Telegram', () => {
    const f = extract(msg({ document: { name: 'debian.torrent', mime: 'application/x-bittorrent', size: 50_000, kind: 'file' } }));
    expect(f[0]).toMatchObject({ kind: 'file', type: 'torrent', src: 'tgtorrent' });
  });

  it('names documents that have no file name', () => {
    const f = extract(msg({ document: { mime: 'video/mp4', size: 10, kind: 'video' } }));
    expect(f[0]).toMatchObject({ kind: 'file', type: 'video' });
    expect((f[0] as { name: string }).name).toMatch(/^Video \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.mp4$/);
  });

  it('finds URL entities, hyperlinks and magnets in the text', () => {
    const text = 'grab https://download.blender.org/a.msi and magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=arch.iso ok';
    const f = extract(
      msg({
        text,
        entities: [
          { kind: 'url', offset: text.indexOf('https'), length: 'https://download.blender.org/a.msi'.length },
          { kind: 'textUrl', url: 'https://youtu.be/abc' }
        ]
      })
    );
    expect(f.map((x) => x.kind)).toEqual(['link', 'link', 'magnet']);
    expect(f[2]).toMatchObject({ name: 'arch.iso' });
  });

  it('adds a scheme to bare-domain URL entities and drops trailing punctuation', () => {
    const text = 'see example.com/file.zip.';
    const f = extract(msg({ text, entities: [{ kind: 'url', offset: 4, length: 'example.com/file.zip'.length }] }));
    expect(f).toEqual([expect.objectContaining({ kind: 'link', url: 'https://example.com/file.zip' })]);
    const g = extract(msg({ text: '(https://x.org/a_(b)) and https://y.org/z).' }));
    expect(g.map((x) => (x as { url: string }).url)).toEqual(['https://x.org/a_(b)', 'https://y.org/z']);
  });

  it('lists each link once', () => {
    const text = 'https://a.org/f.zip';
    const f = extract(msg({ text, entities: [{ kind: 'url', offset: 0, length: text.length }] }));
    expect(f).toHaveLength(1);
  });

  it('ignores plain text', () => {
    expect(extract(msg({ text: 'just a note, nothing to download' }))).toEqual([]);
  });

  it('labels albums', () => {
    const a = extract(msg({ id: 10, groupedId: 'g', document: { name: 'a.zip', size: 1, kind: 'file' } }));
    const b = extract(msg({ id: 11, groupedId: 'g', document: { name: 'b.pdf', size: 1, kind: 'file' } }));
    const c = extract(msg({ id: 12, document: { name: 'c.pdf', size: 1, kind: 'file' } }));
    const l = albumLabels([...a, ...b, ...c]);
    expect(l.get(10)).toBe('album, 1 of 2');
    expect(l.get(11)).toBe('album, 2 of 2');
    expect(l.has(12)).toBe(false);
  });
});

describe('helpers', () => {
  it('types files by MIME', () => {
    expect(typeOf('audio/mpeg', 'file')).toBe('audio');
    expect(typeOf('application/pdf', 'file')).toBe('doc');
    expect(typeOf(undefined, 'video')).toBe('video');
    expect(typeOf('application/octet-stream', 'file', 'x.torrent')).toBe('torrent');
  });

  it('computes the cutoff', () => {
    expect(cutoffSeconds(24, 1_800_000_000_000)).toBe(1_800_000_000 - 86_400);
  });

  it('routes each kind to its engine and tab', () => {
    expect(ROUTES.tg.tab).toBe('telegram');
    expect(ROUTES.tgtorrent.tab).toBe('torrent');
    expect(ROUTES.magnet.tab).toBe('torrent');
    expect(ROUTES.aria2.tab).toBe('normal');
    expect(ROUTES.ytdlp.tab).toBe('videos');
    expect(tabOf('telegram')).toBe('telegram');
  });

  it('magnet names, phone masks', () => {
    expect(magnetName('magnet:?xt=urn:btih:ABCDEF0123456789ABCDEF0123456789ABCDEF01')).toBe('ABCDEF0123456789ABCDEF0123456789ABCDEF01');
    expect(maskPhone('919876543210')).toBe('+91 98765 •••10');
    expect(fallbackName('audio/mpeg', 'audio', 0)).toMatch(/\.mp3$/);
  });

  it('resumes only from whole chunks', () => {
    expect(resumeOffset(0, 10 * CHUNK)).toBe(0);
    expect(resumeOffset(CHUNK * 3 + 100, 10 * CHUNK)).toBe(CHUNK * 3);
    expect(resumeOffset(11 * CHUNK, 10 * CHUNK)).toBe(0); // bigger than the file: start over
  });

  it('numbers names file.mp4 → file.1.mp4 → file.2.mp4', () => {
    const taken = new Set(['file.mp4', 'file.1.mp4']);
    expect(numberedName('file.mp4', (n) => taken.has(n))).toBe('file.2.mp4');
    expect(numberedName('free.mp4', (n) => taken.has(n))).toBe('free.mp4');
  });

  it('one-folder mode sends every tab to the file-links folder and keeps the others', () => {
    const s = { dirNormal: 'D:\\Dl', dirTorrent: 'D:\\Dl\\T', dirVideos: 'D:\\Dl\\V', dirTelegram: 'D:\\Dl\\Tg', oneFolder: false };
    expect(folderFor(s, 'telegram')).toBe('D:\\Dl\\Tg');
    expect(folderFor({ ...s, oneFolder: true }, 'telegram')).toBe('D:\\Dl');
    expect(folderFor({ ...s, oneFolder: true }, 'torrent')).toBe('D:\\Dl');
    expect(folderFor(s, 'torrent')).toBe('D:\\Dl\\T');
  });

  it('classifies Telegram errors', () => {
    expect(classifyTgError(Object.assign(new Error('x'), { errorMessage: 'FLOOD_WAIT', seconds: 23 }))).toMatchObject({ kind: 'flood', seconds: 23 });
    expect(classifyTgError(Object.assign(new Error('x'), { errorMessage: 'FILE_REFERENCE_EXPIRED' })).kind).toBe('fileref');
    expect(classifyTgError(Object.assign(new Error('x'), { errorMessage: 'AUTH_KEY_UNREGISTERED' })).kind).toBe('auth');
    expect(classifyTgError(new Error('Not connected')).kind).toBe('network');
    expect(classifyTgError(Object.assign(new Error('x'), { errorMessage: 'Timeout', code: -503 })).kind).toBe('server');
  });
});

// ---------------------------------------------------------------- engine against a fake source

const ref: TelegramRef = { peer: { kind: 'channel', id: '1', accessHash: '2' }, msgId: 5 };

class FakeSource implements TelegramSource {
  data: Buffer;
  calls: number[] = [];
  /** Errors thrown on the next chunks() calls, in order. */
  failNext: Error[] = [];
  refreshed = 0;
  constructor(size: number) {
    this.data = Buffer.alloc(size);
    for (let i = 0; i < size; i++) this.data[i] = i % 251;
  }
  signedIn() {
    return true;
  }
  async *chunks(_r: TelegramRef, offset: number, total: number): AsyncIterable<Buffer> {
    this.calls.push(offset);
    const err = this.failNext.shift();
    for (let o = offset; o < total; o += CHUNK) {
      if (err && o >= offset + CHUNK) throw err; // fail after one chunk
      yield this.data.subarray(o, Math.min(total, o + CHUNK));
    }
  }
  async refresh() {
    this.refreshed++;
  }
}

function makeJob(dir: string, size: number, name = 'file.bin'): Job {
  return {
    id: 'j1',
    kind: 'telegram',
    url: 'telegram:1/5',
    title: name,
    outName: name,
    status: 'queued',
    dir,
    files: [],
    totalBytes: size,
    doneBytes: 0,
    speed: 0,
    uploadSpeed: 0,
    eta: null,
    connections: 1,
    resumable: true,
    engine: 'telegram',
    telegram: ref,
    options: {},
    createdAt: 1,
    updatedAt: 1
  };
}

function harness(src: FakeSource, job: Job, policy: ExistsPolicy = 'rename') {
  const out = { finished: [] as { file: string; skipped: boolean }[], failed: [] as ErrorCode[], waits: [] as number[], signedOut: 0 };
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  const runner = new TelegramRunner(src, {
    slots: () => 2,
    list: () => [job],
    existsPolicy: () => policy,
    progress: () => {},
    started: (j) => (j.status = 'active'),
    renamed: () => {},
    waiting: (_j, s) => out.waits.push(s),
    finished: (j, file, skipped) => {
      j.status = 'completed';
      out.finished.push({ file, skipped });
      resolveDone();
    },
    failed: (j, code) => {
      j.status = 'error';
      out.failed.push(code);
      resolveDone();
    },
    signedOut: () => {
      out.signedOut++;
      resolveDone();
    }
  });
  return { runner, out, done };
}

describe('readChunks', () => {
  const size = CHUNK * 3 + 1234;
  const data = Buffer.from(Array.from({ length: size }, (_, i) => i % 251));
  /** A server that times out on every request over `max` bytes touching the byte `bad`. */
  const server = (bad: number, max: number) => {
    const asked: number[] = [];
    const read = async function* (offset: number, part: number, count: number) {
      for (let i = 0, o = offset; i < count && o < size; i++, o += part) {
        asked.push(part);
        if (part > max && o <= bad && bad < o + part) throw Object.assign(new Error('x'), { errorMessage: 'Timeout', code: -503 });
        yield data.subarray(o, Math.min(size, o + part));
      }
    };
    return { read, asked };
  };
  const dead = async function* (): AsyncGenerator<Buffer> {
    throw new Error('connection refused');
  };
  const collect = async (it: AsyncIterable<Buffer>) => {
    const out: Buffer[] = [];
    for await (const b of it) out.push(b);
    return out;
  };

  it.each([
    ['128 KB parts', CHUNK + 5, 128 * 1024],
    ['32 KB parts', CHUNK + 300_000, 32 * 1024],
    ['the short last chunk', size - 1, 128 * 1024]
  ])('reads a chunk the server times out on: %s', async (_n, bad, max) => {
    const out = await collect(readChunks(server(bad, max).read, dead, 0, size));
    expect(out.map((b) => b.length)).toEqual([CHUNK, CHUNK, CHUNK, 1234]);
    expect(Buffer.concat(out).equals(data)).toBe(true);
  });

  it('goes back to whole chunks after the bad one', async () => {
    const s = server(5, 128 * 1024);
    await collect(readChunks(s.read, dead, 0, size));
    expect(s.asked.slice(-3)).toEqual([CHUNK, CHUNK, CHUNK]);
  });

  it('reads the chunk by the other route when the usual connection never sends it', async () => {
    const bad = CHUNK + 200_000;
    for (const max of [128 * 1024, 32 * 1024, 4 * 1024]) {
      const other = server(bad, max);
      const out = await collect(readChunks(server(bad, 0).read, other.read, 0, size));
      expect(Buffer.concat(out).equals(data)).toBe(true);
      expect(other.asked.at(-1)).toBe(max);
    }
  });

  it('passes on a wait Telegram asks for on the other route', async () => {
    const flood = async function* (): AsyncGenerator<Buffer> {
      throw Object.assign(new Error('x'), { errorMessage: 'FLOOD_WAIT', seconds: 7 });
    };
    await expect(collect(readChunks(server(5, 0).read, flood, 0, size))).rejects.toMatchObject({ seconds: 7 });
  });

  it('does not take a key refused by the other route for a sign-out', async () => {
    const refuse = async function* (): AsyncGenerator<Buffer> {
      throw Object.assign(new Error('x'), { errorMessage: 'AUTH_KEY_UNREGISTERED' });
    };
    const out = await collect(readChunks(server(5, 32 * 1024).read, refuse, 0, size));
    expect(Buffer.concat(out).equals(data)).toBe(true);
    await expect(collect(readChunks(server(5, 0).read, refuse, 0, size))).rejects.toMatchObject({ errorMessage: 'Timeout' });
  });

  it('gives up when the smallest parts time out too', async () => {
    await expect(collect(readChunks(server(5, 0).read, dead, 0, size))).rejects.toMatchObject({ errorMessage: 'Timeout' });
  });
});

describe('TelegramRunner', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-tg-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('downloads a file through .part and renames it when done', async () => {
    const size = CHUNK * 2 + 1234;
    const src = new FakeSource(size);
    const job = makeJob(dir, size);
    const h = harness(src, job);
    h.runner.schedule();
    await h.done;
    const file = path.join(dir, 'file.bin');
    expect(h.out.finished).toEqual([{ file, skipped: false }]);
    expect(fs.readFileSync(file).equals(src.data)).toBe(true);
    expect(fs.existsSync(`${file}.part`)).toBe(false);
  });

  it('runs no more downloads at once than the setting allows, and starts more when it goes up', async () => {
    let slots = 1;
    const jobs = [1, 2, 3].map((n) => ({ ...makeJob(dir, 10, `f${n}.bin`), id: `j${n}`, createdAt: n }));
    const src = new FakeSource(10);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    src.chunks = async function* () {
      await gate;
      yield this.data;
    };
    const runner = new TelegramRunner(src, {
      slots: () => slots,
      list: () => jobs,
      existsPolicy: () => 'rename',
      progress: () => {},
      started: (j) => (j.status = 'active'),
      renamed: () => {},
      waiting: () => {},
      finished: (j) => (j.status = 'completed'),
      failed: (j) => (j.status = 'error'),
      signedOut: () => {}
    });
    runner.schedule();
    expect(jobs.map((j) => runner.isRunning(j.id))).toEqual([true, false, false]);
    slots = 2;
    runner.schedule();
    expect(jobs.map((j) => runner.isRunning(j.id))).toEqual([true, true, false]);
    open();
    await vi.waitFor(() => expect(jobs.every((j) => j.status === 'completed')).toBe(true));
  });

  it('resumes from the whole chunks in an existing .part', async () => {
    const size = CHUNK * 3;
    const src = new FakeSource(size);
    const job = makeJob(dir, size);
    // 1.5 chunks on disk: the half chunk is dropped and fetched again.
    fs.writeFileSync(path.join(dir, 'file.bin.part'), src.data.subarray(0, CHUNK + CHUNK / 2));
    const h = harness(src, job);
    h.runner.schedule();
    await h.done;
    expect(src.calls).toEqual([CHUNK]);
    expect(fs.readFileSync(path.join(dir, 'file.bin')).equals(src.data)).toBe(true);
  });

  it('existing file: Rename keeps both, Skip downloads nothing, Overwrite replaces', async () => {
    const size = 1000;
    fs.writeFileSync(path.join(dir, 'file.bin'), 'old');

    let src = new FakeSource(size);
    let job = makeJob(dir, size);
    let h = harness(src, job, 'rename');
    h.runner.schedule();
    await h.done;
    expect(job.outName).toBe('file.1.bin');
    expect(fs.readFileSync(path.join(dir, 'file.bin'), 'utf8')).toBe('old');

    src = new FakeSource(size);
    job = makeJob(dir, size);
    h = harness(src, job, 'skip');
    h.runner.schedule();
    await h.done;
    expect(h.out.finished[0].skipped).toBe(true);
    expect(src.calls).toEqual([]);

    src = new FakeSource(size);
    job = makeJob(dir, size);
    h = harness(src, job, 'overwrite');
    h.runner.schedule();
    await h.done;
    expect(fs.readFileSync(path.join(dir, 'file.bin')).equals(src.data)).toBe(true);
  });

  it('refreshes an expired file reference once and carries on', async () => {
    const size = CHUNK * 3;
    const src = new FakeSource(size);
    src.failNext = [Object.assign(new Error('x'), { errorMessage: 'FILE_REFERENCE_EXPIRED' })];
    const job = makeJob(dir, size);
    const h = harness(src, job);
    h.runner.schedule();
    await h.done;
    expect(src.refreshed).toBe(1);
    expect(src.calls).toEqual([0, CHUNK]);
    expect(fs.readFileSync(path.join(dir, 'file.bin')).equals(src.data)).toBe(true);
  });

  it('waits on FLOOD_WAIT and continues', async () => {
    const size = CHUNK * 2;
    const src = new FakeSource(size);
    src.failNext = [Object.assign(new Error('x'), { errorMessage: 'FLOOD_WAIT', seconds: 0.01 })];
    const job = makeJob(dir, size);
    const h = harness(src, job);
    h.runner.schedule();
    await h.done;
    expect(h.out.waits).toEqual([0.01]);
    expect(h.out.finished).toHaveLength(1);
  });

  it('a revoked session pauses instead of failing', async () => {
    const size = CHUNK * 2;
    const src = new FakeSource(size);
    src.failNext = [Object.assign(new Error('x'), { errorMessage: 'SESSION_REVOKED' })];
    const job = makeJob(dir, size);
    const h = harness(src, job);
    h.runner.schedule();
    await h.done;
    expect(h.out.signedOut).toBe(1);
    expect(h.out.failed).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'file.bin.part'))).toBe(true);
  });

  it('stops at once while Telegram is slow to send the next chunk', async () => {
    const size = CHUNK * 3;
    const src = new FakeSource(size);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let sent = 0;
    src.chunks = async function* (_r, offset, total) {
      for (let o = offset; o < total; o += CHUNK) {
        if (sent++ === 1) await gate; // the second chunk hangs until released
        yield src.data.subarray(o, Math.min(total, o + CHUNK));
      }
    };
    const job = makeJob(dir, size);
    const h = harness(src, job);
    h.runner.schedule();
    while (job.doneBytes < CHUNK) await new Promise((r) => setTimeout(r, 5));
    await h.runner.stop(job.id); // would hang here if the stop waited for the chunk
    expect(h.runner.busy).toBe(0);
    expect(fs.statSync(path.join(dir, 'file.bin.part')).size).toBe(CHUNK);
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(fs.statSync(path.join(dir, 'file.bin.part')).size).toBe(CHUNK); // the late chunk is dropped
    expect(h.out.finished).toEqual([]);
  });
});
