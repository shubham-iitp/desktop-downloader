import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { folderFor } from '@shared/types';
import { FolderFooter, PopupFrame, SkeletonRow } from './PopupFrame';
import type { CaptureGroup, CaptureItem, CaptureUpdate, Settings } from '@shared/types';
import { Check, Chevron, NoVideo, PlayFilled, WinClose } from '../icons';
import { useDismiss } from '../hooks';
import { matchesSearch, sizeFromLabel, sortItems, type SortKey } from '@shared/pickerList';
import { HiddenNote, NoMatches, PickerBar } from './PickerBar';
import { closestQuality, qualityUnion } from '@shared/directLinks';

interface Props {
  capture: CaptureUpdate;
  settings: Settings;
  onClose: () => void;
  /** "Fetch again" on the empty state: back to the Videos panel with this page. */
  onFetchAgain: (url: string) => void;
  /** After Add N to queue. */
  onAdded: () => void;
}

interface RowState {
  on: boolean;
  lines: string[];
  /** Quality keys already queued (rows are marked "Added"). */
  added: string[];
  /** A title typed over the row's own (double-click the title); the file is named after it. */
  name?: string;
}

const HUES = ['#3A4D6B', '#5A3B5E', '#2F5A4A', '#6B4A2F', '#4A4F5C', '#5C3A3A'];

function hueOf(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return HUES[h % HUES.length];
}

export function duration(sec?: number): string {
  if (!sec || !Number.isFinite(sec)) return '';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

/**
 * Captured HLS / DASH streams start unticked (often long and large); everything else ticked.
 * `all`: the "Quality for all" choice, which rows arriving later follow too.
 */
const initialRow = (it: CaptureItem, all = ''): RowState => ({
  on: it.type !== 'hls' && it.type !== 'dash',
  lines: [all ? closestQuality(all, it.qualities) : it.defaultQuality],
  added: []
});

/**
 * "Videos found": opens the moment the capture session ends and fills in while scans run.
 * Each ticked row at each picked quality becomes one queue job. Closing discards anything not added.
 */
export function VideosPopup({ capture, settings, onClose, onFetchAgain, onAdded }: Props) {
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [openQ, setOpenQ] = useState('');
  const [folder, setFolder] = useState(folderFor(settings, 'videos'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  /** "Quality for all" (top of the list): '' until picked. */
  const [allQ, setAllQ] = useState('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('');
  const closeQ = useCallback(() => setOpenQ(''), []);

  // New rows arrive while scanning; keep the user's choices for the ones already shown.
  useEffect(() => {
    setRows((prev) => {
      const next = { ...prev };
      for (const it of capture.items) if (!next[it.id]) next[it.id] = initialRow(it, allQ);
      return next;
    });
  }, [capture.items, allQ]);

  const scanning = capture.phase === 'scanning';
  const st = (id: string) => rows[id] ?? initialRow(capture.items.find((i) => i.id === id)!, allQ);
  // Sorted, then narrowed by the search. Rows are queued in the order shown.
  const items = useMemo(
    () =>
      sortItems(capture.items, sort, (it) => {
        const r = st(it.id);
        return { name: r.name ?? it.title, length: it.duration, size: sizeFromLabel(it.qualities.find((q) => q.key === r.lines[0])?.size) };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [capture.items, sort, rows]
  );
  const searching = !!query.trim();
  const vis = items.filter((it) => matchesSearch(query, rows[it.id]?.name, it.title));
  // Download clicked again on a video already listed: the search mustn't hide where it is.
  const highlighted = capture.groups?.find((g) => g.highlight)?.key;
  useEffect(() => {
    if (highlighted) setQuery('');
  }, [highlighted]);
  // "Quality for all": every row not queued yet switches to it (or the closest it offers).
  const pickAll = (k: string) => {
    setAllQ(k);
    setOpenQ('');
    setRows((prev) => {
      const next = { ...prev };
      for (const it of items) {
        const r = next[it.id] ?? initialRow(it, k);
        if (r.added.length) continue;
        next[it.id] = { ...r, lines: [closestQuality(k, it.qualities)] };
      }
      return next;
    });
  };
  // "Select all" acts on the rows shown.
  const open = vis.filter((it) => !st(it.id).added.length);
  const allOn = open.length > 0 && open.every((it) => st(it.id).on);
  const tick = (list: CaptureItem[], on: boolean) => setRows((prev) => {
    const next = { ...prev };
    for (const it of list) next[it.id] = { ...(next[it.id] ?? initialRow(it, allQ)), on };
    return next;
  });
  const allOptions = useMemo(() => qualityUnion(items.map((it) => it.qualities)), [items]);
  const pending = useMemo(
    () => items.flatMap((it) => (st(it.id).on ? st(it.id).lines.filter((q) => !st(it.id).added.includes(q)).map((q) => [it.id, q] as const) : [])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, rows]
  );
  const count = pending.length;
  const shown = new Set(vis.map((it) => it.id));
  const waiting = new Set(pending.map(([id]) => id));
  const hidden = items.filter((it) => waiting.has(it.id) && !shown.has(it.id));
  const set = (id: string, fn: (r: RowState) => Partial<RowState>) => setRows((p) => ({ ...p, [id]: { ...st(id), ...fn(p[id] ?? st(id)) } }));

  const add = async () => {
    if (!count) return;
    setBusy(true);
    setError('');
    const failures: string[] = [];
    for (const [itemId, quality] of pending) {
      // `url` is ignored for video jobs: the main process looks the row up in its own session.
      const r = await window.dl.add({ kind: 'media', url: 'capture', dir: folder, media: { sessionId: capture.sessionId, itemId, quality, name: st(itemId).name } });
      if (r.ok) set(itemId, (x) => ({ added: [...x.added, quality] }));
      else failures.push(r.error.message);
    }
    setBusy(false);
    if (failures.length < pending.length) onAdded();
    if (failures.length) setError(failures[0]);
    else onClose(); // everything queued: done with this list
  };

  const pages = capture.progress.total;
  const groups = capture.groups;
  const plural = (n: number) => `${n} page${n === 1 ? '' : 's'}`;
  const link = capture.fromLink;
  const videos = (n: number) => `${n} video${n === 1 ? '' : 's'}`;
  const sub = link
    ? [link.title || hostName(capture.url), link.total > 1 ? videos(link.total) : '', link.unreadable ? `${link.unreadable} couldn’t be read (private or removed)` : '']
        .filter(Boolean)
        .join(' · ')
    : groups
      ? `Sent from the browser extension${groups.some((g) => g.key === 'v2') ? ' and a Fetch videos session' : ''} · ${plural(groups.length)}`
      : `From ${plural(pages)} you visited in ${capture.browserName}`;
  const progress = !scanning
    ? undefined
    : link
      ? link.total > 1
        ? { text: `Reading videos · ${capture.progress.done} of ${link.total}`, pct: Math.round((capture.progress.done / link.total) * 100) }
        : { text: 'Reading the link…' }
      : { text: `Scanning ${capture.progress.done} of ${pages} page${pages === 1 ? '' : 's'}…`, pct: Math.round((capture.progress.done / Math.max(1, pages)) * 100) };
  const allLabel = allQ ? (allOptions.find((o) => o.key === allQ)?.label ?? allQ) : 'Each video’s own';
  const head =
    items.length > 1 ? (
      <>
      <PickerBar
        id="pop-search"
        placeholder="Search videos"
        query={query}
        setQuery={(q) => {
          setQuery(q);
          setOpenQ('');
        }}
        sort={sort}
        setSort={setSort}
        sorts={[
          ['', capture.fromLink && capture.fromLink.total > 1 ? 'Playlist order' : 'Order found'],
          ['name', 'Name (A to Z)'],
          ['name-desc', 'Name (Z to A)'],
          ['length', 'Shortest first'],
          ['length-desc', 'Longest first'],
          ['size', 'Smallest first'],
          ['size-desc', 'Largest first']
        ]}
        sortOpen={openQ === 'sort'}
        setSortOpen={(o) => setOpenQ(o ? 'sort' : '')}
        closeSort={closeQ}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={allOn}
            disabled={!open.length}
            onChange={() => tick(open, !allOn)}
            style={{ accentColor: 'var(--accent)', width: 16, height: 16, margin: 0, cursor: 'pointer' }}
          />
          {(allOn ? 'Deselect ' : 'Select ') + (searching ? `${open.length} shown` : 'all')}
        </label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="muted" style={{ fontSize: 13 }}>
            Quality for all
          </span>
          <QualityLine
            open={openQ === 'all'}
            toggle={() => setOpenQ(openQ === 'all' ? '' : 'all')}
            close={closeQ}
            multi
            disabled={false}
            label={allLabel}
            removable={false}
            remove={() => {}}
            options={allOptions.map((o) => ({ key: o.key, name: o.label, size: '', on: o.key === allQ, taken: false }))}
            pick={pickAll}
          />
        </div>
      </div>
      <HiddenNote count={hidden.length} noun="video" untick={() => tick(hidden, false)} />
      </>
    ) : undefined;
  const row = (it: CaptureItem) => <Row key={it.id} it={it} st={st(it.id)} set={(fn) => set(it.id, fn)} openQ={openQ} setOpenQ={setOpenQ} closeQ={closeQ} />;
  return (
    <PopupFrame
      titleId="pop-title"
      title="Videos found"
      sub={sub}
      closeLabel="Close and discard anything not added"
      onClose={onClose}
      escapeBlocked={!!openQ}
      progress={progress}
      head={head}
      narrowed={searching}
      footer={
        <FolderFooter
          id="pop-dir"
          label="Save to"
          folder={folder}
          setFolder={setFolder}
          count={count}
          busy={busy}
          addLabel={count ? `Add ${count} to queue` : 'Add to queue'}
          onAdd={() => void add()}
          error={error}
        />
      }
    >
      {groups &&
        groups.map((g) => {
          const mine = vis.filter((it) => it.group === g.key);
          if (searching && !mine.length) return null;
          return (
            <Group key={g.key} g={g}>
              {mine.map(row)}
            </Group>
          );
        })}
      {searching && items.length > 0 && vis.length === 0 && <NoMatches query={query} clear={() => setQuery('')} />}
      {!groups && !scanning && items.length === 0 && (
        <div style={{ padding: '56px 16px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, textAlign: 'center' }}>
          <span className="muted">
            <NoVideo />
          </span>
          <div style={{ fontSize: 16, fontWeight: 700 }}>
            {link?.blocked ? 'YouTube is asking to confirm you’re not a bot' : link ? 'yt-dlp couldn’t read any videos from this link' : 'No downloadable videos found on this page'}
          </div>
          {link && (
            <div className="muted" style={{ fontSize: 13, maxWidth: 460, lineHeight: 1.5 }}>
              {link.blocked
                ? 'YouTube is turning away downloads from your internet connection for now, usually after many videos were read quickly. It normally clears within a few hours: each try before then can make it last longer. Meanwhile, open the video in your browser and use the extension’s Download button.'
                : 'The video may be private, removed, or need a sign-in. Check the link opens in your browser.'}
            </div>
          )}
          <button className="btn" onClick={() => onFetchAgain(capture.url)} style={{ marginTop: 6, height: 38, padding: '0 16px', borderRadius: 10, fontWeight: 600 }}>
            Fetch again
          </button>
        </div>
      )}
      {link?.blocked && items.length > 0 && (
        <div role="status" style={{ margin: '12px 0 0', padding: '10px 12px', borderRadius: 10, border: '1px solid var(--warn)', fontSize: 13, lineHeight: 1.5 }}>
          <b style={{ color: 'var(--warn)' }}>YouTube stopped answering after {items.length} of {link.total} videos</b> (it’s asking to confirm you’re not a bot). The
          videos below can be added. Fetch the playlist again in a few hours for the rest.
        </div>
      )}
      {!groups && vis.map(row)}
      {!groups && scanning && <SkeletonRow thumb={{ w: 128, h: 72, r: 8 }} />}
    </PopupFrame>
  );
}

/** V5: one page sent from the browser extension: "From: <title> · <site>", then its videos. */
function Group({ g, children }: { g: CaptureGroup; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  // Download clicked again on a video already listed: show where it is.
  useEffect(() => {
    if (g.highlight) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [g.highlight]);
  return (
    <section
      ref={ref}
      aria-label={`From ${g.title}`}
      style={{
        margin: '12px 0 4px',
        padding: '10px 12px 0',
        borderRadius: 10,
        boxShadow: g.highlight ? 'inset 0 0 0 2px var(--accent)' : 'none',
        transition: 'box-shadow .2s ease'
      }}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 700, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }} title={g.title}>
          From: {g.title}
          <span className="muted" style={{ fontWeight: 500 }}>
            {' '}
            · {g.site}
          </span>
        </span>
        {g.highlight && (
          <span role="status" style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)' }}>
            Already in this list
          </span>
        )}
        {!g.highlight && g.scanning && (
          <span role="status" className="muted" style={{ fontSize: 12 }}>
            Scanning this page…
          </span>
        )}
      </div>
      <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
        {g.via}
      </div>
      {children}
      {g.scanning && <SkeletonRow thumb={{ w: 128, h: 72, r: 8 }} />}
      {g.empty && (
        <div className="muted" style={{ padding: '14px 0', fontSize: 13, borderBottom: '1px solid var(--line)' }}>
          No downloadable video found on this page.
        </div>
      )}
    </section>
  );
}

/** The row's title; double-click to rename the file it saves to (Enter or click away keeps it, Esc cancels). */
function Title({ it, name, locked, rename }: { it: CaptureItem; name?: string; locked: boolean; rename: (name: string | undefined) => void }) {
  const [editing, setEditing] = useState(false);
  // Enter / Esc end the edit; the blur that follows as the field goes away must not save again.
  const ended = useRef(false);
  const shown = name ?? it.title;
  if (editing) {
    const done = (v: string | null) => {
      if (ended.current) return;
      ended.current = true;
      setEditing(false);
      if (v === null) return;
      const t = v.replace(/\s+/g, ' ').trim();
      rename(t && t !== it.title ? t : undefined);
    };
    return (
      <input
        className="input"
        autoFocus
        defaultValue={shown}
        maxLength={200}
        aria-label="File name"
        onFocus={(e) => e.currentTarget.select()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') done(e.currentTarget.value);
          else if (e.key === 'Escape') {
            e.stopPropagation(); // Esc closes the popup otherwise
            done(null);
          }
        }}
        onBlur={(e) => done(e.currentTarget.value)}
        style={{ fontWeight: 600, height: 28, fontSize: 13, flex: 1, minWidth: 0 }}
      />
    );
  }
  return (
    <span
      title={locked ? shown : `${shown}\nDouble-click to rename`}
      onDoubleClick={() => {
        if (locked) return;
        ended.current = false;
        setEditing(true);
      }}
      style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: locked ? undefined : 'text' }}
    >
      {shown}
    </span>
  );
}

function Row({
  it,
  st,
  set,
  openQ,
  setOpenQ,
  closeQ
}: {
  it: CaptureItem;
  st: RowState;
  set: (fn: (r: RowState) => Partial<RowState>) => void;
  openQ: string;
  setOpenQ: (k: string) => void;
  closeQ: () => void;
}) {
  const multi = it.qualities.length > 1;
  const allAdded = st.lines.every((q) => st.added.includes(q));
  const added = st.added.length > 0 && allAdded;
  const q = (k: string) => it.qualities.find((o) => o.key === k) ?? it.qualities[0];
  const label = (k: string) => [q(k).label, q(k).size].filter(Boolean).join(' · ');
  return (
    <div style={{ display: 'flex', gap: 14, padding: '14px 0', borderBottom: '1px solid var(--line)', alignItems: 'flex-start' }}>
      <div style={{ paddingTop: 22, width: 18 }}>
        {added ? (
          <span style={{ color: 'var(--ok)' }} aria-label="Added">
            <Check size={18} />
          </span>
        ) : (
          <input
            type="checkbox"
            checked={st.on}
            onChange={() => set((r) => ({ on: !r.on }))}
            aria-label={`Select ${it.title}`}
            style={{ accentColor: 'var(--accent)', width: 18, height: 18, margin: 0, cursor: 'pointer' }}
          />
        )}
      </div>
      <div
        style={{
          flex: 'none',
          position: 'relative',
          width: 128,
          height: 72,
          borderRadius: 8,
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: hueOf(it.id)
        }}
      >
        {it.thumbnail ? <img src={it.thumbnail} alt="" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} /> : <PlayFilled />}
        {duration(it.duration) && (
          <span style={{ position: 'absolute', right: 6, bottom: 6, fontSize: 11, fontWeight: 600, color: '#FFFFFF', background: 'rgba(0,0,0,0.7)', padding: '1px 5px', borderRadius: 4 }}>
            {duration(it.duration)}
          </span>
        )}
      </div>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <Title it={it} name={st.name} locked={added} rename={(name) => set(() => ({ name }))} />
          {st.added.length > 0 && (
            <span style={{ flex: 'none', fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 999, border: '1px solid var(--ok)', color: 'var(--ok)' }}>Added</span>
          )}
        </div>
        <div className="muted" style={{ fontSize: 12 }}>
          {it.source}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
          {st.lines.map((k, li) => {
            const key = `${it.id}:${li}`;
            const isAdded = st.added.includes(k);
            return (
              <QualityLine
                key={key}
                open={openQ === key}
                toggle={() => setOpenQ(openQ === key ? '' : key)}
                close={closeQ}
                multi={multi}
                disabled={isAdded}
                label={label(k)}
                removable={st.lines.length > 1 && !isAdded}
                remove={() => set((r) => ({ lines: r.lines.filter((_, j) => j !== li) }))}
                options={it.qualities.map((o) => ({
                  key: o.key,
                  name: o.label + (o.key !== k && st.lines.includes(o.key) ? ' (added above)' : ''),
                  size: o.size,
                  on: o.key === k,
                  taken: o.key !== k && st.lines.includes(o.key)
                }))}
                pick={(nk) => {
                  set((r) => ({ lines: r.lines.map((z, j) => (j === li ? nk : z)), on: true }));
                  closeQ();
                }}
              />
            );
          })}
          {multi && st.lines.length < it.qualities.length && (
            <button
              onClick={() =>
                set((r) => {
                  const next = it.qualities.find((o) => !r.lines.includes(o.key));
                  return next ? { lines: [...r.lines, next.key], on: true } : {};
                })
              }
              style={{ alignSelf: 'flex-start', border: 0, background: 'transparent', padding: '2px 0', color: 'var(--accent)', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
            >
              + Add another quality
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** A button and its menu, floating above the popup: a row's quality, and the popups' other menus. */
export function QualityLine(p: {
  /** What the menu picks, for screen readers. */
  name?: string;
  width?: number;
  open: boolean;
  toggle: () => void;
  close: () => void;
  multi: boolean;
  disabled: boolean;
  label: string;
  removable: boolean;
  remove: () => void;
  options: { key: string; name: string; size: string; on: boolean; taken: boolean }[];
  pick: (k: string) => void;
}) {
  const ref = useDismiss<HTMLDivElement>(p.open, p.close);
  const btn = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<CSSProperties>({});
  // The menu floats above the popup (position: fixed), so the scrolling list can't cut it off:
  // below the button when the window has room, else above it.
  const toggle = () => {
    const r = btn.current?.getBoundingClientRect();
    if (r) {
      const need = p.options.length * 37 + 12;
      const below = window.innerHeight - r.bottom - 8;
      const above = r.top - 8;
      const down = below >= need || below >= above;
      setPos({
        position: 'fixed',
        left: r.left,
        minWidth: Math.max(p.width ?? 280, r.width),
        maxHeight: Math.max(120, down ? below : above),
        overflowY: 'auto',
        ...(down ? { top: r.bottom + 4, bottom: 'auto' } : { bottom: window.innerHeight - r.top + 4, top: 'auto' })
      });
    }
    p.toggle();
  };
  // Scrolling the list would leave a fixed menu behind: close it.
  useEffect(() => {
    if (!p.open) return;
    const sc = ref.current?.closest('.scroll');
    const onScroll = () => p.close();
    sc?.addEventListener('scroll', onScroll);
    window.addEventListener('resize', onScroll);
    return () => {
      sc?.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [p.open, p.close, ref]);
  return (
    <div ref={ref} style={{ display: 'flex', alignItems: 'center', gap: 8, position: 'relative' }}>
      <button
        aria-haspopup="listbox"
        aria-expanded={p.open}
        aria-label={p.name ? `${p.name}: ${p.label}` : 'Quality'}
        ref={btn}
        onClick={toggle}
        disabled={p.disabled}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          minWidth: p.width ?? 260,
          height: 36,
          padding: '0 12px',
          borderRadius: 8,
          fontSize: 13,
          fontWeight: 500,
          cursor: p.disabled ? 'default' : 'pointer',
          color: 'var(--text)',
          background: 'var(--panel2)',
          border: `1px solid ${p.open ? 'var(--accent)' : 'var(--line)'}`,
          opacity: p.disabled ? 0.7 : 1
        }}
      >
        <span>{p.label}</span>
        <Chevron open={p.open} />
      </button>
      {p.removable && (
        <button aria-label="Remove this quality" onClick={p.remove} className="x-btn" style={{ width: 28, height: 28, margin: 0 }}>
          <WinClose w={1.4} />
        </button>
      )}
      {p.open && (
        <div role="listbox" aria-label={p.name ?? 'Quality'} className="dd-list" style={{ right: 'auto', zIndex: 60, ...pos }}>
          {p.options.map((o) => (
            <button
              key={o.key}
              role="option"
              aria-selected={o.on}
              className="dd-option"
              onClick={() => p.pick(o.key)}
              style={{ fontWeight: o.on ? 600 : 500, background: o.on ? 'var(--panel2)' : undefined, opacity: o.taken ? 0.5 : 1 }}
            >
              <span style={{ display: 'inline-flex', width: 14, color: 'var(--accent)', visibility: o.on ? 'visible' : 'hidden' }}>
                <Check />
              </span>
              <span style={{ flex: 1 }}>{o.name}</span>
              <span className="muted" style={{ fontVariantNumeric: 'tabular-nums' }}>
                {o.size}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function hostName(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}
