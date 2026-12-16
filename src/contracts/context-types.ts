export const DEFAULT_CHAT_SCOPE = 'main';

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VALID_TEMP_SCOPE_RE = /^tmp:[a-z0-9._-]{1,64}$/i;

export function tempWorkerScopeId(nodeId: string): string {
  const clean = nodeId.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 60);
  return clean ? `tmp:${clean}` : DEFAULT_CHAT_SCOPE;
}

export function isTempScopeId(scopeId?: string): boolean {
  return typeof scopeId === 'string' && VALID_TEMP_SCOPE_RE.test(scopeId.trim());
}

export function workstreamScopeId(slug: string): string {
  const clean = slug.trim().replace(/\.md$/i, '').toLowerCase();
  return clean && VALID_SLUG_RE.test(clean) ? `ws:${clean}` : DEFAULT_CHAT_SCOPE;
}

export function parseWorkstreamScopeSlug(scopeId?: string): string | undefined {
  if (!scopeId) return undefined;
  const trimmed = scopeId.trim().toLowerCase();
  if (!trimmed.startsWith('ws:')) return undefined;
  const slug = trimmed.slice(3).trim();
  return slug && VALID_SLUG_RE.test(slug) ? slug : undefined;
}

export function normalizeScopeId(raw?: string): string {
  if (!raw || typeof raw !== 'string') return DEFAULT_CHAT_SCOPE;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === DEFAULT_CHAT_SCOPE) return DEFAULT_CHAT_SCOPE;
  const wsSlug = parseWorkstreamScopeSlug(trimmed);
  if (wsSlug) return `ws:${wsSlug}`;
  if (isTempScopeId(trimmed)) return trimmed.toLowerCase();
  return DEFAULT_CHAT_SCOPE;
}

export interface ScopeContextState {
  constraints?: string[];
  scopeId: string;
  summaryText: string;
  summaryUpToMsgId?: string;
  windowStartAt?: string;
  updatedAt: string;
}

export interface ContextSearchInput {
  query: string;
  scopeId?: string;
  allScopes?: boolean;
  beforeIso?: string;
  limit?: number;
}

export interface ContextSearchHit {
  id: string;
  scopeId: string;
  role: 'user' | 'assistant' | 'system';
  snippet: string;
  artifactPath?: string;
  createdAt: string;
}

export interface ContextExpandInput {
  scopeId?: string;
  offset?: number;
  messageId: string;
  around?: number;
}

export interface ContextExpandResult {
  found: boolean;
  target?: {
    id: string;
    scopeId: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    artifactPath?: string;
    nextOffset?: number;
    artifactContent?: string;
    createdAt: string;
  };
  neighbors?: Array<{
    id: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    createdAt: string;
  }>;
}

export interface ChatScopeSummary {
  scopeId: string;
  kind: 'main' | 'workstream';
  title: string;
  status?: string;
  nextStep?: string;
  messageCount: number;
  lastMessageAt?: string;
  hasSummary: boolean;
  summaryUpdatedAt?: string;
  active?: boolean;
}

export interface CompactScopeResult {
  ok: boolean;
  scopeId: string;
  compactedMessages: number;
  keptMessages: number;
  summaryText: string;
  updatedAt: string;
}

export interface ContextLookupPort {
  searchContext(input: ContextSearchInput): Promise<{
    scopeId: string;
    scannedBounded: boolean;
    hits: ContextSearchHit[];
  }>;
  expandContext(input: ContextExpandInput): Promise<ContextExpandResult>;
}
