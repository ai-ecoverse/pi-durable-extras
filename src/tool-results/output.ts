import type { ShellOutputSkip } from '@earendil-works/pi-durable/env';

export type Limits = { readonly maxBytes: number; readonly maxLines: number };

export const LIMITS: Limits = { maxBytes: 51200, maxLines: 2000 };
export const PENDING_MAX = 4096;

function point(text: string, at: number): readonly [number, number] {
  const code = text.charCodeAt(at);
  if (code < 0x80) return [1, 1];
  if (code < 0x800) return [1, 2];
  const next = text.charCodeAt(at + 1);
  if (code >= 0xd800 && code < 0xdc00 && next >= 0xdc00 && next < 0xe000) return [2, 4];
  return [1, 3];
}

export function bytesOf(text: string): number {
  let bytes = 0;
  for (let at = 0; at < text.length; ) {
    const [units, size] = point(text, at);
    bytes += size;
    at += units;
  }
  return bytes;
}

export function newlines(text: string): number {
  let count = 0;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count++;
  return count;
}

export function rowsOf(text: string): number {
  return newlines(text) + (text !== '' && !text.endsWith('\n') ? 1 : 0);
}

export function prefix(text: string, maxBytes: number): string {
  let bytes = 0;
  let at = 0;
  while (at < text.length) {
    const [units, size] = point(text, at);
    if (bytes + size > maxBytes) break;
    bytes += size;
    at += units;
  }
  return text.slice(0, at);
}

export function suffix(text: string, maxBytes: number): string {
  let rest = bytesOf(text);
  let at = 0;
  while (rest > maxBytes) {
    const [units, size] = point(text, at);
    rest -= size;
    at += units;
  }
  return text.slice(at);
}

export function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export type Part = { readonly shown: string; readonly lines: number };

const NONE: Part = { shown: '', lines: 0 };
const SHORT = '[…]\n';

export function headOf(text: string, limits: Limits): Part {
  if (limits.maxLines < 1) return NONE;
  const rows = text.split('\n');
  rows.pop();
  const kept: string[] = [];
  let bytes = 0;
  for (const row of rows) {
    const size = bytesOf(row) + 1;
    if (kept.length >= limits.maxLines || bytes + size > limits.maxBytes) break;
    kept.push(row);
    bytes += size;
  }
  if (kept.length) return { shown: `${kept.join('\n')}\n`, lines: kept.length };
  const part = prefix(text.split('\n')[0] as string, limits.maxBytes - 1);
  return { shown: part ? `${part}\n` : '', lines: 0 };
}

export function tailOf(text: string, limits: Limits): Part {
  if (text === '' || limits.maxLines < 1) return NONE;
  const ended = text.endsWith('\n');
  const rows = (ended ? text.slice(0, -1) : text).split('\n');
  const kept: string[] = [];
  let bytes = ended ? 1 : 0;
  for (let at = rows.length - 1; at >= 0; at--) {
    const size = bytesOf(rows[at] as string) + (kept.length ? 1 : 0);
    if (kept.length >= limits.maxLines || bytes + size > limits.maxBytes) break;
    kept.unshift(rows[at] as string);
    bytes += size;
  }
  if (kept.length) return { shown: `${kept.join('\n')}${ended ? '\n' : ''}`, lines: kept.length };
  const part = suffix(text, Math.max(0, limits.maxBytes));
  return { shown: part, lines: part ? 1 : 0 };
}

export function frame(line: string): string {
  const parts = line.split('\r');
  for (let at = parts.length - 1; at >= 0; at--) if (parts[at] !== '') return parts[at] as string;
  return '';
}

export type Piece = { readonly done: string; readonly live: string };

export class Frames {
  #pending = '';
  #shown = '';

  #after(line: string): string {
    if (!this.#shown) return line;
    return line.startsWith(this.#shown) ? line.slice(this.#shown.length) : `\n${line}`;
  }

  push(text: string): Piece {
    const joined = this.#pending + text;
    const end = joined.lastIndexOf('\n');
    const lines = end === -1 ? [] : joined.slice(0, end).split('\n').map(frame);
    let rest = end === -1 ? joined : joined.slice(end + 1);
    if (rest.includes('\r')) {
      const last = frame(rest);
      rest = rest.endsWith('\r') ? `${last}\r` : last;
    }
    let done = lines.length ? `${lines.join('\n')}\n` : '';
    let live = '';
    if (lines.length) {
      const [first, ...others] = lines as [string, ...string[]];
      live = `${[this.#after(first), ...others].join('\n')}\n`;
      this.#shown = '';
    }
    if (rest.length > PENDING_MAX) {
      const kept = rest.replace(/\r$/, '');
      done += kept;
      live += this.#after(kept);
      this.#shown = '';
      rest = '';
    }
    this.#pending = rest;
    return { done, live };
  }

  flush(): string {
    const line = frame(this.#pending);
    if (!line || line === this.#shown) return '';
    const live = this.#after(line);
    this.#shown = line;
    return live;
  }

  end(): Piece {
    const done = frame(this.#pending);
    const live = done ? this.#after(done) : '';
    this.#pending = '';
    this.#shown = '';
    return { done, live };
  }
}

export type Shown = { readonly text: string; readonly truncated: boolean };

function quoted(path: string): string {
  return /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
}

function note(first: number, last: number, total: number, size: string, path?: string): string {
  if (last < first) {
    const where = path === undefined ? 'was not saved' : `is in ${quoted(path)}`;
    return `[… ${size} omitted; the full output ${where} …]\n`;
  }
  const hint =
    path === undefined
      ? 'the full output was not saved'
      : `sed -n '${first},${last}p' ${quoted(path)} prints them`;
  return `[… lines ${first}–${last} of ${total} omitted (${size}); ${hint} …]\n`;
}

export class Ends {
  readonly limits: Limits;
  readonly head: Limits;
  #head = '';
  #headBytes = 0;
  #headLines = 0;
  #open = true;
  #tail = '';
  #tailBytes = 0;
  #tailLines = 0;
  #bytes = 0;
  #newlines = 0;
  #ended = true;
  #gapped = false;

  constructor(limits: Limits) {
    this.limits = limits;
    this.head = {
      maxBytes: Math.floor(limits.maxBytes / 3),
      maxLines: Math.floor(limits.maxLines / 3),
    };
  }

  get lines(): number {
    return this.#newlines + (this.#ended ? 0 : 1);
  }

  push(text: string): void {
    if (!text) return;
    const bytes = bytesOf(text);
    const lines = newlines(text);
    this.#bytes += bytes;
    this.#newlines += lines;
    this.#ended = text.endsWith('\n');
    if (this.#open) this.#take(text);
    this.#tail += text;
    this.#tailBytes += bytes;
    this.#tailLines += lines;
    if (this.#tailBytes > 2 * this.limits.maxBytes || this.#tailLines > 2 * this.limits.maxLines) {
      this.#tail = tailOf(this.#tail, this.limits).shown;
      this.#tailBytes = bytesOf(this.#tail);
      this.#tailLines = newlines(this.#tail);
    }
  }

  skip(gap: ShellOutputSkip): void {
    this.#bytes += gap.bytes;
    this.#newlines += gap.newlines;
    this.#ended = gap.endsWithNewline;
    this.#gapped = true;
    this.#open = false;
    this.#tail = '';
    this.#tailBytes = 0;
    this.#tailLines = 0;
  }

  #take(text: string): void {
    if (this.#headBytes > this.head.maxBytes || this.#headLines >= this.head.maxLines) return;
    const part = text.slice(0, this.head.maxBytes + 1 - this.#headBytes);
    this.#head += part;
    this.#headBytes += bytesOf(part);
    this.#headLines += newlines(part);
  }

  shown(path?: string): Shown {
    const total = this.lines;
    const { maxBytes, maxLines } = this.limits;
    if (!this.#gapped && this.#bytes <= maxBytes && total <= maxLines)
      return { text: this.#tail, truncated: false };
    const wide = bytesOf(note(total, total, total, `${this.#bytes}.9MB`, path));
    const full = wide <= maxBytes;
    const reserve = full ? wide : bytesOf(SHORT);
    if (reserve > maxBytes || maxLines < 1) return { text: '', truncated: true };
    const head = headOf(this.#head, this.head);
    const start = full && bytesOf(head.shown) + reserve <= maxBytes ? head : NONE;
    const startBytes = bytesOf(start.shown);
    const end = tailOf(this.#tail, {
      maxBytes: maxBytes - startBytes - reserve,
      maxLines: maxLines - rowsOf(start.shown) - 1,
    });
    const first = start.lines + 1;
    const last = total - end.lines;
    const size = sizeOf(Math.max(0, this.#bytes - startBytes - bytesOf(end.shown)));
    const mark = full ? note(first, last, total, size, path) : SHORT;
    return {
      text: `${start.shown}${mark}${end.shown}`,
      truncated: true,
    };
  }
}
