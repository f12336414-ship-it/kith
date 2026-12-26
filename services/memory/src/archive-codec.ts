import fs from 'node:fs';
import {
  assertSupportedCriticalExtensions,
  type ArchiveManifest,
  MemoryError,
  type VerifyArchiveResult,
} from './types.js';

export const CANONICAL_FORMAT_VERSION = '1.0.0';
export const CANONICAL_SCHEMA_VERSION_STR = '1.0';
export const SUPPORTED_ARCHIVE_MAJOR = 1;
export const UNKNOWN_FIELDS_KEY = '__unknown_fields';

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SCHEMA_MAJOR_STR_RE = /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export interface CanonicalArchiveManifest extends ArchiveManifest {
  dataset_id?: string;
  epoch?: number;
  extensions?: Record<string, unknown> | null;
  critical_extensions?: Record<string, unknown> | null;
}

export interface CanonicalVerifyResult extends VerifyArchiveResult {
  formatVersion?: string;
  dataset_id?: string;
  epoch?: number;
}

export interface CanonicalImportResult {
  ok: boolean;
  importedEvents: number;
  suppressedTombstones: number;
  mirrorPresent: boolean;
  dataset_id: string;
  epoch: number;
}

const COMMON_META_FIELDS = ['schema_version', 'dataset_id', 'epoch', 'extensions', 'extensions_json', 'critical_extensions', 'critical_extensions_json'];

export const EVENT_KNOWN_FIELDS: ReadonlySet<string> = new Set([
  ...COMMON_META_FIELDS,
  'event_id', 'owner_id', 'source_id', 'source_event_id', 'kind', 'actor', 'body', 'content_hash',
  'occurred_at', 'occurred_tz', 'recorded_at', 'seq', 'deleted_at', 'metadata_json', 'metadata',
  'is_directive', 'sensitivity', 'artifact_ids_json',
  'conversation_id', 'turn_id', 'origin_scope', 'origin_message_id',
  'work_id', 'task_id', 'parent_task_id', 'mission_id', 'node_id', 'attempt',
]);

export const MEMORY_KNOWN_FIELDS: ReadonlySet<string> = new Set([
  ...COMMON_META_FIELDS,
  'memory_id', 'revision', 'owner_id', 'kind', 'subject_key', 'subject', 'value', 'applies_to',
  'basis', 'status', 'generator_version', 'valid_from', 'valid_to', 'recorded_at', 'recorded_to',
  'seq', 'source_event_ids_json', 'artifact_ids_json', 'metadata_json', 'metadata', 'sensitivity',
]);

export const ARTIFACT_KNOWN_FIELDS: ReadonlySet<string> = new Set([
  ...COMMON_META_FIELDS,
  'artifact_id', 'owner_id', 'digest', 'bytes', 'media_type', 'filename', 'category',
  'status', 'recorded_at', 'deleted_at', 'sensitivity',
]);

export const IDENTITY_KNOWN_FIELDS: ReadonlySet<string> = new Set([
  ...COMMON_META_FIELDS,
  'table', 'data',
  'identity_id', 'owner_id', 'kind', 'canonical_name', 'label', 'status', 'merged_into_id',
  'aliases', 'aliases_json', 'external_refs', 'external_refs_json',
  'sensitivity', 'metadata_json', 'metadata', 'created_at', 'updated_at',
]);

export function parseArchiveMajorVersion(version: unknown, label = 'manifest.formatVersion'): number {
  if (typeof version !== 'string') {
    throw new MemoryError('UNSUPPORTED_ARCHIVE_VERSION', `${label} must be a SemVer string`, 400);
  }
  const match = SEMVER_RE.exec(version.trim());
  if (!match) {
    throw new MemoryError('UNSUPPORTED_ARCHIVE_VERSION', `${label} is not valid SemVer: ${version}`, 400);
  }
  const major = Number(match[1]);
  if (major !== SUPPORTED_ARCHIVE_MAJOR) {
    throw new MemoryError(
      'UNSUPPORTED_ARCHIVE_VERSION',
      `Unsupported ${label} major ${major} (${version}); only major version ${SUPPORTED_ARCHIVE_MAJOR}.x.y is supported`,
      400
    );
  }
  return major;
}

export function assertSchemaFileVersion(schemaPath: string): void {
  if (!fs.existsSync(schemaPath)) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    throw new MemoryError('UNSUPPORTED_ARCHIVE_VERSION', `Invalid schema/schema-v1.json: ${err instanceof Error ? err.message : String(err)}`, 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MemoryError('UNSUPPORTED_ARCHIVE_VERSION', 'schema/schema-v1.json must be a JSON object', 400);
  }
  if (parsed.specVersion !== undefined) {
    parseArchiveMajorVersion(parsed.specVersion, 'schema/schema-v1.json specVersion');
  }
  if (parsed.schemaVersion !== undefined) {
    const sv = parsed.schemaVersion;
    if (typeof sv === 'number') {
      if (!Number.isInteger(sv) || sv !== SUPPORTED_ARCHIVE_MAJOR) {
        throw new MemoryError('UNSUPPORTED_ARCHIVE_VERSION', `Unsupported schemaVersion: ${sv}`, 400);
      }
    } else if (typeof sv === 'string') {
      const m = SCHEMA_MAJOR_STR_RE.exec(sv.trim());
      if (!m || Number(m[1]) !== SUPPORTED_ARCHIVE_MAJOR) {
        throw new MemoryError('UNSUPPORTED_ARCHIVE_VERSION', `Unsupported schemaVersion: ${sv}`, 400);
      }
    } else {
      throw new MemoryError('UNSUPPORTED_ARCHIVE_VERSION', `Invalid schemaVersion type: ${typeof sv}`, 400);
    }
  }
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function parseJsonObjectField(
  value: unknown,
  fieldName: string,
  ctx: string
): Record<string, unknown> | null {
  if (value === undefined || value === null) return null;
  if (isPlainObject(value)) return { ...value };
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); }
    catch (err) {
      throw new MemoryError('ARCHIVE_INVALID', `${ctx}: invalid JSON in ${fieldName}: ${err instanceof Error ? err.message : String(err)}`, 400);
    }
    if (parsed === null) return null;
    if (!isPlainObject(parsed)) {
      throw new MemoryError('ARCHIVE_INVALID', `${ctx}: ${fieldName} must decode to a JSON object or null`, 400);
    }
    return { ...parsed };
  }
  throw new MemoryError('ARCHIVE_INVALID', `${ctx}: ${fieldName} must be a JSON string, object, or null`, 400);
}

export function validateRowExtensions(obj: Record<string, unknown>, ctx: string): void {
  if ('extensions_json' in obj) parseJsonObjectField(obj.extensions_json, 'extensions_json', ctx);
  if ('extensions' in obj) parseJsonObjectField(obj.extensions, 'extensions', ctx);
  for (const field of ['critical_extensions_json', 'critical_extensions'] as const) {
    if (!(field in obj)) continue;
    const parsed = parseJsonObjectField(obj[field], field, ctx);
    assertSupportedCriticalExtensions(parsed);
  }
}

export function extractExtensionsWithUnknowns(
  row: Record<string, unknown>,
  knownFields: ReadonlySet<string>,
  ctx: string,
  extraSources: readonly Record<string, unknown>[] = []
): { extensionsJson: string | null; criticalExtensionsJson: string | null } {
  validateRowExtensions(row, ctx);
  let ext: Record<string, unknown> | null = null;
  const mergeExt = (obj: Record<string, unknown> | null): void => {
    if (!obj) return;
    ext = ext ?? {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === UNKNOWN_FIELDS_KEY && isPlainObject(v)) {
        const prev = isPlainObject(ext[UNKNOWN_FIELDS_KEY]) ? (ext[UNKNOWN_FIELDS_KEY] as Record<string, unknown>) : {};
        ext[UNKNOWN_FIELDS_KEY] = { ...prev, ...v };
      } else {
        ext[k] = v;
      }
    }
  };
  for (const src of extraSources) {
    validateRowExtensions(src, `${ctx}.data`);
    mergeExt(parseJsonObjectField(src.extensions_json, 'extensions_json', `${ctx}.data`));
    mergeExt(parseJsonObjectField(src.extensions, 'extensions', `${ctx}.data`));
  }
  mergeExt(parseJsonObjectField(row.extensions_json, 'extensions_json', ctx));
  mergeExt(parseJsonObjectField(row.extensions, 'extensions', ctx));

  const unknowns: Record<string, unknown> = {};
  for (const src of [...extraSources, row]) {
    for (const [k, v] of Object.entries(src)) {
      if (!knownFields.has(k) && v !== undefined) unknowns[k] = v;
    }
  }
  if (Object.keys(unknowns).length > 0) {
    ext = ext ?? {};
    const prev = isPlainObject(ext[UNKNOWN_FIELDS_KEY]) ? (ext[UNKNOWN_FIELDS_KEY] as Record<string, unknown>) : {};
    ext[UNKNOWN_FIELDS_KEY] = { ...prev, ...unknowns };
  }

  let crit: Record<string, unknown> | null = null;
  for (const src of [...extraSources, row]) {
    const c1 = parseJsonObjectField(src.critical_extensions_json, 'critical_extensions_json', ctx);
    const c2 = parseJsonObjectField(src.critical_extensions, 'critical_extensions', ctx);
    if (c1 && Object.keys(c1).length > 0) crit = { ...(crit ?? {}), ...c1 };
    if (c2 && Object.keys(c2).length > 0) crit = { ...(crit ?? {}), ...c2 };
  }
  assertSupportedCriticalExtensions(crit);
  return {
    extensionsJson: ext && Object.keys(ext).length > 0 ? JSON.stringify(ext) : null,
    criticalExtensionsJson: crit && Object.keys(crit).length > 0 ? JSON.stringify(crit) : null,
  };
}

export function encodeCanonicalRow(
  row: Record<string, unknown>,
  meta: { datasetId: string; epoch: number }
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    schema_version: CANONICAL_SCHEMA_VERSION_STR,
    dataset_id: meta.datasetId,
    epoch: meta.epoch,
    ...row,
  };
  const restored: Record<string, unknown> = {};
  if (typeof out.extensions_json === 'string' && out.extensions_json.trim()) {
    const parsed = parseJsonObjectField(out.extensions_json, 'extensions_json', 'export');
    if (parsed && isPlainObject(parsed[UNKNOWN_FIELDS_KEY])) {
      const unk = parsed[UNKNOWN_FIELDS_KEY] as Record<string, unknown>;
      const remainingUnk: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(unk)) {
        if (k in out) remainingUnk[k] = v;
        else restored[k] = v;
      }
      if (Object.keys(remainingUnk).length > 0) parsed[UNKNOWN_FIELDS_KEY] = remainingUnk;
      else delete parsed[UNKNOWN_FIELDS_KEY];
      out.extensions_json = Object.keys(parsed).length > 0 ? JSON.stringify(parsed) : null;
    }
  }
  out.extensions_json = out.extensions_json ?? null;
  out.critical_extensions_json = out.critical_extensions_json ?? null;
  return { ...out, ...restored };
}

export function encodeIdentityExportRow(
  row: Record<string, unknown>,
  meta: { datasetId: string; epoch: number }
): Record<string, unknown> {
  const aliases = Array.isArray(row.aliases)
    ? row.aliases
    : (typeof row.aliases_json === 'string' && row.aliases_json.trim() ? JSON.parse(row.aliases_json) : []);
  const canonical = encodeCanonicalRow(
    {
      identity_id: row.identity_id,
      owner_id: row.owner_id,
      kind: row.kind,
      canonical_name: row.canonical_name,
      label: row.canonical_name,
      status: row.status,
      merged_into_id: row.merged_into_id ?? null,
      aliases,
      aliases_json: typeof row.aliases_json === 'string' ? row.aliases_json : JSON.stringify(aliases),
      external_refs_json: typeof row.external_refs_json === 'string' ? row.external_refs_json : '[]',
      extensions_json: row.extensions_json ?? null,
      critical_extensions_json: row.critical_extensions_json ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
    meta
  );
  const cleanData: Record<string, unknown> = {
    identity_id: row.identity_id,
    owner_id: row.owner_id,
    kind: row.kind,
    canonical_name: row.canonical_name,
    status: row.status,
    merged_into_id: row.merged_into_id ?? null,
    aliases_json: canonical.aliases_json,
    external_refs_json: canonical.external_refs_json,
    extensions_json: canonical.extensions_json,
    critical_extensions_json: canonical.critical_extensions_json,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  return { ...canonical, table: 'identities', data: cleanData };
}

export function normalizeArchiveSensitivity(raw: unknown): string {
  return raw === 'public' || raw === 'work' || raw === 'private' || raw === 'sensitive'
    ? raw
    : 'private';
}
