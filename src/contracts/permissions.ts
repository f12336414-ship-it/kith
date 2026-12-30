const sharedRead = { lane: 'both', access: 'read' } as const;
const coordinatorRead = { lane: 'chat', access: 'read' } as const;
const coordinatorAction = { lane: 'chat', access: 'action' } as const;
const sharedAction = { lane: 'both', access: 'action' } as const;
const taskWrite = { lane: 'task', access: 'workspaceWrite' } as const;
const taskRead = { lane: 'task', access: 'read' } as const;
const taskAction = { lane: 'task', access: 'action' } as const;

// Registration, visibility, effect tracking and permission checks share this catalog.
export const INTERNAL_TOOLS = {
  kith_memory_search: sharedRead,
  kith_memory_recall: sharedRead,
  kith_memory_timeline: sharedRead,
  kith_memory_source: sharedRead,
  kith_memory_reflect: sharedRead,
  kith_memory_correct: { lane: 'task', access: 'guarded', category: 'memoryMutate', reason: '修订长期记忆' },
  kith_memory_forget: { lane: 'task', access: 'guarded', category: 'memoryMutate', reason: '遗忘并删除长期记忆' },
  kith_memory_save: { lane: 'both', access: 'workspaceWrite', category: 'memory' },
  kith_lesson_feedback: { ...taskWrite, category: 'memory' },
  kith_dispatch_task: sharedAction,
  kith_inspect_task: sharedRead,
  kith_cancel_task: sharedAction,
  kith_mission_create: coordinatorAction,
  kith_mission_status: coordinatorRead,
  kith_mission_cancel: coordinatorAction,
  kith_summon_temp_worker: taskAction,
  kith_workstream_create: coordinatorAction,
  kith_promote_temp_role: coordinatorAction,
  kith_read_skill: sharedRead,
  kith_save_skill: { ...taskWrite, category: 'skill' },
  kith_schedule_wakeup: coordinatorAction,
  kith_request_login: sharedAction,
  kith_email_accounts: sharedRead,
  kith_email_list: sharedRead,
  kith_email_read: sharedRead,
  kith_context_search: sharedRead,
  kith_context_expand: sharedRead,
  kith_action_list: sharedRead,
  kith_monitor_plan_list: coordinatorRead,
  kith_monitor_plan_save: coordinatorAction,
  kith_subscription_list: coordinatorRead,
  kith_subscription_save: coordinatorAction,
  kith_discovery_list: sharedRead,
  kith_discovery_detail: sharedRead,
  kith_discovery_fetch: { ...taskRead, category: 'publicRead' },
  kith_discovery_save: taskAction,
  kith_discovery_feedback: sharedAction,
  kith_notify_user: taskAction,
  kith_action_reserve: { ...taskAction, category: 'publish' },
  kith_action_finish: taskAction,
  kith_action_reconcile: { lane: 'task', access: 'guarded', category: 'receipt' },
  kith_platform_step: taskRead,
  kith_read_public_page: { ...taskRead, category: 'publicRead' },
  kith_task_environment: taskRead,
  kith_site_credential_check: sharedRead,
  kith_hf_files: { ...taskRead, category: 'publicRead' },
  kith_drive_connect: { ...taskAction, category: 'helper' },
  kith_sandbox_exec: { lane: 'task', access: 'guarded', category: 'sandbox', reason: '沙箱命令执行' },
  kith_sandbox_provision: { lane: 'task', access: 'guarded', category: 'install', reason: '按白名单配方构建并校验隔离沙箱运行时' },
  kith_send_email: { lane: 'task', access: 'guarded', category: 'mail', reason: '向外部发送邮件' },
  kith_csdn_publish: { lane: 'task', access: 'guarded', category: 'publish', reason: '通过受控 CSDN 适配器保存草稿或发布文章' },
  kith_register_l2_tool: { lane: 'task', access: 'guarded', category: 'install', reason: '沙箱验证并安装工具' },
} as const;
export type InternalToolName = keyof typeof INTERNAL_TOOLS;

export class ApprovalConfigError extends Error {}

export const NOTIFICATIONS = ['push', 'inbox', 'digest'] as const;
export type NotificationMode = typeof NOTIFICATIONS[number];
export type PermissionMode = 'allow' | 'ask' | 'deny' | 'redirect';

function operation(label: string, impact: string, initial: PermissionMode, target = false) {
  return { label, impact, initial, target };
}

// Internal operation classification and fixed safe defaults, NOT a user's permission matrix.
export const RULES = {
  shellRead: operation('已验证的只读命令', '查询目录、磁盘、Git 历史等，不写入文件。', 'allow'),
  publicRead: operation('受控公开查询', '通过受控读取能力浏览资料。', 'allow', true),
  helper: operation('管理授权辅助进程', '仅启动受控授权助手；真实登录仍需要本人操作。', 'allow'),
  unverifiedShell: operation('无法验证的脚本', '原脚本不执行，改用受控读取或隔离执行。', 'redirect'),
  desktopControl: operation('桌面控制', '本次任务挂载桌面控制，具体外部动作仍须确认。', 'ask'),
  externalTool: operation('外部工具操作', '调用未经受控适配器验证的外部工具。', 'ask'),
  workspaceWrite: operation('工作区文件写入', '在已授权目录创建或修改工作产物。', 'allow'),
  progress: operation('更新工位进度', '只更新本工位档案正文。', 'allow'),
  memory: operation('写入记忆与经验', '保存新增记忆及经验记录。', 'allow'),
  memoryMutate: operation('修订或遗忘长期记忆', '修订版本或永久删除/墓碑化来源记录。', 'ask'),
  skill: operation('保存或更新技能', '会改变后续任务能力。', 'ask'),
  deleteFile: operation('删除工作区文件', '删除已授权工作区内部文件。', 'ask'),
  receipt: operation('核实已发布', '人工确认待核实的旧外部记录；受控适配器真实回执不需此审批。', 'ask', true),
  unlock: operation('解除防重复发布限制', '标记明确未发出，允许重新尝试。', 'ask', true),
  publish: operation('发布新内容', '申请防重占位，不是自动发布授权。', 'ask', true),
  draft: operation('保存平台草稿', '申请平台草稿操作防重占位。', 'ask', true),
  reply: operation('回复评论', '申请回复操作防重占位。', 'ask', true),
  mail: operation('发送邮件', '受控业务委托，或核对完整邮件后的单次批准。', 'ask', true),
  budget: operation('追加工具预算', '追加本轮有限调用次数。', 'ask'),
  sandbox: operation('沙箱执行', '执行未经业务适配器验证的隔离脚本。', 'ask'),
  install: operation('安装工具', '沙箱验证并注册新工具。', 'ask'),
  outside: operation('工作区外访问', '访问授权目录之外或无法确认位置的文件。', 'ask'),
  restricted: operation('危险命令与外部操作', '系统变更或未经适配器约束的高风险行为。', 'ask'),
  siteCredential: operation('托管站点凭据注入', '本次任务临时最小权限挂载凭据，不代表批准后续外发。', 'ask'),
  protected: operation('系统保护', '凭据、管理端口、看门狗、跨工位档案等操作不可授权。', 'deny'),
};

export type RuleId = keyof typeof RULES;
export type Rule = RuleId | 'read' | 'action';
export interface RuleTarget { scopeId: string; platform?: string; account?: string }
/** Notification routing carries absolutely no execution authority. */
export interface ApprovalNotice {
  rule: RuleId;
  mode: NotificationMode;
  scopeId?: string;
  platform?: string;
  account?: string;
}
export const PUBLISH_RULES = ['publish', 'reply'];

export interface PermissionFacts extends RuleTarget {
  rules: Rule[];
  full?: boolean;
  limited?: boolean;
  readOnly?: boolean;
  denyPlatformWrites?: boolean;
  ephemeralWorker?: boolean;
}
export interface RuleMatch {
  rule: Rule;
  decision: PermissionMode;
  source: string;
  notification: NotificationMode;
  notificationSource: string;
}
export interface ApprovalExplanation extends RuleMatch, RuleTarget {
  mailReview?: import('./mail-mandates.js').MailDecision['review'];
  csdnReview?: import('./csdn-mandates.js').CsdnDecision['review'];
  label: string;
  impact: string;
  reason: string;
}
export type Grant = 'once';
export interface PermissionEntry extends PermissionFacts, RuleMatch {
  taskId: string;
  time: string;
  reason: string;
  approvalId?: string;
  outcome?: string;
  estimated?: boolean;
  actor?: string;
  constraintId?: string;
  scopeKey?: string;
  actionKey?: string;
  sourceText?: string;
}
export interface PermissionJournal {
  append(entry: PermissionEntry): void;
  recent(limit: number): PermissionEntry[];
}
