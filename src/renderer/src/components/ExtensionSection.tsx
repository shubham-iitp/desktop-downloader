import { useEffect, useState } from 'react';
import type { ExtensionBrowser, ExtensionStatus } from '@shared/types';
import { Switch } from './controls';

const badge = (color: string) => ({
  flex: 'none' as const,
  fontSize: 12,
  fontWeight: 600,
  padding: '3px 9px',
  borderRadius: 999,
  border: `1px solid ${color}`,
  color
});

/** Settings › Browser extension (V5): the shared switch, and setup for each browser. */
export function ExtensionSection() {
  const [st, setSt] = useState<ExtensionStatus | null>(null);
  useEffect(() => {
    void window.dl.extensionStatus().then(setSt);
    const off = window.dl.onExtension(setSt);
    // A browser connecting is noticed by the helper writing browsers.json; look again now and then too.
    const t = setInterval(() => void window.dl.extensionStatus().then(setSt), 5000);
    return () => {
      off();
      clearInterval(t);
    };
  }, []);

  if (!st) return <div className="muted">Looking…</div>;
  if (!st.supported)
    return (
      <div className="st-card" style={{ padding: 16 }}>
        <div className="st-t">Windows only for now</div>
        <div className="st-h">The browser extension works with Downloader on Windows. Support for this system is planned.</div>
      </div>
    );

  return (
    <>
      <div className="st-card">
        <div className="st-row">
          <div className="st-text">
            <div className="st-t">Show the Download button on videos</div>
            <div className="st-h">
              {st.enabled
                ? 'In every browser with the extension. The same switch is in the extension’s settings; changing it in either place changes both.'
                : 'Off everywhere: no button is drawn and no video requests are recorded.'}
            </div>
          </div>
          <Switch on={st.enabled} label="Show the Download button on videos" onChange={(on) => void window.dl.extensionSetEnabled(on).then(setSt)} />
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {st.browsers.map((b) => (
          <BrowserCard key={b.id} b={b} folder={st.folder} version={st.version} />
        ))}
        {!st.browsers.length && (
          <div className="st-card" style={{ padding: 16 }}>
            <div className="st-t">No supported browser found</div>
            <div className="st-h">The extension works in Google Chrome, Microsoft Edge, Brave, Vivaldi and Chromium.</div>
          </div>
        )}
      </div>

      <div className="st-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div className="st-t">How it works</div>
        <ul className="st-h" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7 }}>
          <li>Play a video in your browser and a Download button appears on it.</li>
          <li>Clicking it opens Downloader’s Videos found list for that page, or starts Downloader in the background if it’s closed.</li>
          <li>The extension never downloads anything itself and sends nothing anywhere but this app.</li>
          <li>It updates with Downloader: after an update, reload it from its settings page or the browser’s extensions page.</li>
        </ul>
      </div>
    </>
  );
}

function BrowserCard({ b, folder, version }: { b: ExtensionBrowser; folder: string; version: string }) {
  const [copied, setCopied] = useState(false);
  const [opened, setOpened] = useState<'' | 'yes' | 'no'>('');
  const copy = () =>
    void navigator.clipboard.writeText(folder).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  const steps = b.state !== 'connected';
  return (
    <div className="st-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 200 }}>
          <div className="st-t">{b.name}</div>
          <div className="st-h">
            {b.state === 'connected'
              ? `Extension ${b.version ?? version} is connected.`
              : b.state === 'old'
                ? `Running extension ${b.version}. Downloader ${version} ships a newer one: reload it on ${b.page}.`
                : 'Not set up yet. Four steps, once.'}
          </div>
        </div>
        {b.state === 'connected' && <span style={badge('var(--ok)')}>Connected</span>}
        {b.state === 'old' && <span style={badge('var(--warn)')}>Update ready</span>}
        {b.state === 'none' && <span style={badge('var(--line)')}>Not set up</span>}
        {b.state === 'old' && (
          <button className="btn st-btn" onClick={() => void window.dl.extensionOpenPage(b.id)}>
            Open {b.page}
          </button>
        )}
      </div>
      {steps && b.state === 'none' && (
        <ol style={{ margin: 0, paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 10, fontSize: 13, lineHeight: 1.5 }}>
          <li>
            Open <code className="mono">{b.page}</code> in {b.name}.{' '}
            <button
              className="btn st-btn"
              style={{ marginLeft: 6 }}
              onClick={() => void window.dl.extensionOpenPage(b.id).then((ok) => setOpened(ok ? 'yes' : 'no'))}
            >
              Open page
            </button>
            {opened === 'no' && <span className="muted"> Couldn’t open {b.name}; type the address in its address bar.</span>}
          </li>
          <li>Turn on Developer mode. {b.devHint}</li>
          <li>
            Click <b>Load unpacked</b> and pick this folder:
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
              <code className="mono" style={{ flex: 1, minWidth: 200, fontSize: 12, padding: '7px 10px', borderRadius: 8, background: 'var(--panel2)', border: '1px solid var(--line)', overflowWrap: 'anywhere' }}>
                {folder}
              </code>
              <button className="btn st-btn" onClick={copy} aria-live="polite">
                {copied ? 'Copied' : 'Copy path'}
              </button>
              <button className="btn st-btn" onClick={() => void window.dl.extensionOpenFolder()}>
                Show folder
              </button>
            </div>
          </li>
          <li>
            <span role="status" className="muted">
              Waiting for {b.name} to connect…
            </span>
          </li>
        </ol>
      )}
    </div>
  );
}
