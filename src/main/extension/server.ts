import crypto from 'node:crypto';
import net from 'node:net';
import { z } from 'zod';
import { log } from '../log';

const str = (max: number) => z.string().max(max);
const httpUrl = z
  .string()
  .max(16_384)
  .refine((u) => /^https?:\/\//i.test(u), 'not an http(s) URL');

export const browserId = z.enum(['chrome', 'edge', 'brave', 'vivaldi', 'chromium']).optional();

const cookie = z
  .object({
    name: str(4096),
    value: str(16_384),
    domain: str(255),
    path: str(1024),
    expires: z.number(),
    secure: z.boolean(),
    httpOnly: z.boolean().optional(),
    session: z.boolean().optional()
  })
  .strip();

/** The capture message (tech doc: Message protocol › capture). */
export const captureSchema = z
  .object({
    v: z.literal(1),
    id: str(100),
    type: z.literal('capture'),
    browser: browserId,
    page: z.object({ url: httpUrl, title: str(1000).default('') }).strip(),
    frameUrl: httpUrl.optional(),
    video: z
      .object({
        src: str(16_384).nullable().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
        duration: z.number().nullable().optional(),
        key: str(17_000).optional()
      })
      .strip()
      .default({}),
    streams: z
      .array(
        z
          .object({
            url: httpUrl,
            kind: z.enum(['hls', 'dash', 'file']),
            mime: str(200).optional(),
            size: z.number().nullable().optional(),
            headers: z.record(z.string().max(40), str(16_384)).default({}),
            frameUrl: str(16_384).optional()
          })
          .strip()
      )
      .max(50)
      .default([]),
    cookies: z.array(cookie).max(2000).default([])
  })
  .strip();
export type CaptureMessage = z.infer<typeof captureSchema>;

/** V5.1: a browser download taken over (tech doc: Capturing browser downloads). */
export const browserDownloadSchema = z
  .object({
    v: z.literal(1),
    id: str(100),
    type: z.literal('browserDownload'),
    browser: browserId,
    download: z
      .object({
        url: httpUrl,
        finalUrl: httpUrl,
        filename: str(1024).default(''),
        mime: str(200).optional(),
        size: z.number().nonnegative().optional(),
        tabUrl: httpUrl.optional(),
        tabTitle: str(1000).optional()
      })
      .strip(),
    headers: z.object({ referer: str(16_384).optional(), 'user-agent': str(1000).optional() }).strip().default({}),
    cookies: z.array(cookie).max(2000).default([])
  })
  .strip();
export type BrowserDownloadMessage = z.infer<typeof browserDownloadSchema>;

const helloSchema = z.object({ v: z.literal(1), id: str(100), type: z.literal('hello'), browser: browserId, extVersion: str(40).optional() }).strip();
const updatesSchema = z
  .object({ v: z.literal(1), id: str(100), type: z.literal('updates'), browser: browserId, action: z.enum(['check', 'status', 'download', 'restart']) })
  .strip();

export interface BridgeHandlers {
  hello(browser: string | undefined, extVersion: string | undefined): void;
  settingsChanged(): void;
  capture(msg: CaptureMessage): void;
  browserDownload(msg: BrowserDownloadMessage): void;
  updates(action: 'check' | 'status' | 'download' | 'restart'): Promise<unknown>;
}

const MAX_LINE = 16 << 20;

/** Handles one request line from the helper and returns the reply. Exported for tests. */
export async function handleLine(line: string, secret: string, h: BridgeHandlers): Promise<Record<string, unknown>> {
  let req: { secret?: unknown; msg?: Record<string, unknown> };
  try {
    req = JSON.parse(line);
  } catch {
    return { v: 1, ok: false, error: { code: 'BAD_MESSAGE', message: 'Not JSON' } };
  }
  const given = Buffer.from(typeof req.secret === 'string' ? req.secret : '');
  const want = Buffer.from(secret);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return { v: 1, ok: false, error: { code: 'FORBIDDEN', message: 'Wrong secret' } };
  }
  const msg = req.msg ?? {};
  const id = typeof msg.id === 'string' ? msg.id : undefined;
  const bad = (message: string) => ({ v: 1, id, ok: false, error: { code: 'BAD_MESSAGE', message } });
  switch (msg.type) {
    case 'hello': {
      const m = helloSchema.safeParse(msg);
      if (!m.success) return bad('Bad hello');
      h.hello(m.data.browser, m.data.extVersion);
      return { v: 1, id, ok: true };
    }
    case 'settingsChanged':
      h.settingsChanged();
      return { v: 1, id, ok: true };
    case 'capture': {
      const m = captureSchema.safeParse(msg);
      if (!m.success) return bad(m.error.issues[0]?.message ?? 'Bad capture');
      // Answered at once; the popup fills in as the scans finish.
      setImmediate(() => h.capture(m.data));
      return { v: 1, id, ok: true, status: 'accepted' };
    }
    case 'browserDownload': {
      const m = browserDownloadSchema.safeParse(msg);
      if (!m.success) return bad(m.error.issues[0]?.message ?? 'Bad download');
      setImmediate(() => h.browserDownload(m.data));
      return { v: 1, id, ok: true, status: 'accepted' };
    }
    case 'updates': {
      const m = updatesSchema.safeParse(msg);
      if (!m.success) return bad('Bad updates request');
      return { v: 1, id, ok: true, update: await h.updates(m.data.action) };
    }
    default:
      return bad('Unknown message');
  }
}

/**
 * The app's end of the extension link: a named pipe only the helper (which can read the secret
 * in the app's data folder) can talk to. One JSON line in, one JSON line out, per connection.
 */
export function startBridgeServer(pipe: string, secret: string, h: BridgeHandlers): net.Server {
  const server = net.createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    const timer = setTimeout(() => sock.destroy(), 30_000);
    sock.on('data', (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_LINE) return sock.destroy();
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      buf = '';
      void handleLine(line, secret, h)
        .catch((e) => {
          log.warn('extension: request failed', e);
          return { v: 1, ok: false, error: { code: 'FAILED', message: 'Downloader couldn’t handle that.' } };
        })
        .then((reply) => {
          clearTimeout(timer);
          sock.end(JSON.stringify(reply) + '\n');
        });
    });
    sock.on('error', () => clearTimeout(timer));
  });
  server.on('error', (e) => log.warn('extension: pipe server error', e));
  server.listen(pipe, () => log.info('extension: listening for the helper'));
  return server;
}
