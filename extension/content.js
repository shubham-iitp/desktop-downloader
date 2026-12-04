// Content script (every page and frame): spots videos the user plays and draws the Download
// button over them. Nothing is downloaded here; a click goes to the service worker.
(() => {
  if (globalThis.__downloaderContent) return;
  globalThis.__downloaderContent = true;
  const R = globalThis.DownloaderRules;
  const FADE_MS = 2000;
  const TOAST_MS = 6000;
  /** Wait this long on a click before saying the app is being started. */
  const OPENING_AFTER_MS = 1200;

  let enabled = true;
  let hiddenSites = [];
  /** 'connected' | 'notConnected' | 'update' | 'unknown' (from the last hello). */
  let conn = 'unknown';
  let appVersion = '';
  let page = R.pageKey(location.href);
  /** Videos that have played on this page: they keep their button until the page changes. */
  const overlays = new Map();
  /** Played but skipped for now (too small, or muted autoplay): looked at again when that changes. */
  const waiting = new Set();
  /** The page in the address bar: in a player's frame that's the top page, not the player's site. */
  const topUrl = () => {
    if (window === window.top) return location.href;
    const o = location.ancestorOrigins;
    return o && o.length ? o[o.length - 1] : document.referrer || location.href;
  };
  const site = () => R.siteOf(topUrl());

  // ---------------------------------------------------------------- settings

  const applySettings = (s) => {
    if ('enabled' in s) enabled = s.enabled !== false;
    if ('hiddenSites' in s) hiddenSites = Array.isArray(s.hiddenSites) ? s.hiddenSites : [];
    layoutSoon();
  };
  const loadConnection = () =>
    chrome.runtime.sendMessage({ type: 'connection' }).then(
      (r) => {
        if (!r?.ok) return;
        conn = r.connection;
        appVersion = r.status?.appVersion || '';
        for (const o of overlays.values()) o.render();
      },
      () => {}
    );
  chrome.storage.local.get({ enabled: true, hiddenSites: [] }).then(applySettings, () => {});
  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== 'local') return;
    const s = {};
    if (c.enabled) s.enabled = c.enabled.newValue;
    if (c.hiddenSites) s.hiddenSites = c.hiddenSites.newValue;
    applySettings(s);
    if (c.status) void loadConnection();
  });
  void loadConnection();

  // ---------------------------------------------------------------- Alt-click: the browser keeps it

  // Holding Alt while clicking a link lets the browser download that file itself (V5.1).
  window.addEventListener(
    'click',
    (e) => {
      if (!e.altKey) return;
      const a = e.composedPath().find((el) => el instanceof HTMLAnchorElement && el.href);
      if (a) void chrome.runtime.sendMessage({ type: 'altClick', url: a.href }).catch(() => {});
    },
    true
  );

  // ---------------------------------------------------------------- spotting playback

  const isVideo = (el) => el instanceof HTMLVideoElement;
  const active = () => !!(navigator.userActivation && navigator.userActivation.hasBeenActive);
  /** Videos seen playing, and those that started before the user had touched the page. Decided
   * once, when first seen: a later click elsewhere doesn't turn a background loop into a video. */
  const seen = new WeakSet();
  const autoplayed = new WeakSet();
  const facts = (v) => {
    const r = v.getBoundingClientRect();
    return {
      width: r.width,
      height: r.height,
      muted: v.muted || v.volume === 0,
      // Started muted before the user interacted with the page: a background video.
      autoplayedBeforeInteraction: autoplayed.has(v),
      encrypted: !!v.mediaKeys
    };
  };

  function consider(v) {
    if (!isVideo(v) || overlays.has(v)) return;
    if (v.paused && !v.played.length) return; // never played
    if (!seen.has(v)) {
      seen.add(v);
      if (!active()) autoplayed.add(v);
    }
    const why = R.skipReason(facts(v));
    if (why === 'drm') return;
    if (why) {
      waiting.add(v);
      sizeWatch.observe(v);
      return;
    }
    waiting.delete(v);
    overlays.set(v, new Overlay(v));
    sizeWatch.observe(v);
    ensureLoop();
  }

  const onPlay = (e) => {
    const v = e.composedPath ? e.composedPath()[0] : e.target;
    if (isVideo(v)) consider(v);
  };
  const onVolume = (e) => {
    const v = e.target;
    if (waiting.has(v) && !v.paused) consider(v);
  };
  // Media events don't bubble, and don't leave shadow roots, but capture listeners on each root
  // see them. Open shadow roots are found as they're added.
  const roots = new WeakSet();
  function watchRoot(root) {
    if (roots.has(root)) return;
    roots.add(root);
    root.addEventListener('play', onPlay, true);
    root.addEventListener('playing', onPlay, true);
    root.addEventListener('volumechange', onVolume, true);
    const scan = (node) => {
      if (node.nodeType !== 1) return;
      if (node.shadowRoot) watchRoot(node.shadowRoot);
      for (const el of node.querySelectorAll('*')) if (el.shadowRoot) watchRoot(el.shadowRoot);
      // A video that started before this script ran (or before its root was found).
      for (const v of node.querySelectorAll ? node.querySelectorAll('video') : []) if (!v.paused) consider(v);
      if (isVideo(node) && !node.paused) consider(node);
    };
    new MutationObserver((list) => {
      for (const m of list) for (const n of m.addedNodes) scan(n);
    }).observe(root, { childList: true, subtree: true });
    if (root.nodeType === 11 || root.documentElement) scan(root.documentElement || root.host || root);
  }
  watchRoot(document);
  // Shadow roots attached later than the elements were added aren't seen by the observer:
  // look again now and then while the page is young.
  let rescans = 0;
  const rescan = setInterval(() => {
    for (const el of document.querySelectorAll('*')) if (el.shadowRoot) watchRoot(el.shadowRoot);
    if (++rescans > 10) clearInterval(rescan);
  }, 3000);

  const sizeWatch = new ResizeObserver((entries) => {
    for (const e of entries) if (waiting.has(e.target) && !e.target.paused) consider(e.target);
    layoutSoon();
  });

  // ---------------------------------------------------------------- page changes

  function resetPage() {
    for (const o of overlays.values()) o.destroy();
    overlays.clear();
    waiting.clear();
  }
  function checkUrl() {
    const k = R.pageKey(location.href);
    if (k === page) return;
    page = k; // single-page site moved on: the played list starts again
    resetPage();
  }
  if (globalThis.navigation) navigation.addEventListener('navigatesuccess', () => setTimeout(checkUrl, 0));
  window.addEventListener('popstate', checkUrl);

  // ---------------------------------------------------------------- layout

  let frame = 0;
  let loop = 0;
  function layoutSoon() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      for (const [v, o] of overlays) {
        if (!v.isConnected && !o.toast) {
          o.destroy();
          overlays.delete(v);
        } else o.layout();
      }
    });
  }
  // Players move their video without scroll or resize events (theatre mode, mini players).
  function ensureLoop() {
    if (loop) return;
    loop = setInterval(() => {
      checkUrl();
      if (!overlays.size) {
        clearInterval(loop);
        loop = 0;
      }
      layoutSoon();
    }, 400);
  }
  window.addEventListener('scroll', layoutSoon, { capture: true, passive: true });
  window.addEventListener('resize', layoutSoon, { passive: true });
  document.addEventListener('fullscreenchange', () => {
    for (const o of overlays.values()) o.raise();
    layoutSoon();
  });
  document.addEventListener(
    'pointermove',
    (e) => {
      for (const [v, o] of overlays) {
        const r = v.getBoundingClientRect();
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) o.wake();
      }
    },
    { capture: true, passive: true }
  );
  document.addEventListener(
    'pointerdown',
    (e) => {
      for (const o of overlays.values()) if (o.menu && !e.composedPath().includes(o.host)) o.setMenu(false);
    },
    true
  );
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') for (const o of overlays.values()) if (o.menu) o.setMenu(false);
  });

  // ---------------------------------------------------------------- the button

  const ICON_DOWN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>';
  const ICON_MORE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="#FFFFFF" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
  const ICON_FAIL = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#FF7676" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/></svg>';
  const ICON_UNLINK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#FFB74D" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 15l6-6M10 6l1-1a4 4 0 0 1 6 6l-1 1M14 18l-1 1a4 4 0 0 1-6-6l1-1"/><path d="M3 3l18 18"/></svg>';
  const ICON_RELOAD = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7M21 4v5h-5"/></svg>';
  const ICON_LIST = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/></svg>';
  const ICON_HIDE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="margin-top:1px"><path d="M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.1A9.8 9.8 0 0 1 12 5c5 0 9 5 10 7a13 13 0 0 1-2.4 3.2M6.6 6.6C4.4 8 2.8 10.1 2 12c1 2 5 7 10 7a9.7 9.7 0 0 0 4.4-1.1"/></svg>';

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
    .wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; transition: opacity .2s ease; }
    .wrap.faded { opacity: 0; pointer-events: none; }
    .pill { display: flex; align-items: stretch; height: 34px; border-radius: 17px; overflow: hidden; box-shadow: 0 4px 16px rgba(0,0,0,.35); border: 1px solid rgba(255,255,255,.16); }
    button { font: inherit; margin: 0; }
    .main { display: inline-flex; align-items: center; gap: 7px; border: 0; padding: 0 14px 0 13px; background: #C53030; color: #FFF; font-size: 13px; font-weight: 700; cursor: pointer; }
    .main:hover { background: #B02A2A; }
    .main:disabled { opacity: .6; cursor: default; }
    .msg { display: flex; align-items: center; gap: 8px; padding: 0 14px; background: rgba(18,18,18,.92); color: #FFF; font-size: 13px; font-weight: 600; white-space: nowrap; border: 0; }
    button.msg { cursor: pointer; }
    .try { border: 0; border-left: 1px solid rgba(255,255,255,.16); padding: 0 14px; background: #C53030; color: #FFF; font-size: 13px; font-weight: 700; cursor: pointer; }
    .spin { width: 13px; height: 13px; border-radius: 50%; border: 2px solid rgba(255,255,255,.3); border-top-color: #FFF; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .more { position: relative; width: 36px; border: 0; border-left: 1px solid rgba(255,255,255,.16); background: rgba(18,18,18,.88); display: flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; }
    .more:hover { background: rgba(40,40,40,.95); }
    .dot { position: absolute; top: 6px; right: 6px; width: 8px; height: 8px; border-radius: 50%; background: #FFB74D; }
    .menu { min-width: 260px; max-width: 300px; padding: 6px; border-radius: 12px; background: rgba(24,24,24,.97); color: #FFF; box-shadow: 0 12px 32px rgba(0,0,0,.45); border: 1px solid rgba(255,255,255,.12); display: flex; flex-direction: column; gap: 2px; }
    .mi { display: flex; align-items: flex-start; gap: 10px; padding: 9px 10px; border: 0; border-radius: 8px; background: transparent; color: #FFF; font-size: 13px; text-align: left; cursor: pointer; }
    .mi:hover, .mi:focus-visible { background: rgba(255,255,255,.1); outline: none; }
    .mi b { font-weight: 600; }
    .mi small { display: block; font-size: 12px; color: #BDBDBD; margin-top: 2px; }
    .note { padding: 8px 10px 4px; font-size: 12px; color: #FFB74D; font-weight: 600; }
    .info { padding: 8px 10px; font-size: 12px; color: #BDBDBD; line-height: 1.5; }
    .sep { height: 1px; background: rgba(255,255,255,.12); margin: 4px 2px; }
    .toast { display: flex; align-items: center; gap: 12px; height: 34px; padding: 0 6px 0 14px; border-radius: 17px; background: rgba(18,18,18,.88); color: #FFF; font-size: 13px; font-weight: 500; border: 1px solid rgba(255,255,255,.16); box-shadow: 0 4px 16px rgba(0,0,0,.35); }
    .undo { height: 26px; padding: 0 10px; border: 0; border-radius: 13px; background: rgba(255,255,255,.14); color: #FFF; font-size: 12px; font-weight: 600; cursor: pointer; }
    :focus-visible { outline: 2px solid #FFF; outline-offset: -2px; }
  `;

  class Overlay {
    constructor(video) {
      this.video = video;
      this.state = 'ready';
      this.menu = false;
      this.toast = '';
      this.awake = true;
      this.host = document.createElement('downloader-button');
      this.host.setAttribute(
        'style',
        'all:initial !important;position:fixed !important;inset:auto !important;margin:0 !important;padding:0 !important;border:0 !important;background:transparent !important;overflow:visible !important;z-index:2147483647 !important;display:block !important;width:auto !important;height:auto !important;'
      );
      this.popover = 'showPopover' in this.host;
      if (this.popover) this.host.setAttribute('popover', 'manual');
      this.root = this.host.attachShadow({ mode: 'closed' });
      this.root.innerHTML = `<style>${CSS}</style><div class="wrap"></div>`;
      this.wrap = this.root.querySelector('.wrap');
      this.host.addEventListener('pointerenter', () => this.wake(true));
      this.host.addEventListener('pointerleave', () => this.wake());
      this.mount();
      this.render();
      this.wake();
    }

    mount() {
      const parent = !this.popover && document.fullscreenElement && !isVideo(document.fullscreenElement) ? document.fullscreenElement : document.documentElement;
      if (this.host.parentNode !== parent) parent.appendChild(this.host);
      if (this.popover) {
        try {
          if (!this.host.matches(':popover-open')) this.host.showPopover();
        } catch {
          /* not connected yet */
        }
      }
    }

    /** Back on top after the page enters or leaves full screen (both live in the top layer). */
    raise() {
      if (this.popover) {
        try {
          this.host.hidePopover();
        } catch {
          /* closed already */
        }
      }
      this.mount();
    }

    destroy() {
      clearTimeout(this.fadeT);
      clearTimeout(this.toastT);
      clearTimeout(this.openT);
      this.host.remove();
    }

    wake(hold = false) {
      this.awake = true;
      clearTimeout(this.fadeT);
      if (!hold) this.fadeT = setTimeout(() => ((this.awake = false), this.render()), FADE_MS);
      this.render();
    }

    visible() {
      if (!enabled && !this.toast) return false;
      if (R.isHidden(site(), hiddenSites) && !this.toast) return false;
      const r = this.video.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    }

    layout() {
      const show = this.visible();
      this.host.style.setProperty('visibility', show ? 'visible' : 'hidden', 'important');
      if (!show) return;
      const r = this.video.getBoundingClientRect();
      const top = Math.max(r.top, 0) + 12;
      const right = Math.max(innerWidth - Math.min(r.right, innerWidth), 0) + 12;
      this.host.style.setProperty('top', `${Math.round(top)}px`, 'important');
      this.host.style.setProperty('right', `${Math.round(right)}px`, 'important');
      this.host.style.setProperty('left', 'auto', 'important');
      if (this.popover && !this.host.matches(':popover-open')) this.mount();
    }

    setMenu(on) {
      this.menu = on;
      this.render();
      if (on) this.root.querySelector('.menu .mi')?.focus();
    }

    async download() {
      this.setMenu(false);
      this.state = 'sending';
      this.render();
      clearTimeout(this.openT);
      this.openT = setTimeout(() => {
        if (this.state === 'sending') {
          this.state = 'opening';
          this.render();
        }
      }, OPENING_AFTER_MS);
      const v = this.video;
      const r = v.getBoundingClientRect();
      let reply;
      try {
        reply = await chrome.runtime.sendMessage({
          type: 'download',
          video: { src: v.currentSrc || v.src || null, width: v.videoWidth || Math.round(r.width), height: v.videoHeight || Math.round(r.height), duration: v.duration, key: `${location.href}#${[...document.querySelectorAll('video')].indexOf(v)}` }
        });
      } catch (e) {
        reply = { ok: false, error: { code: /context invalidated/i.test(String(e)) ? 'RELOADED' : 'NO_ANSWER' } };
      }
      clearTimeout(this.openT);
      const code = reply?.ok ? '' : reply?.error?.code;
      this.state = !code ? 'ready' : code === 'NOT_CONNECTED' || code === 'NOT_INSTALLED' ? 'notConnected' : 'failed';
      if (code === 'NOT_CONNECTED' || code === 'NOT_INSTALLED') conn = 'notConnected';
      else if (!code && conn === 'notConnected') conn = 'connected';
      this.wake();
    }

    hideSite() {
      const s = site();
      if (!s) return;
      this.setMenu(false);
      this.toast = s;
      void chrome.runtime.sendMessage({ type: 'hideSite', site: s }).catch(() => {});
      clearTimeout(this.toastT);
      this.toastT = setTimeout(() => {
        this.toast = '';
        this.render();
        layoutSoon();
      }, TOAST_MS);
      this.wake(true);
    }

    undoHide() {
      void chrome.runtime.sendMessage({ type: 'unhideSite', site: this.toast }).catch(() => {});
      clearTimeout(this.toastT);
      this.toast = '';
      this.wake();
    }

    render() {
      const busy = this.state !== 'ready' || this.menu || !!this.toast;
      this.wrap.classList.toggle('faded', !this.awake && !busy);
      const notConnected = this.state === 'notConnected' || (this.state === 'ready' && conn === 'notConnected');
      const update = conn === 'update';
      const el = (html) => {
        const t = document.createElement('template');
        t.innerHTML = html;
        return t.content;
      };
      this.wrap.replaceChildren();
      if (this.toast) {
        const t = el(`<div role="status" class="toast"><span></span><button class="undo">Undo</button></div>`);
        t.querySelector('span').textContent = `Hidden on ${this.toast}`;
        t.querySelector('.undo').addEventListener('click', () => this.undoHide());
        this.wrap.append(t);
        layoutSoon();
        return;
      }
      let left;
      if (notConnected) {
        left = el(`<button class="msg" role="alert" title="Try again">${ICON_UNLINK}Downloader isn’t connected to this browser</button>`);
        left.querySelector('button').addEventListener('click', () => void this.download());
      } else if (this.state === 'opening') {
        left = el(`<div class="msg" role="status"><span class="spin"></span>Opening Downloader…</div>`);
      } else if (this.state === 'failed') {
        left = el(`<div class="msg" role="alert">${ICON_FAIL}Couldn’t open Downloader</div><button class="try">Try again</button>`);
        left.querySelector('.try').addEventListener('click', () => void this.download());
      } else {
        left = el(`<button class="main" aria-label="Download this video with Downloader">${ICON_DOWN}Download</button>`);
        const b = left.querySelector('button');
        b.disabled = this.state === 'sending';
        b.addEventListener('click', () => void this.download());
      }
      const pill = el(`<div class="pill"></div>`);
      const p = pill.querySelector('.pill');
      p.append(left);
      const more = el(`<button class="more" aria-haspopup="menu" aria-label="More options">${ICON_MORE}${update ? '<span class="dot"></span>' : ''}</button>`);
      const mb = more.querySelector('button');
      mb.setAttribute('aria-expanded', String(this.menu));
      mb.addEventListener('click', () => this.setMenu(!this.menu));
      p.append(more);
      this.wrap.append(pill);
      if (this.menu) {
        const m = el(`<div role="menu" class="menu"></div>`);
        const menu = m.querySelector('.menu');
        if (update) {
          const u = el(`<div class="note"></div><button class="mi" role="menuitem">${ICON_RELOAD}<b>Reload extension</b></button><div class="sep"></div>`);
          u.querySelector('.note').textContent = `Update available · extension ${appVersion}`;
          u.querySelector('.mi').addEventListener('click', () => void chrome.runtime.sendMessage({ type: 'reload' }).catch(() => {}));
          menu.append(u);
        }
        if (notConnected) {
          const s = el(`<div class="info">Downloader is installed but hasn’t been set up for this browser yet.</div><button class="mi" role="menuitem">${ICON_LIST}<b>See the setup steps</b></button><div class="sep"></div>`);
          s.querySelector('.mi').addEventListener('click', () => {
            this.setMenu(false);
            void chrome.runtime.sendMessage({ type: 'openOptions' }).catch(() => {});
          });
          menu.append(s);
        }
        const h = el(`<button class="mi" role="menuitem">${ICON_HIDE}<span><b>Don’t show on this site</b><small></small></span></button>`);
        h.querySelector('small').textContent = `${site()} · undo in extension settings`;
        h.querySelector('.mi').addEventListener('click', () => this.hideSite());
        menu.append(h);
        menu.addEventListener('keydown', (e) => {
          const items = [...menu.querySelectorAll('.mi')];
          const i = items.indexOf(this.root.activeElement);
          if (e.key === 'ArrowDown') items[(i + 1) % items.length]?.focus();
          else if (e.key === 'ArrowUp') items[(i - 1 + items.length) % items.length]?.focus();
          else return;
          e.preventDefault();
        });
        this.wrap.append(m);
      }
      layoutSoon();
    }
  }
})();
