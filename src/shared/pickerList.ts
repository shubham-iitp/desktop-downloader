/*
 * Search and sort for the "found" popups (Videos found, Telegram, browser downloads). Both only
 * change what's shown and in what order: ticks are kept by row id.
 */

const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/** Every word of the search is in one of the names, in any order; case and accents don't matter. */
export function matchesSearch(query: string, ...names: (string | undefined)[]): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  return names.some((n) => {
    const t = n && fold(n);
    return !!t && words.every((w) => t.includes(w));
  });
}

/** Bytes in a quality's size label ("48 MB", "~1.2 GB"); undefined when it has none. */
export function sizeFromLabel(label?: string): number | undefined {
  const m = /^~?([\d.]+) (B|KB|MB|GB|TB)$/.exec(label ?? '');
  return m ? Number(m[1]) * 1000 ** ['B', 'KB', 'MB', 'GB', 'TB'].indexOf(m[2]) : undefined;
}

/** '' keeps the list's own order. */
export type SortKey = '' | 'name' | 'name-desc' | 'size' | 'size-desc' | 'length' | 'length-desc' | 'date' | 'date-desc';

export interface SortFields {
  name: string;
  /** Bytes. */
  size?: number | null;
  /** Seconds. */
  length?: number;
  /** Ms. */
  date?: number;
  /** Orders rows with the same date: files forwarded together share one second. */
  seq?: number;
}

// Numbers in names count as numbers: "Lecture 2" comes before "Lecture 10".
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
// Dots and underscores in file names stand for spaces: "Show_S01E06" goes between "Show.S01E05" and "Show.S01E07".
const spaced = (s: string) => s.replace(/[._\s]+/g, ' ').trim();

/** A sorted copy. Rows without the value (size or length unknown) go last either way; ties keep the list's order. */
export function sortItems<T>(items: T[], key: SortKey, fields: (it: T) => SortFields): T[] {
  if (!key) return items;
  const [field, desc] = key.split('-') as ['name' | 'size' | 'length' | 'date', string | undefined];
  const dir = desc ? -1 : 1;
  return items
    .map((it) => {
      const f = fields(it);
      return { it, v: field === 'name' ? spaced(f.name) : f[field], seq: field === 'date' ? (f.seq ?? 0) : 0 };
    })
    .sort((a, b) => {
      if (typeof a.v === 'string' && typeof b.v === 'string') return dir * byName.compare(a.v, b.v);
      const x = (a.v || undefined) as number | undefined;
      const y = (b.v || undefined) as number | undefined;
      if (x === undefined || y === undefined) return Number(x === undefined) - Number(y === undefined);
      return dir * (x - y || a.seq - b.seq);
    })
    .map((r) => r.it);
}
