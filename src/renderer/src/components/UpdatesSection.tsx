// Settings › Updates (V4). Shows the UpdateStatus the main process sends; every action is an IPC call.

import { useEffect, useState, type CSSProperties } from 'react';
import type { EnginesStatus, EngineStatus, Settings, UpdateStatus } from '@shared/types';
import { useTick } from '../hooks';
import { Switch } from './controls';

const ICON = {
  ok: 'm5 12 5 5 9-10',
  err: 'M12 8v5M12 16.5h.01M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
  down: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  check: 'M21 12a9 9 0 1 1-3-6.7M21 4v5h-5',
  ready: 'M4 12a8 8 0 0 1 14-5.3M20 4v5h-5M20 12a8 8 0 0 1-14 5.3M4 20v-5h5'
};

const mb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
const clock = (d: Date) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const day = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** "today at 09:14", "yesterday at 18:40", "on 28 Nov 2026 at 09:14". */
function when(iso: string): string {
  const d = new Date(iso);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (d >= start) return `today at ${clock(d)}`;
  if (d.getTime() >= start.getTime() - 86_400_000) return `yesterday at ${clock(d)}`;
  return `on ${day(d)} at ${clock(d)}`;
}

const timeLeft = (sec: number) => (sec < 60 ? `about ${Math.max(1, Math.round(sec))} s left` : `about ${Math.round(sec / 60)} min left`);

interface UpdButton {
  label: string;
  go: () => void;
  primary?: boolean;
  off?: boolean;
}

interface Props {
  s: Settings;
  update: (p: Partial<Settings>) => void;
  upd: UpdateStatus | null;
  engine: EngineStatus | null;
  /** Downloads running right now: Ready then shows the "they pause for a few seconds" warning. */
  running: number;
}

function ToggleRow({ title, hint, on, onChange }: { title: string; hint: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="st-row">
      <div className="st-text">
        <div className="st-t">{title}</div>
        <div className="st-h">{hint}</div>
      </div>
      <Switch on={on} label={title} onChange={onChange} />
    </div>
  );
}

export function UpdatesSection({ s, update, upd, engine, running }: Props) {
  useTick(30_000); // "Checked just now" becomes "Last checked today at …"
  const [engines, setEngines] = useState<EnginesStatus | null>(null);
  useEffect(() => {
    void window.dl.enginesStatus().then(setEngines);
  }, []);
  if (!upd) return null;

  const cur = upd.currentVersion;
  const next = upd.newVersion ?? '';
  const st = upd.state;
  const site = () => void window.dl.openExternal(upd.websiteUrl);
  const check = () => void window.dl.updatesCheck();
  const download = () => void window.dl.updatesDownload();
  const restart = () => void window.dl.updatesRestart();
  const later = () => void window.dl.updatesLater();
  const lastChecked = upd.lastChecked ? when(upd.lastChecked) : '';
  const justNow = !!upd.lastChecked && Date.now() - new Date(upd.lastChecked).getTime() < 60_000;
  const p = upd.progress;
  const size = upd.sizeBytes ? mb(upd.sizeBytes) : '';

  let title = '';
  let sub = '';
  let icon = ICON.ok;
  let tone = 'var(--ok)';
  let spin = false;
  let buttons: UpdButton[] = [];
  let notes = false;
  let siteLink = false;
  let bar: 'run' | 'fail' | null = null;

  switch (st) {
    case 'idle':
    case 'upToDate':
      if (!upd.lastChecked) {
        title = 'Check for updates';
        sub = `You have Downloader ${cur}. It hasn’t checked for a newer version yet.`;
        icon = ICON.check;
        tone = 'var(--muted)';
        buttons = [{ label: 'Check for updates', go: check }];
      } else {
        title = 'You’re up to date';
        sub = `Downloader ${cur} is the newest version. ${justNow ? 'Checked just now.' : `Last checked ${lastChecked}.`}`;
        buttons = [{ label: 'Check again', go: check }];
      }
      break;
    case 'checking':
      title = 'Checking for updates…';
      sub = 'This takes a few seconds. You can keep using Downloader.';
      spin = true;
      tone = 'var(--run)';
      buttons = [{ label: 'Checking…', go: () => {}, off: true }];
      break;
    case 'failed': {
      icon = ICON.err;
      tone = 'var(--err)';
      const install = !!upd.error?.startsWith('The update');
      if (install) {
        title = 'The update wasn’t installed';
        sub = `${upd.error} Paused downloads have resumed.`;
      } else {
        title = 'Couldn’t check for updates';
        sub =
          upd.error ??
          `You seem to be offline, or the update server didn’t answer. Your downloads aren’t affected.${lastChecked ? ` Last successful check: ${lastChecked}.` : ''}`;
      }
      buttons = [{ label: 'Try again', go: check, primary: true }];
      siteLink = true;
      break;
    }
    case 'available':
      title = `Downloader ${next} is available`;
      icon = ICON.down;
      tone = 'var(--accent)';
      notes = true;
      if (upd.canInstall) {
        sub = `You have ${cur}. ${size ? `The update is ${size} and downloads` : 'It downloads'} in the background while you keep working.`;
        buttons = [
          { label: 'Download update', go: download, primary: true },
          { label: 'Not now', go: later }
        ];
      } else {
        sub = `You have ${cur}. This copy can’t update itself: download the new version from the website and install it.`;
        buttons = [{ label: 'Download from the website', go: site, primary: true }];
      }
      break;
    case 'later':
      title = `Downloader ${next} is available`;
      sub = 'Skipped for now. We’ll remind you on the next launch.';
      icon = ICON.down;
      tone = 'var(--muted)';
      buttons = [{ label: 'Download update', go: download, primary: true }];
      break;
    case 'downloading':
      title = `Downloading Downloader ${next}…`;
      sub = 'Your own downloads keep running. You’ll be asked before anything restarts.';
      icon = ICON.down;
      tone = 'var(--run)';
      bar = 'run';
      buttons = [{ label: 'Cancel', go: () => void window.dl.updatesCancel() }];
      break;
    case 'downloadFailed': {
      title = 'The update didn’t finish downloading';
      const got = !!p && p.percent > 0;
      const at = got ? `The download stopped at ${Math.floor(p.percent)}%${p.total ? ` (${mb(p.transferred)} of ${mb(p.total)})` : ''}.` : 'The download stopped.';
      sub = `${at} Nothing was changed, and ${cur} keeps working. Try again downloads it again.`;
      icon = ICON.err;
      tone = 'var(--err)';
      bar = got ? 'fail' : null;
      buttons = [{ label: 'Try again', go: download, primary: true }];
      siteLink = true;
      break;
    }
    case 'ready':
      title = 'Restart to finish updating';
      sub = `Downloader ${next} is downloaded and checked.${running ? '' : ' Restarting takes about 10 seconds.'} If you restart later, it installs the next time you quit.`;
      icon = ICON.ready;
      buttons = [
        { label: 'Restart now', go: restart, primary: true },
        { label: 'Restart later', go: later }
      ];
      break;
    case 'readyLater':
      title = 'Update installs when you quit';
      sub = `Downloader ${next} is waiting. Quit from the tray, or restart now if you’d rather not wait.`;
      icon = ICON.ready;
      tone = 'var(--muted)';
      buttons = [{ label: 'Restart now', go: restart, primary: true }];
      break;
    case 'restarting':
      title = 'Restarting…';
      sub = `Pausing downloads and installing ${next}. Downloader opens again on its own.`;
      spin = true;
      tone = 'var(--run)';
      buttons = [{ label: 'Restarting…', go: () => {}, off: true }];
      break;
    case 'updated':
      title = `Updated to ${cur}`;
      sub = 'Everything is back where you left it, and paused downloads have resumed.';
      notes = true;
      buttons = [{ label: 'Check for updates', go: check }];
      break;
  }

  const busyWarning = st === 'ready' && running > 0;
  const one = running === 1;
  const showNotes = notes && !!upd.releaseNotes?.length;
  const pct = p ? Math.min(100, Math.max(0, p.percent)) : 0;
  const btnBase: CSSProperties = { height: 38, padding: '0 16px', borderRadius: 10, fontSize: 13, fontWeight: 600 };
  const versions = [
    `Downloader ${cur}`,
    engine?.version && `aria2c ${engine.version}`,
    engines?.ytdlp.ready && `yt-dlp ${engines.ytdlp.version}`,
    engines?.ffmpeg.ready && `ffmpeg ${engines.ffmpeg.version}`,
    engines?.deno.ready && `Deno ${engines.deno.version}`
  ].filter(Boolean);

  return (
    <>
      <div className="st-card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14 }}>
          <div
            style={{
              flex: 'none',
              width: 42,
              height: 42,
              boxSizing: 'border-box',
              borderRadius: 12,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: tone,
              border: `1px solid ${tone}`
            }}
          >
            {spin ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-9-9">
                  <animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="0.9s" repeatCount="indefinite" />
                </path>
              </svg>
            ) : (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d={icon} />
              </svg>
            )}
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div role="status" aria-live="polite" style={{ fontSize: 16, fontWeight: 700 }}>
              {title}
            </div>
            <div className="muted" style={{ fontSize: 13, marginTop: 4, lineHeight: 1.5 }}>
              {sub}
            </div>
          </div>
          <span style={{ flex: 'none', fontSize: 12, fontWeight: 600, padding: '3px 10px', borderRadius: 999, border: '1px solid var(--line)', color: 'var(--muted)' }}>
            Version {cur}
          </span>
        </div>

        {bar && p && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div
              role="progressbar"
              aria-label="Update download"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(pct)}
              style={{ height: 8, borderRadius: 4, background: 'var(--track)', overflow: 'hidden' }}
            >
              <div style={{ height: '100%', borderRadius: 4, width: `${pct}%`, background: bar === 'fail' ? 'var(--err)' : 'var(--run)' }} />
            </div>
            <div className="muted" style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>
              <span>
                {bar === 'fail'
                  ? `Stopped at ${p.total ? `${mb(p.transferred)} of ${mb(p.total)}` : `${Math.floor(pct)}%`}`
                  : p.total
                    ? `${mb(p.transferred)} of ${mb(p.total)} · ${Math.floor(pct)}%`
                    : `${Math.floor(pct)}%`}
              </span>
              <span>
                {bar === 'fail'
                  ? ''
                  : pct >= 100
                    ? 'Checking the file…'
                    : p.bytesPerSecond > 0
                      ? `${(p.bytesPerSecond / 1e6).toFixed(1)} MB/s · ${timeLeft((p.total - p.transferred) / p.bytesPerSecond)}`
                      : ''}
              </span>
            </div>
          </div>
        )}

        {busyWarning && (
          <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '10px 12px', borderRadius: 10, border: '1px solid var(--warn)', fontSize: 13, lineHeight: 1.5 }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--warn)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: 'none', marginTop: 2 }}>
              <path d="M12 9v4M12 17h.01" />
              <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
            </svg>
            <span>
              <b>{one ? '1 download is running.' : `${running} downloads are running.`}</b> Restarting pauses {one ? 'it' : 'them'} for a few seconds;{' '}
              {one ? 'it picks up where it' : 'they pick up where they'} left off once Downloader opens again.
            </span>
          </div>
        )}

        {showNotes && (
          <div style={{ border: '1px solid var(--line)', borderRadius: 10, padding: '12px 14px', background: 'var(--panel2)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
              <span style={{ fontWeight: 600, fontSize: 13 }}>What’s new in {st === 'updated' ? cur : next}</span>
              <span className="muted" style={{ fontSize: 12 }}>
                {[upd.releaseDate && `Released ${day(new Date(upd.releaseDate))}`, size].filter(Boolean).join(' · ')}
              </span>
            </div>
            <ul style={{ margin: '8px 0 0', paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, lineHeight: 1.5 }}>
              {upd.releaseNotes!.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          </div>
        )}

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          {buttons.map((b) => (
            <button
              key={b.label}
              className={b.primary && !b.off ? 'btn-primary' : 'btn'}
              onClick={b.go}
              disabled={b.off}
              style={
                b.off
                  ? { ...btnBase, border: 0, background: 'var(--line)', color: 'var(--muted)', cursor: 'not-allowed' }
                  : b.primary
                    ? btnBase
                    : { ...btnBase, background: 'transparent' }
              }
            >
              {b.label}
            </button>
          ))}
          {siteLink && (
            <a
              href={upd.websiteUrl}
              onClick={(e) => {
                e.preventDefault();
                site();
              }}
              style={{ fontSize: 13, fontWeight: 600, textDecoration: 'none', marginLeft: 4, color: 'var(--accent)' }}
            >
              Download from the website instead
            </a>
          )}
        </div>
      </div>

      <div className="st-card">
        {upd.canInstall && (
          <ToggleRow
            title="Download updates automatically"
            hint="New versions download in the background. Nothing installs until you restart or quit."
            on={s.autoDownloadUpdates}
            onChange={(v) => update({ autoDownloadUpdates: v })}
          />
        )}
        <ToggleRow
          title="Check for updates on launch"
          hint="Also checks once a day while the app is open."
          on={s.checkUpdatesOnLaunch}
          onChange={(v) => update({ checkUpdatesOnLaunch: v })}
        />
      </div>
      <div className="muted" style={{ fontSize: 12, lineHeight: 1.6 }}>
        {versions.join(' · ')} ·{' '}
        <a
          href={upd.releaseUrl}
          onClick={(e) => {
            e.preventDefault();
            void window.dl.openExternal(upd.releaseUrl);
          }}
          style={{ fontWeight: 600, textDecoration: 'none', color: 'var(--accent)' }}
        >
          Release notes
        </a>
      </div>
    </>
  );
}
