import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { Settings, TelegramChat, TelegramStatus } from '@shared/types';
import { Chevron, RefreshIcon, Search } from '../icons';
import { useDismiss } from '../hooks';

interface Props {
  settings: Settings;
  status: TelegramStatus | null;
  /** Starts a Fetch for the last `hours`; the popup opens from App. */
  onFetch: (hours: number) => Promise<string | null>;
  fetching: boolean;
  /** "Added 5: 2 to Telegram, 1 to Torrent…" after the popup's Add. */
  lastAdded: string;
  onAccount: () => void;
}

const RANGES: [string, string][] = [
  ['6', '6 h'],
  ['24', '24 h'],
  ['168', '7 days'],
  ['custom', 'Custom']
];

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Country code from the computer's time zone (a guess the user can change). */
function guessCountryCode(): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
  const map: [RegExp, string][] = [
    [/Calcutta|Kolkata/, '+91'],
    [/^America\/(New_York|Chicago|Denver|Los_Angeles|Phoenix|Anchorage|Toronto|Vancouver|Edmonton|Winnipeg|Halifax|Detroit)/, '+1'],
    [/London/, '+44'],
    [/Berlin/, '+49'],
    [/Paris/, '+33'],
    [/Madrid/, '+34'],
    [/Rome/, '+39'],
    [/Moscow/, '+7'],
    [/Kyiv|Kiev/, '+380'],
    [/Istanbul/, '+90'],
    [/Dubai/, '+971'],
    [/Karachi/, '+92'],
    [/Dhaka/, '+880'],
    [/Jakarta/, '+62'],
    [/Singapore/, '+65'],
    [/Tokyo/, '+81'],
    [/Seoul/, '+82'],
    [/^Australia\//, '+61'],
    [/Sao_Paulo/, '+55'],
    [/Mexico_City/, '+52'],
    [/Lagos/, '+234']
  ];
  return map.find(([re]) => re.test(tz))?.[1] ?? '+';
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('') || 'T';

const AVATAR = ['#C53030', '#2E7D32', '#1565C0', '#6A1B9A', '#EF6C00', '#00838F'];
const avatarColor = (s: string) => AVATAR[[...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % AVATAR.length];

function Avatar({ name, size = 32 }: { name: string; size?: number }) {
  return (
    <span
      aria-hidden
      style={{
        flex: 'none',
        width: size,
        height: size,
        borderRadius: '50%',
        background: avatarColor(name),
        color: '#FFFFFF',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontWeight: 700,
        fontSize: 13
      }}
    >
      {initials(name)}
    </span>
  );
}

const panel: CSSProperties = {
  flex: '1 1 300px',
  maxWidth: 380,
  minWidth: 280,
  background: 'var(--panel)',
  border: '1px solid var(--line)',
  borderRadius: 12,
  padding: 18,
  display: 'flex',
  flexDirection: 'column',
  gap: 16
};
const disabledBtn: CSSProperties = { background: 'var(--line)', color: 'var(--muted)', cursor: 'not-allowed' };
const primary = (on: boolean): CSSProperties => ({ height: 44, fontSize: 14, ...(on ? {} : disabledBtn) });
const errText: CSSProperties = { fontSize: 12, color: 'var(--err)', lineHeight: 1.5 };
const steps = (list: string[]) => (
  <ol style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 10 }}>
    {list.map((t, i) => (
      <li key={i} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13, lineHeight: 1.5 }}>
        <span
          style={{
            flex: 'none',
            width: 22,
            height: 22,
            borderRadius: '50%',
            background: 'var(--panel2)',
            border: '1px solid var(--line)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 12,
            fontWeight: 700
          }}
        >
          {i + 1}
        </span>
        <span>{t}</span>
      </li>
    ))}
  </ol>
);

/** Telegram tab, right panel: connect, sign in, pick the drop group, then Fetch. */
export function TelegramPanel({ settings, status, onFetch, fetching, lastAdded, onAccount }: Props) {
  const [mode, setMode] = useState<'connect' | 'phone'>('connect');
  const [cc, setCc] = useState(guessCountryCode);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [pw, setPw] = useState('');
  const [picking, setPicking] = useState(false);
  const [fetchErr, setFetchErr] = useState('');

  const login = status?.login ?? { phase: 'idle' as const };

  // A finished sign-in with no drop group goes straight to picking one.
  useEffect(() => {
    if (status?.signedIn && !status.dropGroup) setPicking(true);
    if (!status?.signedIn) setPicking(false);
  }, [status?.signedIn, status?.dropGroup]);
  useEffect(() => {
    if (login.phase === 'done' || login.phase === 'idle') {
      setCode('');
      setPw('');
    }
    if (login.phase === 'idle') setMode('connect');
  }, [login.phase]);

  if (!status) return <div style={panel} />;

  if (!status.configured) {
    return (
      <div style={panel}>
        <Header />
        <div role="alert" style={{ border: '1px solid var(--warn)', borderRadius: 10, padding: 12, fontSize: 12, lineHeight: 1.5 }}>
          <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>Telegram isn’t set up in this build</div>
          This copy of Downloader was built without Telegram API credentials, so it can’t sign in. A build made with them in <span className="mono">.env.local</span> can.
        </div>
      </div>
    );
  }

  const busy = !!login.busy;
  const signedIn = status.signedIn;

  return (
    <div style={panel}>
      <Header />
      {status.revoked && !signedIn && (
        <div role="alert" style={{ border: '1px solid var(--err)', borderRadius: 10, padding: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--err)' }}>You were signed out of Telegram</div>
          <div className="muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
            This session was ended from another device. Telegram downloads in the queue are paused and continue after you sign in again.
          </div>
        </div>
      )}

      {!signedIn && login.phase === 'qr' && <QrView qr={login.qr} error={login.error} onPhone={() => (void window.dl.tgCancelLogin(), setMode('phone'))} />}

      {!signedIn && (login.phase === 'idle' || login.phase === 'phone') && mode === 'connect' && login.phase !== 'phone' && (
        <>
          {steps([
            'Sign in with your own Telegram account.',
            'Pick a private group as your drop box. Post or forward anything you want to download there.',
            'Click Fetch to list everything from the last few hours, then choose what to download.'
          ])}
          <div style={{ border: '1px solid var(--line)', background: 'var(--panel2)', borderRadius: 10, padding: 12 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>Signing in gives full account access</div>
            <div className="muted" style={{ fontSize: 12, lineHeight: 1.5, marginTop: 4 }}>
              Telegram has no read-only sign-in, so this app gets the same access as any Telegram app you sign in to. It only reads the one drop group you pick and never sends, edits or deletes anything. Log out
              any time in Settings › Telegram.
            </div>
          </div>
          <button className="btn-primary" onClick={() => void window.dl.tgLoginQr()} style={primary(true)}>
            Connect with QR code
          </button>
          <button className="btn" onClick={() => setMode('phone')} style={{ height: 40, borderRadius: 10, fontWeight: 600, marginTop: -6 }}>
            Use phone number instead
          </button>
        </>
      )}

      {!signedIn && (mode === 'phone' || login.phase === 'phone') && (login.phase === 'idle' || login.phase === 'phone') && (
        <>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label htmlFor="tg-phone" className="label">
              Phone number
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                aria-label="Country code"
                className="input"
                inputMode="tel"
                value={cc}
                onChange={(e) => setCc(e.target.value.replace(/[^\d+]/g, '').replace(/^(?!\+)/, '+'))}
                style={{ width: 72, height: 40, padding: '0 10px', fontSize: 14, flex: 'none' }}
              />
              <input
                id="tg-phone"
                className="input"
                inputMode="tel"
                autoFocus
                placeholder="98765 43210"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && phone.trim() && void window.dl.tgLoginPhone(`${cc}${phone}`)}
                style={{ flex: 1, minWidth: 0, height: 40, padding: '0 12px', fontSize: 14, letterSpacing: '0.02em' }}
              />
            </div>
            <div className="muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
              Telegram sends a login code to your Telegram app, or by SMS if you aren't signed in anywhere else.
            </div>
            {login.error && (
              <div role="alert" style={errText}>
                {login.error}
              </div>
            )}
          </div>
          <button
            className="btn-primary"
            disabled={busy || !phone.trim()}
            onClick={() => void window.dl.tgLoginPhone(`${cc}${phone}`)}
            style={primary(!busy && !!phone.trim())}
          >
            {busy ? 'Sending…' : 'Send code'}
          </button>
          <button className="btn" onClick={() => void window.dl.tgLoginQr()} style={{ height: 40, borderRadius: 10, fontWeight: 600, marginTop: -6 }}>
            Use QR code instead
          </button>
        </>
      )}

      {!signedIn && login.phase === 'code' && (
        <CodeView
          code={code}
          setCode={setCode}
          masked={login.phoneMasked ?? ''}
          viaApp={login.viaApp !== false}
          error={login.error}
          busy={busy}
          onChangeNumber={() => {
            void window.dl.tgCancelLogin();
            setMode('phone');
          }}
        />
      )}

      {!signedIn && login.phase === 'password' && (
        <>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontWeight: 600, fontSize: 14 }}>Two-step verification</div>
            <div className="muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
              Your account has a cloud password. Enter it to finish signing in. It's used once and never saved.
            </div>
            <label htmlFor="tg-pw" className="label" style={{ marginTop: 4 }}>
              Cloud password
            </label>
            <input
              id="tg-pw"
              className="input"
              type="password"
              autoFocus
              value={pw}
              aria-invalid={!!login.error}
              onChange={(e) => setPw(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && pw && void window.dl.tgSubmitPassword(pw)}
              style={{ height: 40, padding: '0 12px', ...(login.error ? { borderColor: 'var(--err)' } : {}) }}
            />
            {login.error && (
              <div role="alert" style={errText}>
                {login.error}
              </div>
            )}
            {login.hint && (
              <div className="muted" style={{ fontSize: 12 }}>
                Hint: {login.hint}
              </div>
            )}
          </div>
          <button className="btn-primary" disabled={busy || !pw} onClick={() => void window.dl.tgSubmitPassword(pw)} style={primary(!busy && !!pw)}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
          <button className="btn" onClick={() => void window.dl.tgCancelLogin()} style={{ height: 40, borderRadius: 10, fontWeight: 600, marginTop: -6 }}>
            Cancel
          </button>
        </>
      )}

      {signedIn && status.account && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', border: '1px solid var(--line)', borderRadius: 10, background: 'var(--panel2)' }}>
          <Avatar name={status.account.name} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{status.account.name}</div>
            <div className="muted" style={{ fontSize: 12 }}>
              {status.account.username ? `@${status.account.username} · ` : ''}signed in
            </div>
          </div>
          <button onClick={onAccount} style={{ border: 0, background: 'transparent', color: 'var(--accent)', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
            Account
          </button>
        </div>
      )}

      {signedIn && picking && <PickGroup current={status.dropGroup?.peer} onDone={() => setPicking(false)} canCancel={!!status.dropGroup} />}

      {signedIn && !picking && status.dropGroup && (
        <Ready
          status={status}
          settings={settings}
          fetching={fetching}
          lastAdded={lastAdded}
          error={fetchErr}
          onChange={() => setPicking(true)}
          onFetch={async (h) => {
            setFetchErr('');
            const id = await onFetch(h);
            if (!id) setFetchErr('Couldn’t start the fetch. Try again.');
          }}
        />
      )}
    </div>
  );
}

function Header() {
  return (
    <div>
      <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Telegram drop group</h2>
      <div className="muted" style={{ fontSize: 12, marginTop: 4, lineHeight: 1.5 }}>
        Post or forward files, links and magnets to your drop group, then Fetch to download them.
      </div>
    </div>
  );
}

function QrView({ qr, error, onPhone }: { qr?: string; error?: string; onPhone: () => void }) {
  return (
    <>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
        <div
          style={{
            width: 204,
            height: 204,
            border: '1px solid var(--line)',
            borderRadius: 12,
            background: '#FFFFFF',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center'
          }}
        >
          {qr ? (
            <img src={qr} alt="QR code to sign in to Telegram" width={176} height={176} style={{ imageRendering: 'pixelated' }} />
          ) : (
            <span style={{ color: '#666666', fontSize: 12 }}>{error ? 'No code' : 'Getting a code…'}</span>
          )}
        </div>
        <div className="muted" style={{ fontSize: 12 }}>
          Refreshes on its own every 30 seconds
        </div>
      </div>
      {error && (
        <div role="alert" style={errText}>
          {error}
        </div>
      )}
      {steps(['Open Telegram on your phone.', 'Go to Settings › Devices › Link Desktop Device.', 'Point your phone at this code.'])}
      <div style={{ display: 'flex', gap: 8 }}>
        {error && (
          <button className="btn" onClick={() => void window.dl.tgLoginQr()} style={{ flex: 1, height: 40, borderRadius: 10, fontWeight: 600 }}>
            Try again
          </button>
        )}
        <button className="btn" onClick={onPhone} style={{ flex: 1, height: 40, borderRadius: 10, fontWeight: 600 }}>
          Use phone number
        </button>
        <button className="btn" onClick={() => void window.dl.tgCancelLogin()} style={{ flex: 1, height: 40, borderRadius: 10, fontWeight: 600 }}>
          Cancel
        </button>
      </div>
    </>
  );
}

function CodeView(p: { code: string; setCode: (v: string) => void; masked: string; viaApp: boolean; error?: string; busy: boolean; onChangeNumber: () => void }) {
  const [left, setLeft] = useState(60);
  useEffect(() => {
    if (left <= 0) return;
    const t = setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [left]);
  const ok = p.code.replace(/\D/g, '').length >= 5 && !p.busy;
  return (
    <>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ fontSize: 13, lineHeight: 1.5 }}>
          Telegram sent a code {p.viaApp ? 'to your Telegram app' : 'by SMS'} for <b>{p.masked}</b>.
        </div>
        <label htmlFor="tg-code" className="label" style={{ marginTop: 4 }}>
          Login code
        </label>
        <input
          id="tg-code"
          className="input"
          inputMode="numeric"
          autoComplete="one-time-code"
          autoFocus
          placeholder="•••••"
          value={p.code}
          aria-invalid={!!p.error}
          onChange={(e) => p.setCode(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && ok && void window.dl.tgSubmitCode(p.code)}
          style={{ height: 44, padding: '0 12px', fontSize: 20, fontWeight: 600, letterSpacing: '0.3em', ...(p.error ? { borderColor: 'var(--err)' } : {}) }}
        />
        {p.error && (
          <div role="alert" style={errText}>
            {p.error}
          </div>
        )}
      </div>
      <button className="btn-primary" disabled={!ok} onClick={() => void window.dl.tgSubmitCode(p.code)} style={primary(ok)}>
        {p.busy ? 'Signing in…' : 'Sign in'}
      </button>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: -6 }}>
        <button onClick={p.onChangeNumber} style={{ border: 0, background: 'transparent', color: 'var(--accent)', fontSize: 12, fontWeight: 600, cursor: 'pointer', padding: 0 }}>
          Change number
        </button>
        {left > 0 ? (
          <span className="muted" style={{ fontSize: 12 }}>
            Resend code in 0:{String(left).padStart(2, '0')}
          </span>
        ) : (
          <button
            onClick={() => {
              setLeft(60);
              void window.dl.tgResendCode();
            }}
            style={{ border: 0, background: 'transparent', color: 'var(--accent)', fontSize: 12, fontWeight: 600, cursor: 'pointer', padding: 0 }}
          >
            Resend code
          </button>
        )}
      </div>
    </>
  );
}

function PickGroup({ current, onDone, canCancel }: { current?: { kind: string; id: string }; onDone: () => void; canCancel: boolean }) {
  const [chats, setChats] = useState<TelegramChat[] | null>(null);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(current ? `${current.kind}:${current.id}` : '');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    void window.dl.tgChats().then((r) => {
      if (r.ok) setChats(r.value);
      else setErr(r.error.message);
    });
  }, []);
  const shown = useMemo(() => (chats ?? []).filter((c) => !q.trim() || c.name.toLowerCase().includes(q.trim().toLowerCase())), [chats, q]);
  const use = async () => {
    setSaving(true);
    const r = await window.dl.tgSetDropGroup(sel);
    setSaving(false);
    if (r.ok) onDone();
    else setErr(r.error.message);
  };
  return (
    <>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div id="tg-pick-lbl" style={{ fontWeight: 600, fontSize: 13 }}>
          Choose your drop group
        </div>
        <div className="muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
          Best as a private group where you're the only member. A private channel works too. Saved Messages isn't offered, so your notes stay out of it.
        </div>
        <div style={{ position: 'relative' }}>
          <span className="muted" style={{ position: 'absolute', left: 10, top: 10 }}>
            <Search size={13} />
          </span>
          <input
            aria-label="Search groups and channels"
            className="input"
            placeholder="Search groups and channels"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            style={{ width: '100%', boxSizing: 'border-box', height: 34, padding: '0 10px 0 30px', fontSize: 12 }}
          />
        </div>
        <div role="radiogroup" aria-labelledby="tg-pick-lbl" className="scroll" style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 300, overflowY: 'auto' }}>
          {!chats && !err && (
            <div className="muted" style={{ fontSize: 12, padding: 8 }}>
              Loading your groups and channels…
            </div>
          )}
          {shown.map((c) => {
            const on = sel === c.key;
            return (
              <button
                key={c.key}
                role="radio"
                aria-checked={on}
                onClick={() => setSel(c.key)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  width: '100%',
                  textAlign: 'left',
                  padding: '9px 10px',
                  borderRadius: 10,
                  font: 'inherit',
                  color: 'var(--text)',
                  cursor: 'pointer',
                  background: on ? 'var(--panel2)' : 'transparent',
                  border: `1px solid ${on ? 'var(--accent)' : 'transparent'}`
                }}
              >
                <Avatar name={c.name} />
                <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span style={{ fontWeight: 600, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.name}</span>
                  <span className="muted" style={{ fontSize: 11.5 }}>
                    {c.sub}
                  </span>
                  {c.warn && <span style={{ fontSize: 11.5, color: 'var(--warn)' }}>{c.warn}</span>}
                </span>
                <span
                  aria-hidden
                  style={{ flex: 'none', width: 16, height: 16, borderRadius: '50%', boxSizing: 'border-box', border: on ? '5px solid var(--accent)' : '2px solid var(--muted)' }}
                />
              </button>
            );
          })}
          {chats && !shown.length && (
            <div className="muted" style={{ fontSize: 12, padding: 8 }}>
              {q.trim() ? `No groups or channels match “${q.trim()}”.` : 'No groups or channels yet. Create a private group in Telegram, then open this list again.'}
            </div>
          )}
        </div>
        {err && (
          <div role="alert" style={errText}>
            {err}
          </div>
        )}
      </div>
      <button className="btn-primary" disabled={!sel || saving} onClick={() => void use()} style={primary(!!sel && !saving)}>
        Use this group
      </button>
      {canCancel && (
        <button className="btn" onClick={onDone} style={{ height: 40, borderRadius: 10, fontWeight: 600, marginTop: -6 }}>
          Cancel
        </button>
      )}
    </>
  );
}

function Ready(p: {
  status: TelegramStatus;
  settings: Settings;
  fetching: boolean;
  lastAdded: string;
  error: string;
  onChange: () => void;
  onFetch: (hours: number) => Promise<void>;
}) {
  const g = p.status.dropGroup!;
  const [range, setRange] = useState(String(p.settings.telegramDefaultRange));
  const [n, setN] = useState(12);
  const [unit, setUnit] = useState<'hours' | 'days'>('hours');
  const [unitOpen, setUnitOpen] = useState(false);
  const closeUnit = useCallback(() => setUnitOpen(false), []);
  const unitRef = useDismiss<HTMLDivElement>(unitOpen, closeUnit);
  const max = unit === 'days' ? 30 : 720;
  const hours = range === 'custom' ? n * (unit === 'days' ? 24 : 1) : Number(range);
  const rangeText =
    range === 'custom' ? `${n} ${unit === 'days' ? (n === 1 ? 'day' : 'days') : n === 1 ? 'hour' : 'hours'}` : ({ '6': '6 hours', '24': '24 hours', '168': '7 days' } as Record<string, string>)[range];
  const since = new Date(Date.now() - hours * 3_600_000);
  const sinceText = `${DAYS[since.getDay()]} ${since.getDate()} ${MON[since.getMonth()]}, ${String(since.getHours()).padStart(2, '0')}:${String(since.getMinutes()).padStart(2, '0')}`;
  const gone = !!p.status.groupGone;
  const can = !gone && !p.fetching;
  return (
    <>
      {!gone ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span className="label">Drop group</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', border: '1px solid var(--line)', borderRadius: 10 }}>
            <Avatar name={g.name} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.name}</div>
              <div className="muted" style={{ fontSize: 12 }}>
                {g.sub}
              </div>
            </div>
            <button className="btn" onClick={p.onChange} style={{ height: 30, padding: '0 10px', fontSize: 12, fontWeight: 600 }}>
              Change
            </button>
          </div>
        </div>
      ) : (
        <div role="alert" style={{ border: '1px solid var(--err)', borderRadius: 10, padding: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--err)' }}>Can't open the drop group</div>
          <div className="muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
            “{g.name}” was deleted, or you're no longer a member. Pick it again, or choose another group.
          </div>
          <button className="btn" onClick={p.onChange} style={{ alignSelf: 'flex-start', height: 30, padding: '0 12px', fontSize: 12, fontWeight: 600 }}>
            Pick a group
          </button>
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <span id="tg-range-lbl" className="label">
          Fetch messages from the last
        </span>
        <div
          role="radiogroup"
          aria-labelledby="tg-range-lbl"
          style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 4, padding: 4, background: 'var(--panel2)', border: '1px solid var(--line)', borderRadius: 10 }}
        >
          {RANGES.map(([k, label]) => (
            <button
              key={k}
              role="radio"
              aria-checked={range === k}
              onClick={() => {
                setRange(k);
                setUnitOpen(false);
              }}
              style={{
                height: 32,
                border: 0,
                borderRadius: 7,
                font: 'inherit',
                fontSize: 13,
                fontWeight: 600,
                cursor: 'pointer',
                background: range === k ? 'var(--accent)' : 'transparent',
                color: range === k ? 'var(--accentText)' : 'var(--muted)'
              }}
            >
              {label}
            </button>
          ))}
        </div>
        {range === 'custom' && (
          <div style={{ display: 'flex', gap: 8 }}>
            <div className="stepper" style={{ flex: 1 }}>
              <button aria-label="Less" disabled={n <= 1} onClick={() => setN((x) => Math.max(1, x - 1))}>
                −
              </button>
              <input
                aria-label="Amount"
                inputMode="numeric"
                value={String(n)}
                onChange={(e) => {
                  const v = parseInt(e.target.value, 10);
                  setN(Number.isNaN(v) ? 1 : Math.max(1, Math.min(max, v)));
                }}
                style={{ width: 48, textAlign: 'center', border: 0, background: 'transparent', color: 'var(--text)', font: 'inherit', fontWeight: 600 }}
              />
              <button aria-label="More" disabled={n >= max} onClick={() => setN((x) => Math.min(max, x + 1))}>
                +
              </button>
            </div>
            <div ref={unitRef} style={{ position: 'relative' }}>
              <button
                aria-haspopup="listbox"
                aria-expanded={unitOpen}
                aria-label="Unit"
                onClick={() => setUnitOpen((o) => !o)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  minWidth: 100,
                  height: 36,
                  padding: '0 12px',
                  borderRadius: 8,
                  fontSize: 13,
                  fontWeight: 500,
                  cursor: 'pointer',
                  color: 'var(--text)',
                  background: 'var(--panel2)',
                  border: `1px solid ${unitOpen ? 'var(--accent)' : 'var(--line)'}`
                }}
              >
                <span>{unit}</span>
                <Chevron open={unitOpen} />
              </button>
              {unitOpen && (
                <div role="listbox" aria-label="Unit" className="dd-list" style={{ right: 0, top: 40, zIndex: 25, minWidth: 120 }}>
                  {(['hours', 'days'] as const).map((u) => (
                    <button
                      key={u}
                      role="option"
                      aria-selected={unit === u}
                      className="dd-option"
                      onClick={() => {
                        setUnit(u);
                        if (u === 'days') setN((x) => Math.min(x, 30));
                        setUnitOpen(false);
                      }}
                      style={{ fontWeight: unit === u ? 600 : 500, background: unit === u ? 'var(--panel2)' : undefined }}
                    >
                      {u}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
        <div className="muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
          Reads every message since {sinceText}, across all topics. Nothing in the group is changed.
        </div>
      </div>

      {p.lastAdded && (
        <div role="status" style={{ fontSize: 12, color: 'var(--ok)', fontWeight: 600 }}>
          {p.lastAdded}
        </div>
      )}
      {p.error && (
        <div role="alert" style={errText}>
          {p.error}
        </div>
      )}
      <button className="btn-primary" disabled={!can} onClick={() => void p.onFetch(hours)} style={primary(can)}>
        <RefreshIcon />
        {p.fetching ? 'Fetching…' : `Fetch last ${rangeText}`}
      </button>
    </>
  );
}
