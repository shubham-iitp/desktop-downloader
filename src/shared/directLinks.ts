import type { QualityOption } from './types';

/*
 * Links yt-dlp reads directly (Videos › Fetch videos opens the "Videos found" popup without a
 * browser). Every other link goes through the browser session as before. To add a site, add its
 * domain here and rebuild: no network check is made, so the decision is instant.
 */

/** Domains read directly by yt-dlp. A domain also covers its subdomains (www., m., music.). */
export const DIRECT_DOMAINS: readonly string[] = ['youtube.com', 'youtu.be', 'youtube-nocookie.com'];

function parse(url: string): URL | undefined {
  try {
    const u = new URL(url.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u : undefined;
  } catch {
    return undefined;
  }
}

/** The link's site is in DIRECT_DOMAINS. */
export function isDirectLink(url: string): boolean {
  const host = parse(url)?.hostname.toLowerCase();
  return !!host && DIRECT_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * A video opened inside a playlist (YouTube's watch?v=…&list=…, or youtu.be/…?list=…): the user is
 * asked whether they want that video or the whole playlist.
 */
export function isVideoInPlaylist(url: string): boolean {
  const u = parse(url);
  if (!u || !isDirectLink(url) || !u.searchParams.get('list')) return false;
  if (u.hostname.toLowerCase().endsWith('youtu.be')) return u.pathname.length > 1;
  return !!u.searchParams.get('v') || /^\/(shorts|live)\//.test(u.pathname);
}

// ---------------------------------------------------------------- qualities

const height = (key: string) => (/^\d+$/.test(key) ? Number(key) : 0);

/** The highest quality a video offers: its tallest resolution, else the first option (Best). */
export function topQuality(q: QualityOption[]): string {
  const tallest = q.map((o) => height(o.key)).filter(Boolean).sort((a, b) => b - a)[0];
  return tallest ? String(tallest) : (q[0]?.key ?? 'best');
}

/**
 * "Quality for all" on one video: `wanted` if it's offered; else for a resolution the tallest one
 * below it (or, when every option is taller, the smallest); else Best, else the first option.
 */
export function closestQuality(wanted: string, q: QualityOption[]): string {
  if (q.some((o) => o.key === wanted)) return wanted;
  const h = height(wanted);
  const heights = q.map((o) => height(o.key)).filter(Boolean);
  if (h && heights.length) {
    const below = heights.filter((x) => x <= h).sort((a, b) => b - a)[0];
    return String(below ?? Math.min(...heights));
  }
  if (wanted === 'best' && heights.length) return topQuality(q);
  return q.find((o) => o.key === 'best')?.key ?? q[0]?.key ?? wanted;
}

/** Every quality any of these videos offers, for the "Quality for all" menu: Best, tallest first, then audio. */
export function qualityUnion(lists: QualityOption[][]): { key: string; label: string }[] {
  const keys = new Map<string, string>();
  for (const q of lists) for (const o of q) if (!keys.has(o.key)) keys.set(o.key, o.key === 'best' ? 'Best' : o.label.split(' · ')[0]);
  const rank = (k: string) => (k === 'best' ? -1e6 : height(k) ? -height(k) : k === 'm4a' ? 2 : k === 'mp3' ? 3 : 4);
  return [...keys].sort((a, b) => rank(a[0]) - rank(b[0])).map(([key, label]) => ({ key, label }));
}
