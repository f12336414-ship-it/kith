import {
  DEFAULT_CHAT_SCOPE,
  normalizeScopeId,
  type ContextExpandInput,
  type ContextExpandResult,
  type ContextSearchHit,
  type ContextSearchInput,
} from '../../contracts/context-types.js';
import type { MaintenancePort, MessageRepo } from '../../contracts/ports.js';
import { redactSecrets } from '../../kernel/dlp.js';

export async function runContextSearch(
  messageRepo: MessageRepo,
  activeScopeId: string,
  input: ContextSearchInput
): Promise<{ scopeId: string; scannedBounded: boolean; hits: ContextSearchHit[] }> {
  const scopeId = input.allScopes ? undefined : normalizeScopeId(input.scopeId ?? activeScopeId);
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 10), 1), 30);
  const rows = messageRepo.searchMessages
    ? messageRepo.searchMessages({
        query: input.query,
        scopeId,
        beforeIso: input.beforeIso,
        limit,
        shortScanLimit: 512,
      })
    : [];

  const scannedBounded = input.query.trim().split(/\s+/).some((t) => t.length < 3);
  const hits: ContextSearchHit[] = rows.map((m) => ({
    id: m.id,
    scopeId: m.scopeId ?? DEFAULT_CHAT_SCOPE,
    role: m.role,
    snippet: `[历史引用 · ${m.createdAt.slice(0, 16).replace('T', ' ')}] ${redactSecrets(m.content).slice(0, 260)}`,
    artifactPath: m.artifactPath,
    createdAt: m.createdAt,
  }));
  return { scopeId: scopeId ?? 'all', scannedBounded, hits };
}

export async function runContextExpand(
  messageRepo: MessageRepo,
  maintenance: MaintenancePort,
  input: ContextExpandInput
): Promise<ContextExpandResult> {
  const target = messageRepo.getById?.(input.messageId);
  if (!target || normalizeScopeId(input.scopeId) !== (target.scopeId ?? DEFAULT_CHAT_SCOPE)) return { found: false };
  const neighbors = messageRepo.listAround?.(input.messageId, input.around ?? 1) ?? [];
  let artifactContent: string | undefined;
  let nextOffset: number | undefined;
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  if (target.artifactPath) {
    const rawArt = maintenance.readArtifact(target.artifactPath);
    if (rawArt) {
      const safe = redactSecrets(rawArt);
      artifactContent = safe.slice(offset, offset + 4000);
      if (offset + 4000 < safe.length) nextOffset = offset + 4000;
    }
  }
  return {
    found: true,
    target: {
      id: target.id,
      scopeId: target.scopeId ?? DEFAULT_CHAT_SCOPE,
      role: target.role,
      content: `[历史引用 · ${target.createdAt.slice(0, 16).replace('T', ' ')}] ${redactSecrets(target.content)}`,
      artifactPath: target.artifactPath,
      ...(artifactContent ? { artifactContent, nextOffset } : {}),
      createdAt: target.createdAt,
    },
    neighbors: neighbors.map((n) => ({
      id: n.id,
      role: n.role,
      content: redactSecrets(n.content),
      createdAt: n.createdAt,
    })),
  };
}
