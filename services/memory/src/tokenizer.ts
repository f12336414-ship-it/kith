import { createHash } from 'node:crypto';

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) sorted[key] = canonicalize(record[key]);
  }
  return sorted;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9_-]*/gi;

function extractCjkTokens(run: string, out: Set<string>, includeUnigrams: boolean): void {
  const chars = Array.from(run);
  if (includeUnigrams || chars.length === 1) {
    for (const ch of chars) out.add(ch);
  }
  for (let i = 0; i < chars.length - 1; i += 1) {
    out.add(chars[i] + chars[i + 1]);
  }
}

export function tokenizeForFts(text: string, maxTokens = 4096): string {
  if (!text) return '';
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(ASCII_TOKEN_RE)) {
    if (tokens.size >= maxTokens) break;
    tokens.add(match[0]);
  }
  for (const match of lower.matchAll(CJK_RUN_RE)) {
    if (tokens.size >= maxTokens) break;
    extractCjkTokens(match[0], tokens, true);
  }
  return [...tokens].slice(0, maxTokens).join(' ');
}

function quoteFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

export function buildFtsMatchQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  const terms = trimmed.split(/[\s,，、。；;：:?!？！/\\|]+/).filter(Boolean);
  const groups: string[] = [];

  for (const term of terms) {
    const tokens = new Set<string>();
    const lower = term.toLowerCase();
    for (const match of lower.matchAll(ASCII_TOKEN_RE)) {
      tokens.add(match[0]);
    }
    for (const match of lower.matchAll(CJK_RUN_RE)) {
      extractCjkTokens(match[0], tokens, false);
    }
    if (tokens.size > 0) {
      groups.push([...tokens].slice(0, 12).map(quoteFtsToken).join(' AND '));
    }
  }
  return groups.join(' AND ');
}

export function buildFtsOrQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  const terms = trimmed.split(/[\s,，、。；;：:?!？！/\\|]+/).filter(Boolean);
  const tokens = new Set<string>();
  for (const term of terms) {
    const lower = term.toLowerCase();
    for (const match of lower.matchAll(ASCII_TOKEN_RE)) tokens.add(match[0]);
    for (const match of lower.matchAll(CJK_RUN_RE)) extractCjkTokens(match[0], tokens, false);
  }
  return [...tokens].slice(0, 16).map(quoteFtsToken).join(' OR ');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesExactQueryTerms(text: string, rawQuery: string): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed) return true;
  const lowerText = text.toLowerCase();
  const terms = trimmed.split(/[\s,，、。；;：:?!？！/\\|]+/).filter(Boolean);
  for (const term of terms) {
    const lowerTerm = term.toLowerCase();
    for (const match of lowerTerm.matchAll(CJK_RUN_RE)) {
      if (!lowerText.includes(match[0])) return false;
    }
    for (const match of lowerTerm.matchAll(ASCII_TOKEN_RE)) {
      const re = new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(match[0])}(?:$|[^a-z0-9_])`, 'i');
      if (!re.test(lowerText)) return false;
    }
  }
  return true;
}
