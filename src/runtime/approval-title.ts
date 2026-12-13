import path from 'node:path';
import type { PermissionRequest } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';
import { extractCommandText, extractTargetPaths, internalToolName } from './permission-policy.js';

export function formatApprovalTitle(reason: string, req: PermissionRequest, workspaceDir?: string): string {
  const tool = internalToolName(req.toolName);
  const raw = req.rawInput as Record<string, unknown> | undefined;
  let label = extractCommandText(req);
  if (tool === 'kith_sandbox_exec' && typeof raw?.workDir === 'string') {
    const dir = workspaceDir && path.isAbsolute(raw.workDir) ? path.relative(workspaceDir, raw.workDir) : raw.workDir;
    label = `${raw.allowNetwork ? 'net=ON' : 'net=OFF'} | dir=${dir.replace(/\\/g, '/')} | ${label}`;
  } else if (tool === 'kith_send_email') {
    const recipients = ['to', 'cc'].flatMap((field) => Array.isArray(raw?.[field]) ? raw[field].map(String) : []);
    if (Array.isArray(raw?.bcc) && raw.bcc.length) recipients.push('密送 ' + raw.bcc.length + ' 人');
    label = `${String(raw?.account ?? '默认邮箱')} → ${recipients.join(', ')} | 主题: ${String(raw?.subject ?? '')}`;
  } else if (tool === 'kith_action_reconcile') {
    label = [raw?.actionId, raw?.status, raw?.note].join(' · ');
  } else if (tool === 'kith_register_l2_tool') {
    label = `${String(raw?.toolName ?? '')}/${String(raw?.scriptFilename ?? '')} | ${String(raw?.testCommand ?? '')}`;
  } else if (req.kind && ['edit', 'move', 'delete', 'read', 'search'].includes(req.kind)) {
    label = extractTargetPaths(req) || label;
  }
  return `[${reason}] ${redactSecrets(label).replace(/\s+/g, ' ').trim().slice(0, 180)}`;
}
