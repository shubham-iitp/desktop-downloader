import { describe, expect, it } from 'vitest';
import { clampTarget, planMove, queueNumber, tabSections, type QItem } from '../src/shared/queueOrder';
import type { Job, JobStatus } from '../src/shared/types';

const q = (id: string, status: JobStatus, extra: Partial<QItem> = {}): QItem => ({ id, tab: 'normal', group: 'aria2', status, ...extra });

// 2 downloading, 9 waiting (the V4.1 design's Normal tab).
const normal = (): QItem[] => [q('a1', 'active'), q('a2', 'active'), ...Array.from({ length: 9 }, (_, i) => q(`w${i + 1}`, 'queued'))];

describe('planMove', () => {
  it('drops into Up next: takes that place, nothing starts or stops', () => {
    const p = planMove(normal(), 'w9', { before: 'w1' }, false)!;
    expect(p.order.slice(0, 4)).toEqual(['a1', 'a2', 'w9', 'w1']);
    expect(p.start).toEqual([]);
    expect(p.stop).toEqual([]);
  });

  it('drops at the end with before: null', () => {
    const p = planMove(normal(), 'w1', { before: null }, false)!;
    expect(p.order.at(-1)).toBe('w1');
  });

  it('dropping back where it was changes nothing', () => {
    expect(planMove(normal(), 'w3', { before: 'w4' }, false)).toBeNull();
    expect(planMove(normal(), 'w3', { before: 'w3' }, false)).toBeNull();
    expect(planMove(normal(), 'w9', { before: null }, false)).toBeNull();
  });

  it('Starts now with every slot busy: the last download stops and becomes #1', () => {
    const p = planMove(normal(), 'w9', { start: true }, false)!;
    expect(p.order.slice(0, 3)).toEqual(['w9', 'a2', 'a1']);
    expect(p.start).toEqual(['w9']);
    expect(p.stop).toEqual(['a2']);
  });

  it('Starts now with a free slot displaces nothing', () => {
    const p = planMove(normal(), 'w9', { start: true }, true)!;
    expect(p.order[0]).toBe('w9');
    expect(p.stop).toEqual([]);
  });

  it('Starts now displaces a download of the same tab before one of another tab sharing the slots', () => {
    const items = [q('a1', 'active'), q('t1', 'active', { tab: 'torrent' }), q('w1', 'queued')];
    expect(planMove(items, 'w1', { start: true }, false)!.stop).toEqual(['a1']);
  });

  it('Starts now never displaces another engine’s download', () => {
    const items = [q('v1', 'active', { group: 'ytdlp', tab: 'videos' }), q('w1', 'queued')];
    expect(planMove(items, 'w1', { start: true }, false)!.stop).toEqual([]);
  });

  it('a paused tile dropped at the top is started', () => {
    const items = [q('a1', 'active'), q('p1', 'paused')];
    expect(planMove(items, 'p1', { start: true }, true)!.start).toEqual(['p1']);
  });

  it('a running tile dropped at the top changes nothing', () => {
    expect(planMove(normal(), 'a1', { start: true }, false)).toBeNull();
  });

  it('an active tile dragged into Up next stops; the first waiting job takes its slot', () => {
    const p = planMove(normal(), 'a1', { before: 'w1' }, false)!;
    expect(p.stop).toEqual(['a1']);
    expect(p.start).toEqual(['w1']);
    // w1 runs first, a1 is next in line.
    expect(p.order.indexOf('w1')).toBeLessThan(p.order.indexOf('a1'));
    expect(p.order.indexOf('a1')).toBeLessThan(p.order.indexOf('w2'));
  });

  it('an active tile with nothing waiting stays where it is', () => {
    expect(planMove([q('a1', 'active'), q('a2', 'active')], 'a1', { before: null }, false)).toBeNull();
  });

  it('finished, failed and processing tiles can’t be moved', () => {
    for (const s of ['completed', 'error', 'postprocessing'] as JobStatus[]) {
      expect(planMove([q('x', s), q('w1', 'queued')], 'x', { start: true }, true)).toBeNull();
    }
  });
});

const job = (id: string, status: JobStatus, order: number, kind: Job['kind'] = 'file'): Job =>
  ({ id, kind, status, order, createdAt: order, title: id, url: '', dir: '', files: [], totalBytes: null, doneBytes: 0, speed: 0, uploadSpeed: 0, eta: null, connections: 1, resumable: true, options: {}, updatedAt: 0 }) as Job;

describe('queued above paused', () => {
  // p1 and p2 were paused in an earlier session, so they rank above the queue.
  const items = () => [q('p1', 'paused'), q('p2', 'paused'), q('w1', 'queued'), q('w2', 'queued'), q('w3', 'queued')];
  const up = [q('w1', 'queued'), q('w2', 'queued'), q('w3', 'queued'), q('p1', 'paused'), q('p2', 'paused')];

  it('a queued tile dropped at the first paused one goes to the end of the queue, not the front', () => {
    expect(planMove(items(), 'w1', { before: 'p1' }, false)!.order).toEqual(['p1', 'p2', 'w2', 'w3', 'w1']);
    expect(planMove(items(), 'w3', { before: 'p1' }, false)).toBeNull();
    expect(planMove([q('p1', 'paused'), q('w1', 'queued')], 'w1', { before: 'p1' }, false)).toBeNull();
  });

  it('a running tile dropped at the paused ones waits at the end of the queue', () => {
    const p = planMove([q('a1', 'active'), ...items()], 'a1', { before: 'p1' }, false)!;
    expect(p.order).toEqual(['p1', 'p2', 'w1', 'w2', 'w3', 'a1']);
    expect(p.start).toEqual(['w1']);
  });

  it('paused tiles can be reordered among themselves', () => {
    expect(planMove(items(), 'p2', { before: 'p1' }, false)!.order.slice(0, 2)).toEqual(['p2', 'p1']);
  });

  it('clamps a drop to the tile’s own side', () => {
    expect(clampTarget(up, up[0], { before: 'p2' })).toEqual({ before: 'p1' });
    expect(clampTarget(up, up[0], { before: null })).toEqual({ before: 'p1' });
    expect(clampTarget(up, up[0], { before: 'w3' })).toEqual({ before: 'w3' });
    expect(clampTarget(up, up[4], { before: 'w2' })).toEqual({ before: 'p1' });
    expect(clampTarget(up, up[3], { before: null })).toEqual({ before: null });
    expect(clampTarget(up, up[4], { start: true })).toEqual({ start: true });
    expect(clampTarget(up.slice(0, 3), up[0], { before: null })).toEqual({ before: null });
  });
});

describe('tabSections and queueNumber', () => {
  it('sorts each section by rank and numbers only queued tiles', () => {
    const jobs = [job('c', 'queued', 3), job('d', 'completed', 0), job('p', 'paused', 2), job('b', 'queued', 1), job('a', 'active', 9), job('t', 'queued', 0, 'torrent')];
    const s = tabSections(jobs, 'normal');
    expect(s.running.map((j) => j.id)).toEqual(['a']);
    expect(s.upNext.map((j) => j.id)).toEqual(['b', 'c', 'p']);
    expect(s.rest.map((j) => j.id)).toEqual(['d']);
    expect(queueNumber(s.upNext, 'b')).toBe(1);
    expect(queueNumber(s.upNext, 'c')).toBe(2);
  });

  it('new downloads go above ones paused in an earlier session', () => {
    const jobs = [job('old1', 'paused', 1), job('old2', 'paused', 2), job('new1', 'queued', 100), job('new2', 'queued', 101)];
    expect(tabSections(jobs, 'normal').upNext.map((j) => j.id)).toEqual(['new1', 'new2', 'old1', 'old2']);
  });

  it('falls back to createdAt for jobs from older versions', () => {
    const old = { ...job('o', 'queued', 0), order: undefined, createdAt: 5 };
    const s = tabSections([job('n', 'queued', 10), old], 'normal');
    expect(s.upNext.map((j) => j.id)).toEqual(['o', 'n']);
  });
});
