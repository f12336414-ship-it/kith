export type MemorySensitivity = 'public' | 'private' | 'sensitive';
export type MemoryIngestMode = 'live' | 'backfill';

export interface MemoryDatasetLineage {
  datasetId: string;
  epoch: number;
  generationId: string;
}

export interface MemoryLineageFields {
  datasetId?: string;
  epoch?: number;
  generationId?: string;
}

export interface MemorySyncLineageState extends MemoryLineageFields {
  cursorSeq: number;
}

export interface MemoryEpochMismatchInfo {
  datasetId: string;
  epoch: number;
  generationId: string;
  committedSeq: number;
}

export class MemoryHttpError extends Error {
  constructor(message: string, readonly statusCode: number, readonly code?: string) {
    super(message);
    this.name = 'MemoryHttpError';
  }

  get retryable(): boolean {
    return this.statusCode === 0 || this.statusCode === 408 || this.statusCode === 429 || this.statusCode >= 500;
  }
}

export class MemoryEpochMismatchError extends MemoryHttpError {
  readonly datasetId: string;
  readonly epoch: number;
  readonly generationId: string;
  readonly committedSeq: number;

  constructor(info: MemoryEpochMismatchInfo, message?: string) {
    super(
      message || `Memory epoch mismatch (dataset=${info.datasetId}, epoch=${info.epoch}, generation=${info.generationId})`,
      409,
      'EPOCH_MISMATCH',
    );
    this.name = 'MemoryEpochMismatchError';
    this.datasetId = info.datasetId;
    this.epoch = info.epoch;
    this.generationId = info.generationId;
    this.committedSeq = info.committedSeq;
  }

  get lineage(): MemoryDatasetLineage {
    return { datasetId: this.datasetId, epoch: this.epoch, generationId: this.generationId };
  }
}

export function isEpochMismatchError(err: unknown): err is MemoryEpochMismatchError {
  if (err instanceof MemoryEpochMismatchError) return true;
  if (!err || typeof err !== 'object') return false;
  const e = err as Record<string, unknown>;
  return e.statusCode === 409 && e.code === 'EPOCH_MISMATCH' && typeof e.generationId === 'string';
}

export function normalizeMemorySensitivity(raw: unknown): MemorySensitivity | undefined {
  if (raw === 'public' || raw === 'private' || raw === 'sensitive') return raw;
  if (raw === 'work') return 'private';
  return undefined;
}

export function extractLineageFields(raw?: MemoryLineageFields | null): MemoryLineageFields {
  if (!raw) return {};
  const out: MemoryLineageFields = {};
  if (typeof raw.datasetId === 'string' && raw.datasetId.trim()) out.datasetId = raw.datasetId.trim();
  if (typeof raw.epoch === 'number' && Number.isSafeInteger(raw.epoch) && raw.epoch >= 1) out.epoch = raw.epoch;
  if (typeof raw.generationId === 'string' && raw.generationId.trim()) out.generationId = raw.generationId.trim();
  return out;
}

export function hasAnyLineage(raw?: MemoryLineageFields | null): boolean {
  if (!raw) return false;
  return Boolean(
    (typeof raw.datasetId === 'string' && raw.datasetId.trim())
    || (typeof raw.epoch === 'number' && Number.isSafeInteger(raw.epoch) && raw.epoch >= 1)
    || (typeof raw.generationId === 'string' && raw.generationId.trim())
  );
}

export function lineagesDiffer(
  prev?: MemoryLineageFields | null,
  next?: MemoryLineageFields | null,
): boolean {
  const a = extractLineageFields(prev);
  const b = extractLineageFields(next);
  if (a.datasetId && b.datasetId && a.datasetId !== b.datasetId) return true;
  if (a.epoch !== undefined && b.epoch !== undefined && a.epoch !== b.epoch) return true;
  if (a.generationId && b.generationId && a.generationId !== b.generationId) return true;
  return false;
}

export function mergeLineage(
  prev?: MemoryLineageFields | null,
  next?: MemoryLineageFields | null,
): MemoryLineageFields {
  const a = extractLineageFields(prev);
  const b = extractLineageFields(next);
  if (!hasAnyLineage(b)) return a;
  if (lineagesDiffer(a, b)) return b;
  return {
    ...(a.datasetId || b.datasetId ? { datasetId: b.datasetId ?? a.datasetId } : {}),
    ...(a.epoch !== undefined || b.epoch !== undefined ? { epoch: b.epoch ?? a.epoch } : {}),
    ...(a.generationId || b.generationId ? { generationId: b.generationId ?? a.generationId } : {}),
  };
}

export function toDatasetLineage(raw?: MemoryLineageFields | null): MemoryDatasetLineage {
  const l = extractLineageFields(raw);
  return {
    datasetId: l.datasetId ?? '',
    epoch: l.epoch ?? 1,
    generationId: l.generationId ?? '',
  };
}
