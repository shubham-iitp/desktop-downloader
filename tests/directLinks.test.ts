import { describe, expect, it } from 'vitest';
import { closestQuality, isDirectLink, isVideoInPlaylist, qualityUnion, topQuality } from '../src/shared/directLinks';
import type { QualityOption } from '../src/shared/types';

const q = (...keys: string[]): QualityOption[] => keys.map((key) => ({ key, label: /^\d+$/.test(key) ? `${key}p` : key, size: '' }));

describe('isDirectLink', () => {
  it('takes every YouTube address', () => {
    for (const url of [
      'https://www.youtube.com/watch?v=abc',
      'https://youtube.com/playlist?list=PL1',
      'https://m.youtube.com/watch?v=abc',
      'https://music.youtube.com/watch?v=abc',
      'https://youtu.be/abc',
      'https://www.youtube.com/shorts/abc',
      'https://www.youtube-nocookie.com/embed/abc',
      'http://YOUTUBE.COM/watch?v=abc'
    ])
      expect(isDirectLink(url), url).toBe(true);
  });

  it('leaves other sites to the browser', () => {
    for (const url of ['https://vimeo.com/1', 'https://notyoutube.com/watch?v=abc', 'https://youtube.com.evil.example/x', 'ftp://youtube.com/x', 'youtube.com/watch?v=abc', ''])
      expect(isDirectLink(url), url).toBe(false);
  });
});

describe('isVideoInPlaylist', () => {
  it('asks for a video opened inside a playlist', () => {
    expect(isVideoInPlaylist('https://www.youtube.com/watch?v=abc&list=PL1&index=3')).toBe(true);
    expect(isVideoInPlaylist('https://youtu.be/abc?list=PL1')).toBe(true);
    expect(isVideoInPlaylist('https://music.youtube.com/watch?v=abc&list=RDabc')).toBe(true);
  });

  it("doesn't ask for a plain video or a playlist page", () => {
    expect(isVideoInPlaylist('https://www.youtube.com/watch?v=abc')).toBe(false);
    expect(isVideoInPlaylist('https://www.youtube.com/playlist?list=PL1')).toBe(false);
    expect(isVideoInPlaylist('https://youtu.be/abc')).toBe(false);
    expect(isVideoInPlaylist('https://vimeo.com/1?list=x&v=y')).toBe(false);
  });
});

describe('qualities', () => {
  it('starts each video at its highest resolution', () => {
    expect(topQuality(q('best', '2160', '1080', '720', 'm4a', 'mp3'))).toBe('2160');
    expect(topQuality(q('best', 'm4a'))).toBe('best');
    expect(topQuality([])).toBe('best');
  });

  it('falls back to the closest lower resolution', () => {
    const v = q('best', '720', '480', '360', 'm4a', 'mp3');
    expect(closestQuality('720', v)).toBe('720');
    expect(closestQuality('1080', v)).toBe('720');
    expect(closestQuality('2160', v)).toBe('720');
    expect(closestQuality('144', v)).toBe('360'); // nothing that small: the smallest it has
    expect(closestQuality('mp3', v)).toBe('mp3');
    expect(closestQuality('mp3', q('best', '720'))).toBe('best');
    expect(closestQuality('best', q('1080', '720'))).toBe('1080');
  });

  it('lists every quality once for "Quality for all"', () => {
    const all = qualityUnion([q('best', '720', 'm4a'), q('best', '2160', '1080', 'mp3')]);
    expect(all.map((o) => o.key)).toEqual(['best', '2160', '1080', '720', 'm4a', 'mp3']);
    expect(all[1].label).toBe('2160p');
  });
});
