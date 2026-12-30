import type { Rule } from './permissions.js';

export type ActionOperation =
  | 'mail.send'
  | 'csdn.draft'
  | 'csdn.publish'
  | 'browser.read'
  | 'browser.write'
  | 'shell.read'
  | 'shell.exec'
  | 'sandbox.exec'
  | 'file.read'
  | 'file.write'
  | 'file.delete'
  | 'mcp.external'
  | 'internal.read'
  | 'internal.action'
  | 'internal.guarded';

export type ActionGrantableOperation = 'mail.send' | 'csdn.draft' | 'csdn.publish';

export type ActionSideEffectKind = 'none' | 'local' | 'external' | 'unknown';

/**
 * Host-constructed canonical action description.
 * `verifiable` and `grantable` are strictly determined by trusted host adapters
 * and NEVER accepted from model-controlled tool inputs.
 */
export interface ActionIntent {
  operation: ActionOperation;
  verifiable: boolean;
  grantable: boolean;
  sideEffect: ActionSideEffectKind;
  scopeId: string;
  platform?: string;
  account?: string;
  target?: string;
  digest?: string;
  rules: Rule[];
}

const GRANTABLE_OPERATIONS: ReadonlySet<ActionOperation> = new Set<ActionOperation>([
  'mail.send',
  'csdn.draft',
  'csdn.publish',
]);

export function isGrantableOperation(op: ActionOperation): op is ActionGrantableOperation {
  return GRANTABLE_OPERATIONS.has(op);
}
