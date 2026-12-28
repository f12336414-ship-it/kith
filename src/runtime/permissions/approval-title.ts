import path from 'node:path';
import type { PermissionRequest } from '../../contracts/types.js';
import { redactSecrets } from '../../kernel/dlp.js';
import { extractCommandText, extractTargetPaths, internalToolName } from './permission-policy.js';

export function approvalToolName(req: PermissionRequest): string {
  return /^[\w.:-]{1,100}$/.test(req.toolName) ? redactSecrets(req.toolName) : 'shell';
}

export function formatApprovalTitle(reason: string, req: PermissionRequest, workspaceDir?: string): string {
  const tool = internalToolName(req.toolName);
  const raw = req.rawInput as Record<string, unknown> | undefined;
  let label = extractCommandText(req);
  if (tool === 'kith_sandbox_exec' && typeof raw?.workDir === 'string') {
    const dir = workspaceDir && path.isAbsolute(raw.workDir) ? path.relative(workspaceDir, raw.workDir) : raw.workDir;
    const rt = typeof raw.runtime === 'string' && raw.runtime.trim() ? ` | runtime=${raw.runtime.trim()}` : '';
    label = `${raw.allowNetwork ? 'net=ON' : 'net=OFF'}${rt} | dir=${dir.replace(/\\/g, '/')} | ${label}`;
  } else if (tool === 'kith_sandbox_provision') {
    label = `profile=${String(raw?.profile ?? '')} | default=${raw?.setAsDefault !== false ? 'yes' : 'no'}`;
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

export function formatApprovalNotification(approvalId: string, taskTitle: string, approvalTitle: string, needsMailPreview = false): string {
  const cleanTask = redactSecrets(String(taskTitle ?? '')).replace(/\s+/g, ' ').trim().slice(0, 80);
  const cleanOp = redactSecrets(String(approvalTitle ?? '')).replace(/\s+/g, ' ').trim().slice(0, 220);
  return [
    `审批编号：${approvalId}`,
    `操作内容：${cleanOp}`,
    `所属任务：${cleanTask}`,
    needsMailPreview ? '请到已配对的 Kith 网页核对完整邮件草稿后确认；回复「拒绝」可取消。' : `回复「确认」同意执行，回复「拒绝」取消（多条待审时回复「确认 ${approvalId}」或「拒绝 ${approvalId}」）。`,
  ].join('\n');
}
