import { createHash } from 'node:crypto';

export function projectSlug(name: string): string {
  const raw = name.trim().replace(/\.md$/i, '').normalize('NFC').toLowerCase();
  if (!raw || /[\\/]/.test(raw)) throw new Error('Invalid project name');
  if (/^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw) && !/^(?:con|aux|prn|nul|com\d|lpt\d)(?:\.|$)|\.$/.test(raw)) return raw;
  const prefix = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 47) || 'work';
  return `${prefix}-${createHash('sha256').update(raw).digest('hex').slice(0, 16)}`;
}
