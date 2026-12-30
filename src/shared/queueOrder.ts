import type { Job, JobStatus, MoveTarget, Tab } from './types';
import { tabOf } from './types';

/*
 * V4.1 queue order. Each job has a rank (`order`, lower runs first). These helpers are pure, so the
 * main process (which applies a move) and the renderer (which draws the list) agree on the order.
 */

/** Jobs that share download slots: aria2's are shared by the Normal and Torrent tabs (and captured files on Videos). */
export type SlotGroup = 'aria2' | 'ytdlp' | 'telegram';

export const groupOf = (j: Pick<Job, 'engine'>): SlotGroup => (j.engine === 'ytdlp' ? 'ytdlp' : j.engine === 'telegram' ? 'telegram' : 'aria2');

export const rankOf = (j: Pick<Job, 'order' | 'createdAt'>): number => j.order ?? j.createdAt;

export const byRank = (a: Pick<Job, 'order' | 'createdAt'>, b: Pick<Job, 'order' | 'createdAt'>): number =>
  rankOf(a) - rankOf(b) || a.createdAt - b.createdAt;

/** Holds a download slot. */
export const isRunning = (s: JobStatus): boolean => s === 'active' || s === 'postprocessing';

/** A tile that can be dragged: queued, paused or downloading (not while ffmpeg runs). */
export const isMovable = (j: Pick<Job, 'status'>): boolean =>
  j.status === 'queued' || j.status === 'paused' || j.status === 'active';

/** Jobs that keep a rank: unfinished ones, failed ones included (an auto-retry keeps its place). */
export const isRanked = (s: JobStatus): boolean => s === 'queued' || s === 'active' || s === 'paused' || s === 'postprocessing' || s === 'error';

/**
 * One tab's list as the queue draws it: Downloading now (by rank), Up next (queued tiles by rank,
 * then paused ones by rank, so an old paused tile never sits above the queue), then failed and
 * finished tiles in the order they were added.
 */
export function tabSections(jobs: Job[], tab: Tab): { running: Job[]; upNext: Job[]; rest: Job[] } {
  const mine = jobs.filter((j) => tabOf(j.kind) === tab);
  return {
    running: mine.filter((j) => isRunning(j.status)).sort(byRank),
    upNext: [...mine.filter((j) => j.status === 'queued').sort(byRank), ...mine.filter((j) => j.status === 'paused').sort(byRank)],
    rest: mine.filter((j) => !isRunning(j.status) && j.status !== 'queued' && j.status !== 'paused').sort((a, b) => a.createdAt - b.createdAt)
  };
}

/**
 * Keeps a drop on the tile's own side of Up next: paused tiles stay below the queued ones. A queued
 * (or running) tile dropped among the paused ones goes to the end of the queue; a paused tile
 * dropped among the queued ones becomes the first paused one.
 */
export function clampTarget(upNext: Pick<Job, 'id' | 'status'>[], moved: Pick<Job, 'status'>, target: MoveTarget): MoveTarget {
  if ('start' in target) return target;
  const at = upNext.find((j) => j.id === target.before);
  const firstPaused = { before: upNext.find((j) => j.status === 'paused')?.id ?? null };
  if (moved.status === 'paused') return at?.status === 'queued' ? firstPaused : target;
  return at?.status === 'queued' ? target : firstPaused;
}

export interface QItem {
  id: string;
  tab: Tab;
  group: SlotGroup;
  status: JobStatus;
}

export interface MovePlan {
  /** Every ranked job, in its new order. */
  order: string[];
  /** Jobs to start now (the dropped job, or the waiting job that takes a stopped job's slot). */
  start: string[];
  /** Running jobs to stop; they keep their progress and wait in Up next. */
  stop: string[];
}

/**
 * Works out a move. `items` are all ranked jobs, sorted by rank. `freeSlot` says whether the moved
 * job's slot group has a free slot right now. Returns null when the move changes nothing.
 *
 * - Starts now: the job goes first. With every slot busy, the last download of that tab's
 *   Downloading now (or of the slot group) stops and becomes #1, so it carries on next.
 * - Into Up next: the job goes before `before` (null = the end). A running job dragged there
 *   stops, and the first waiting job of its group takes its slot. A paused `before` (or null)
 *   means after the tab's last queued job: ranks of paused jobs may be lower than the queue's,
 *   and they keep them, so a resumed job gets its old place back.
 */
export function planMove(items: QItem[], id: string, target: MoveTarget, freeSlot: boolean): MovePlan | null {
  const x = items.find((i) => i.id === id);
  if (!x || !(x.status === 'queued' || x.status === 'paused' || x.status === 'active')) return null;
  const rest = items.filter((i) => i.id !== id);
  const before = items.map((i) => i.id);

  if ('start' in target) {
    if (isRunning(x.status)) return null;
    let order = [x, ...rest];
    const stop: string[] = [];
    if (!freeSlot) {
      const active = rest.filter((i) => i.group === x.group && i.status === 'active');
      const d = active.filter((i) => i.tab === x.tab).pop() ?? active.pop();
      if (d) {
        order = [x, d, ...rest.filter((i) => i.id !== d.id)];
        stop.push(d.id);
      }
    }
    return { order: order.map((i) => i.id), start: [x.id], stop };
  }

  if (target.before === id) return null;
  let at = target.before == null ? -1 : rest.findIndex((i) => i.id === target.before);
  if (x.status !== 'paused' && (at < 0 || rest[at].status === 'paused')) {
    const lastQueued = rest.findLastIndex((i) => i.tab === x.tab && i.status === 'queued');
    if (lastQueued < 0 && x.status === 'queued') return null; // the only queued tile is already last
    at = lastQueued < 0 ? -1 : lastQueued + 1;
  }
  const order = [...rest];
  order.splice(at < 0 ? order.length : at, 0, x);

  if (x.status === 'active') {
    // The first waiting job of the group takes the slot; with nothing waiting, it would just restart.
    const promoted = order.find((i) => i.group === x.group && i.status === 'queued');
    if (!promoted) return null;
    const pi = order.indexOf(promoted);
    const xi = order.indexOf(x);
    if (pi > xi) {
      order.splice(pi, 1);
      order.splice(xi, 0, promoted);
    }
    return { order: order.map((i) => i.id), start: [promoted.id], stop: [x.id] };
  }

  const ids = order.map((i) => i.id);
  if (ids.every((v, i) => v === before[i])) return null;
  return { order: ids, start: [], stop: [] };
}

/** "#n" a queued job has (or will have) in its tab's Up next: 1 + queued tiles ahead of it. Paused tiles have no number. */
export function queueNumber(upNext: Pick<Job, 'id' | 'status'>[], id: string): number {
  let n = 0;
  for (const j of upNext) {
    if (j.status === 'queued') n++;
    if (j.id === id) return n;
  }
  return n;
}
