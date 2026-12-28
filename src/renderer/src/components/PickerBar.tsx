import type { SortKey } from '@shared/pickerList';
import { Search, WinClose } from '../icons';
import { QualityLine } from './VideosPopup';

/** Search box and "Sort by" menu at the top of the "found" popups. */
export function PickerBar(p: {
  id: string;
  /** "Search videos" */
  placeholder: string;
  query: string;
  setQuery: (q: string) => void;
  sort: SortKey;
  setSort: (k: SortKey) => void;
  sorts: [SortKey, string][];
  sortOpen: boolean;
  setSortOpen: (open: boolean) => void;
  closeSort: () => void;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
        <Search size={14} style={{ position: 'absolute', left: 12, top: 11, pointerEvents: 'none', color: 'var(--muted)' }} />
        <input
          id={p.id}
          className="input"
          placeholder={p.placeholder}
          aria-label={p.placeholder}
          value={p.query}
          onChange={(e) => p.setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || !p.query) return;
            e.stopPropagation(); // the first Esc clears the search, the next closes the popup
            p.setQuery('');
          }}
          style={{ height: 36, padding: '0 36px', fontSize: 13 }}
        />
        {p.query && (
          <button
            aria-label="Clear search"
            title="Clear search"
            className="x-btn"
            onClick={() => {
              p.setQuery('');
              document.getElementById(p.id)?.focus();
            }}
            style={{ position: 'absolute', right: 4, top: 4, width: 28, height: 28, margin: 0 }}
          >
            <WinClose w={1.4} />
          </button>
        )}
      </div>
      <span className="muted" style={{ fontSize: 13, flex: 'none' }}>
        Sort by
      </span>
      <QualityLine
        name="Sort by"
        width={200}
        open={p.sortOpen}
        toggle={() => p.setSortOpen(!p.sortOpen)}
        close={p.closeSort}
        multi
        disabled={false}
        label={p.sorts.find(([k]) => k === p.sort)?.[1] ?? ''}
        removable={false}
        remove={() => {}}
        options={p.sorts.map(([key, name]) => ({ key, name, size: '', on: key === p.sort, taken: false }))}
        pick={(k) => {
          p.setSort(k as SortKey);
          p.closeSort();
        }}
      />
    </div>
  );
}

/** Ticked rows the search or type filter hides are still added: say so, and offer to untick them. */
export function HiddenNote({ count, noun, untick }: { count: number; noun: string; untick: () => void }) {
  if (!count) return null;
  return (
    <div className="muted" role="status" style={{ fontSize: 12 }}>
      {count} selected {noun}
      {count === 1 ? ' isn’t' : 's aren’t'} shown and will still be added.{' '}
      <button
        onClick={untick}
        style={{ border: 0, background: 'transparent', padding: 0, font: 'inherit', fontWeight: 600, color: 'var(--accent)', cursor: 'pointer' }}
      >
        Deselect {count === 1 ? 'it' : 'them'}
      </button>
    </div>
  );
}

/** Nothing in the list matches the search. */
export function NoMatches({ query, clear }: { query: string; clear: () => void }) {
  return (
    <div style={{ padding: '56px 16px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, textAlign: 'center' }}>
      <div style={{ fontSize: 15, fontWeight: 700, overflowWrap: 'anywhere' }}>Nothing matches “{query.trim()}”</div>
      <button className="btn" onClick={clear} style={{ height: 36, padding: '0 14px', borderRadius: 10, fontWeight: 600 }}>
        Clear search
      </button>
    </div>
  );
}
