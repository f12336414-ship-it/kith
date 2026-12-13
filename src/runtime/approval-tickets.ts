import { createHash } from 'node:crypto';
import type { PermissionRequest } from '../contracts/types.js';
import { stableJson } from '../kernel/stable-json.js';
import { internalToolName } from './permission-policy.js';
import { resolveSafeSandboxWorkDir } from './permission-paths.js';

// One provider preflight may authorize exactly one matching internal invocation.
export class ApprovalTickets {
  private readonly tickets = new Map<string, number[]>();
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
    const raw = req.rawInput as Record<string, unknown>;
    let input = raw;
    if (tool === 'kith_sandbox_exec') {
      const workDir = typeof raw.workDir === 'string' ? raw.workDir : undefined;
      try {
        input = {
          ...raw, workDir: this.workspaceDir ? resolveSafeSandboxWorkDir(this.workspaceDir, workDir, 'sandbox/tool-exec') : workDir,
          allowNetwork: Boolean(raw.allowNetwork),
        };
      } catch {
        return undefined;
      }
    }
    return `${taskId}\0${tool}\0${createHash('sha256').update(stableJson(input)).digest('hex')}`;
  }
  issue(key: string): void {
    const now = Date.now();
    for (const [k, issued] of this.tickets) {
      if (issued.every((expiry) => expiry <= now)) this.tickets.delete(k);
    }
    this.tickets.set(key, [...(this.tickets.get(key) ?? []), now + 30_000]);
  }
  consume(key: string): boolean {
    const valid = (this.tickets.get(key) ?? []).filter((expiry) => expiry > Date.now());
    if (valid.length > 1) this.tickets.set(key, valid.slice(1));
    else this.tickets.delete(key);
    return valid.length > 0;
  }
}
