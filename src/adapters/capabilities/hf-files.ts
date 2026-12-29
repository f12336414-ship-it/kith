import {proxyDriverOptions} from '../../contracts/configured-proxy.js';
import { ProxyAgent } from 'undici';

const REPO = /^[a-zA-Z0-9_][\w.-]{0,95}\/[a-zA-Z0-9_][\w.-]{0,95}$/;
const MAX_BYTES = 8 * 1024 * 1024;

interface FileQuery {
  repo: string;
  prefix?: string;
  suffix?: string;
  rootOnly?: boolean;
  offset?: number;
}

async function metadata(response: Response) {
  if (!response.ok || !response.body || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error('Expected public repository metadata, HTTP ' + response.status);
  }
  let bytes = 0;
  const data: Uint8Array[] = [];
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new Error('Model metadata exceeds 8 MiB');
    data.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(data).toString('utf8')).siblings;
  } catch { throw new Error('Invalid model metadata'); }
}

export async function publicModelFiles(query: FileQuery, signal: AbortSignal, proxyUrl?: string) {
  const { repo, prefix = '', suffix = '', rootOnly, offset = 0 } = query;
  if (!REPO.test(repo) || repo.includes('..') || repo.includes('--') || /[.\s]$|\.\//.test(repo)) {
    throw new Error('Expected owner/model');
  }
  signal.throwIfAborted();
  const dispatcher = proxyUrl?.trim() ? new ProxyAgent(proxyDriverOptions(proxyUrl)) : undefined;
  try {
    const options: RequestInit & { dispatcher?: ProxyAgent } = {
      redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', dispatcher,
      headers: { Accept: 'application/json' }, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    };
    const url = 'https://huggingface.co/api/models/' + repo + '?blobs=true';
    const entries = await metadata(await fetch(url, options));
    if (!Array.isArray(entries)) throw new Error('No file list in model metadata');
    let count = 0, knownBytes = 0, unknownSizes = 0;
    const files: { name: string; bytes: number | null }[] = [];
    const directories = new Map<string, { name: string; count: number; knownBytes: number; unknownSizes: number }>();
    for (const item of entries) {
      const name = item?.rfilename;
      if (typeof name !== 'string' || name.length > 1024) throw new Error('Invalid repository file name');
      if ((rootOnly && name.includes('/')) || !name.startsWith(prefix) || !name.endsWith(suffix)) continue;
      const size = item.size ?? item.lfs?.size;
      const bytes = Number.isSafeInteger(size) && size >= 0 ? size : null;
      if (bytes === null) unknownSizes++;
      else knownBytes += bytes;
      if (name.includes('/')) {
        const dir = name.split('/', 1)[0];
        const group = directories.get(dir) ?? { name: dir, count: 0, knownBytes: 0, unknownSizes: 0 };
        group.count++;
        if (bytes === null) group.unknownSizes++;
        else group.knownBytes += bytes;
        directories.set(dir, group);
      }
      if (count >= offset && files.length < 40) files.push({ name, bytes });
      count++;
    }
    if (!Number.isSafeInteger(knownBytes)) throw new Error('File total exceeds safe integer range');
    const next = offset + files.length;
    return { repo, count, knownBytes, unknownSizes, untrustedFiles: files, nextOffset: next < count ? next : null,
      untrustedTopDirectories: [...directories.values()].slice(0, 40), directoryCount: directories.size };
  } finally {
    await dispatcher?.close();
  }
}
