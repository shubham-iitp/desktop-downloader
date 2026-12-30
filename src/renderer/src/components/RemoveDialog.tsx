import { useEffect, useRef, useState, type ReactNode } from 'react';
import { tabOf, type Job, type JobStatus, type Tab } from '@shared/types';
import { formatBytes } from '@shared/limits';
import { FileIcon, WinClose } from '../icons';

interface Props {
  job: Job;
  onClose: () => void;
}

const TAB_NAME: Record<Tab, string> = { torrent: 'Torrent', normal: 'Normal', videos: 'Videos', telegram: 'Telegram' };

function joinPath(dir: string, name: string): string {
  const sep = dir.includes('\\') ? '\\' : '/';
  return dir.replace(/[\\/]+$/, '') + sep + name;
}

/**
 * The × on a queue row: "Remove from list" keeps what's on disk;
 * "Delete (partial) file" also moves it to the Recycle Bin. Esc or the × close it without changes.
 */
export function RemoveDialog({ job: j, onClose }: Props) {
  const done = j.status === 'completed';
  const known = j.totalBytes != null && j.totalBytes > 0;
  const pct = known ? Math.floor((j.doneBytes / j.totalBytes!) * 100) : 0;
  const size = known ? formatBytes(j.totalBytes) : 'unknown size';
  const partial = !done && j.doneBytes > 0;
  const torrent = j.kind === 'torrent';
  const many = torrent && (j.torrentFiles?.length ?? j.files.length) > 1;
  const noun = many ? 'files' : 'file';

  const status = done
    ? `Completed · ${formatBytes(j.totalBytes ?? j.doneBytes)}`
    : j.status === 'error'
      ? partial
        ? `Failed · ${formatBytes(j.doneBytes)} saved`
        : 'Failed · nothing saved yet'
      : j.status === 'paused'
        ? `Paused at ${known ? `${pct}% of ${size}` : formatBytes(j.doneBytes)}`
        : (j.status === 'active' || j.status === 'postprocessing') && partial
          ? `Downloading · ${known ? `${pct}% of ${size}` : formatBytes(j.doneBytes)}`
          : 'Queued · not started';
  const path = !torrent && j.files[0] ? j.files[0] : joinPath(j.dir, torrent ? j.title : (j.outName ?? j.title));
  const deleteLabel = done ? `Delete ${noun}` : `Delete partial ${noun}`;
  const keepText = done
    ? `keeps the ${noun} where ${many ? 'they are' : 'it is'}.`
    : partial
      ? `stops it and keeps the partial ${noun}, so you can add the link again and resume.`
      : 'stops it. Nothing has been saved yet.';
  const deleteText = done
    ? `also moves the ${noun} to the Recycle Bin${torrent ? ', including any unselected files the torrent created' : ''}.`
    : `also moves what was downloaded so far, and its ${j.engine === 'ytdlp' ? '.part files' : j.engine === 'telegram' ? '.part file' : '.aria2 resume file'}, to the Recycle Bin${torrent ? ', including any unselected files the torrent created' : ''}.`;
  const tone = done ? 'var(--ok)' : 'var(--run)';

  return (
    <Frame
      title={done ? 'Remove this download?' : 'Stop and remove this download?'}
      deleteLabel={deleteLabel}
      canDelete={!j.skipped}
      onRemove={(del) => window.dl.cancel(j.id, del)}
      onClose={onClose}
    >
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', padding: '12px 14px', borderRadius: 10, background: 'var(--panel2)', border: '1px solid var(--line)' }}>
        <div
          style={{
            flex: 'none',
            width: 32,
            height: 32,
            borderRadius: 8,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: tone,
            border: `1px solid ${tone}`
          }}
        >
          <FileIcon size={16} />
        </div>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={j.title}>
            {j.title}
          </div>
          <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
            {status}
          </div>
          <div className="mono muted" style={{ fontSize: 11.5, marginTop: 4, overflowWrap: 'anywhere' }}>
            {path}
          </div>
        </div>
      </div>
      <div className="muted" style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, lineHeight: 1.5 }}>
        <div>
          <b style={{ color: 'var(--text)' }}>Remove from list</b> {keepText}
        </div>
        {/* A skipped job wrote nothing: the file on disk was already there, so there's nothing to delete. */}
        {!j.skipped && (
          <div>
            <b style={{ color: 'var(--text)' }}>{deleteLabel}</b> {deleteText}
          </div>
        )}
      </div>
    </Frame>
  );
}

export type BulkKind = 'completed' | 'paused' | 'all';

/** ⋮ › Delete completed / paused / all: the same two choices as the × on a row, for every matching download on the tab. */
export function BulkRemoveDialog({ tab, which, jobs, onClose }: { tab: Tab; which: BulkKind; jobs: Job[]; onClose: () => void }) {
  const mine = jobs.filter((j) => tabOf(j.kind) === tab && (which === 'all' || j.status === which));
  const n = mine.length;
  // Nothing left (removed, or resumed from the tray, while this was open).
  useEffect(() => {
    if (n === 0) onClose();
  }, [n, onClose]);
  if (n === 0) return null;

  const count = (...s: JobStatus[]) => mine.filter((j) => s.includes(j.status)).length;
  const parts: [number, string][] = [
    [count('active', 'postprocessing'), 'downloading'],
    [count('queued', 'probing'), 'queued'],
    [count('paused'), 'paused'],
    [count('error'), 'failed'],
    [count('completed'), 'completed']
  ];
  const bytes = mine.reduce((sum, j) => sum + (j.skipped ? 0 : j.doneBytes), 0);
  const kind = which === 'all' ? '' : `${which} `;
  const plural = n === 1 ? '' : 's';
  const them = n === 1 ? 'it' : 'them';
  const names = mine.slice(0, 3);
  const deleteLabel = which === 'paused' ? 'Delete partial files' : 'Delete files';
  const keepText =
    which === 'completed'
      ? ' and keeps the files where they are.'
      : which === 'paused'
        ? ` and keeps the partial files, so you can add the link${plural} again and resume.`
        : ', stops whatever is unfinished, and keeps every file, partial ones included.';
  const deleteText = `also moves ${
    which === 'completed' ? 'the files' : which === 'paused' ? 'what was downloaded so far, and the resume files,' : 'finished files, partial files and resume files'
  } to the Recycle Bin${mine.some((j) => j.kind === 'torrent') ? ', including any unselected files the torrents created' : ''}.`;

  return (
    <Frame
      title={which === 'all' ? `Remove all ${n} download${plural} on the ${TAB_NAME[tab]} tab?` : `Remove ${n} ${kind}download${plural}?`}
      deleteLabel={deleteLabel}
      canDelete={mine.some((j) => !j.skipped)}
      onRemove={(del) => window.dl.cancelMany(mine.map((j) => j.id), del)}
      onClose={onClose}
    >
      <div style={{ padding: '12px 14px', borderRadius: 10, background: 'var(--panel2)', border: '1px solid var(--line)' }}>
        {names.map((j) => (
          <div key={j.id} title={j.title} style={{ fontWeight: 600, lineHeight: 1.6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {j.title}
          </div>
        ))}
        {n > names.length && <div style={{ lineHeight: 1.6 }}>and {n - names.length} more</div>}
        <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
          {parts
            .filter(([k]) => k > 0)
            .map(([k, label]) => `${k} ${label}`)
            .join(' · ')}
          {bytes > 0 && ` · ${formatBytes(bytes)} downloaded`}
        </div>
      </div>
      <div className="muted" style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, lineHeight: 1.5 }}>
        <div>
          <b style={{ color: 'var(--text)' }}>Remove from list</b> takes {them} off the list{keepText}
        </div>
        {mine.some((j) => !j.skipped) && (
          <div>
            <b style={{ color: 'var(--text)' }}>{deleteLabel}</b> {deleteText}
          </div>
        )}
      </div>
    </Frame>
  );
}

interface FrameProps {
  title: string;
  deleteLabel: string;
  /** False when nothing was written, so there is nothing to delete. */
  canDelete: boolean;
  onRemove: (deleteFiles: boolean) => Promise<unknown>;
  onClose: () => void;
  children: ReactNode;
}

/** The dialog around both: title, ×, and the Remove from list / Delete buttons. */
function Frame({ title, deleteLabel, canDelete, onRemove, onClose, children }: FrameProps) {
  // Focus the dialog, not a button: no stray focus ring, and Enter can't trigger a choice by accident.
  const first = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    first.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const act = async (deleteFiles: boolean) => {
    setBusy(true);
    await onRemove(deleteFiles);
    onClose();
  };

  return (
    <div className="overlay">
      <div ref={first} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="remove-title" className="dialog" style={{ width: 480, outline: 'none' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
          <h2 id="remove-title" style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>
            {title}
          </h2>
          <button
            aria-label="Cancel"
            onClick={onClose}
            style={{
              width: 30,
              height: 30,
              margin: '-4px -6px 0 0',
              border: 0,
              borderRadius: 8,
              background: 'transparent',
              color: 'var(--muted)',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center'
            }}
          >
            <WinClose w={1.4} />
          </button>
        </div>
        {children}
        {/* Two equal full-width actions (Final Version). Esc and the × above cancel. */}
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${canDelete ? 2 : 1}, minmax(0, 1fr))`, gap: 12, paddingTop: 4 }}>
          <button
            className="btn"
            disabled={busy}
            onClick={() => void act(false)}
            style={{ height: 44, width: '100%', padding: '0 12px', borderRadius: 10, fontWeight: 600 }}
          >
            Remove from list
          </button>
          {canDelete && (
          <button
            disabled={busy}
            onClick={() => void act(true)}
            style={{
              height: 44,
              width: '100%',
              padding: '0 12px',
              border: 0,
              borderRadius: 10,
              background: 'var(--err)',
              color: '#FFFFFF',
              fontWeight: 600,
              cursor: 'pointer'
            }}
          >
            {deleteLabel}
          </button>
          )}
        </div>
      </div>
    </div>
  );
}
