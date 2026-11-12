/**
 * A minimal tar.gz writer and reader for the local data backup (no new dependency: node:zlib and
 * node:fs only). It writes regular files only (ustar, with GNU long names for deep paths) and the
 * reader accepts nothing else, so an archive can never carry a link, a device or a path that
 * climbs out of where it is extracted.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs, type WriteStream } from 'node:fs';
import { once } from 'node:events';
import { createGunzip, createGzip, type Gzip } from 'node:zlib';

const BLOCK = 512;
const CHUNK = 1024 * 1024;

export class TarError extends Error {
  constructor(readonly code: 'unsafe-path' | 'unsupported-entry' | 'corrupt' | 'source-changed', message: string) {
    super(message);
    this.name = 'TarError';
  }
}

/** A relative path that stays inside its root: no drive, no leading slash, no `..`, no NUL, no backslash. */
export function safeRelativePath(name: string): boolean {
  if (!name || name.length > 4096 || name.includes('\0') || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false;
  return name.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

function octal(value: number, length: number): Buffer {
  return Buffer.from(value.toString(8).padStart(length - 1, '0') + '\0', 'ascii');
}

function header(name: string, size: number, mode: number, mtime: number, type: '0' | 'L'): Buffer {
  const block = Buffer.alloc(BLOCK);
  const nameBytes = Buffer.from(name, 'utf8');
  nameBytes.copy(block, 0, 0, Math.min(nameBytes.length, 100));
  octal(mode & 0o7777, 8).copy(block, 100);
  octal(0, 8).copy(block, 108);
  octal(0, 8).copy(block, 116);
  octal(size, 12).copy(block, 124);
  octal(Math.max(0, Math.floor(mtime)), 12).copy(block, 136);
  block.fill(0x20, 148, 156);
  block.write(type, 156, 'ascii');
  block.write('ustar\0', 257, 'ascii');
  block.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return block;
}

const padding = (size: number): Buffer => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

export class TarGzWriter {
  private readonly gzip: Gzip = createGzip({ level: 6 });
  private readonly out: WriteStream;
  private failure: unknown = null;

  private constructor(private readonly file: string) {
    this.out = createWriteStream(file, { flags: 'wx', mode: 0o600 });
    this.gzip.pipe(this.out);
    const fail = (error: unknown) => { this.failure ??= error; };
    this.gzip.on('error', fail);
    this.out.on('error', fail);
  }

  static open(file: string): TarGzWriter { return new TarGzWriter(file); }

  private async write(chunk: Buffer): Promise<void> {
    if (this.failure) throw this.failure;
    if (!this.gzip.write(chunk)) await once(this.gzip, 'drain');
    if (this.failure) throw this.failure;
  }

  private async entryHeader(name: string, size: number, mode: number, mtime: number): Promise<void> {
    if (!safeRelativePath(name)) throw new TarError('unsafe-path', 'Unsafe path in backup.');
    if (Buffer.byteLength(name) > 100) {
      const data = Buffer.from(`${name}\0`, 'utf8');
      await this.write(header('././@LongLink', data.length, 0o644, 0, 'L'));
      await this.write(data);
      await this.write(padding(data.length));
    }
    await this.write(header(name, size, mode, mtime, '0'));
  }

  /** A small in-memory entry (the manifest). */
  async addBuffer(name: string, data: Buffer, mode = 0o600): Promise<void> {
    await this.entryHeader(name, data.length, mode, Date.now() / 1000);
    await this.write(data);
    await this.write(padding(data.length));
  }

  /**
   * Streams one file, reading exactly the bytes it had when it was opened: a file that grows
   * meanwhile contributes its first `size` bytes, one that shrinks fails the backup. Returns the
   * hash of what was written.
   */
  async addFile(name: string, source: string): Promise<{ size: number; sha256: string; mode: number }> {
    const handle = await fs.open(source, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new TarError('unsupported-entry', 'Not a regular file.');
      await this.entryHeader(name, stat.size, stat.mode & 0o777, stat.mtimeMs / 1000);
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(1, stat.size)));
      let done = 0;
      while (done < stat.size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - done), done);
        if (bytesRead === 0) throw new TarError('source-changed', 'A file changed while it was being copied.');
        const piece = Buffer.from(buffer.subarray(0, bytesRead));
        hash.update(piece);
        await this.write(piece);
        done += bytesRead;
      }
      await this.write(padding(stat.size));
      return { size: stat.size, sha256: hash.digest('hex'), mode: stat.mode & 0o777 };
    } finally { await handle.close(); }
  }

  /** Ends the archive, flushes it to disk and closes it. */
  async finish(): Promise<void> {
    await this.write(Buffer.alloc(BLOCK * 2));
    this.gzip.end();
    await once(this.out, 'close');
    if (this.failure) throw this.failure;
    const handle = await fs.open(this.file, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }

  /** Abandons the archive and removes the partial file. */
  async abort(): Promise<void> {
    this.gzip.unpipe(this.out);
    this.gzip.destroy();
    this.out.destroy();
    if (!this.out.closed) await once(this.out, 'close').catch(() => undefined);
    await fs.rm(this.file, { force: true }).catch(() => undefined);
  }
}

export interface TarEntry {
  name: string;
  size: number;
  mode: number;
  /** Streams the entry's bytes; must be consumed (or skipped) before the next entry. */
  chunks: AsyncIterable<Buffer>;
}

/**
 * Walks a tar.gz, handing each regular file to `visit`. Anything but a regular file, an unsafe
 * name or a bad checksum stops the walk with a TarError before `visit` sees that entry.
 */
export async function readTarGz(file: string, visit: (entry: TarEntry) => Promise<void>): Promise<void> {
  const raw = createReadStream(file);
  const source = createGunzip();
  raw.on('error', error => source.destroy(error));
  raw.pipe(source);
  const iterator = source[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let pending: Buffer = Buffer.alloc(0);
  let ended = false;
  const pull = async (length: number): Promise<Buffer | null> => {
    while (pending.length < length && !ended) {
      const next = await iterator.next();
      if (next.done) ended = true; else pending = pending.length ? Buffer.concat([pending, next.value]) : next.value;
    }
    if (pending.length < length) return null;
    const out = pending.subarray(0, length);
    pending = pending.subarray(length);
    return out;
  };
  try {
    let longName: string | null = null;
    for (;;) {
      const block = await pull(BLOCK);
      if (!block) throw new TarError('corrupt', 'The backup file ends too early.');
      if (block.every(byte => byte === 0)) return;
      const stored = parseInt(block.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim() || 'x', 8);
      let sum = 0;
      for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
      if (stored !== sum) throw new TarError('corrupt', 'The backup file is damaged.');
      const type = String.fromCharCode(block[156] || 0x30);
      const size = parseInt(block.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || 'x', 8);
      if (!Number.isSafeInteger(size) || size < 0) throw new TarError('corrupt', 'The backup file is damaged.');
      const mode = parseInt(block.subarray(100, 108).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8) || 0o600;
      const skipPadding = async () => { const pad = (BLOCK - (size % BLOCK)) % BLOCK; if (pad && !(await pull(pad))) throw new TarError('corrupt', 'The backup file ends too early.'); };
      if (type === 'L') {
        if (size > 8192) throw new TarError('corrupt', 'The backup file is damaged.');
        const data = await pull(size);
        if (!data) throw new TarError('corrupt', 'The backup file ends too early.');
        longName = data.toString('utf8').replace(/\0.*$/, '');
        await skipPadding();
        continue;
      }
      if (type !== '0') throw new TarError('unsupported-entry', 'The backup holds something other than plain files.');
      const name = longName ?? block.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
      longName = null;
      if (!safeRelativePath(name)) throw new TarError('unsafe-path', 'The backup holds a path outside the data folder.');
      let remaining = size;
      let consumed = false;
      const chunks = (async function* () {
        consumed = true;
        while (remaining > 0) {
          const part = await pull(Math.min(CHUNK, remaining));
          if (!part) throw new TarError('corrupt', 'The backup file ends too early.');
          remaining -= part.length;
          yield Buffer.from(part);
        }
      })();
      await visit({ name, size, mode, chunks });
      if (!consumed) { for await (const _ of chunks) void _; }
      else while (remaining > 0) { const part = await pull(Math.min(CHUNK, remaining)); if (!part) throw new TarError('corrupt', 'The backup file ends too early.'); remaining -= part.length; }
      await skipPadding();
    }
  } finally {
    raw.destroy();
    source.destroy();
  }
}
