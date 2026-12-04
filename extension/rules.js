// Rules for which videos get a Download button (tech doc V5, "Videos that never get a button").
// Loaded before content.js in the same isolated world; also imported by the unit tests.
(() => {
  /** Smaller than this (rendered CSS px) is an ad, a thumbnail or a preview. */
  const MIN_W = 200;
  const MIN_H = 120;

  /**
   * Why a video gets no button, or '' when it gets one.
   * v: { width, height, muted, autoplayedBeforeInteraction, encrypted }
   */
  function skipReason(v) {
    if (v.encrypted) return 'drm';
    if (v.width < MIN_W || v.height < MIN_H) return 'small';
    if (v.muted && v.autoplayedBeforeInteraction) return 'background';
    return '';
  }

  /** The site key used by "Don't show on this site": the host without a leading www. */
  function siteOf(url) {
    try {
      const u = new URL(url);
      if (!/^https?:$/.test(u.protocol)) return '';
      return u.hostname.replace(/^www\./, '').toLowerCase();
    } catch {
      return '';
    }
  }

  /** A hidden-sites entry covers its subdomains too (hiding youtube.com hides m.youtube.com). */
  function isHidden(site, hidden) {
    return !!site && hidden.some((h) => site === h || site.endsWith('.' + h));
  }

  /** Page address without the fragment: a #hash change isn't a new page. */
  function pageKey(url) {
    return String(url).split('#')[0];
  }

  const api = { MIN_W, MIN_H, skipReason, siteOf, isHidden, pageKey };
  globalThis.DownloaderRules = api;
})();
