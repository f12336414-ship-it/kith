const sharedRead = { lane: 'both', access: 'read' } as const;
const sharedAction = { lane: 'both', access: 'action' } as const;
const taskWrite = { lane: 'task', access: 'workspaceWrite' } as const;
const taskRead = { lane: 'task', access: 'read' } as const;
const taskAction = { lane: 'task', access: 'action' } as const;

// Registration, visibility, effect tracking and permission checks share this catalog.
export const INTERNAL_TOOLS = {
  kith_memory_search: sharedRead,
  kith_memory_save: taskWrite,
  kith_lesson_feedback: taskWrite,
  kith_dispatch_task: sharedAction,
  kith_inspect_task: sharedRead,
  kith_cancel_task: sharedAction,
  kith_read_skill: sharedRead,
  kith_save_skill: taskWrite,
  kith_schedule_wakeup: sharedAction,
  kith_request_login: sharedAction,
  kith_email_accounts: sharedRead,
  kith_email_list: sharedRead,
  kith_email_read: sharedRead,
  kith_context_search: sharedRead,
  kith_context_expand: sharedRead,
  kith_action_list: sharedRead,
  kith_action_reserve: taskAction,
  kith_action_finish: taskAction,
  kith_action_reconcile: { lane: 'task', access: 'confirm', reason: '核验并变更结果不确定的外发记录' },
  kith_platform_step: taskRead,
  kith_read_public_page: taskRead,
  kith_task_environment: taskRead,
  kith_hf_files: taskRead,
  kith_drive_connect: taskAction,
  kith_sandbox_exec: { lane: 'task', access: 'confirm', reason: '沙箱命令执行' },
  kith_send_email: { lane: 'task', access: 'confirm', reason: '向外部发送邮件' },
  kith_register_l2_tool: { lane: 'task', access: 'confirm', reason: '沙箱验证并安装工具' },
} as const;
export type InternalToolName = keyof typeof INTERNAL_TOOLS;

export class ApprovalConfigError extends Error {}

export const EDITABLE_RULES = {
  shellRead: ['allow', 'ask', 'deny'],
  workspaceWrite: ['allow', 'ask', 'deny'],
  unverifiedShell: ['redirect', 'ask', 'deny'],
} as const;
export type ApprovalRules = { [K in keyof typeof EDITABLE_RULES]: (typeof EDITABLE_RULES)[K][number] };
export interface ApprovalPolicy {
  defaults: ApprovalRules;
  scopes: Record<string, Partial<ApprovalRules>>;
}
export const DEFAULT_APPROVALS: ApprovalPolicy = {
  defaults: { shellRead: 'allow', workspaceWrite: 'allow', unverifiedShell: 'redirect' },
  scopes: {},
};
