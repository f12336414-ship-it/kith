import { createHash } from 'node:crypto';
import type { PermissionRequest } from '../../contracts/types.js';
import { stableJson } from '../../kernel/stable-json.js';
import { internalToolName } from './permission-policy.js';
import { resolveSafeSandboxWorkDir } from './permission-paths.js';

const SCHEMA_KEYS: Partial<Record<string, readonly string[]>> = {
  kith_action_reserve: ['platform', 'account', 'actionType', 'content', 'title', 'mediaKeys', 'targetHint', 'targetKey'],
  kith_action_reconcile: ['actionId', 'status', 'note', 'externalId', 'externalUrl'],
  kith_sandbox_exec: ['workDir', 'command', 'timeoutMs', 'allowNetwork', 'runtime'],
  kith_sandbox_provision: ['profile', 'setAsDefault'],
  kith_send_email: ['account', 'accountId', 'to', 'cc', 'bcc', 'subject', 'text', 'html', 'replyTo', 'attachments'],
  kith_csdn_publish: ['account', 'operation', 'title', 'markdownContent', 'tags', 'categories', 'description', 'publishIntentId', 'articleId'],
  kith_register_l2_tool: ['toolName', 'scriptFilename', 'scriptContent', 'testCommand'],
};

function pickSchemaKeys(tool: string, raw: Record<string, unknown>): Record<string, unknown> {
  const keys = SCHEMA_KEYS[tool];
  if (!keys) return raw;
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (Object.hasOwn(raw, k) && raw[k] !== undefined) out[k] = raw[k];
  }
  return out;
}

function canonicalInputForRequest(req: PermissionRequest, workspaceDir?: string): unknown {
  const tool = internalToolName(req.toolName);
  if (!tool || !req.rawInput || typeof req.rawInput !== 'object' || Array.isArray(req.rawInput)) {
    return req.rawInput;
  }
  const raw = req.rawInput as Record<string, unknown>;
  const input = pickSchemaKeys(tool, raw);
  if (tool === 'kith_sandbox_exec') {
    const workDir = typeof input.workDir === 'string' ? input.workDir : undefined;
    return {
      ...input,
      workDir: workspaceDir ? resolveSafeSandboxWorkDir(workspaceDir, workDir, 'sandbox/tool-exec') : workDir,
      allowNetwork: Boolean(input.allowNetwork),
    };
  }
  if (tool === 'kith_sandbox_provision') {
    return { ...input, setAsDefault: input.setAsDefault !== false };
  }
  return input;
}

export function canonicalApprovalDigest(
  toolName: string,
  rule: string,
  targetKey: string,
  req: PermissionRequest,
  workspaceDir?: string,
): string | undefined {
  if (req.rawInput === undefined) return undefined;
  let canonicalInput: unknown;
  try {
    canonicalInput = canonicalInputForRequest(req, workspaceDir);
  } catch {
    return undefined;
  }
  return createHash('sha256')
    .update(stableJson({ toolName, rule, targetKey, input: canonicalInput }))
    .digest('hex');
}

// One provider preflight may authorize exactly one matching internal invocation.
export class ApprovalTickets {
  private readonly tickets = new Map<string, Array<{expires: number; approvalId: string}>>();
  constructor(private readonly workspaceDir?: string) {}

  clear(taskId?: string): void {
    if (!taskId) return this.tickets.clear();
    for (const key of this.tickets.keys()) {
      if (key.startsWith(`${taskId}\0`)) this.tickets.delete(key);
    }
  }

  key(taskId: string, req: PermissionRequest): string | undefined {
    const tool = internalToolName(req.toolName);
    if (!tool || !req.rawInput || typeof req.rawInput !== 'object' || Array.isArray(req.rawInput)) return undefined;
    let input: unknown;
    try {
      input = canonicalInputForRequest(req, this.workspaceDir);
    } catch {
      return undefined;
    }
    return `${taskId}\0${tool}\0${createHash('sha256').update(stableJson(input)).digest('hex')}`;
  }
  issue(key: string, approvalId = 'once'): void {
    const now = Date.now();
    for (const [k, issued] of this.tickets) {
      if (issued.every(t => t.expires <= now)) this.tickets.delete(k);
    }
    this.tickets.set(key, [...(this.tickets.get(key) ?? []), { expires: now + 30_000, approvalId }]);
  }
  consume(key: string): boolean { return Boolean(this.consumeReceipt(key)); }
  consumeReceipt(key: string): string | undefined {
    const valid = (this.tickets.get(key) ?? []).filter(t => t.expires > Date.now());
    if (valid.length > 1) this.tickets.set(key, valid.slice(1));
    else this.tickets.delete(key);
    return valid[0]?.approvalId;
  }
}
