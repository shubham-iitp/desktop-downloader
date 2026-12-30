import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '../src/shared/types';

vi.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: () => false }, app: { getPath: () => os.tmpdir() } }));

const { JobManager } = await import('../src/main/jobs/JobManager');
const { defaultSettings } = await import('../src/main/settings');

const CHUNK = 512 * 1024;

/** ⋮ › Delete completed / paused / all. */
describe('cancelMany', () => {
  let dir: string;
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-many-'))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** f1 finishes, f2 is paused part-way, f3 downloads, f4 waits. */
  async function setup() {
    const started: number[] = [];
    const db = new Proxy({}, { get: () => () => undefined });
    const settings = { ...defaultSettings(), dirTelegram: dir, telegramParallel: 1 };
    const jm = new JobManager(db as never, { get: () => settings } as never, { done() {}, failed() {} }, () => '', async () => Buffer.alloc(0));
    jm.setTelegram(
      {
        signedIn: () => true,
        refresh: async () => {},
        async *chunks(ref: { msgId: number }, offset: number, total: number) {
          started.push(ref.msgId);
          for (let o = offset; o < total; o += CHUNK) {
            await new Promise((r) => setTimeout(r, 5));
            yield Buffer.alloc(CHUNK);
          }
        }
      } as never,
      () => {}
    );
    const add = (n: number, chunks: number): Promise<Job> =>
      jm.addTelegram({ ref: { peer: { kind: 'chat', id: '1' }, msgId: n }, name: `f${n}.bin`, size: CHUNK * chunks }, dir);
    const f1 = await add(1, 2);
    await vi.waitFor(() => expect(f1.status).toBe('completed'));
    const f2 = await add(2, 2000);
    await vi.waitFor(() => expect(f2.doneBytes).toBeGreaterThan(CHUNK));
    await jm.pause(f2.id);
    const f3 = await add(3, 2000);
    const f4 = await add(4, 2000);
    await vi.waitFor(() => expect(f3.doneBytes).toBeGreaterThan(CHUNK));
    expect([f1, f2, f3, f4].map((j) => j.status)).toEqual(['completed', 'paused', 'active', 'queued']);
    const stop = () => (jm as unknown as { tg: { shutdown(): Promise<void> } }).tg.shutdown();
    return { jm, f1, f2, f3, f4, started, stop };
  }
  const left = (jm: { list(): Job[] }) => jm.list().map((j) => j.title);

  it('deletes only the given downloads, with their files', async () => {
    const { jm, f1, f2, stop } = await setup();
    expect(fs.readdirSync(dir)).toHaveLength(3);
    await jm.cancelMany([f2.id], true);
    expect(left(jm)).toEqual(['f1.bin', 'f3.bin', 'f4.bin']);
    expect(fs.readdirSync(dir).some((f) => f.startsWith('f2'))).toBe(false);
    await jm.cancelMany([f1.id, 'gone'], true);
    expect(left(jm)).toEqual(['f3.bin', 'f4.bin']);
    expect(fs.existsSync(path.join(dir, 'f1.bin'))).toBe(false);
    await stop();
  });

  it('delete all never starts a waiting download on the way out, and leaves no files', async () => {
    const { jm, f1, f2, f3, f4, started, stop } = await setup();
    await jm.cancelMany([f1.id, f2.id, f3.id, f4.id], true);
    expect(left(jm)).toEqual([]);
    expect(started).toEqual([1, 2, 3]);
    expect(fs.readdirSync(dir)).toEqual([]);
    await stop();
  });

  it('remove from list keeps the files', async () => {
    const { jm, f1, f2, stop } = await setup();
    await jm.cancelMany([f1.id, f2.id], false);
    expect(left(jm)).toEqual(['f3.bin', 'f4.bin']);
    expect(fs.existsSync(path.join(dir, 'f1.bin'))).toBe(true);
    expect(fs.readdirSync(dir).some((f) => f.startsWith('f2'))).toBe(true);
    await stop();
  });
});
