/* Minimal logger that redacts secrets (RPC secret, cookies, Authorization headers). */
import fs from 'node:fs';
import path from 'node:path';

const REDACT: [RegExp, string][] = [
  [/(--rpc-secret=)\S+/g, '$1***'],
  [/(token:)[0-9a-f]{16,}/gi, '$1***'],
  [/((?:cookie|authorization|proxy-authorization)\s*:\s*)[^\n"]+/gi, '$1***']
];

export function redact(text: string): string {
  return REDACT.reduce((t, [re, rep]) => t.replace(re, rep), text);
}

const fmt = (args: unknown[]) =>
  redact(args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));

/** main.log grows to this size, then moves to main.old.log (one old copy is kept). */
const MAX_BYTES = 5 * 1024 * 1024;
let file = '';
let size = 0;

/** Also write every line to <dir>/main.log. Called once at startup; tests never call it. */
export function setLogDir(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, 'main.log');
    size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (size > MAX_BYTES) rotate();
  } catch (e) {
    file = '';
    console.warn('[main] log file unavailable', e);
  }
}

function rotate(): void {
  try {
    fs.renameSync(file, path.join(path.dirname(file), 'main.old.log'));
  } catch {
    /* another copy is open: keep appending */
  }
  size = 0;
}

function write(level: string, line: string): void {
  if (!file) return;
  const text = `${new Date().toISOString()} ${level} ${line}\n`;
  try {
    if (size + text.length > MAX_BYTES) rotate();
    fs.appendFileSync(file, text);
    size += Buffer.byteLength(text);
  } catch {
    /* disk full or file locked: the console copy still exists */
  }
}

export const log = {
  info: (...args: unknown[]) => {
    const t = fmt(args);
    console.log('[main]', t);
    write('INFO ', t);
  },
  warn: (...args: unknown[]) => {
    const t = fmt(args);
    console.warn('[main]', t);
    write('WARN ', t);
  },
  error: (...args: unknown[]) => {
    const t = fmt(args);
    console.error('[main]', t);
    write('ERROR', t);
  }
};
