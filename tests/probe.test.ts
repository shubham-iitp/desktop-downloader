import { describe, expect, it } from 'vitest';
import { filenameFromDisposition, fitFilename, freeName, interpretResponse, nameStem, routeLink, sanitizeFilename, videoOnDisk } from '../src/main/probeParse';

const res = (status: number, headers: Record<string, string>, finalUrl = '') => ({
  status,
  finalUrl,
  headers: { get: (k: string) => headers[k.toLowerCase()] ?? null }
});

describe('routeLink', () => {
  it('routes by scheme and extension', () => {
    expect(routeLink('magnet:?xt=urn:btih:abc')).toBe('torrent');
    expect(routeLink('https://x.org/a.torrent')).toBe('torrent');
    expect(routeLink('C:\\Users\\me\\a.torrent')).toBe('torrent');
    expect(routeLink('https://x.org/a.iso.meta4')).toBe('metalink');
    expect(routeLink('ftp://x.org/a.iso')).toBe('ftp');
    expect(routeLink('sftp://x.org/a.iso')).toBe('ftp');
    expect(routeLink('https://x.org/a.iso?x=1')).toBe('http');
    expect(routeLink('file:///etc/passwd')).toBe('invalid');
    expect(routeLink('javascript:alert(1)')).toBe('invalid');
  });
});

describe('filenames', () => {
  it('reads Content-Disposition, including RFC 5987 names', () => {
    expect(filenameFromDisposition('attachment; filename="report.pdf"')).toBe('report.pdf');
    expect(filenameFromDisposition("attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf")).toBe('résumé.pdf');
    expect(filenameFromDisposition('inline')).toBeUndefined();
  });
  it('strips path separators and reserved names', () => {
    expect(sanitizeFilename('../../evil.exe')).toBe('.._.._evil.exe');
    expect(sanitizeFilename('a/b\\c.txt')).toBe('a_b_c.txt');
    expect(sanitizeFilename('CON.txt')).toBe('_CON.txt');
    expect(sanitizeFilename('name. ')).toBe('name');
    expect(sanitizeFilename('a<b>:c?.txt')).toBe('a_b__c_.txt');
  });
  it('shortens names so the path (with .aria2) stays under 260 characters', () => {
    const dir = 'C:\Users\SHUBH\Downloads';
    expect(fitFilename(dir, 'movie.mp4')).toBe('movie.mp4');
    const token = 'ADGPM2nAowc22Ao0gvIvpOV'.repeat(10); // a Google download URL's last segment
    const fitted = fitFilename(dir, token);
    expect(`${dir}\${fitted}.aria2`.length).toBeLessThanOrEqual(250);
    const withExt = fitFilename(dir, `${'x'.repeat(300)}.mkv`);
    expect(withExt.endsWith('.mkv')).toBe(true);
    expect(`${dir}\${withExt}.aria2`.length).toBeLessThanOrEqual(250);
  });

  it('leaves room for yt-dlp temporary files when asked', () => {
    const dir = 'C:\\Users\\SHUBH\\Downloads\\Videos';
    const name = fitFilename(dir, `${'x'.repeat(207)} [1080p].mp4`, 250, 40);
    expect(name.endsWith('.mp4')).toBe(true);
    const stem = name.slice(0, -'.mp4'.length);
    expect(`${dir}\\${stem}.f303.webm.part-Frag123.part`.length).toBeLessThan(260);
  });
});

describe('interpretResponse', () => {
  const url = 'https://dl.example.com/files/app.zip';

  it('reads size and resume support', () => {
    const r = interpretResponse(url, res(200, { 'content-length': '1048576', 'accept-ranges': 'bytes', 'content-type': 'application/zip' }, url));
    expect(r).toMatchObject({ kind: 'file', filename: 'app.zip', size: 1048576, resumable: true, host: 'dl.example.com', protocol: 'HTTPS' });
    expect(r.error).toBeUndefined();
  });

  it('uses the Content-Range total on a 206', () => {
    const r = interpretResponse(url, res(206, { 'content-range': 'bytes 0-0/5000' }, url));
    expect(r.size).toBe(5000);
    expect(r.resumable).toBe(true);
  });

  it('marks no Accept-Ranges as not resumable and unknown size', () => {
    const r = interpretResponse(url, res(200, { 'content-type': 'application/octet-stream' }, url));
    expect(r.resumable).toBe(false);
    expect(r.size).toBeNull();
  });

  it('rejects web pages unless served as an attachment', () => {
    expect(interpretResponse(url, res(200, { 'content-type': 'text/html; charset=utf-8' }, url)).error?.code).toBe('NOT_A_FILE');
    const att = interpretResponse(url, res(200, { 'content-type': 'text/html', 'content-disposition': 'attachment; filename="page.html"' }, url));
    expect(att.error).toBeUndefined();
    expect(att.filename).toBe('page.html');
  });

  it('maps auth and HTTP errors', () => {
    expect(interpretResponse(url, res(401, {}, url)).error).toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
    expect(interpretResponse(url, res(403, {}, url)).error?.code).toBe('AUTH_REQUIRED');
    expect(interpretResponse(url, res(404, {}, url)).error).toMatchObject({ code: 'HTTP_ERROR', status: 404 });
  });

  it('takes the name from the final URL after redirects', () => {
    const r = interpretResponse('https://short.link/x', res(200, { 'content-length': '10' }, 'https://cdn.example.com/real-name.iso'));
    expect(r.filename).toBe('real-name.iso');
  });

  it('detects metalink by name', () => {
    expect(interpretResponse(url, res(200, {}, 'https://m.example.org/ubuntu.iso.meta4')).kind).toBe('metalink');
  });
});

describe('freeName', () => {
  const dir = 'C:\\Users\\SHUBH\\Downloads\\Videos';

  it('numbers a name another download is using, like aria2 does', () => {
    const busy = new Set(['cinezo player [1080p]', 'cinezo player [1080p].1']);
    const taken = (n: string) => busy.has(nameStem(n));
    expect(freeName(dir, 'Cinezo Player [1080p].mp4', taken, 40)).toBe('Cinezo Player [1080p].2.mp4');
    expect(freeName(dir, 'Other [720p].mp4', taken, 40)).toBe('Other [720p].mp4');
  });

  it('keeps the number when the name had to be shortened', () => {
    const long = `${'x'.repeat(240)}.mp4`;
    const fitted = fitFilename(dir, long, 250, 40);
    const name = freeName(dir, fitted, (n) => n === fitted, 40);
    expect(name).toMatch(/\.1\.mp4$/);
    // The runner shortens again with the same limit: the number must survive it.
    expect(fitFilename(dir, name, 250, 40)).toBe(name);
  });

  it('sees finished videos on disk, not the leftovers yt-dlp resumes', () => {
    const files = ['Clip [720p].mp4.part', 'Clip [720p].mp4.ytdl', 'Clip [720p].f303.webm', 'Clip [720p].mp4.part-Frag12', 'Movie [1080p].mkv'];
    expect(videoOnDisk(files, 'clip [720p]')).toBe(false);
    expect(videoOnDisk(files, 'movie [1080p]')).toBe(true);
    expect(videoOnDisk(files, 'movie')).toBe(false);
  });
});
