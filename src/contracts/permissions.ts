const sharedRead = { lane: 'both', access: 'read' } as const;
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
  kith_memory_save: { ...taskWrite, category: 'memory' },
  kith_lesson_feedback: { ...taskWrite, category: 'memory' },
  kith_dispatch_task: sharedAction,
  kith_inspect_task: sharedRead,
  kith_cancel_task: sharedAction,
  kith_mission_create: sharedAction,
  kith_mission_status: sharedRead,
  kith_mission_cancel: sharedAction,
  kith_summon_temp_worker: taskAction,
  kith_workstream_create: { ...taskWrite, category: 'memory' },
  kith_promote_temp_role: sharedAction,
  kith_read_skill: sharedRead,
  kith_save_skill: { ...taskWrite, category: 'skill' },
  kith_schedule_wakeup: sharedAction,
  kith_request_login: sharedAction,
  kith_email_accounts: sharedRead,
  kith_email_list: sharedRead,
  kith_email_read: sharedRead,
  kith_context_search: sharedRead,
  kith_context_expand: sharedRead,
  kith_action_list: sharedRead,
  kith_monitor_plan_list: sharedRead,
  kith_monitor_plan_save: taskAction,
  kith_subscription_list: sharedRead,
  kith_subscription_save: taskAction,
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
  kith_register_l2_tool: { lane: 'task', access: 'guarded', category: 'install', reason: '沙箱验证并安装工具' },
} as const;
export type InternalToolName = keyof typeof INTERNAL_TOOLS;

export class ApprovalConfigError extends Error {}

const normal = ['allow', 'ask', 'deny'] as const;
const shellChoices = ['redirect', 'allow', 'ask', 'deny'] as const;
export const NOTIFICATIONS = ['push', 'inbox', 'digest'] as const;
export type NotificationMode = typeof NOTIFICATIONS[number];
export type PermissionMode = 'allow' | 'ask' | 'deny' | 'redirect';

function category<const T extends readonly PermissionMode[]>(
  group: string, label: string, impact: string, choices: T, initial: T[number], target = false,
) {
  return { group, label, impact, choices, initial, target };
}

const tools = '命令与工具';
const files = '文件与记忆';
const external = '外发与回执';
const fixed = '强制规则';
export const RULES = {
  shellRead: category(tools, '已验证的只读命令', '查询目录、磁盘、Git 历史等，不写入文件。', normal, 'allow'),
  publicRead: category(tools, '受控公开查询', '读取公开文章、作者资料或公开模型文件列表。', normal, 'allow', true),
  helper: category(tools, '管理授权辅助进程', '仅限受控的云盘授权工具。真实登录仍需本人操作。', normal, 'allow'),
  unverifiedShell: category(tools, '无法验证的脚本', '换方案会拦截原脚本，引导任务改用受控工具。', shellChoices, 'redirect'),
  desktopControl: category(tools, '桌面控制', '本次任务可以读取屏幕并操作键盘、鼠标。默认每次挂载前需确认。', normal, 'ask'),
  externalTool: category(tools, '外部工具执行命令', '第三方工具请求执行命令，或执行范围无法核实。', normal, 'ask'),
  workspaceWrite: category(files, '工作区文件写入', '生成或修改草稿、工作产物。也是未单独设置的记忆和技能的上限。', normal, 'allow'),
  progress: category(files, '更新工位进度', '只允许更新本工位档案正文。', normal, 'allow'),
  memory: category(files, '写入记忆与经验', '保存记忆、经验或调整经验反馈。', normal, 'allow'),
  memoryMutate: category(files, '修订或遗忘长期记忆', '修订记忆版本或永久删除/墓碑化来源记录。', normal, 'ask'),
  skill: category(files, '保存或更新技能', '会改变后续任务可执行的流程。', normal, 'ask'),
  deleteFile: category(files, '删除工作区文件', '通过文件工具删除工作区内的文件。', normal, 'ask'),
  receipt: category(external, '核实已发布', '把待核实的旧记录标记为已发布，继续防重。', normal, 'allow', true),
  unlock: category(external, '解除防重复发布限制', '把待核实记录标为未发出，允许再次尝试。', normal, 'ask', true),
  publish: category(external, '发布新内容', '在发布前申请防重占位。全授权工位默认允许，也可手动放行。', normal, 'ask', true),
  draft: category(external, '保存平台草稿', '在平台草稿箱保存草稿前申请防重占位，不直接公开发布。', normal, 'ask', true),
  reply: category(external, '回复评论', '在回复前申请防重占位。全授权工位默认允许，也可手动放行。', normal, 'ask', true),
  mail: category(external, '发送邮件', '业务委托或单次确认；在此仅设置审批提醒。', ['ask'] as const, 'ask', true),
  budget: category(fixed, '追加工具预算', '同意后追加本轮调用次数继续原任务。', normal, 'ask'),
  sandbox: category(tools, '沙箱执行', '执行隔离脚本，可能包含网络请求。默认每次确认，可按工位放行。', normal, 'ask'),
  install: category(fixed, '安装工具', '在沙箱验证并注册新的 L2 工具。', normal, 'ask'),
  outside: category(fixed, '工作区外写入', '写入授权目录之外或无法确认位置的文件。', normal, 'ask'),
  restricted: category(fixed, '危险命令与外部操作', '系统变更、危险命令或高风险工具。', normal, 'ask'),
  siteCredential: category(fixed, '托管站点凭据注入', '按最小权限为本次任务注入托管站点令牌，每次必须人工确认，不可被全部放行覆盖。', ['ask', 'deny'] as const, 'ask'),
  protected: category(fixed, '系统保护', '凭据、管理端口、看门狗、跨工位档案等操作不可授权。', ['deny'], 'deny'),
};

export type RuleId = keyof typeof RULES;
export type Rule = RuleId | 'read' | 'action';
export type ConfigurableRuleId = Exclude<RuleId, 'mail'>;
export type ApprovalRules = { [K in ConfigurableRuleId]?: (typeof RULES)[K]['choices'][number] };
export type Notifications = Partial<Record<RuleId, NotificationMode>>;
export interface RuleTarget { scopeId: string; platform?: string; account?: string }

export const PUBLISH_RULES = ['publish', 'reply'];
export function appliesToTarget(rule: RuleId, t: RuleTarget) {
  if (!t.platform) return true;
  if (!RULES[rule].target) return false;
  if (rule === 'mail') return t.platform === 'email';
  if (rule === 'publicRead') return !t.account && ['cnblogs', 'csdn', 'juejin', 'huggingface', 'github', 'hackernews', 'rss', 'x'].includes(t.platform);
  return t.platform !== 'email' || (!PUBLISH_RULES.includes(rule) && rule !== 'draft');
}
export interface TargetPolicy extends RuleTarget {
  platform: string;
  rules: ApprovalRules;
  notifications?: Notifications;
}
export interface RegisteredMonitorScript {
  path: string;
  sha256: string;
  executor?: 'node' | 'python3' | 'sh';
  runner?: 'node' | 'python3' | 'sh';
  platform?: string;
  scopeId?: string;
  allowNetwork?: boolean;
  registeredAt?: string;
}
export interface ApprovalPolicy {
  allowAll?: boolean;
  defaults: ApprovalRules;
  scopes: Record<string, ApprovalRules>;
  notifications?: Record<string, Notifications>;
  targets?: TargetPolicy[];
  registeredMonitors?: RegisteredMonitorScript[];
}
export const DEFAULT_APPROVALS: ApprovalPolicy = {
  defaults: { shellRead: 'allow', workspaceWrite: 'allow', unverifiedShell: 'redirect' },
  scopes: {},
};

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
  label: string;
  impact: string;
  reason: string;
  reusable: boolean;
}
export type Grant = 'once' | 'task' | 'scope';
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
