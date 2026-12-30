import { createHash } from 'node:crypto';

export function projectSlug(name: string): string {
  const raw = name.trim().replace(/\.md$/i, '').normalize('NFC').toLowerCase();
  if (!raw || /[\\/]/.test(raw)) throw new Error('Invalid project name');
  return storageName(raw, true);
}

// A file key for exact identifiers. Reserved hash suffixes cannot alias literal names.
export function storageName(raw: string, canonicalProject = false): string {
  if (!raw.trim()) throw new Error('Empty storage identifier');
  if ((canonicalProject || !/-[a-f0-9]{16}$/.test(raw)) && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw) && !/^(?:con|aux|prn|nul|com\d|lpt\d)(?:\.|$)|\.$/.test(raw)) return raw;
  const prefix = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 47) || 'work';
  return `${prefix}-${createHash('sha256').update(raw).digest('hex').slice(0, 16)}`;
}
