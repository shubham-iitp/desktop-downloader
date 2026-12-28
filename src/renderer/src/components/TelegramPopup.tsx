import { useCallback, useMemo, useState, type CSSProperties } from 'react';
import type { Settings, Tab, TelegramFetchUpdate, TelegramItem, TelegramItemSrc, TelegramItemType } from '@shared/types';
import { folderFor } from '@shared/types';
import { formatBytes } from '@shared/limits';
import { matchesSearch, sizeFromLabel, sortItems, type SortKey } from '@shared/pickerList';
import { SendIcon, TypeIcon } from '../icons';
import { FolderFooter, PopupFrame, SkeletonRow } from './PopupFrame';
import { HiddenNote, NoMatches, PickerBar } from './PickerBar';
import { QualityLine } from './VideosPopup';

interface Props {
  update: TelegramFetchUpdate;
  groupName: string;
  settings: Settings;
  onClose: () => void;
  /** After Add: "Added 5: 2 to Telegram, 1 to Torrent." */
  onAdded: (message: string) => void;
}

const TYPES: [TelegramItemType | 'all', string][] = [
  ['all', 'All'],
  ['video', 'Video'],
  ['audio', 'Audio'],
  ['doc', 'Documents'],
  ['link', 'Links'],
  ['torrent', 'Torrents']
];
const SORTS: [SortKey, string][] = [
  ['date-desc', 'Newest first'],
  ['date', 'Oldest first'],
  ['name', 'Name (A to Z)'],
  ['name-desc', 'Name (Z to A)'],
  ['size', 'Smallest first'],
  ['size-desc', 'Largest first']
];
const ICON_BG: Record<TelegramItemType, string> = { video: '#C2185B', audio: '#7B1FA2', doc: '#455A64', link: '#1565C0', torrent: '#2E7D32' };
const DEST: Record<TelegramItemSrc, [string, Tab]> = {
  tg: ['Telegram', 'telegram'],
  tgtorrent: ['Telegram → aria2', 'torrent'],
  magnet: ['aria2 · Torrent tab', 'torrent'],
  aria2: ['aria2 · Normal tab', 'normal'],
  ytdlp: ['yt-dlp · Videos tab', 'videos']
};
const TAB_NAME: Record<Tab, string> = { telegram: 'Telegram', torrent: 'Torrent', normal: 'Normal', videos: 'Videos' };
const ORDER: Tab[] = ['telegram', 'torrent', 'normal', 'videos'];

/** The message number in a row's id ("f27119", "l27119:…"): later messages have higher ones. */
const messageNo = (id: string) => Number(/^[a-z](\d+)/.exec(id)?.[1] ?? 0);

function when(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === today.toDateString()) return `Today, ${hm}`;
  if (d.toDateString() === y.toDateString()) return `Yesterday, ${hm}`;
  return `${d.getDate()} ${d.toLocaleString('en', { month: 'short' })}, ${hm}`;
}

function rangeText(h: number): string {
  if (h % 24 === 0 && h >= 24) return h === 24 ? '24 hours' : `${h / 24} days`;
  return `${h} hour${h === 1 ? '' : 's'}`;
}

/**
 * "Found in <drop group>": every downloadable item from the fetched range, in the same popup frame
 * as Fetch videos. Telegram files are listed straight away, links fill in as they're checked.
 * Nothing is queued until selected; every row starts ticked.
 */
export function TelegramPopup({ update, groupName, settings, onClose, onAdded }: Props) {
  const [off, setOff] = useState<Record<string, boolean>>({});
  const [qual, setQual] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState<TelegramItemType | 'all'>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('date-desc');
  const [openQ, setOpenQ] = useState('');
  const [folder, setFolder] = useState(folderFor(settings, 'telegram'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const closeQ = useCallback(() => setOpenQ(''), []);

  // Rows are queued in the order shown.
  const items = useMemo(
    () =>
      sortItems(update.items, sort, (x) => {
        const q = qual[x.id] ?? x.defaultQuality;
        return { name: x.name, date: x.when, seq: messageNo(x.id), size: x.size ?? sizeFromLabel(x.qualities?.find((o) => o.key === q)?.size) };
      }),
    [update.items, sort, qual]
  );
  const searching = !!query.trim();
  const scanning = update.phase !== 'done';
  const isOn = (it: TelegramItem) => !it.checking && !off[it.id];
  const vis = items.filter((x) => (filter === 'all' || x.type === filter) && matchesSearch(query, x.name));
  const sel = items.filter(isOn);
  const shown = new Set(vis);
  const hidden = sel.filter((x) => !shown.has(x));
  const visSel = vis.filter((x) => !x.checking);
  const allOn = visSel.length > 0 && visSel.every(isOn);

  const byTab = useMemo(() => {
    const m: Partial<Record<Tab, number>> = {};
    for (const x of sel) m[DEST[x.src][1]] = (m[DEST[x.src][1]] ?? 0) + 1;
    return m;
  }, [sel]);
  const route = Object.keys(byTab).length
    ? `Goes to: ${ORDER.filter((t) => byTab[t])
        .map((t) => `${byTab[t]} → ${TAB_NAME[t]} tab`)
        .join('  ·  ')}. Everything is saved to the folder above.`
    : 'Nothing selected yet. Everything you add is saved to the folder above.';

  const add = async () => {
    if (!sel.length) return;
    setBusy(true);
    setError('');
    const r = await window.dl.tgAdd({
      fetchId: update.fetchId,
      dir: folder,
      picks: sel.map((x) => ({ itemId: x.id, quality: x.qualities ? (qual[x.id] ?? x.defaultQuality) : undefined }))
    });
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    const n = Object.values(r.value.added).reduce((a, b) => a + (b ?? 0), 0);
    if (n) {
      onAdded(
        `Added ${n}: ${ORDER.filter((t) => r.value.added[t])
          .map((t) => `${r.value.added[t]} to ${TAB_NAME[t]}`)
          .join(', ')}.`
      );
    }
    if (r.value.failures.length) setError(r.value.failures.length === 1 ? r.value.failures[0] : `${r.value.failures.length} items couldn’t be added. ${r.value.failures[0]}`);
    else onClose();
  };

  const range = rangeText(update.hours);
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

  return (
    <PopupFrame
      titleId="tgp-title"
      title={items.length || scanning ? `Found in ${groupName}` : `Nothing to download in the last ${range}`}
      sub={
        scanning
          ? `Last ${range} · Telegram files are listed straight away, links fill in as they’re checked`
          : `Last ${range} · ${update.capped ? '1,000' : update.read} messages read · ${items.length} item${items.length === 1 ? '' : 's'}`
      }
      closeLabel="Close without adding"
      onClose={onClose}
      escapeBlocked={!!openQ}
      width={920}
      narrowed={searching || filter !== 'all'}
      progress={
        scanning
          ? { text: update.phase === 'reading' ? `Reading messages… ${update.read} so far` : `Checking ${update.checking} link${update.checking === 1 ? '' : 's'}…` }
          : undefined
      }
      head={
        <>
          {items.length > 1 && (
            <PickerBar
              id="tgp-search"
              placeholder="Search by name"
              query={query}
              setQuery={(q) => {
                setQuery(q);
                setOpenQ('');
              }}
              sort={sort}
              setSort={setSort}
              sorts={SORTS}
              sortOpen={openQ === 'sort'}
              setSortOpen={(o) => setOpenQ(o ? 'sort' : '')}
              closeSort={closeQ}
            />
          )}
          {items.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <div role="group" aria-label="Show by type" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {TYPES.map(([k, label]) => {
                  const c = k === 'all' ? items.length : items.filter((x) => x.type === k).length;
                  return (
                    <button
                      key={k}
                      aria-pressed={filter === k}
                      onClick={() => {
                        setFilter(k);
                        setOpenQ('');
                      }}
                      style={pill(filter === k, c === 0 && k !== 'all')}
                    >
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
          {update.capped && (
            <div role="status" style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid var(--warn)', fontSize: 12, lineHeight: 1.5 }}>
              Showing the newest 1,000 messages. Pick a shorter range to see the rest.
            </div>
          )}
          <HiddenNote count={hidden.length} noun="item" untick={() => setOff((p) => ({ ...p, ...Object.fromEntries(hidden.map((x) => [x.id, true])) }))} />
          {update.error && (
            <div role="alert" style={{ fontSize: 12, color: 'var(--err)' }}>
              {update.error}
            </div>
          )}
        </>
      }
      footer={
        <FolderFooter
          id="tgp-dir"
          label="Saves to"
          folder={folder}
          setFolder={setFolder}
          count={sel.length}
          busy={busy}
          addLabel={sel.length ? `Add ${sel.length} to queue` : 'Select items to add'}
          onAdd={() => void add()}
          error={error}
          note={route}
        />
      }
    >
      {!scanning && items.length === 0 && (
        <div style={{ padding: '56px 16px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, textAlign: 'center' }}>
          <span className="muted">
            <SendIcon size={36} />
          </span>
          <div style={{ fontSize: 16, fontWeight: 700 }}>Nothing to download in the last {range}</div>
          <div className="muted" style={{ fontSize: 13, maxWidth: 420, lineHeight: 1.5 }}>
            Only files, links, magnets and .torrent files are listed. Text messages, stickers and polls are skipped.
          </div>
          <button className="btn" onClick={onClose} style={{ marginTop: 6, height: 38, padding: '0 16px', borderRadius: 10, fontWeight: 600 }}>
            Pick a longer range
          </button>
        </div>
      )}
      {searching && items.length > 0 && vis.length === 0 && <NoMatches query={query} clear={() => setQuery('')} />}
      {vis.map((it) => (
        <Row
          key={it.id}
          it={it}
          on={isOn(it)}
          toggle={() => setOff((p) => ({ ...p, [it.id]: isOn(it) }))}
          quality={qual[it.id] ?? it.defaultQuality ?? ''}
          setQuality={(k) => setQual((p) => ({ ...p, [it.id]: k }))}
          open={openQ === it.id}
          toggleOpen={() => setOpenQ(openQ === it.id ? '' : it.id)}
          close={closeQ}
        />
      ))}
      {scanning && <SkeletonRow thumb={{ w: 40, h: 40, r: 10 }} />}
    </PopupFrame>
  );
}

function Row(p: {
  it: TelegramItem;
  on: boolean;
  toggle: () => void;
  quality: string;
  setQuality: (k: string) => void;
  open: boolean;
  toggleOpen: () => void;
  close: () => void;
}) {
  const it = p.it;
  const tone = it.src === 'tg' ? 'var(--accent)' : 'var(--muted)';
  const cur = it.qualities?.find((q) => q.key === p.quality) ?? it.qualities?.[0];
  const meta = it.checking ? it.meta : [it.size ? formatBytes(it.size) : '', it.meta].filter(Boolean).join('  ·  ');
  return (
    <div style={{ display: 'flex', gap: 14, padding: '12px 0', borderBottom: '1px solid var(--line)', alignItems: 'center' }}>
      <div style={{ width: 18, flex: 'none', display: 'flex' }}>
        {!it.checking && (
          <input type="checkbox" checked={p.on} onChange={p.toggle} aria-label={`Select ${it.name}`} style={{ accentColor: 'var(--accent)', width: 18, height: 18, margin: 0, cursor: 'pointer' }} />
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
          background: ICON_BG[it.type],
          opacity: it.checking ? 0.5 : 1
        }}
      >
        <TypeIcon type={it.type} />
      </div>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
        <span title={it.name} style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {it.name}
        </span>
        <span className="muted" title={meta} style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {meta}
        </span>
        {it.checking && (
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--run)' }}>
            <span style={{ width: 80, height: 4, borderRadius: 2, background: 'var(--track)', overflow: 'hidden', display: 'inline-block' }}>
              <span className="tg-indeterminate" style={{ display: 'block', width: '45%', height: '100%', background: 'var(--run)' }} />
            </span>
            Checking link…
          </span>
        )}
      </div>
      {it.qualities && cur && !it.checking && (
        <QualityLine
          open={p.open}
          toggle={p.toggleOpen}
          close={p.close}
          multi={it.qualities.length > 1}
          disabled={false}
          label={[cur.label, cur.size].filter(Boolean).join(' · ')}
          removable={false}
          remove={() => {}}
          options={it.qualities.map((o) => ({ key: o.key, name: o.label, size: o.size, on: o.key === cur.key, taken: false }))}
          pick={(k) => {
            p.setQuality(k);
            p.close();
          }}
        />
      )}
      <div style={{ flex: 'none', width: 150, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4, textAlign: 'right' }}>
        <span style={{ fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 999, whiteSpace: 'nowrap', border: `1px solid ${tone}`, color: tone }}>{DEST[it.src][0]}</span>
        <span className="muted" style={{ fontSize: 12 }}>
          {when(it.when)}
        </span>
      </div>
    </div>
  );
}
