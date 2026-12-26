import fs from 'node:fs';
import { buildSubjectKey, extractTargetObject } from './cognition-classifier.js';
import type { MemoryCandidateKind } from './cognition-types.js';
import { DEFAULT_LOCAL_EGRESS_POLICY, type EngineEgressPolicy } from './egress-policy.js';
import type { MemoryCoreStore } from './store.js';
import type { Sensitivity } from './types.js';

export interface ActiveKeyHint {
  subjectKey: string;
  kind: string;
  subject: string;
  appliesTo: string;
}

const VALID_SENSITIVITIES = new Set<Sensitivity>(['public', 'work', 'private', 'sensitive']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const DOMAIN_ALIGN_RULES: ReadonlyArray<{ key: string; re: RegExp }> = [
  { key: 'database', re: /(?:sqlite|postgres(?:ql)?|mysql|mariadb|mongodb|duckdb|clickhouse|redis|milvus|qdrant|数据库|主库|主数据库|业务库|分析库|数仓|缓存)/i },
  { key: 'browser', re: /(?:chrome|chromium|cdp|playwright|browser-use|浏览器)/i },
  { key: 'sandbox', re: /(?:sandbox|docker|wsl|monty|srt|沙箱)/i },
  { key: 'memory_engine', re: /(?:hindsight|mem0|zep|记忆引擎|向量库)/i },
  { key: 'model', re: /(?:claude|gemini|gpt|openai|anthropic|deepseek|模型)/i },
  { key: 'style', re: /(?:语气|风格|格式|简洁|直接|中文|英文|奉承|sycophancy)/i },
];

export function normalizeKeySlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[\s\-/.:]+/g, '_')
    .replace(/[^a-z0-9_\u4e00-\u9fff]+/g, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (cleaned || 'general').slice(0, 48);
}

function stripKeyAffixes(rawKey: string, kind: string, appliesTo: string): string {
  let s = rawKey.trim().toLowerCase();
  const kindPrefix = kind.toLowerCase();
  if (s.startsWith(`${kindPrefix}:`) || s.startsWith(`${kindPrefix}/`) || s.startsWith(`${kindPrefix}.`) || s.startsWith(`${kindPrefix}-`) || s.startsWith(`${kindPrefix}_`)) {
    s = s.slice(kindPrefix.length + 1);
  }
  const scopeSuffix = appliesTo.toLowerCase();
  if (s.endsWith(`:${scopeSuffix}`) || s.endsWith(`/${scopeSuffix}`) || s.endsWith(`.${scopeSuffix}`) || s.endsWith(`-${scopeSuffix}`) || s.endsWith(`_${scopeSuffix}`)) {
    s = s.slice(0, -(scopeSuffix.length + 1));
  }
  return normalizeKeySlug(s);
}

function detectAlignedDecisionKey(
  kind: MemoryCandidateKind,
  subject: string,
  value: string,
  appliesTo: string
): string | null {
  if (kind !== 'decision') return null;
  const combined = `${subject} ${value}`;
  for (const rule of DOMAIN_ALIGN_RULES) {
    if (!rule.re.test(combined)) continue;
    const target = extractTargetObject(combined, rule.key);
    return buildSubjectKey(kind, rule.key, target, appliesTo);
  }
  return null;
}

export function normalizeCognitionSubjectKey(opts: {
  rawKey: string;
  kind: MemoryCandidateKind;
  appliesTo: string;
  subject: string;
  value: string;
  existingKeys?: readonly ActiveKeyHint[];
}): string {
  const rawTrimmed = opts.rawKey.trim();
  const rawSlug = stripKeyAffixes(rawTrimmed, opts.kind, opts.appliesTo);

  if (opts.existingKeys && opts.existingKeys.length > 0) {
    for (const hint of opts.existingKeys) {
      if (hint.kind !== opts.kind || hint.appliesTo !== opts.appliesTo) continue;
      if (hint.subjectKey === rawTrimmed) return hint.subjectKey;
      if (stripKeyAffixes(hint.subjectKey, hint.kind, hint.appliesTo) === rawSlug) return hint.subjectKey;
    }
  }

  const aligned = detectAlignedDecisionKey(opts.kind, opts.subject, opts.value, opts.appliesTo);
  if (aligned) {
    if (opts.existingKeys) {
      const exact = opts.existingKeys.find(
        (h) => h.kind === opts.kind && h.appliesTo === opts.appliesTo && h.subjectKey === aligned
      );
      if (exact) return exact.subjectKey;
    }
    return aligned;
  }

  return `${opts.kind}:${rawSlug}:${opts.appliesTo}`;
}

export function loadActiveSubjectKeyHints(
  store: MemoryCoreStore,
  ownerId: string,
  appliesTo?: string,
  limit = 30
): ActiveKeyHint[] {
  const cap = Math.max(1, Math.min(100, limit));
  const scope = appliesTo && appliesTo !== 'main' && appliesTo !== 'global' ? appliesTo : null;
  const memRows = (scope
    ? store.db.prepare(
        `SELECT subject_key, kind, subject, applies_to FROM memories
         WHERE owner_id = ? AND status = 'active' AND applies_to IN ('global', ?)
         ORDER BY seq DESC LIMIT ?`
      ).all(ownerId, scope, cap)
    : store.db.prepare(
        `SELECT subject_key, kind, subject, applies_to FROM memories
         WHERE owner_id = ? AND status = 'active'
         ORDER BY seq DESC LIMIT ?`
      ).all(ownerId, cap)) as Array<Record<string, unknown>>;

  const propRows = (scope
    ? store.db.prepare(
        `SELECT subject_key, kind, subject, applies_to FROM cognition_proposals
         WHERE owner_id = ? AND status = 'shadow' AND applies_to IN ('global', ?)
         ORDER BY recorded_at DESC LIMIT ?`
      ).all(ownerId, scope, cap)
    : store.db.prepare(
        `SELECT subject_key, kind, subject, applies_to FROM cognition_proposals
         WHERE owner_id = ? AND status = 'shadow'
         ORDER BY recorded_at DESC LIMIT ?`
      ).all(ownerId, cap)) as Array<Record<string, unknown>>;

  const out: ActiveKeyHint[] = [];
  const seen = new Set<string>();
  for (const r of [...memRows, ...propRows]) {
    const subjectKey = String(r.subject_key);
    const kind = String(r.kind);
    const applies = String(r.applies_to);
    const dedup = `${kind}|${subjectKey}|${applies}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    out.push({ subjectKey, kind, subject: String(r.subject), appliesTo: applies });
    if (out.length >= cap) break;
  }
  return out;
}

export function resolveCognitionEgressPolicy(
  baseUrl: string,
  explicit?: EngineEgressPolicy,
  allowedSensitivities?: readonly Sensitivity[]
): EngineEgressPolicy {
  if (explicit) return explicit;
  let isLocal = false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    isLocal = LOOPBACK_HOSTS.has(host) || host.endsWith('.invalid');
  } catch {
    isLocal = false;
  }
  const custom = allowedSensitivities?.filter((s) => VALID_SENSITIVITIES.has(s));
  if (isLocal) {
    return custom && custom.length > 0
      ? { trustZone: 'local', allowedSensitivities: [...new Set(custom)], denyDeleted: true }
      : { ...DEFAULT_LOCAL_EGRESS_POLICY, allowedSensitivities: [...DEFAULT_LOCAL_EGRESS_POLICY.allowedSensitivities] };
  }
  return {
    trustZone: 'cloud',
    allowedSensitivities: custom && custom.length > 0 ? [...new Set(custom)] : ['public'],
    denyDeleted: true,
  };
}

export function parseSensitivitiesCsv(raw: string | undefined): Sensitivity[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const out: Sensitivity[] = [];
  for (const part of raw.split(',')) {
    const clean = part.trim().toLowerCase() as Sensitivity;
    if (!clean) continue;
    if (!VALID_SENSITIVITIES.has(clean)) {
      throw new Error(`Invalid sensitivity "${part.trim()}"; expected one of public, work, private, sensitive`);
    }
    if (!out.includes(clean)) out.push(clean);
  }
  return out.length > 0 ? out : undefined;
}

export function loadSecretFromEnvFile(filePath: string, key: string): string | undefined {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Secrets file not found: ${filePath}`);
  }
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0 || line.slice(0, eq).trim() !== key) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      try { val = val.startsWith('"') ? JSON.parse(val) : val.slice(1, -1); }
      catch { val = val.slice(1, -1); }
    }
    return val || undefined;
  }
  return undefined;
}
