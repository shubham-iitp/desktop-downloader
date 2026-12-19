import bigInt from 'big-integer';
import { Api, utils, type TelegramClient } from 'telegram';
import { ConnectionTCPFull, MTProtoSender } from 'telegram/network';

/** Longest wait for the connection, and for each answer on it. */
const ANSWER_MS = 20_000;

/** Reported like Telegram's own -503, so the caller moves on to its next attempt. */
const timeout = (why: string) => Object.assign(new Error(why), { errorMessage: 'Timeout' });

async function within<T>(p: Promise<T>, why: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(timeout(why)), ANSWER_MS)))]);
  } finally {
    clearTimeout(t);
  }
}

/**
 * Reads part of a file over a new connection to the data centre's media-only server (its normal one
 * when it has none), instead of the connection GramJS shares between downloads. It signs in with the
 * shared connection's key, so nothing is exported or saved.
 */
export async function* readByMediaRoute(client: TelegramClient, media: Api.TypeMessageMedia, offset: number, size: number, count: number): AsyncGenerator<Buffer> {
  const { dcId, location } = utils.getFileInfo(media as Api.MessageMediaDocument);
  const dc = dcId ?? client.session.dcId;
  const shared = await client.getSender(dc);
  const config = await client.invoke(new Api.help.GetConfig());
  const servers = config.dcOptions.filter((d) => d.id === dc && !d.ipv6 && !d.cdn && !d.tcpoOnly);
  const server = servers.find((d) => d.mediaOnly) ?? servers[0];
  if (!server) throw timeout(`no server for DC ${dc}`);

  const sender = new MTProtoSender(shared.authKey, {
    logger: client.logger,
    dcId: dc,
    retries: 1,
    reconnectRetries: 0,
    delay: 500,
    autoReconnect: false,
    connectTimeout: 10,
    authKeyCallback: undefined,
    isMainSender: false,
    client,
    securityChecks: true,
    _exportedSenderPromises: new Map()
  });
  try {
    const connection = new ConnectionTCPFull({ ip: server.ipAddress, port: server.port, dcId: dc, loggers: client.logger, testServers: false, socket: client.networkSocket });
    if (!(await within(sender.connect(connection, false), 'media server: no connection'))) throw timeout('media server: no connection');
    for (let i = 0; i < count; i++) {
      const request = new Api.upload.GetFile({ location, offset: bigInt(offset + i * size), limit: size });
      const r = (await within(sender.send(request) as Promise<Api.upload.TypeFile>, 'media server: no answer')) as Api.upload.TypeFile;
      if (!(r instanceof Api.upload.File)) throw timeout('media server: redirected to a CDN');
      if (r.bytes.length) yield r.bytes;
      if (r.bytes.length < size) return;
    }
  } finally {
    void sender.disconnect().catch(() => {});
  }
}
