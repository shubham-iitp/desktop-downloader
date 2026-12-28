import { describe, expect, it } from 'vitest';
import { matchesSearch, sizeFromLabel, sortItems, type SortFields, type SortKey } from '../src/shared/pickerList';
import { formatSize } from '../src/main/capture/classify';

describe('matchesSearch', () => {
  it('finds every word in any order, ignoring case and accents', () => {
    expect(matchesSearch('', 'Anything')).toBe(true);
    expect(matchesSearch('  ', 'Anything')).toBe(true);
    expect(matchesSearch('graph LECTURE', 'Lecture 4: Graphs')).toBe(true);
    expect(matchesSearch('lecture trees', 'Lecture 4: Graphs')).toBe(false);
    expect(matchesSearch('beyonce', 'Beyoncé live')).toBe(true);
    expect(matchesSearch('हिंदी', 'हिंदी गीत')).toBe(true);
  });

  it('needs all words in one name, and skips missing names', () => {
    expect(matchesSearch('new title', undefined, 'New title')).toBe(true);
    expect(matchesSearch('new old', 'new', 'old')).toBe(false);
  });
});

describe('sizeFromLabel', () => {
  it('reads the labels the app makes', () => {
    expect(sizeFromLabel(formatSize(48e6))).toBe(48e6);
    expect(sizeFromLabel(formatSize(1.2e9, true))).toBe(1.2e9);
    expect(sizeFromLabel('')).toBeUndefined();
    expect(sizeFromLabel(undefined)).toBeUndefined();
  });
});

describe('sortItems', () => {
  const rows: SortFields[] = [
    { name: 'Lecture 10', size: 5, length: 60, date: 3 },
    { name: 'lecture 2', size: null, length: 600, date: 1 },
    { name: 'Intro', size: 50, date: 2 }
  ];
  const names = (k: SortKey) => sortItems(rows, k, (r) => r).map((r) => r.name);

  it('keeps the list’s own order by default', () => {
    expect(names('')).toEqual(['Lecture 10', 'lecture 2', 'Intro']);
  });
  it('sorts names with numbers in counting order', () => {
    expect(names('name')).toEqual(['Intro', 'lecture 2', 'Lecture 10']);
    expect(names('name-desc')).toEqual(['Lecture 10', 'lecture 2', 'Intro']);
  });
  it('puts unknown sizes and lengths last in both directions', () => {
    expect(names('size')).toEqual(['Lecture 10', 'Intro', 'lecture 2']);
    expect(names('size-desc')).toEqual(['Intro', 'Lecture 10', 'lecture 2']);
    expect(names('length')).toEqual(['Lecture 10', 'lecture 2', 'Intro']);
    expect(names('length-desc')).toEqual(['lecture 2', 'Lecture 10', 'Intro']);
  });
  it('orders files sent in the same second by message, in both directions', () => {
    const batch = [3, 2, 1].map((seq) => ({ name: `f${seq}`, date: 1000, seq }));
    const seqs = (k: SortKey) => sortItems(batch, k, (r) => r).map((r) => r.seq);
    expect(seqs('date-desc')).toEqual([3, 2, 1]);
    expect(seqs('date')).toEqual([1, 2, 3]);
  });
  it('treats dots and underscores in names as spaces', () => {
    const files = ['Show.S01E07.mkv', 'Show_S01E06_x.mkv', 'Show.S01E01E02.mkv', 'Show S01E05.mkv'].map((name) => ({ name }));
    expect(sortItems(files, 'name', (r) => r).map((r) => r.name)).toEqual(['Show.S01E01E02.mkv', 'Show S01E05.mkv', 'Show_S01E06_x.mkv', 'Show.S01E07.mkv']);
  });
  it('sorts by date and leaves the input alone', () => {
    expect(names('date-desc')).toEqual(['Lecture 10', 'Intro', 'lecture 2']);
    expect(rows[0].name).toBe('Lecture 10');
  });
});
