import { describe, expect, it, vi } from 'vitest';

// The service imports Electron (safeStorage, app); none of it runs in add().
vi.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: () => false }, app: { getPath: () => '' } }));

const { TelegramService } = await import('../src/main/telegram/service');

/** V4.1 Part 2: everything added from the Telegram popup saves to the popup's folder, in its own tab's queue. */
describe('TelegramService.add', () => {
  it('passes the Telegram folder to every kind of item', async () => {
    const calls: { fn: string; dir?: string; kind?: string }[] = [];
    const jobs = {
      add: async (req: { kind: string; dir: string }) => (calls.push({ fn: 'add', kind: req.kind, dir: req.dir }), {}),
      addMedia: async (_i: unknown, _q: string, dir: string) => (calls.push({ fn: 'addMedia', dir }), {}),
      addTelegram: async (_f: unknown, dir: string) => (calls.push({ fn: 'addTelegram', dir }), {}),
      allowLocal: () => {},
      telegramSignedOut: () => {},
      telegramSignedIn: () => {}
    };
    const db = { getSetting: () => undefined, setSetting: () => {} };
    const svc = new TelegramService(db as never, {} as never, jobs as never, '');
    const fetchId = crypto.randomUUID();
    const ref = { peer: { id: '1', type: 'chat' }, msgId: 5 };
    const item = { id: 'v', type: 'ytdlp', title: 'Clip', url: 'https://example.com/v', qualities: [{ key: 'best', label: 'Best', size: '' }], headers: [] };
    (svc as unknown as { fetchRun: unknown }).fetchRun = {
      id: fetchId,
      gen: 1,
      update: {},
      resolved: new Map<string, unknown>([
        ['f', { src: 'tg', ref, name: 'doc.pdf', size: 10 }],
        ['m', { src: 'magnet', url: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567' }],
        ['l', { src: 'aria2', url: 'https://example.com/a.zip', name: 'a.zip', size: 5, resumable: true }],
        ['v', { src: 'ytdlp', item }]
      ])
    };
    const dir = 'D:\\Downloads\\Telegram';
    const r = await svc.add({ fetchId, dir, picks: ['f', 'm', 'l', 'v'].map((itemId) => ({ itemId })) });
    expect(r.failures).toEqual([]);
    expect(r.added).toEqual({ telegram: 1, torrent: 1, normal: 1, videos: 1 });
    expect(calls).toEqual([
      { fn: 'addTelegram', dir },
      { fn: 'add', kind: 'torrent', dir },
      { fn: 'add', kind: 'file', dir },
      { fn: 'addMedia', dir }
    ]);
  });
});
