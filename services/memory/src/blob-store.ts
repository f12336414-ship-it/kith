import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { MemoryError } from './types.js';

const SHA256_RE = /^[a-f0-9]{64}$/;

export class BlobStore {
  private readonly blobsDir: string;

  constructor(rootDir: string) {
    this.blobsDir = path.join(rootDir, 'blobs');
    fs.mkdirSync(this.blobsDir, { recursive: true });
  }

  get root(): string {
    return this.blobsDir;
  }

  pathFor(sha256: string): string {
    const clean = sha256.toLowerCase();
    if (!SHA256_RE.test(clean)) {
      throw new MemoryError('INVALID_DIGEST', `Invalid SHA-256 digest: ${sha256}`, 400);
    }
    return path.join(this.blobsDir, clean.slice(0, 2), clean);
  }

  has(sha256: string): boolean {
    return fs.existsSync(this.pathFor(sha256));
  }

  stat(sha256: string): { bytes: number } | null {
    const p = this.pathFor(sha256);
    if (!fs.existsSync(p)) return null;
    const st = fs.statSync(p);
    return st.isFile() ? { bytes: st.size } : null;
  }

  putBuffer(expectedSha256: string, data: Uint8Array): { digest: string; bytes: number } {
    const expected = expectedSha256.toLowerCase();
    const target = this.pathFor(expected);
    const actual = createHash('sha256').update(data).digest('hex');
    if (actual !== expected) {
      throw new MemoryError('DIGEST_MISMATCH', `Expected ${expected}, got ${actual}`, 400);
    }
    if (fs.existsSync(target)) return { digest: expected, bytes: fs.statSync(target).size };
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, target);
    return { digest: expected, bytes: data.byteLength };
  }

  async putStream(expectedSha256: string, readable: Readable | AsyncIterable<Uint8Array>): Promise<{ digest: string; bytes: number }> {
    const expected = expectedSha256.toLowerCase();
    const target = this.pathFor(expected);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    const hash = createHash('sha256');
    let bytes = 0;
    const ws = fs.createWriteStream(tmp);
    let streamErr: Error | null = null;
    ws.on('error', (e) => { streamErr = e; });
    try {
      for await (const chunk of readable) {
        if (streamErr) throw streamErr;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buf);
        bytes += buf.byteLength;
        if (!ws.write(buf)) {
          await new Promise<void>((resolve) => ws.once('drain', resolve));
          if (streamErr) throw streamErr;
        }
      }
      await new Promise<void>((resolve, reject) => {
        ws.end(() => (streamErr ? reject(streamErr) : resolve()));
      });
      const actual = hash.digest('hex');
      if (actual !== expected) {
        fs.rmSync(tmp, { force: true });
        throw new MemoryError('DIGEST_MISMATCH', `Expected ${expected}, got ${actual}`, 400);
      }
      if (!fs.existsSync(target)) fs.renameSync(tmp, target);
      else fs.rmSync(tmp, { force: true });
      return { digest: expected, bytes };
    } catch (err) {
      ws.destroy();
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  readBuffer(sha256: string): Buffer | null {
    const p = this.pathFor(sha256);
    if (!fs.existsSync(p)) return null;
    return fs.readFileSync(p);
  }

  createReadStream(sha256: string, range?: { start: number; end: number }): fs.ReadStream {
    const p = this.pathFor(sha256);
    if (!fs.existsSync(p)) throw new MemoryError('BLOB_NOT_FOUND', `Blob not found: ${sha256}`, 404);
    return range ? fs.createReadStream(p, { start: range.start, end: range.end }) : fs.createReadStream(p);
  }

  verify(sha256: string): { ok: boolean; bytes?: number; actualDigest?: string } {
    const p = this.pathFor(sha256);
    if (!fs.existsSync(p)) return { ok: false };
    const buf = fs.readFileSync(p);
    const actualDigest = createHash('sha256').update(buf).digest('hex');
    return { ok: actualDigest === sha256.toLowerCase(), bytes: buf.byteLength, actualDigest };
  }

  deleteIfExists(sha256: string): boolean {
    const p = this.pathFor(sha256);
    if (!fs.existsSync(p)) return false;
    fs.rmSync(p, { force: true });
    return true;
  }
}
