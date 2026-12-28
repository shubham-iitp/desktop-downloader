import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '../src/shared/types';

vi.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: () => false }, app: { getPath: () => os.tmpdir() } }));

const { JobManager } = await import('../src/main/jobs/JobManager');
const { defaultSettings } = await import('../src/main/settings');

/** Settings › Telegram › Telegram downloads at a time, changed while files download. */
describe('telegramParallel', () => {
  let dir: string;
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-tgp-'))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('2 → 1 puts the last download back in the queue, and 1 → 2 starts it again', async () => {
    const CHUNK = 512 * 1024;
    const settings = { ...defaultSettings(), dirTelegram: dir };
    const db = new Proxy({}, { get: () => () => undefined });
    const jm = new JobManager(db as never, { get: () => ({ ...settings }) } as never, { done() {}, failed() {} }, () => '', async () => Buffer.alloc(0));
    const offsets: Record<number, number[]> = {};
    jm.setTelegram(
      {
        signedIn: () => true,
        refresh: async () => {},
        async *chunks(ref: { msgId: number }, offset: number, total: number) {
          (offsets[ref.msgId] ??= []).push(offset);
          for (let o = offset; o < total; o += CHUNK) {
            await new Promise((r) => setTimeout(r, 10));
            yield Buffer.alloc(CHUNK);
          }
        }
      } as never,
      () => {}
    );
    const jobs: Job[] = [];
    for (const n of [1, 2, 3]) {
      jobs.push(await jm.addTelegram({ ref: { peer: { kind: 'chat', id: '1' }, msgId: n }, name: `f${n}.bin`, size: CHUNK * 1000 }, dir));
      await new Promise((r) => setTimeout(r, 3));
    }
    const status = () => jobs.map((j) => j.status);
    const set = async (n: number) => {
      const prev = { ...settings };
      settings.telegramParallel = n;
      await jm.applySettings(prev, settings);
    };
    await vi.waitFor(() => expect(jobs[1].doneBytes).toBeGreaterThan(CHUNK));
    expect(status()).toEqual(['active', 'active', 'queued']);

    await set(1);
    expect(status()).toEqual(['active', 'queued', 'queued']);
    await new Promise((r) => setTimeout(r, 50));
    expect(status()).toEqual(['active', 'queued', 'queued']); // the freed slot isn't refilled

    await set(2);
    await vi.waitFor(() => expect(status()).toEqual(['active', 'active', 'queued']));
    await vi.waitFor(() => expect(offsets[2]).toHaveLength(2));
    expect(offsets[2][1]).toBeGreaterThan(0); // carried on, not from the start
    await jm.applySettings({ ...settings }, settings); // no change: nothing happens
    expect(status()).toEqual(['active', 'active', 'queued']);
    await (jm as unknown as { tg: { shutdown(): Promise<void> } }).tg.shutdown();
  });
});
