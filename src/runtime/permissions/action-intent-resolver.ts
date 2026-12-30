import { isGrantableOperation, type ActionIntent, type ActionOperation, type ActionSideEffectKind } from '../../contracts/action-intent.js';
import { INTERNAL_TOOLS, type InternalToolName, type Rule } from '../../contracts/permissions.js';
import type { PermissionRequest } from '../../contracts/types.js';
import { MANAGED_BROWSER_SERVERS, parseToolIdentifier } from './permission-match.js';

const NON_EFFECT_RULES = new Set<Rule>(['read', 'shellRead', 'publicRead', 'budget']);
const LOCAL_EFFECT_RULES = new Set<Rule>(['workspaceWrite', 'progress', 'memory', 'memoryMutate', 'skill', 'deleteFile', 'outside']);

export interface ResolveActionIntentInput {
  req: PermissionRequest;
  tool?: InternalToolName;
  rules: Rule[];
  scopeId: string;
  platform?: string;
  account?: string;
  trustedReadBrowser?: boolean;
  trustedMemoryMcp?: boolean;
}

function classifyOperation(input: ResolveActionIntentInput): {
  operation: ActionOperation;
  verifiable: boolean;
  sideEffect: ActionSideEffectKind;
} {
  const { req, tool, rules, trustedReadBrowser, trustedMemoryMcp } = input;
  const raw = req.rawInput && typeof req.rawInput === 'object' && !Array.isArray(req.rawInput)
    ? (req.rawInput as Record<string, unknown>)
    : undefined;

  if (tool === 'kith_send_email') {
    return { operation: 'mail.send', verifiable: true, sideEffect: 'external' };
  }
  if (tool === 'kith_csdn_publish') {
    const op: ActionOperation = raw?.operation === 'csdn.draft' ? 'csdn.draft' : 'csdn.publish';
    return { operation: op, verifiable: true, sideEffect: 'external' };
  }
  if (tool === 'kith_sandbox_exec') {
    return { operation: 'sandbox.exec', verifiable: false, sideEffect: 'external' };
  }
  if (tool) {
    const access = INTERNAL_TOOLS[tool].access;
    if (access === 'read') return { operation: 'internal.read', verifiable: true, sideEffect: 'none' };
    if (access === 'workspaceWrite') return { operation: 'file.write', verifiable: true, sideEffect: 'local' };
    if (access === 'guarded') return { operation: 'internal.guarded', verifiable: true, sideEffect: 'external' };
    const sideEffect: ActionSideEffectKind = rules.every((r) => NON_EFFECT_RULES.has(r))
      ? 'none'
      : rules.some((r) => r === 'publish' || r === 'draft' || r === 'reply' || r === 'mail' || r === 'unlock' || r === 'receipt')
        ? 'external'
        : 'local';
    return { operation: 'internal.action', verifiable: true, sideEffect };
  }

  const parsed = parseToolIdentifier(req.toolName);
  const isBrowser = Boolean(parsed?.tool.startsWith('browser_') || (parsed?.server && MANAGED_BROWSER_SERVERS.has(parsed.server)));
  if (isBrowser) {
    if (trustedReadBrowser) return { operation: 'browser.read', verifiable: true, sideEffect: 'none' };
    // Raw browser writes are NEVER verifiable/grantable as a durable mandate.
    return { operation: 'browser.write', verifiable: false, sideEffect: 'external' };
  }
  if (trustedMemoryMcp) {
    const sideEffect: ActionSideEffectKind = rules.includes('memory') ? 'local' : 'none';
    return { operation: sideEffect === 'none' ? 'internal.read' : 'internal.action', verifiable: true, sideEffect };
  }
  if (parsed?.server) {
    // Arbitrary third-party MCP tools are NEVER verifiable/grantable as a durable mandate.
    return { operation: 'mcp.external', verifiable: false, sideEffect: 'unknown' };
  }

  if (rules.includes('budget')) return { operation: 'internal.action', verifiable: true, sideEffect: 'none' };
  if (rules.includes('shellRead') && rules.every((r) => NON_EFFECT_RULES.has(r))) {
    return { operation: 'shell.read', verifiable: true, sideEffect: 'none' };
  }
  if (rules.includes('deleteFile')) return { operation: 'file.delete', verifiable: true, sideEffect: 'local' };
  if (rules.includes('workspaceWrite') && rules.every((r) => LOCAL_EFFECT_RULES.has(r) || NON_EFFECT_RULES.has(r))) {
    return { operation: 'file.write', verifiable: true, sideEffect: 'local' };
  }
  if (rules.every((r) => NON_EFFECT_RULES.has(r))) {
    return { operation: 'file.read', verifiable: true, sideEffect: 'none' };
  }
  if (rules.includes('unverifiedShell') || rules.includes('restricted') || rules.includes('outside')) {
    return { operation: 'shell.exec', verifiable: false, sideEffect: 'external' };
  }
  return { operation: 'mcp.external', verifiable: false, sideEffect: 'unknown' };
}

/**
 * Construct the host-owned canonical ActionIntent for a permission request.
 * Never reads or trusts model-provided `verifiable`, `grantable`, or `sideEffect` properties.
 */
export function resolveActionIntent(input: ResolveActionIntentInput): ActionIntent {
  const { operation, verifiable, sideEffect } = classifyOperation(input);
  return {
    operation,
    verifiable,
    grantable: verifiable && isGrantableOperation(operation),
    sideEffect,
    scopeId: input.scopeId,
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.account ? { account: input.account } : {}),
    rules: [...input.rules],
  };
}
