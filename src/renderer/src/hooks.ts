import { useEffect, useRef, useState } from 'react';
import type { ThemeMode } from '@shared/types';

/** Resolves the theme setting against the OS preference (live). */
export function useResolvedTheme(mode: ThemeMode): 'light' | 'dark' {
  const [sysDark, setSysDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const on = () => setSysDark(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  if (mode === 'system') return sysDark ? 'dark' : 'light';
  return mode;
}

/** Closes a popover when clicking outside it or pressing Escape. */
export function useDismiss<T extends HTMLElement>(open: boolean, close: () => void) {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, close]);
  return ref;
}

/** Re-renders every `ms` (for "running for 2 h 14 min"). */
export function useTick(ms: number) {
  const [, set] = useState(0);
  useEffect(() => {
    if (ms <= 0) return; // 0 = off
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}
