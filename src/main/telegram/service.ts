import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import bigInt from 'big-integer';
import QRCode from 'qrcode';
import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { Logger, LogLevel } from 'telegram/extensions/Logger';
import { computeCheck } from 'telegram/Password';
import type {
  Job,
  Tab,
  TelegramAccount,
  TelegramAddRequest,
  TelegramChat,
  TelegramFetchUpdate,
  TelegramItem,
  TelegramLogin,
  TelegramPeer,
  TelegramRef,
  TelegramStatus
} from '@shared/types';
import { routeLink } from '../probeParse';
import { probeHttp } from '../probe';
import { scanPage } from '../ytdlp/ytdlp';
import { defaultQuality, hostOf, ytdlpQualities } from '../capture/classify';
import type { ResolvedItem } from '../capture/session';
import type { Db } from '../db';
import type { SettingsStore } from '../settings';
import { log } from '../log';
import { albumLabels, cutoffSeconds, extract, ROUTES, maskPhone, type Found, type RawMessage } from './extract';
import { classifyTgError, readChunks, type ReadParts, type TelegramSource } from './engine';
import { readByMediaRoute } from './mediaRoute';

/** Messages one Fetch reads at most (tech doc: a safety cap so huge ranges don't run for minutes). */
export const FETCH_CAP = 1000;
const LINK_CONCURRENCY = 3;
const SESSION_KEY = 'telegramSession';
const ACCOUNT_KEY = 'telegramAccount';

/** The app's own api_id / api_hash, embedded at build time from .env.local (never in git). */
const API_ID = Number(import.meta.env.MAIN_VITE_TELEGRAM_API_ID ?? 0);
const API_HASH = String(import.meta.env.MAIN_VITE_TELEGRAM_API_HASH ?? '');
export const telegramConfigured = () => API_ID > 0 && /^[0-9a-f]{32}$/i.test(API_HASH);

/** What job:add needs for each popup row; kept in the main process, never sent to the renderer. */
type Resolved =
  | { src: 'tg' | 'tgtorrent'; ref: TelegramRef; name: string; size: number; mime?: string }
  | { src: 'magnet'; url: string }
  | { src: 'aria2'; url: string; name: string; size: number | null; resumable: boolean }
  | { src: 'ytdlp'; item: ResolvedItem };

interface FetchRun {
  id: string;
  gen: number;
  update: TelegramFetchUpdate;
  resolved: Map<string, Resolved>;
}

/** The parts of the JobManager this service adds to. */
export interface TelegramJobs {
  /** V4.1: everything from the popup saves to `dir` (the Telegram folder), whichever tab it runs in. */
  add(req: { url: string; kind: 'torrent' | 'file'; dir: string; filename?: string; size?: number | null; resumable?: boolean }): Promise<Job>;
  addMedia(item: ResolvedItem, quality: string, dir: string): Promise<Job>;
  addTelegram(file: { ref: TelegramRef; name: string; size: number; mime?: string }, dir: string): Promise<Job>;
  allowLocal(file: string): void;
  telegramSignedOut(): void;
  telegramSignedIn(): void;
}

const AUTH_GONE = /^(AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|USER_DEACTIVATED_BAN)$/;
const PEER_GONE = /^(CHANNEL_PRIVATE|CHANNEL_INVALID|CHAT_ID_INVALID|PEER_ID_INVALID|CHAT_FORBIDDEN|USER_BANNED_IN_CHANNEL)$/;
const errMsg = (e: unknown) => (e as { errorMessage?: string })?.errorMessage ?? '';

export function inputPeer(p: TelegramPeer): Api.TypeInputPeer {
  return p.kind === 'channel'
    ? new Api.InputPeerChannel({ channelId: bigInt(p.id), accessHash: bigInt(p.accessHash ?? '0') })
    : new Api.InputPeerChat({ chatId: bigInt(p.id) });
}

/** GramJS message → the plain shape extract() reads. */
function toRaw(m: Api.Message): RawMessage {
  const entities: RawMessage['entities'] = [];
  for (const e of m.entities ?? []) {
    if (e instanceof Api.MessageEntityUrl) entities.push({ kind: 'url', offset: e.offset, length: e.length });
    else if (e instanceof Api.MessageEntityTextUrl) entities.push({ kind: 'textUrl', url: e.url });
  }
  let document: RawMessage['document'];
  if (m.media instanceof Api.MessageMediaDocument && m.media.document instanceof Api.Document) {
    const d = m.media.document;
    let name: string | undefined;
    let kind: 'video' | 'audio' | 'file' = 'file';
    let sticker = false;
    for (const a of d.attributes) {
      if (a instanceof Api.DocumentAttributeFilename) name = a.fileName;
      else if (a instanceof Api.DocumentAttributeVideo && !a.roundMessage) kind = 'video';
      else if (a instanceof Api.DocumentAttributeAudio && !a.voice) {
        kind = 'audio';
        if (!name && a.title) name = `${a.performer ? `${a.performer} – ` : ''}${a.title}`;
      } else if (a instanceof Api.DocumentAttributeSticker || a instanceof Api.DocumentAttributeAnimated || a instanceof Api.DocumentAttributeCustomEmoji) sticker = true;
    }
    if (!sticker) document = { name, mime: d.mimeType, size: Number(d.size), kind };
  }
  const fwd = m.fwdFrom?.fromName ?? (m.fwdFrom ? (m.fwdFrom as { postAuthor?: string }).postAuthor : undefined);
  return {
    id: m.id,
    date: m.date,
    text: m.message ?? '',
    entities,
    document,
    groupedId: m.groupedId ? String(m.groupedId) : undefined,
    forwardedFrom: fwd ?? undefined
  };
}

/**
 * V3 Telegram: the user's own account through GramJS (client API, not a bot). Signs in by QR code
 * or phone + code (+ cloud password), lists groups and channels, and on Fetch reads every message
 * in the drop group from the chosen range. The session string is encrypted with safeStorage and
 * never leaves the main process. Emits 'status' (TelegramStatus) and 'fetch' (TelegramFetchUpdate).
 */
export class TelegramService extends EventEmitter implements TelegramSource {
  private client?: TelegramClient;
  private connecting?: Promise<TelegramClient | undefined>;
  private loginGen = 0;
  private login: TelegramLogin = { phase: 'idle' };
  private phone?: { number: string; hash: string };
  /** QR sign-in waits here for the cloud password. */
  private passwordWaiter?: (pw: string) => void;
  private account?: TelegramAccount;
  private revoked = false;
  private groupGone = false;
  private chats = new Map<string, { peer: TelegramPeer; chat: TelegramChat; name: string; readSub: string }>();
  private fetchRun?: FetchRun;
  private fetchGen = 0;
  /** Message media by `${peerId}:${msgId}`, so a download doesn't re-read its message each time. */
  private media = new Map<string, Api.TypeMessageMedia>();

  constructor(
    private db: Db,
    private settings: SettingsStore,
    private jobs: TelegramJobs,
    private dataDir: string
  ) {
    super();
    this.account = db.getSetting<TelegramAccount>(ACCOUNT_KEY);
  }

  // ---------------------------------------------------------------- status

  status(): TelegramStatus {
    const s = this.settings.get();
    const signedIn = !!this.savedSession();
    return {
      configured: telegramConfigured(),
      signedIn,
      account: signedIn ? this.account : undefined,
      dropGroup: s.telegramDropGroup ?? undefined,
      groupGone: this.groupGone,
      revoked: this.revoked,
      login: this.login
    };
  }

  signedIn(): boolean {
    return !!this.savedSession();
  }

  private emitStatus(): void {
    this.emit('status', this.status());
  }

  private setLogin(l: TelegramLogin): void {
    this.login = l;
    this.emitStatus();
  }

  // ---------------------------------------------------------------- session

  private savedSession(): string | undefined {
    const b64 = this.db.getSetting<string>(SESSION_KEY);
    if (!b64 || !safeStorage.isEncryptionAvailable()) return undefined;
    try {
      return safeStorage.decryptString(Buffer.from(b64, 'base64'));
    } catch {
      return undefined;
    }
  }

  private saveSession(session: string): void {
    // Never stored in plain text: without OS encryption the user signs in again each launch.
    if (!safeStorage.isEncryptionAvailable()) return;
    this.db.setSetting(SESSION_KEY, safeStorage.encryptString(session).toString('base64'));
  }

  private clearSession(): void {
    this.db.setSetting(SESSION_KEY, '');
    this.db.setSetting(ACCOUNT_KEY, null);
    this.account = undefined;
    this.media.clear();
  }

  private newClient(session = ''): TelegramClient {
    if (!telegramConfigured()) throw new Error('This build has no Telegram API credentials.');
    return new TelegramClient(new StringSession(session), API_ID, API_HASH, {
      connectionRetries: 5,
      // FLOOD_WAIT is surfaced (the queue shows "Telegram asked us to wait N s"), not slept on silently.
      floodSleepThreshold: 0,
      baseLogger: new Logger(LogLevel.NONE),
      deviceModel: 'Desktop Downloader',
      appVersion: '0.3',
      useWSS: false
    });
  }

  /** The signed-in client, connected. undefined when signed out. */
  private async connected(): Promise<TelegramClient | undefined> {
    if (this.client?.connected) return this.client;
    if (this.connecting) return this.connecting;
    const session = this.savedSession();
    if (!session) return undefined;
    this.connecting = (async () => {
      try {
        const c = this.client ?? this.newClient(session);
        this.client = c;
        await c.connect();
        return c;
      } finally {
        this.connecting = undefined;
      }
    })();
    return this.connecting;
  }

  /** At launch: a saved session that was ended from another device shows "You were signed out". */
  async checkSession(): Promise<void> {
    if (!this.savedSession() || !telegramConfigured()) return;
    try {
      const c = await this.connected();
      if (c && !(await c.checkAuthorization())) this.sessionEnded();
      else this.jobs.telegramSignedIn();
    } catch (e) {
      if (AUTH_GONE.test(errMsg(e))) this.sessionEnded();
      else log.info(`telegram: session check failed: ${(e as Error).message}`);
    }
  }

  /** The session was revoked (or logged out elsewhere): back to Connect, Telegram jobs pause. */
  sessionEnded(): void {
    if (!this.savedSession()) return;
    log.info('telegram: session ended from another device');
    this.clearSession();
    this.revoked = true;
    void this.client?.destroy().catch(() => {});
    this.client = undefined;
    this.jobs.telegramSignedOut();
    this.setLogin({ phase: 'idle' });
  }

  // ---------------------------------------------------------------- sign-in

  private async freshClient(): Promise<{ c: TelegramClient; gen: number }> {
    const gen = ++this.loginGen;
    await this.client?.destroy().catch(() => {});
    const c = this.newClient();
    this.client = c;
    await c.connect();
    return { c, gen };
  }

  private async signedInAs(c: TelegramClient, user: Api.TypeUser | undefined): Promise<void> {
    const me = user instanceof Api.User ? user : await c.getMe();
    this.saveSession(String(c.session.save()));
    const name = [me.firstName, me.lastName].filter(Boolean).join(' ') || me.username || 'Telegram account';
    this.account = { name, username: me.username ?? undefined, phone: maskPhone(me.phone ?? undefined), since: Date.now() };
    this.db.setSetting(ACCOUNT_KEY, this.account);
    this.revoked = false;
    this.phone = undefined;
    this.passwordWaiter = undefined;
    log.info('telegram: signed in');
    this.setLogin({ phase: 'done' });
    this.jobs.telegramSignedIn();
  }

  private loginError(e: unknown, fallback: string): string {
    const m = errMsg(e);
    if (m === 'PHONE_NUMBER_INVALID') return 'That number doesn’t look right. Include the country code.';
    if (m === 'PHONE_NUMBER_BANNED') return 'Telegram has banned this number.';
    if (m === 'PHONE_CODE_INVALID' || m === 'PHONE_CODE_EMPTY') return 'That code didn’t work. Check the latest message from Telegram and try again.';
    if (m === 'PHONE_CODE_EXPIRED') return 'That code expired. Send a new one.';
    if (m === 'PASSWORD_HASH_INVALID') return 'Wrong password. Try again.';
    if (/^FLOOD_WAIT/.test(m) || (e as { seconds?: number })?.seconds) {
      const s = (e as { seconds?: number }).seconds ?? 60;
      return `Telegram asked us to wait ${s >= 120 ? `${Math.ceil(s / 60)} min` : `${s} s`} before trying again.`;
    }
    const text = (e as Error)?.message ?? '';
    if (/connect|timeout|network|socket/i.test(text)) return 'Couldn’t reach Telegram. Check your connection and try again.';
    return fallback;
  }

  /** QR sign-in: shows a code that refreshes every 30 s until scanned in Telegram on the phone. */
  async loginQr(): Promise<void> {
    this.revoked = false;
    this.setLogin({ phase: 'qr', busy: true });
    let gen = 0;
    try {
      const fresh = await this.freshClient();
      gen = fresh.gen;
      const c = fresh.c;
      const user = await c.signInUserWithQrCode(
        { apiId: API_ID, apiHash: API_HASH },
        {
          qrCode: async ({ token }) => {
            if (gen !== this.loginGen) return;
            const url = `tg://login?token=${Buffer.from(token).toString('base64url')}`;
            const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
            this.setLogin({ phase: 'qr', qr: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` });
          },
          password: async (hint) => {
            if (gen !== this.loginGen) throw new Error('AUTH_USER_CANCEL');
            this.setLogin({ phase: 'password', hint: hint || undefined, error: this.login.phase === 'password' ? this.login.error : undefined });
            return new Promise<string>((resolve) => (this.passwordWaiter = resolve));
          },
          onError: async (err) => {
            if (gen !== this.loginGen) return true;
            if (errMsg(err) === 'PASSWORD_HASH_INVALID') {
              this.setLogin({ ...this.login, phase: 'password', busy: false, error: 'Wrong password. Try again.' });
              return false; // asks for the password again
            }
            return true;
          }
        }
      );
      if (gen !== this.loginGen) return;
      await this.signedInAs(c, user);
    } catch (e) {
      if (gen && gen !== this.loginGen) return; // cancelled, or another sign-in started
      log.info(`telegram: QR sign-in failed: ${errMsg(e) || (e as Error).message}`);
      this.setLogin({ phase: 'qr', error: this.loginError(e, 'Couldn’t sign in with the QR code. Try again, or use your phone number.') });
    }
  }

  async loginPhone(phone: string): Promise<void> {
    const number = phone.replace(/[^\d+]/g, '');
    this.revoked = false;
    this.setLogin({ phase: 'phone', busy: true });
    let gen = 0;
    try {
      const fresh = await this.freshClient();
      gen = fresh.gen;
      const r = await fresh.c.sendCode({ apiId: API_ID, apiHash: API_HASH }, number);
      if (gen !== this.loginGen) return;
      this.phone = { number, hash: r.phoneCodeHash };
      this.setLogin({ phase: 'code', phoneMasked: maskPhone(number) ?? number, viaApp: r.isCodeViaApp });
    } catch (e) {
      if (gen && gen !== this.loginGen) return;
      this.setLogin({ phase: 'phone', error: this.loginError(e, 'Couldn’t send a code to that number.') });
    }
  }

  async resendCode(): Promise<void> {
    const c = this.client;
    if (!c || !this.phone) return;
    try {
      const r = await c.invoke(new Api.auth.ResendCode({ phoneNumber: this.phone.number, phoneCodeHash: this.phone.hash }));
      if (r instanceof Api.auth.SentCode) this.phone.hash = r.phoneCodeHash;
      this.setLogin({ ...this.login, error: undefined, viaApp: r instanceof Api.auth.SentCode ? r.type instanceof Api.auth.SentCodeTypeApp : this.login.viaApp });
    } catch (e) {
      this.setLogin({ ...this.login, error: this.loginError(e, 'Couldn’t send a new code.') });
    }
  }

  async submitCode(code: string): Promise<void> {
    const c = this.client;
    if (!c || !this.phone) return;
    const gen = this.loginGen;
    this.setLogin({ ...this.login, busy: true, error: undefined });
    try {
      const r = await c.invoke(new Api.auth.SignIn({ phoneNumber: this.phone.number, phoneCodeHash: this.phone.hash, phoneCode: code.replace(/\D/g, '') }));
      if (gen !== this.loginGen) return;
      if (r instanceof Api.auth.AuthorizationSignUpRequired) {
        this.setLogin({ ...this.login, busy: false, error: 'This number has no Telegram account yet. Sign up in the Telegram app first.' });
        return;
      }
      await this.signedInAs(c, r.user);
    } catch (e) {
      if (gen !== this.loginGen) return;
      if (errMsg(e) === 'SESSION_PASSWORD_NEEDED') {
        const pw = await c.invoke(new Api.account.GetPassword()).catch(() => undefined);
        this.setLogin({ phase: 'password', hint: pw?.hint ?? undefined });
        return;
      }
      this.setLogin({ ...this.login, busy: false, error: this.loginError(e, 'That code didn’t work. Check the latest message from Telegram and try again.') });
    }
  }

  /** The two-step verification password: used once, never stored or logged. */
  async submitPassword(password: string): Promise<void> {
    if (this.passwordWaiter) {
      const w = this.passwordWaiter;
      this.passwordWaiter = undefined;
      this.setLogin({ ...this.login, busy: true, error: undefined });
      w(password); // the QR flow carries on in loginQr()
      return;
    }
    const c = this.client;
    if (!c) return;
    const gen = this.loginGen;
    this.setLogin({ ...this.login, busy: true, error: undefined });
    try {
      const srp = await c.invoke(new Api.account.GetPassword());
      const check = await computeCheck(srp, password);
      const r = await c.invoke(new Api.auth.CheckPassword({ password: check }));
      if (gen !== this.loginGen) return;
      await this.signedInAs(c, r instanceof Api.auth.Authorization ? r.user : undefined);
    } catch (e) {
      if (gen !== this.loginGen) return;
      this.setLogin({ ...this.login, busy: false, error: this.loginError(e, 'Wrong password. Try again.') });
    }
  }

  /** Back to Connect from any sign-in step. */
  async cancelLogin(): Promise<void> {
    this.loginGen++;
    this.phone = undefined;
    this.passwordWaiter = undefined;
    if (!this.savedSession()) {
      await this.client?.destroy().catch(() => {});
      this.client = undefined;
    }
    this.setLogin({ phase: 'idle' });
  }

  /** Log out: ends the session on Telegram's side too (it leaves Settings › Devices), then forgets it. */
  async logout(): Promise<void> {
    this.loginGen++;
    try {
      const c = await this.connected();
      if (c) await c.invoke(new Api.auth.LogOut());
    } catch (e) {
      log.info(`telegram: log out on Telegram's side failed: ${errMsg(e) || (e as Error).message}`);
    }
    await this.client?.destroy().catch(() => {});
    this.client = undefined;
    this.clearSession();
    this.revoked = false;
    this.groupGone = false;
    this.jobs.telegramSignedOut();
    log.info('telegram: logged out');
    this.setLogin({ phase: 'idle' });
  }

  // ---------------------------------------------------------------- drop group

  /** The user's groups and channels (Saved Messages and one-to-one chats are never offered). */
  async listChats(): Promise<TelegramChat[]> {
    const c = await this.connected();
    if (!c) return [];
    try {
      const dialogs = await c.getDialogs({ limit: 500 });
      this.chats.clear();
      const out: TelegramChat[] = [];
      for (const d of dialogs) {
        const e = d.entity;
        let peer: TelegramPeer;
        let sub: string;
        let readSub: string;
        let warn: string | undefined;
        if (e instanceof Api.Channel) {
          if (e.left) continue;
          peer = { kind: 'channel', id: e.id.toString(), accessHash: e.accessHash?.toString() };
          const n = e.participantsCount ?? undefined;
          const priv = !e.username;
          const topics = e.forum ? ' · topics on' : '';
          if (e.megagroup) {
            const who = n === 1 ? ' · only you' : n ? ` · ${n.toLocaleString('en')} members` : '';
            sub = `${priv ? 'Private group' : 'Public group'}${who}${topics}`;
            readSub = `${priv ? 'Private group' : 'Public group'}${e.forum ? ' · all topics read on Fetch' : ''}`;
            if (n !== 1) warn = 'Others post here too, so their files will show up in Fetch';
          } else {
            const who = e.creator ? ' · only you post' : n ? ` · ${n.toLocaleString('en')} subscribers` : '';
            sub = `${priv ? 'Private channel' : 'Channel'}${who}`;
            readSub = priv ? 'Private channel' : 'Channel';
            if (!e.creator) warn = 'Others post here too, so their files will show up in Fetch';
          }
        } else if (e instanceof Api.Chat) {
          if (e.left || e.deactivated) continue;
          peer = { kind: 'chat', id: e.id.toString() };
          const n = e.participantsCount;
          sub = `Group${n === 1 ? ' · only you' : n ? ` · ${n} members` : ''}`;
          readSub = 'Group';
          if (n !== 1) warn = 'Others post here too, so their files will show up in Fetch';
        } else continue;
        const key = `${peer.kind}:${peer.id}`;
        const name = d.title || (e as { title?: string }).title || 'Untitled';
        const chat: TelegramChat = { key, name, sub, warn };
        this.chats.set(key, { peer, chat, name, readSub });
        out.push(chat);
      }
      // Groups where you're the only member first: the ones meant as drop boxes.
      return out.sort((a, b) => Number(!!a.warn) - Number(!!b.warn));
    } catch (e) {
      if (AUTH_GONE.test(errMsg(e))) this.sessionEnded();
      throw new Error(this.loginError(e, 'Couldn’t load your groups and channels.'));
    }
  }

  setDropGroup(key: string): TelegramStatus {
    const c = this.chats.get(key);
    if (!c) throw new Error('That group is no longer in the list. Open the list again.');
    this.settings.update({ telegramDropGroup: { peer: c.peer, name: c.name, sub: c.readSub } });
    this.groupGone = false;
    this.emitStatus();
    return this.status();
  }

  // ---------------------------------------------------------------- fetch

  /** Reads the drop group from now back `hours`. Items stream on 'fetch' as they are found and checked. */
  async fetch(hours: number): Promise<string> {
    const group = this.settings.get().telegramDropGroup;
    if (!group) throw new Error('Pick a drop group first.');
    const c = await this.connected();
    if (!c) throw new Error('Sign in to Telegram first.');
    const gen = ++this.fetchGen;
    const run: FetchRun = {
      id: crypto.randomUUID(),
      gen,
      resolved: new Map(),
      update: { fetchId: '', phase: 'reading', hours, read: 0, checking: 0, capped: false, items: [] }
    };
    run.update.fetchId = run.id;
    this.fetchRun = run;
    this.emitFetch(run);
    void this.readGroup(c, group.peer, hours, run).catch((e) => {
      if (this.fetchRun !== run) return;
      const m = errMsg(e);
      if (AUTH_GONE.test(m)) this.sessionEnded();
      if (PEER_GONE.test(m)) {
        this.groupGone = true;
        this.emitStatus();
      }
      log.info(`telegram: fetch failed: ${m || (e as Error).message}`);
      run.update = { ...run.update, phase: 'done', checking: 0, error: PEER_GONE.test(m) ? 'Can’t open the drop group. Pick it again.' : this.loginError(e, 'Couldn’t read the drop group. Try again.') };
      this.emitFetch(run);
    });
    return run.id;
  }

  closeFetch(fetchId: string): void {
    if (this.fetchRun?.id === fetchId) this.fetchRun = undefined;
  }

  private emitFetch(run: FetchRun): void {
    if (this.fetchRun === run) this.emit('fetch', { ...run.update, items: [...run.update.items] });
  }

  private async readGroup(c: TelegramClient, peer: TelegramPeer, hours: number, run: FetchRun): Promise<void> {
    const cutoff = cutoffSeconds(hours);
    const input = inputPeer(peer);
    const found: Found[] = [];
    let read = 0;
    let lastEmit = Date.now();
    // Newest first; stop at the first message older than the cutoff. Topics are part of the same history.
    for await (const m of c.iterMessages(input, { limit: FETCH_CAP + 1 })) {
      if (this.fetchRun !== run) return;
      if (!(m instanceof Api.Message)) continue; // service messages
      if (m.date < cutoff) break;
      if (read >= FETCH_CAP) {
        run.update.capped = true;
        break;
      }
      read++;
      const f = extract(toRaw(m));
      if (f.length && m.media) this.media.set(`${peer.id}:${m.id}`, m.media);
      found.push(...f);
      if (Date.now() - lastEmit > 300) {
        lastEmit = Date.now();
        run.update = { ...run.update, read, items: this.itemsFor(found, peer, run) };
        this.emitFetch(run);
      }
    }
    this.groupGone = false;
    const items = this.itemsFor(found, peer, run);
    const links = found.filter((f): f is Extract<Found, { kind: 'link' }> => f.kind === 'link' && routeLink(f.url) !== 'torrent');
    run.update = { ...run.update, read, items, phase: links.length ? 'checking' : 'done', checking: links.length };
    this.emitFetch(run);
    if (links.length) await this.checkLinks(links, run);
  }

  /** Telegram files and magnets are listed at once; links get a "Checking link…" row until checked. */
  private itemsFor(found: Found[], peer: TelegramPeer, run: FetchRun): TelegramItem[] {
    const albums = albumLabels(found);
    const out: TelegramItem[] = [];
    const prev = new Map(run.update.items.map((i) => [i.id, i]));
    for (const f of found) {
      const when = f.date * 1000;
      if (f.kind === 'file') {
        const id = `f${f.msgId}`;
        run.resolved.set(id, { src: f.src, ref: { peer, msgId: f.msgId, mime: f.mime }, name: f.name, size: f.size, mime: f.mime });
        const meta = [f.src === 'tgtorrent' ? '.torrent file sent to the group' : `Telegram file${f.mime ? ` · ${f.mime}` : ''}`, f.forwardedFrom ? `forwarded from ${f.forwardedFrom}` : '', albums.get(f.msgId) ?? '']
          .filter(Boolean)
          .join(' · ');
        out.push({ id, type: f.type, src: f.src, name: f.name, size: f.size, meta, when });
      } else if (f.kind === 'magnet') {
        const id = `m${f.msgId}:${f.url.length}:${hash(f.url)}`;
        run.resolved.set(id, { src: 'magnet', url: f.url });
        out.push({ id, type: 'torrent', src: 'magnet', name: f.name, meta: 'Magnet link', when });
      } else {
        const id = `l${f.msgId}:${hash(f.url)}`;
        if (routeLink(f.url) === 'torrent') {
          run.resolved.set(id, { src: 'magnet', url: f.url });
          out.push({ id, type: 'torrent', src: 'magnet', name: decodeURIComponent(f.url.split(/[?#]/)[0].split('/').pop() || 'Torrent'), meta: `Torrent link · ${hostOf(f.url)}`, when });
          continue;
        }
        const was = prev.get(id);
        out.push(was ?? { id, type: 'link', src: 'aria2', name: f.url, meta: `Link · ${hostOf(f.url)}`, when, checking: true });
      }
    }
    return out;
  }

  /**
   * Each link: the v1 link check (a file → aria2, Normal tab), else a yt-dlp scan (videos → Videos tab).
   * Neither: the row goes (not downloadable means not shown).
   */
  private async checkLinks(links: Extract<Found, { kind: 'link' }>[], run: FetchRun): Promise<void> {
    let next = 0;
    const worker = async () => {
      while (next < links.length && this.fetchRun === run) {
        const f = links[next++];
        const id = `l${f.msgId}:${hash(f.url)}`;
        const replace = await this.checkLink(f, id, run).catch(() => [] as TelegramItem[]);
        if (this.fetchRun !== run) return;
        const items = run.update.items.flatMap((i) => (i.id === id ? replace : [i]));
        run.update = { ...run.update, items, checking: Math.max(0, run.update.checking - 1) };
        if (!run.update.checking) run.update.phase = 'done';
        this.emitFetch(run);
      }
    };
    await Promise.all(Array.from({ length: LINK_CONCURRENCY }, worker));
  }

  private async checkLink(f: Extract<Found, { kind: 'link' }>, id: string, run: FetchRun): Promise<TelegramItem[]> {
    const when = f.date * 1000;
    const p = await probeHttp(f.url);
    if (!p.error && (p.kind === 'file' || p.kind === 'metalink')) {
      run.resolved.set(id, { src: 'aria2', url: f.url, name: p.filename, size: p.size ?? null, resumable: p.resumable });
      return [{ id, type: 'link', src: 'aria2', name: p.filename, size: p.size ?? undefined, meta: `Link · ${p.host ?? hostOf(f.url)}${p.resumable ? ' · resumable' : ''}`, when }];
    }
    if (p.error?.code !== 'NOT_A_FILE') return [];
    const infos = await scanPage(f.url);
    const out: TelegramItem[] = [];
    infos.forEach((info, i) => {
      const qualities = ytdlpQualities(info);
      const link = info.webpage_url || info.original_url || info.url;
      if (!qualities.length || !link) return;
      const vid = infos.length > 1 ? `${id}:${i}` : id;
      const host = hostOf(link);
      const item: ResolvedItem = { id: vid, type: 'ytdlp', title: info.title || host, url: link, pageUrl: f.url, qualities, headers: [] };
      run.resolved.set(vid, { src: 'ytdlp', item });
      const dur = info.duration ? ` · ${duration(info.duration)}` : '';
      out.push({ id: vid, type: 'video', src: 'ytdlp', name: info.title || host, meta: `Video page · ${host}${dur}`, when, qualities, defaultQuality: defaultQuality(qualities) });
    });
    return out;
  }

  // ---------------------------------------------------------------- add to queue

  async add(req: TelegramAddRequest): Promise<{ added: Partial<Record<Tab, number>>; failures: string[] }> {
    const run = this.fetchRun;
    if (!run || run.id !== req.fetchId) throw new Error('This list has closed. Fetch again.');
    const added: Partial<Record<Tab, number>> = {};
    const failures: string[] = [];
    for (const pick of req.picks) {
      const r = run.resolved.get(pick.itemId);
      if (!r) continue;
      try {
        if (r.src === 'tg') await this.jobs.addTelegram({ ref: r.ref, name: r.name, size: r.size, mime: r.mime }, req.dir);
        else if (r.src === 'tgtorrent') await this.jobs.add({ kind: 'torrent', url: await this.torrentFile(r.ref, r.name), dir: req.dir });
        else if (r.src === 'magnet') await this.jobs.add({ kind: 'torrent', url: r.url, dir: req.dir });
        else if (r.src === 'aria2') await this.jobs.add({ kind: 'file', url: r.url, dir: req.dir, filename: r.name, size: r.size, resumable: r.resumable });
        else if (r.src === 'ytdlp') await this.jobs.addMedia(r.item, pick.quality || defaultQuality(r.item.qualities), req.dir);
        const tab = ROUTES[r.src].tab;
        added[tab] = (added[tab] ?? 0) + 1;
      } catch (e) {
        failures.push((e as Error).message);
      }
    }
    return { added, failures };
  }

  /** A .torrent sent to the group: fetched from Telegram into the app's data folder, then handed to aria2. */
  private async torrentFile(ref: TelegramRef, name: string): Promise<string> {
    const c = await this.connected();
    if (!c) throw new Error('Sign in to Telegram first.');
    const media = await this.mediaFor(ref);
    const buf = (await c.downloadMedia(media, {})) as Buffer | undefined;
    if (!buf?.length) throw new Error(`Couldn’t fetch ${name} from Telegram.`);
    const dir = path.join(this.dataDir, 'telegram-torrents');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${ref.peer.id}-${ref.msgId}.torrent`);
    fs.writeFileSync(file, buf);
    this.jobs.allowLocal(file);
    return file;
  }

  // ---------------------------------------------------------------- engine source

  private async mediaFor(ref: TelegramRef): Promise<Api.TypeMessageMedia> {
    const key = `${ref.peer.id}:${ref.msgId}`;
    const hit = this.media.get(key);
    if (hit) return hit;
    const c = await this.connected();
    if (!c) throw Object.assign(new Error('Signed out'), { errorMessage: 'AUTH_KEY_UNREGISTERED' });
    const [m] = await c.getMessages(inputPeer(ref.peer), { ids: [ref.msgId] });
    if (!(m instanceof Api.Message) || !(m.media instanceof Api.MessageMediaDocument)) throw new Error('MESSAGE_GONE');
    this.media.set(key, m.media);
    return m.media;
  }

  async *chunks(ref: TelegramRef, offset: number, total: number): AsyncIterable<Buffer> {
    const c = await this.connected();
    if (!c) throw Object.assign(new Error('Signed out'), { errorMessage: 'AUTH_KEY_UNREGISTERED' });
    const media = await this.mediaFor(ref);
    const read: ReadParts = (from, requestSize, limit) =>
      c.iterDownload({ file: media, offset: bigInt(from), requestSize, limit, fileSize: bigInt(total) }) as AsyncIterable<Buffer>;
    const other: ReadParts = (from, size, count) => readByMediaRoute(c, media, from, size, count);
    yield* readChunks(read, other, offset, total);
  }

  async refresh(ref: TelegramRef): Promise<void> {
    this.media.delete(`${ref.peer.id}:${ref.msgId}`);
    await this.mediaFor(ref);
  }

  /** Engine errors that mean the session is gone end it here too. */
  noteEngineError(e: unknown): void {
    if (classifyTgError(e).kind === 'auth') this.sessionEnded();
  }

  async shutdown(): Promise<void> {
    this.fetchRun = undefined;
    await this.client?.destroy().catch(() => {});
    this.client = undefined;
  }
}

function hash(s: string): string {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 10);
}

function duration(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

