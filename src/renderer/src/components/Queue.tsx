import { useCallback, useEffect, useRef, useState, type DragEvent, type HTMLAttributes, type KeyboardEvent } from 'react';
import type { Density, Job, MoveTarget, Result, Tab } from '@shared/types';
import { tabOf } from '@shared/types';
import { clampTarget, isMovable, isRunning, queueNumber, tabSections } from '@shared/queueOrder';
import { formatBytes, formatEta, formatSpeed } from '@shared/limits';
import { Check, Dots, Folder, PauseIcon, Play, Close, Retry, Trash } from '../icons';
import { useDismiss, useTick } from '../hooks';
import type { BulkKind } from './RemoveDialog';

interface Props {
  tab: Tab;
  jobs: Job[];
  density: Density;
  /** V4.2: one line per download: name, progress, place in the queue or status. */
  collapsed: boolean;
  /** Settings › Max parallel downloads (aria2's slots, shared by the Normal and Torrent tabs). */
  parallel: number;
  /** Settings › Telegram downloads at a time. */
  tgParallel: number;
  onRemove: (job: Job) => void;
  /** ⋮ › Delete completed / paused / all: asks first. */
  onBulkRemove: (which: BulkKind) => void;
  /** A captured link expired: open the Videos panel on the page it came from. */
  onFetchAgain: (url: string) => void;
}

/** dataTransfer type of a dragged tile, so files or links dragged in from outside are ignored. */
const DRAG_TYPE = 'application/x-downloader-job';
/** How long the "moved" message (with Undo) stays. */
const TOAST_MS = 6000;

interface Toast {
  moveId: string | null;
  message: string;
  /** The tile the message is about: outlined while the message shows. */
  flash?: string;
  error?: boolean;
}

const sameTarget = (a: MoveTarget | null, b: MoveTarget | null) =>
  !!a && !!b && ('start' in a ? 'start' in b : !('start' in b) && a.before === b.before);

const headerBtn = { height: 32, gap: 8, padding: '0 12px', fontSize: 13, fontWeight: 500 } as const;

const short = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t);

/**
 * The queue for one tab: Downloading now, then Up next (numbered in the order it will start), then
 * finished and failed tiles. Any unfinished tile can be dragged to change its place (V4.1).
 */
export function Queue({ tab, jobs, density, collapsed, parallel, tgParallel, onRemove, onBulkRemove, onFetchAgain }: Props) {
  const videos = tab === 'videos';
  const tgTab = tab === 'telegram';
  const { running, upNext, rest } = tabSections(jobs, tab);
  const slots = videos ? 3 : tgTab ? tgParallel : parallel;
  const done = rest.filter((j) => j.status === 'completed').length;
  const queued = upNext.filter((j) => j.status === 'queued').length;
  /** Paused tiles Start all would start. */
  const stopped = upNext.length - queued;
  /** Waiting and downloading tiles Stop all would stop (not one ffmpeg is finishing). */
  const going = queued + running.filter((j) => j.status === 'active').length;

  const total = running.length + upNext.length + rest.length;

  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const menuRef = useDismiss<HTMLDivElement>(menuOpen, closeMenu);
  const [drag, setDrag] = useState<{ id: string; target: MoveTarget | null } | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const dragged = drag ? jobs.find((j) => j.id === drag.id) : undefined;
  // A job that finishes or fails mid-drag can't be moved any more: cancel the drag.
  useEffect(() => {
    if (drag && (!dragged || !isMovable(dragged))) setDrag(null);
  }, [drag, dragged]);
  useEffect(() => {
    setToast(null);
    setDrag(null);
    setMenuOpen(false);
  }, [tab]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), TOAST_MS);
    return () => clearTimeout(t);
  }, [toast]);
  // Keyboard moves re-order the list; keep focus on the tile that moved.
  useEffect(() => {
    if (!focusId) return;
    listRef.current?.querySelector<HTMLElement>(`[data-job="${focusId}"]`)?.focus();
  }, [focusId, jobs]);

  /** Same place it already has: dropping there changes nothing. */
  const isNoop = (j: Job, t: MoveTarget) => {
    if ('start' in t) return isRunning(j.status);
    if (t.before === j.id) return true;
    const k = upNext.findIndex((x) => x.id === j.id);
    return k >= 0 && (upNext[k + 1]?.id ?? null) === t.before;
  };

  const move = async (j: Job, to: MoveTarget, viaKeys = false) => {
    const target = clampTarget(upNext, j, to);
    if (isNoop(j, target)) return;
    const r = await window.dl.move(j.id, target);
    if (!r.ok) return setToast({ moveId: null, message: r.error.message, error: true });
    if (r.value.moveId) setToast({ moveId: r.value.moveId, message: r.value.message, flash: j.id });
    if (viaKeys) setFocusId(j.id);
  };

  /** Start all / Stop all: an error (engine down, Telegram signed out) shows in the toast. */
  const all = async (run: () => Promise<Result<void>>) => {
    const r = await run();
    if (!r.ok) setToast({ moveId: null, message: r.error.message, error: true });
  };

  const undo = async () => {
    const moveId = toast?.moveId;
    setToast(null);
    if (!moveId) return;
    const r = await window.dl.undoMove(moveId);
    if (!r.ok) setToast({ moveId: null, message: r.error.message, error: true });
  };

  /** Where a tile under the pointer puts the dragged one. */
  const targetAt = (over: Job, y: number, r: DOMRect): MoveTarget => {
    if (isRunning(over.status)) return { start: true };
    const k = upNext.findIndex((x) => x.id === over.id);
    if (k < 0) return { before: null }; // finished and failed tiles: the end of Up next
    if (y < r.top + r.height / 2) return { before: over.id };
    const next = upNext.slice(k + 1).find((x) => x.id !== drag?.id);
    return { before: next?.id ?? null };
  };

  const over = (to: MoveTarget) => (e: DragEvent<HTMLElement>) => {
    if (!drag || !dragged || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const target = clampTarget(upNext, dragged, to);
    if (!sameTarget(drag.target, target)) setDrag({ ...drag, target });
  };

  const upNextZone = (): MoveTarget => ({ before: upNext.find((x) => x.id !== drag?.id)?.id ?? null });

  /**
   * The gaps between tiles, and the drop line, belong to the list itself: there the tile or
   * heading nearest the pointer decides, so no spot in the queue refuses the drop.
   */
  const overList = (e: DragEvent<HTMLElement>) => {
    if (e.defaultPrevented || !drag || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
    const y = e.clientY;
    let best: { el: HTMLElement; r: DOMRect; d: number } | undefined;
    for (const el of listRef.current?.querySelectorAll<HTMLElement>('[data-job], [data-zone]') ?? []) {
      const r = el.getBoundingClientRect();
      const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
      if (!best || d < best.d) best = { el, r, d };
    }
    if (!best) return;
    const zone = best.el.dataset.zone;
    if (zone) return over(zone === 'start' ? { start: true } : upNextZone())(e);
    const j = jobs.find((x) => x.id === best.el.dataset.job);
    if (j) over(targetAt(j, y, best.r))(e);
  };

  const drop = (e: DragEvent<HTMLElement>) => {
    if (!drag || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    const { target } = drag;
    setDrag(null);
    if (dragged && target && isMovable(dragged)) void move(dragged, target);
  };

  const active = drag?.target && dragged && !isNoop(dragged, drag.target) ? drag.target : null;
  const startZone = !!active && 'start' in active;
  const others = running.filter((j) => j.id !== drag?.id);
  const lineLabel = (): string => {
    if (!active || !dragged) return '';
    if ('start' in active) {
      const bumped = running.length >= slots ? others[others.length - 1] : undefined;
      return bumped ? `Starts now · ${short(bumped.title, 18)} stops and becomes #1` : 'Starts now';
    }
    if (dragged.status === 'paused') return 'Moves here · stays paused';
    // A downloading tile dropped here frees its slot: the first waiting tile starts and leaves Up next.
    const promoted = isRunning(dragged.status) ? upNext.find((x) => x.status === 'queued') : undefined;
    const ahead = upNext.filter((x) => x.id !== dragged.id && x.id !== promoted?.id);
    // Dropped just before the tile that takes the slot: nothing waits ahead of it.
    const k = active.before == null ? ahead.length : Math.max(0, ahead.findIndex((x) => x.id === active.before));
    return `Becomes #${ahead.slice(0, k).filter((x) => x.status === 'queued').length + 1}`;
  };
  const line = <div className="drop-line" aria-hidden="true"><span>{lineLabel()}</span></div>;
  const lineBefore = (id: string) => !!active && !('start' in active) && active.before === id;

  const keys = (j: Job) => (e: KeyboardEvent<HTMLElement>) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || !isMovable(j)) return;
    e.preventDefault();
    const up = e.key === 'ArrowUp';
    if (isRunning(j.status)) {
      if (!up) void move(j, { before: upNext[0]?.id ?? null }, true);
      return;
    }
    const k = upNext.findIndex((x) => x.id === j.id);
    if (k < 0) return;
    if (up) void move(j, k === 0 ? { start: true } : { before: upNext[k - 1].id }, true);
    else if (k < upNext.length - 1) void move(j, { before: upNext[k + 2]?.id ?? null }, true);
  };

  const tile = (j: Job, section: 'running' | 'upNext' | 'rest') => {
    const movable = isMovable(j);
    const cls = [
      movable ? 'movable' : '',
      drag?.id === j.id ? 'dragging' : '',
      toast?.flash === j.id ? 'flash' : '',
      startZone && section === 'running' ? 'start-zone' : ''
    ]
      .filter(Boolean)
      .join(' ');
    const n = j.status === 'queued' ? queueNumber(upNext, j.id) : 0;
    const handlers: HTMLAttributes<HTMLDivElement> & { 'data-job': string } = {
      'data-job': j.id,
      draggable: movable,
      tabIndex: movable ? 0 : undefined,
      role: 'group',
      'aria-roledescription': movable ? 'draggable download' : undefined,
      'aria-label': movable
        ? `${j.title}${n ? `, number ${n} in Up next` : ''}. Drag to change its place in the queue, or press Alt+Up / Alt+Down.`
        : undefined,
      onDragStart: (e) => {
        if (!movable) return e.preventDefault();
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData(DRAG_TYPE, j.id);
        setToast(null);
        setDrag({ id: j.id, target: null });
      },
      onDragEnd: () => setDrag(null),
      onDragOver: (e) => {
        if (!drag || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
        over(targetAt(j, e.clientY, e.currentTarget.getBoundingClientRect()))(e);
      },
      onKeyDown: keys(j)
    };
    return (
      <div key={j.id} style={{ display: 'contents' }}>
        {lineBefore(j.id) && line}
        <JobRow
          job={j}
          queuePos={n}
          compact={density === 'compact'}
          oneLine={collapsed}
          className={cls}
          rowProps={handlers}
          onRemove={() => onRemove(j)}
          onFetchAgain={() => onFetchAgain(j.media?.pageUrl ?? j.url)}
        />
      </div>
    );
  };

  const empty = total === 0;
  const showRunning = running.length > 0 || (!!drag && !!dragged && !isRunning(dragged.status));

  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
          <h2 className="section-title">Queue</h2>
          <span className="muted" style={{ fontSize: 12 }}>
            Runs top to bottom
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8 }}>
          <button
            className="btn"
            disabled={stopped === 0}
            title={`Start every stopped download on this tab; ${slots} run at a time`}
            onClick={() => void all(() => window.dl.resumeAll(tab))}
            style={headerBtn}
          >
            <Play />
            Start all
          </button>
          <button
            className="btn"
            disabled={going === 0}
            title="Stop every waiting and downloading download on this tab"
            onClick={() => void all(() => window.dl.pauseAll(tab))}
            style={headerBtn}
          >
            <PauseIcon />
            Stop all
          </button>
          <div ref={menuRef} style={{ position: 'relative' }}>
            <button
              className="btn icon-btn"
              aria-label="More actions"
              title="More actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((o) => !o)}
              style={{ width: 32, height: 32 }}
            >
              <Dots />
            </button>
            {menuOpen && (
              <div role="menu" className="menu" style={{ right: 0, top: 36, minWidth: 210 }}>
                <button role="menuitem" className="menu-item" disabled={done === 0} title="Takes finished downloads off the list; the files stay" onClick={() => (closeMenu(), void window.dl.clearCompleted(tab))}>
                  <span>Clear completed</span>
                  <span className="muted">{done}</span>
                </button>
                <div className="menu-sep" />
                {(
                  [
                    ['completed', 'Delete completed…', done],
                    ['paused', 'Delete paused…', stopped],
                    ['all', 'Delete all…', total]
                  ] as const
                ).map(([which, label, n]) => (
                  <button key={which} role="menuitem" className="menu-item danger" disabled={n === 0} onClick={() => (closeMenu(), onBulkRemove(which))}>
                    <span>{label}</span>
                    <span className="muted">{n}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
      {toast && (
        <div role="status" className={`queue-toast${toast.error ? ' error' : ''}`}>
          {!toast.error && <Check size={16} style={{ flex: 'none', color: 'var(--ok)' }} />}
          <span style={{ flex: 1, minWidth: 0, lineHeight: 1.45, color: toast.error ? 'var(--err)' : undefined }}>{toast.message}</span>
          {toast.moveId && (
            <button className="btn" onClick={() => void undo()} style={{ height: 30, padding: '0 12px', fontSize: 12, fontWeight: 600 }}>
              Undo
            </button>
          )}
          <button className="btn icon-btn" aria-label="Dismiss" onClick={() => setToast(null)} style={{ width: 26, height: 26, border: 0, background: 'transparent' }}>
            <Close size={10} />
          </button>
        </div>
      )}
      {empty && (
        <div
          className="muted"
          style={{ padding: '48px 24px', textAlign: 'center', border: '1px dashed var(--line)', borderRadius: 12 }}
        >
          {videos
            ? 'Nothing here yet. Fetch videos from a page on the right to start.'
            : tgTab
              ? 'Nothing from Telegram yet. Fetch your drop group to start.'
              : 'Nothing here yet. Paste a link on the right to start.'}
        </div>
      )}
      <div ref={listRef} className="queue-list" hidden={empty} onDragOver={overList} onDrop={drop}>
        {showRunning && (
          <div className="queue-section" data-zone="start" onDragOver={over({ start: true })}>
            <span>Downloading now</span>
            <span>
              {running.length} of {slots} slot{slots === 1 ? '' : 's'} · drop a tile here to start it
            </span>
          </div>
        )}
        {startZone && line}
        {running.map((j) => tile(j, 'running'))}
        {upNext.length > 0 && (
          <div className="queue-section" data-zone="upnext" onDragOver={over(upNextZone())}>
            <span>Up next</span>
            <span>
              {queued} waiting · drag a tile to change its number
            </span>
          </div>
        )}
        {upNext.map((j) => tile(j, 'upNext'))}
        {active && !('start' in active) && active.before == null && line}
        {rest.map((j) => tile(j, 'rest'))}
      </div>
    </>
  );
}

const STATUS_COLOR: Record<string, string> = {
  active: 'var(--run)',
  postprocessing: 'var(--run)',
  queued: 'var(--muted)',
  paused: 'var(--warn)',
  completed: 'var(--ok)',
  error: 'var(--err)',
  probing: 'var(--muted)',
  cancelled: 'var(--muted)'
};

function JobRow({
  job: j,
  queuePos,
  compact,
  oneLine,
  className,
  rowProps,
  onRemove,
  onFetchAgain
}: {
  job: Job;
  queuePos: number;
  compact: boolean;
  oneLine: boolean;
  className: string;
  rowProps: HTMLAttributes<HTMLDivElement>;
  onRemove: () => void;
  onFetchAgain: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const torrent = j.kind === 'torrent';
  const ytdlp = j.engine === 'ytdlp';
  const tg = j.engine === 'telegram';
  const expired = j.status === 'error' && j.error?.code === 'LINK_EXPIRED' && !/fetching/i.test(j.error.message);
  const st = j.status;
  // Telegram's FLOOD_WAIT: count the seconds down on the row.
  useTick(j.waitUntil ? 1000 : 0);
  const waitLeft = j.waitUntil && st === 'active' ? Math.max(0, Math.ceil((j.waitUntil - Date.now()) / 1000)) : 0;
  const signedOut = tg && st === 'paused' && !!j.signedOut;
  const col = j.skipped ? 'var(--muted)' : waitLeft ? 'var(--warn)' : STATUS_COLOR[st];
  const known = j.totalBytes != null && j.totalBytes > 0;
  const pct = known ? Math.min(100, Math.floor((j.doneBytes / j.totalBytes!) * 100)) : st === 'completed' ? 100 : 0;
  const seeding = st === 'completed' && j.uploadSpeed > 0;

  const label = j.skipped
    ? 'Skipped'
    : waitLeft
      ? 'Waiting'
      : signedOut
        ? 'Signed out'
        : st === 'queued'
      ? `Queued · #${queuePos || 1}`
      : st === 'active'
        ? 'Downloading'
        : st === 'postprocessing'
          ? 'Processing'
          : st === 'paused'
          ? 'Paused'
          : st === 'completed'
            ? seeding
              ? 'Seeding'
              : 'Completed'
            : st === 'error'
              ? 'Failed'
              : st;

  const progress = known ? `${pct}%` : formatBytes(j.doneBytes);
  const detail = j.skipped
    ? 'Skipped: file already exists · nothing was downloaded'
    : waitLeft
      ? `${progress} · Telegram asked us to wait ${waitLeft} s · resumes automatically`
      : signedOut
        ? `${progress} · Sign in again to continue`
        : st === 'active'
      ? [
          progress,
          j.speed ? formatSpeed(j.speed) : torrent ? (known ? 'Connecting to peers…' : 'Fetching metadata…') : 'Connecting…',
          formatEta(j.eta),
          // aria2's `connections` = peers connected right now; numSeeders = those that have the whole file.
          torrent && known ? `${j.peers ?? 0} connected (${j.seeders ?? 0} seeding)` : '',
          torrent && j.uploadSpeed ? `↑ ${formatSpeed(j.uploadSpeed)}` : ''
        ]
          .filter(Boolean)
          .join('  ·  ')
      : st === 'postprocessing'
        ? `${j.postNote ?? 'Processing…'}  ·  ffmpeg`
        : st === 'queued'
        ? (j.doneBytes > 0 ? `${progress} kept · ` : '') +
          (queuePos <= 1 ? 'Next in line · starts when a slot frees up' : `Position ${queuePos} in queue · ${queuePos - 1} ahead of it`)
        : st === 'paused'
          ? `${progress} · paused${j.resumable ? '' : ' · resuming restarts from 0'}`
          : st === 'error'
            ? (j.error?.message ?? 'Download failed')
            : seeding
              ? `Finished · seeding ↑ ${formatSpeed(j.uploadSpeed)}`
              : 'Finished · file is ready';

  const meta = [
    known ? formatBytes(j.totalBytes) : st === 'completed' ? formatBytes(j.doneBytes) : 'Size unknown',
    tg
      ? 'Telegram'
      : j.kind === 'media'
      ? [j.host, j.media?.source === 'captured' ? 'captured' : '', ytdlp ? 'yt-dlp' : 'aria2c'].filter(Boolean).join(' · ')
      : !torrent
        ? [j.host, j.kind === 'metalink' ? 'Metalink' : j.resumable ? 'Resumable' : 'No resume'].filter(Boolean).join(' · ')
        : j.selectionNote,
    // V4.1: everything from the Telegram popup saves to the Telegram folder, whichever tab it runs in.
    j.fromTelegram && tabOf(j.kind) !== 'telegram' ? `from Telegram · saves to ${shortDir(j.dir)}` : ''
  ]
    .filter(Boolean)
    .join('  ·  ');

  const path = j.files.length === 1 || !torrent ? (j.files[0] ?? joinPath(j.dir, j.outName ?? j.title)) : joinPath(j.dir, j.title);
  const lo = torrent ? 5 : 1;
  const hi = torrent ? 200 : j.resumable ? 16 : 1;
  const step = torrent ? 5 : 1;
  const canPause = (st === 'active' || st === 'queued' || st === 'paused') && !signedOut;

  const copy = () => {
    void navigator.clipboard.writeText(`${j.title}: ${j.error?.message ?? ''}\n${j.url}\n${j.error?.detail ?? ''}`).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  if (oneLine) {
    const shown = st === 'postprocessing' ? 100 : j.skipped ? 0 : pct;
    const word = j.skipped
      ? 'Skipped'
      : waitLeft
        ? 'Waiting'
        : signedOut
          ? 'Signed out'
          : st === 'queued'
            ? `#${queuePos || 1}`
            : st === 'active'
              ? 'Now'
              : st === 'postprocessing'
                ? 'Processing'
                : st === 'paused'
                  ? 'Paused'
                  : st === 'completed'
                    ? seeding
                      ? 'Seeding'
                      : 'Done'
                    : st === 'error'
                      ? 'Failed'
                      : label;
    const pillCol = st === 'queued' && !waitLeft ? 'var(--text)' : col;
    // Speed and time left while it downloads; empty otherwise, so the bars stay lined up.
    const rate =
      st !== 'active' || signedOut
        ? ''
        : waitLeft
          ? `resumes in ${waitLeft} s`
          : j.speed
            ? [formatSpeed(j.speed), formatEta(j.eta)].filter(Boolean).join(' · ')
            : 'Connecting…';
    return (
      <div
        {...rowProps}
        aria-label={rowProps['aria-label'] ?? `${j.title}, ${known || st === 'completed' ? `${shown}%` : formatBytes(j.doneBytes)}, ${label}`}
        className={`row one-line${className ? ` ${className}` : ''}`}
      >
        <span title={j.title} className="one-line-name">
          {j.title}
        </span>
        <span className="one-line-rate" title={rate || undefined}>
          {rate}
        </span>
        <div className="one-line-progress">
          <div className={`bar${st === 'active' && !known ? ' indeterminate' : ''}`}>
            <div style={{ width: `${shown}%`, background: col, opacity: st === 'postprocessing' ? 0.55 : undefined }} />
          </div>
          <span>{known || st === 'completed' || st === 'postprocessing' ? `${shown}%` : '–'}</span>
        </div>
        <span className="one-line-pill" title={label} style={{ color: pillCol, borderColor: st === 'queued' && !waitLeft ? 'var(--line)' : pillCol }}>
          {word}
        </span>
      </div>
    );
  }

  return (
    <div {...rowProps} className={`row${compact ? ' compact' : ''}${className ? ` ${className}` : ''}`}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={j.title}>
            {j.title}
          </div>
          {!compact && (
            <>
              <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                {meta}
              </div>
              <div className="muted" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, fontSize: 12, minWidth: 0 }}>
                <Folder size={13} style={{ flex: 'none' }} />
                <span title={path} className="mono" style={{ fontSize: 11.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {path}
                </span>
              </div>
            </>
          )}
        </div>
        <span className="badge" style={{ color: col }}>
          {label}
        </span>
      </div>
      <div className={`bar${st === 'active' && !known ? ' indeterminate' : ''}`}>
        <div style={{ width: `${st === 'postprocessing' ? 100 : j.skipped ? 0 : pct}%`, background: col, opacity: st === 'postprocessing' ? 0.55 : undefined }} />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, color: st === 'error' ? 'var(--err)' : 'var(--muted)' }}>{detail}</span>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8 }}>
          {st !== 'completed' && !ytdlp && !tg && (
            <>
              <span className="muted" style={{ fontSize: 12 }}>
                {torrent ? 'Max peers' : 'Connections'}
              </span>
              <div className="stepper">
                <button
                  aria-label={torrent ? 'Lower max peers' : 'Fewer connections'}
                  disabled={j.connections <= lo}
                  onClick={() => void window.dl.setConnections(j.id, Math.max(lo, j.connections - step))}
                >
                  −
                </button>
                <span>{j.connections}</span>
                <button
                  aria-label={torrent ? 'Raise max peers' : 'More connections'}
                  disabled={j.connections >= hi}
                  onClick={() => void window.dl.setConnections(j.id, Math.min(hi, j.connections + step))}
                >
                  +
                </button>
              </div>
            </>
          )}
          {st === 'error' && (
            <>
              <button className="btn" onClick={copy} style={{ height: 30, padding: '0 10px', fontSize: 12, fontWeight: 500 }}>
                {copied ? 'Copied' : 'Copy details'}
              </button>
              <button
                className="btn"
                onClick={() => (expired ? onFetchAgain() : void window.dl.retry(j.id))}
                style={{ height: 30, padding: '0 10px', fontSize: 12, fontWeight: 600 }}
              >
                <Retry />
                {expired ? 'Fetch again' : 'Retry'}
              </button>
            </>
          )}
          {canPause && (
            <button
              className="btn icon-btn"
              aria-label={st === 'paused' ? 'Resume' : 'Pause'}
              title={st === 'paused' ? 'Resume' : 'Pause'}
              onClick={() => void (st === 'paused' ? window.dl.resume(j.id) : window.dl.pause(j.id))}
            >
              {st === 'paused' ? <Play /> : <PauseIcon />}
            </button>
          )}
          <button className="btn icon-btn" aria-label="Open containing folder" title="Open folder" onClick={() => void window.dl.reveal(j.id)}>
            <Folder />
          </button>
          <button
            className="btn icon-btn"
            aria-label="Remove from queue"
            title="Remove…"
            onClick={onRemove}
          >
            <Close />
          </button>
        </div>
      </div>
    </div>
  );
}

/** The last two folders of a path: "Downloads\\Telegram". */
function shortDir(dir: string): string {
  const sep = dir.includes('\\') ? '\\' : '/';
  return dir.replace(/[\\/]+$/, '').split(/[\\/]/).slice(-2).join(sep);
}

function joinPath(dir: string, name: string): string {
  const sep = dir.includes('\\') ? '\\' : '/';
  return dir.replace(/[\\/]+$/, '') + sep + name;
}
