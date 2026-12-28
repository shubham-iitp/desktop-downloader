import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { WinClose } from '../icons';

interface Props {
  titleId: string;
  title: string;
  sub: string;
  closeLabel: string;
  onClose: () => void;
  /** Escape closes the popup unless a menu inside it is open. */
  escapeBlocked?: boolean;
  /** Shown while the list is still filling in. `pct` undefined = indeterminate. */
  progress?: { text: string; pct?: number };
  /** Under the title: filters, notes. */
  head?: ReactNode;
  /** Footer: the folder and Add button. */
  footer: ReactNode;
  width?: number;
  /** The list is narrowed by a search or filter: keep the popup's height, so it doesn't jump while typing. */
  narrowed?: boolean;
  children: ReactNode;
}

/**
 * The "found" popup frame shared by Fetch videos ("Videos found") and Telegram ("Found in …"):
 * header with title and close, a progress bar while scanning, the scrolling list, and the footer.
 */
export function PopupFrame({ titleId, title, sub, closeLabel, onClose, escapeBlocked, progress, head, footer, width = 880, narrowed = false, children }: Props) {
  const dialog = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const full = useRef(0);
  useLayoutEffect(() => {
    if (!narrowed) full.current = dialog.current?.offsetHeight ?? 0;
    setHeight(narrowed ? full.current : 0);
  });
  useEffect(() => {
    dialog.current?.focus();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !escapeBlocked) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, escapeBlocked]);

  return (
    <div className="overlay" style={{ padding: 32, boxSizing: 'border-box' }}>
      <div
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="dialog"
        style={{ width, maxWidth: '100%', maxHeight: '100%', minHeight: narrowed && height ? `min(100%, ${height}px)` : undefined, padding: 0, gap: 0, overflow: 'hidden', outline: 'none' }}
      >
        <div style={{ padding: '20px 22px 14px', display: 'flex', flexDirection: 'column', gap: 12, borderBottom: '1px solid var(--line)' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
            <div>
              <h2 id={titleId} style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>
                {title}
              </h2>
              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                {sub}
              </div>
            </div>
            <button aria-label={closeLabel} title="Close" onClick={onClose} className="x-btn">
              <WinClose w={1.4} />
            </button>
          </div>
          {progress && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div role="status" style={{ fontSize: 12, fontWeight: 600, color: 'var(--run)' }}>
                {progress.text}
              </div>
              <div style={{ height: 4, borderRadius: 2, background: 'var(--track)', overflow: 'hidden' }}>
                {progress.pct == null ? (
                  <div className="tg-indeterminate" style={{ height: '100%', width: '40%', borderRadius: 2, background: 'var(--run)' }} />
                ) : (
                  <div style={{ height: '100%', borderRadius: 2, background: 'var(--run)', width: `${progress.pct}%`, transition: 'width 0.3s' }} />
                )}
              </div>
            </div>
          )}
          {head}
        </div>

        <div className="scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px 22px' }}>
          {children}
        </div>

        <div style={{ padding: '14px 22px', borderTop: '1px solid var(--line)', display: 'flex', flexDirection: 'column', gap: 8, background: 'var(--panel2)' }}>{footer}</div>
      </div>
    </div>
  );
}

/** The footer row both popups share: "<label> [folder] [Change…] [Add N to queue]". */
export function FolderFooter(p: {
  id: string;
  label: string;
  folder: string;
  setFolder: (v: string) => void;
  count: number;
  busy: boolean;
  addLabel: string;
  onAdd: () => void;
  error?: string;
  note?: ReactNode;
}) {
  const pick = async () => {
    const d = await window.dl.pickFolder(p.folder);
    if (d) p.setFolder(d);
  };
  const can = p.count > 0 && !p.busy;
  return (
    <>
      {p.error && <div style={{ fontSize: 12, color: 'var(--err)' }}>{p.error}</div>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <label htmlFor={p.id} className="label">
          {p.label}
        </label>
        <input id={p.id} className="input" value={p.folder} onChange={(e) => p.setFolder(e.target.value)} style={{ flex: 1, minWidth: 200, height: 38, padding: '0 10px', fontSize: 12 }} />
        <button className="btn" onClick={() => void pick()} style={{ height: 38, padding: '0 12px', fontSize: 13 }}>
          Change…
        </button>
        <button
          className="btn-primary"
          onClick={p.onAdd}
          disabled={!can}
          style={{ height: 38, padding: '0 18px', ...(can ? {} : { background: 'var(--line)', color: 'var(--muted)', cursor: 'not-allowed' }) }}
        >
          {p.addLabel}
        </button>
      </div>
      {p.note && (
        <div className="muted" style={{ fontSize: 12 }}>
          {p.note}
        </div>
      )}
    </>
  );
}

/** Grey placeholder row while a list is still filling in. */
export function SkeletonRow({ thumb }: { thumb: { w: number; h: number; r: number } }) {
  return (
    <div aria-hidden style={{ display: 'flex', gap: 14, padding: '14px 0', alignItems: 'center', opacity: 0.6 }}>
      <div style={{ width: 18 }} />
      <div style={{ width: thumb.w, height: thumb.h, borderRadius: thumb.r, background: 'var(--track)' }} />
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ height: 12, width: '55%', borderRadius: 6, background: 'var(--track)' }} />
        <div style={{ height: 10, width: '30%', borderRadius: 5, background: 'var(--track)' }} />
      </div>
    </div>
  );
}
