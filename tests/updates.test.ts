import { describe, expect, it } from 'vitest';
import { DAY_MS, releaseNoteBullets, shouldAutoCheck } from '@shared/updates';

describe('releaseNoteBullets', () => {
  // What the release workflow writes, as GitHub renders it in the feed electron-updater reads.
  const html = `<h2>Download</h2>
<ul>
<li><strong>Desktop-Downloader-Setup-0.4.0.exe</strong> is the installer, with auto-updates.</li>
<li><strong>Desktop-Downloader-0.4.0-portable.exe</strong> needs no install: download and run it.</li>
</ul>
<p>Unsigned build: Windows SmartScreen may warn.</p>
<h2>New in 0.4.0</h2>
<ul>
<li>Settings &rsaquo; Updates: check, download &amp; install new versions.</li>
<li>Faster start for torrents with <code>1,000s</code> of files.</li>
</ul>
<p>Install over an older version: quit Downloader first.</p>`;

  it('takes only the "New in" bullets, as plain text', () => {
    expect(releaseNoteBullets(html)).toEqual(['Settings › Updates: check, download & install new versions.', 'Faster start for torrents with 1,000s of files.']);
  });

  it('reads Markdown too', () => {
    const md = '## Download\n- **Setup.exe** installer\n\n## New in 0.4.0\n- First thing\n* `Second` thing\n';
    expect(releaseNoteBullets(md)).toEqual(['First thing', 'Second thing']);
  });

  it('accepts a "Changed in" heading (0.3.1)', () => {
    const md = '## Download\n- **Setup.exe** installer\n\n## Changed in 0.3.1\n- **Closing the window quits when nothing is downloading.** The question only appears while busy.\n';
    expect(releaseNoteBullets(md)).toEqual(['Closing the window quits when nothing is downloading. The question only appears while busy.']);
  });

  it('drops the unedited placeholder', () => {
    expect(releaseNoteBullets('<h2>New in 0.4.0</h2><ul><li>(write the notes, then publish)</li></ul>')).toEqual([]);
  });

  it('without a "New in" heading, uses every list outside Download', () => {
    expect(releaseNoteBullets('<ul><li>One</li></ul><h2>Download</h2><ul><li>Setup</li></ul><h3>Fixes</h3><ul><li>Two</li></ul>')).toEqual(['One', 'Two']);
  });

  it('never passes HTML through', () => {
    expect(releaseNoteBullets('<h2>New in 1.0</h2><ul><li><img src=x onerror=alert(1)>Hi <script>x</script></li></ul>')).toEqual(['Hi x']);
  });

  it('handles empty input', () => {
    expect(releaseNoteBullets(null)).toEqual([]);
    expect(releaseNoteBullets('')).toEqual([]);
  });
});

describe('shouldAutoCheck', () => {
  const now = 10 * DAY_MS;
  it('runs once a day when on', () => {
    expect(shouldAutoCheck('upToDate', true, now - DAY_MS, now)).toBe(true);
    expect(shouldAutoCheck('upToDate', true, now - DAY_MS + 1, now)).toBe(false);
    expect(shouldAutoCheck('failed', true, now - DAY_MS, now)).toBe(true);
  });
  it('is off with the setting', () => {
    expect(shouldAutoCheck('idle', false, 0, now)).toBe(false);
  });
  it('skips while an update is under way, or after Not now', () => {
    for (const s of ['checking', 'later', 'downloading', 'ready', 'readyLater', 'restarting'] as const) {
      expect(shouldAutoCheck(s, true, 0, now)).toBe(false);
    }
  });
});
