import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { folderFor, type BrowserDownloadItem, type BrowserDownloadType, type Settings } from '@shared/types';
import { formatBytes } from '@shared/limits';
import { matchesSearch, sortItems, type SortKey } from '@shared/pickerList';
import { useTick } from '../hooks';
import { HiddenNote, NoMatches, PickerBar } from './PickerBar';
import { FolderFooter, PopupFrame } from './PopupFrame';

const ICON: Record<BrowserDownloadType, string> = {
  installer: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  video: 'M4 5h16v14H4zM10 9l5 3-5 3z',
  audio: 'M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  archive: 'M4 4h16v4H4zM6 8v12h12V8M10 12h4',
  other: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6'
};
const ICOL: Record<BrowserDownloadType, string> = { installer: '#1565C0', video: '#C2185B', audio: '#7B1FA2', archive: '#455A64', other: '#455A64' };
const TYPES: ['all' | BrowserDownloadType, string][] = [
  ['all', 'All'],
  ['video', 'Video'],
  ['audio', 'Audio'],
  ['archive', 'Archives'],
  ['installer', 'Installers'],
  ['other', 'Other']
];
const SORTS: [SortKey, string][] = [
  ['', 'Order received'],
  ['name', 'Name (A to Z)'],
  ['name-desc', 'Name (Z to A)'],
  ['size', 'Smallest first'],
  ['size-desc', 'Largest first']
];

const pill = (active: boolean, dim: boolean): CSSProperties => ({
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  height: 30,
  padding: '0 12px',
  borderRadius: 999,
  font: 'inherit',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  background: active ? 'var(--accent)' : 'transparent',
  color: active ? 'var(--accentText)' : 'var(--text)',
  border: `1px solid ${active ? 'var(--accent)' : 'var(--line)'}`,
  opacity: dim ? 0.5 : 1
});

function when(at: number, now: number): string {
  const m = Math.floor((now - at) / 60_000);
  return m < 1 ? 'Just now' : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ago`;
}

/**
 * V5.1 "Download from your browser": downloads the extension took over. Each ticked row becomes a
 * file job on the Normal tab. The browser's own downloads were cancelled, so closing without
 * adding means those files aren't downloaded.
 */
export function BrowserDownloadPopup({ items: received, settings, onClose, onAdded }: { items: BrowserDownloadItem[]; settings: Settings; onClose: () => void; onAdded: () => void }) {
  const [off, setOff] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState<'all' | BrowserDownloadType>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('');
  const [sortOpen, setSortOpen] = useState(false);
  const closeSort = useCallback(() => setSortOpen(false), []);
  // Rows are queued in the order shown.
  const items = useMemo(() => sortItems(received, sort, (x) => x), [received, sort]);
  // The search box goes when one file is left: its search goes with it.
  const searching = items.length > 1 && !!query.trim();
  const [folder, setFolder] = useState(folderFor(settings, 'normal'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useTick(30_000);
  const now = Date.now();
  useEffect(() => {
    // A type filter with nothing left in it goes back to All.
    if (filter !== 'all' && !items.some((x) => x.type === filter)) setFilter('all');
  }, [items, filter]);

  const on = (x: BrowserDownloadItem) => !off[x.id];
  const vis = useMemo(() => items.filter((x) => (filter === 'all' || x.type === filter) && (!searching || matchesSearch(query, x.name))), [items, filter, searching, query]);
  const sel = items.filter((x) => on(x) && !x.checking);
  const hidden = sel.filter((x) => !vis.includes(x));
  const visSel = vis.filter((x) => !x.checking);
  const allOn = visSel.length > 0 && visSel.every(on);
  const n = sel.length;
  const checking = items.filter((x) => x.checking).length;

  const add = async () => {
    if (!n) return;
    setBusy(true);
    setError('');
    let added = 0;
    for (const x of sel) {
      const r = await window.dl.add({ kind: 'file', url: 'browser', dir: folder, browserDl: { itemId: x.id } });
      if (r.ok) added++;
      else {
        setError(`${x.name}: ${r.error.message}`);
        break;
      }
    }
    setBusy(false);
    if (added) onAdded();
  };

  return (
    <PopupFrame
      titleId="bdp-title"
      title={items.length === 1 ? 'Download from your browser' : `${items.length} downloads from your browsers`}
      sub={`Taken over from the browser · its own download was cancelled · ${items.length} ${items.length === 1 ? 'file' : 'files'}`}
      closeLabel="Close without adding"
      onClose={onClose}
      width={920}
      escapeBlocked={sortOpen}
      narrowed={searching || filter !== 'all'}
      progress={checking ? { text: `Checking ${checking} link${checking === 1 ? '' : 's'} with the browser’s cookies…` } : undefined}
      head={
        <>
          {items.length > 1 && (
            <PickerBar
              id="bdp-search"
              placeholder="Search by name"
              query={query}
              setQuery={setQuery}
              sort={sort}
              setSort={setSort}
              sorts={SORTS}
              sortOpen={sortOpen}
              setSortOpen={setSortOpen}
              closeSort={closeSort}
            />
          )}
          {items.length > 1 && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <div role="group" aria-label="Show by type" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {TYPES.map(([k, label]) => {
                  const c = k === 'all' ? items.length : items.filter((x) => x.type === k).length;
                  return (
                    <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)} style={pill(filter === k, c === 0 && k !== 'all')}>
                      {label} <span style={{ fontWeight: 500, opacity: 0.75 }}>{c}</span>
                    </button>
                  );
                })}
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={allOn}
                  disabled={!visSel.length}
                  onChange={() => setOff((p) => ({ ...p, ...Object.fromEntries(visSel.map((x) => [x.id, allOn])) }))}
                  style={{ accentColor: 'var(--accent)', width: 15, height: 15, margin: 0 }}
                />
                {(allOn ? 'Deselect ' : 'Select ') + (filter === 'all' && !searching ? 'all' : `${visSel.length} shown`)}
              </label>
            </div>
          )}
          <HiddenNote count={hidden.length} noun="file" untick={() => setOff((p) => ({ ...p, ...Object.fromEntries(hidden.map((x) => [x.id, true])) }))} />
        </>
      }
      footer={
        <FolderFooter
          id="bdp-dir"
          label="Save to"
          folder={folder}
          setFolder={setFolder}
          count={n}
          busy={busy}
          addLabel={n ? `Add ${n} to queue` : 'Select items to add'}
          onAdd={() => void add()}
          error={error}
          note={n ? `Goes to: ${n} → Normal tab. Closing without adding won’t download these files.` : 'Nothing selected yet. Closing without adding won’t download these files.'}
        />
      }
    >
      {searching && vis.length === 0 && <NoMatches query={query} clear={() => setQuery('')} />}
      {vis.map((x) => {
        const meta = [
          x.checking || x.size == null ? '' : formatBytes(x.size),
          x.site,
          x.mime,
          x.checking ? '' : x.resumable === true ? 'resumable' : x.resumable === false ? 'can’t resume, 1 connection' : ''
        ]
          .filter(Boolean)
          .join('  ·  ');
        return (
          <div key={x.id} style={{ display: 'flex', gap: 14, padding: '12px 0', borderBottom: '1px solid var(--line)', alignItems: 'center' }}>
            <div style={{ width: 18, flex: 'none', display: 'flex' }}>
              {!x.checking && (
                <input
                  type="checkbox"
                  checked={on(x)}
                  onChange={() => setOff((p) => ({ ...p, [x.id]: on(x) }))}
                  aria-label={`Select ${x.name}`}
                  style={{ accentColor: 'var(--accent)', width: 18, height: 18, margin: 0, cursor: 'pointer' }}
                />
              )}
            </div>
            <div
              style={{
                flex: 'none',
                width: 40,
                height: 40,
                borderRadius: 10,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#FFFFFF',
                background: ICOL[x.type],
                opacity: x.checking ? 0.5 : 1
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d={ICON[x.type]} />
              </svg>
            </div>
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
              <span title={x.name} style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {x.name}
              </span>
              <span className="muted" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {meta}
              </span>
              {x.checking && (
                <span role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--run, var(--accent))' }}>
                  <span style={{ width: 80, height: 4, borderRadius: 2, background: 'var(--track)', overflow: 'hidden', display: 'inline-block' }}>
                    <span style={{ display: 'block', width: '45%', height: '100%', background: 'var(--run, var(--accent))' }} />
                  </span>
                  Checking link…
                </span>
              )}
              {x.note && (
                <span style={{ fontSize: 12, color: 'var(--warn)' }} role="note">
                  {x.note}
                </span>
              )}
            </div>
            <div style={{ flex: 'none', width: 150, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4, textAlign: 'right' }}>
              <span style={{ fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 999, whiteSpace: 'nowrap', border: '1px solid var(--muted)', color: 'var(--muted)' }}>aria2 · Normal tab</span>
              <span className="muted" style={{ fontSize: 12 }}>
                {when(x.at, now)} · {x.browserName.replace(/^Google |^Microsoft /, '')}
              </span>
            </div>
          </div>
        );
      })}
    </PopupFrame>
  );
}
