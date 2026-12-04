// Pure helpers for app updates (V4), shared by the main process and tests.

import type { ExtensionUpdateSummary, UpdateState, UpdateStatus } from './types';

export const DAY_MS = 86_400_000;

/** States an automatic (launch / daily) check never interrupts. Check again and Try again always run. */
const AUTO_CHECK_SKIP: readonly UpdateState[] = ['checking', 'later', 'downloading', 'ready', 'readyLater', 'restarting'];

/** Whether the daily background check should run now. */
export function shouldAutoCheck(state: UpdateState, enabled: boolean, lastAttempt: number, now: number): boolean {
  return enabled && !AUTO_CHECK_SKIP.includes(state) && now - lastAttempt >= DAY_MS;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsaquo: '›',
  lsaquo: '‹',
  raquo: '»',
  laquo: '«',
  rarr: '→',
  larr: '←',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
  bull: '•',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  times: '×',
  copy: '©'
};

/** HTML (GitHub's rendered release body) to plain text. Nothing is ever rendered as HTML. */
function toText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

/** Placeholder bullets left in an unedited release body. */
const PLACEHOLDER = /^\(write the notes/i;

/**
 * The bullets of a release's "New in X" section, as plain text. The release body also holds a
 * Download section (installer vs portable, SHA256SUMS); that isn't news, so it's left out.
 * Without a "New in" heading, every list item outside a "Download" section is used.
 * Accepts the HTML electron-updater reads from GitHub, or Markdown.
 */
export function releaseNoteBullets(body: string | null | undefined, max = 12): string[] {
  if (!body) return [];
  const html = /<li[\s>]/i.test(body);
  // Split into sections at headings; each keeps its heading text.
  const sections: { heading: string; items: string[] }[] = [{ heading: '', items: [] }];
  if (html) {
    const re = /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>|<li[^>]*>([\s\S]*?)<\/li>/gi;
    for (let m = re.exec(body); m; m = re.exec(body)) {
      if (m[1] !== undefined) sections.push({ heading: toText(m[1]), items: [] });
      else sections[sections.length - 1].items.push(toText(m[2] ?? ''));
    }
  } else {
    for (const line of body.split(/\r?\n/)) {
      const h = line.match(/^\s*#{1,6}\s+(.*)$/);
      const li = line.match(/^\s*[-*+]\s+(.*)$/);
      if (h) sections.push({ heading: h[1].trim(), items: [] });
      else if (li) sections[sections.length - 1].items.push(li[1].replace(/\*\*|__|`/g, '').trim());
    }
  }
  const news = sections.filter((s) => /^(new in|changed in|what[’']?s (new|changed))\b/i.test(s.heading));
  const picked = news.length ? news : sections.filter((s) => !/^download/i.test(s.heading));
  return picked
    .flatMap((s) => s.items)
    .filter((t) => t && !PLACEHOLDER.test(t))
    .slice(0, max);
}

/** -1, 0 or 1, comparing dotted versions numerically ("0.10.0" > "0.9.3"). */
export function compareVersions(a: string, b: string): number {
  const pa = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/**
 * V5: the Updates row of the extension's settings page, from the app's own update status.
 * The extension updates with the app, so this is the app's update, said in one line.
 */
export function extensionUpdateSummary(u: UpdateStatus): ExtensionUpdateSummary {
  const v = u.newVersion ? `Downloader ${u.newVersion}` : 'A new version';
  const base = { state: u.state };
  switch (u.state) {
    case 'checking':
      return { ...base, line: 'Checking for a new version…', busy: true };
    case 'upToDate':
    case 'updated':
      return { ...base, line: `Downloader ${u.currentVersion} is up to date. The extension updates with it.` };
    case 'failed':
      return { ...base, line: u.error ?? 'Couldn’t check for updates. Check your connection and try again.' };
    case 'available':
    case 'later':
      return u.canInstall
        ? { ...base, line: `${v} is available.`, action: 'download', actionLabel: 'Download update' }
        : { ...base, line: `${v} is available from the website.`, action: 'website', actionLabel: 'Open download page', url: u.websiteUrl };
    case 'downloading':
      return { ...base, line: `Downloading ${v}…`, busy: true, percent: u.progress?.percent ?? 0 };
    case 'downloadFailed':
      return { ...base, line: 'The download stopped. Try again.', action: 'download', actionLabel: 'Try again' };
    case 'ready':
    case 'readyLater':
      return { ...base, line: `${v} is ready. Restart Downloader to install it, then reload this extension.`, action: 'restart', actionLabel: 'Restart Downloader' };
    case 'restarting':
      return { ...base, line: 'Restarting Downloader to install the update…', busy: true };
    default:
      return { ...base, line: `Downloader ${u.currentVersion}. Check to ask it for a new version.` };
  }
}
