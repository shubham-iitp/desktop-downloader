// Builds the browser extension: copies extension/ to dist/extension with the app's version in its
// manifest (the extension's version always equals the app's), and zips it as
// dist/Downloader-Extension-<version>.zip for the release page.
//   node scripts/build-extension.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const root = path.resolve(import.meta.dirname, '..');
const src = path.join(root, 'extension');
const dist = path.join(root, 'dist');
const out = path.join(dist, 'extension');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`build-extension: version ${version} isn't plain x.y.z (Chromium needs numbers only)`);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

/** Files shipped in the extension (tests and notes stay behind). */
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(js|html|css|json|png)$/i.test(e.name)) files.push(path.relative(src, p));
  }
})(src);
files.sort();

for (const rel of files) {
  const to = path.join(out, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (rel === 'manifest.json') {
    const m = JSON.parse(fs.readFileSync(path.join(src, rel), 'utf8'));
    m.version = version;
    fs.writeFileSync(to, JSON.stringify(m, null, 2) + '\n');
  } else fs.copyFileSync(path.join(src, rel), to);
}

// ---- zip (deflate, no dependencies)
const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc32 = (buf) => {
  let c = -1;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
const parts = [];
const central = [];
let offset = 0;
// A fixed timestamp keeps the zip byte-for-byte the same for the same files (1 Jan 2026).
const dosTime = 0;
const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
for (const rel of files) {
  const name = Buffer.from(rel.split(path.sep).join('/'));
  const data = fs.readFileSync(path.join(out, rel));
  const deflated = zlib.deflateRawSync(data, { level: 9 });
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6); // UTF-8 names
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(dosTime, 10);
  local.writeUInt16LE(dosDate, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(deflated.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  const head = Buffer.alloc(46);
  head.writeUInt32LE(0x02014b50, 0);
  head.writeUInt16LE(20, 4);
  head.writeUInt16LE(20, 6);
  head.writeUInt16LE(0x0800, 8);
  head.writeUInt16LE(8, 10);
  head.writeUInt16LE(dosTime, 12);
  head.writeUInt16LE(dosDate, 14);
  head.writeUInt32LE(crc, 16);
  head.writeUInt32LE(deflated.length, 20);
  head.writeUInt32LE(data.length, 24);
  head.writeUInt16LE(name.length, 28);
  head.writeUInt32LE(offset, 42);
  parts.push(local, name, deflated);
  central.push(head, name);
  offset += local.length + name.length + deflated.length;
}
const cd = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(cd.length, 12);
end.writeUInt32LE(offset, 16);
const zip = path.join(dist, `Downloader-Extension-${version}.zip`);
fs.writeFileSync(zip, Buffer.concat([...parts, cd, end]));
console.log(`build-extension: ${files.length} files → ${path.relative(root, out)}, ${path.relative(root, zip)}`);
