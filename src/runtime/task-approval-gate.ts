import { randomUUID } from 'node:crypto';
import type { EventBusPort } from '../contracts/events.js';
import type { ApprovalRepo, NotifierPort, TaskRepo } from '../contracts/ports.js';
import type { ApprovalRecord } from '../contracts/runtime-types.js';
import type { PermissionDecision, PermissionRequest, TaskRecord } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';
import { ResourceLockManager } from './resource-lock.js';

interface PendingWaiter {
  taskId: string;
  resolve: (decision: 'approved' | 'denied') => void;
}

interface ShellSegment {
  text: string;
  pipedFromPrev: boolean;
}

const DANGER_RULES: Array<[RegExp, string]> = [
  [/\brm\s+(?:-[a-z]*[rf][a-z]*|--recursive|--force)\b/i, '破坏性删除命令'],
  [/\brm\s+[^\n]*(?:^|\s)(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\/(?:etc|usr|var|home|boot|root)(?:\/|\s|$))/i, '删除系统/主目录路径'],
  [/\b(?:shred|wipefs|mkfs(?:\.[a-z0-9]+)?|fdisk|parted)\b|\bdd\s+if=/i, '磁盘/数据不可逆操作'],
  [/\bfind\b[^\n]*\s-(?:delete|exec(?:dir)?\s+(?:rm|shred|unlink)\b)/i, '批量查找删除'],
  [/\bremove-item\b[^\n]*-(?:recurse|force)\b|\b(?:del|erase)\s+\/[sfq]|\b(?:rd|rmdir)\s+\/[sq]/i, '破坏性删除命令'],
  [/\b(?:shutil\.rmtree|os\.remove|os\.unlink|rmSync|rmdirSync)\b/i, '脚本破坏性删除'],
  [/\b(?:sudo|doas|pkexec)\b|\bsu\s+-/i, '提权操作'],
  [/\bchmod\s+(?:-R\s+)?0*777\b|\bchown\s+-R\b|\b(?:chattr|iptables|ufw|reboot|shutdown|poweroff|halt)\b|\binit\s+[06]\b/i, '系统级变更/关机'],
  [/\bsystemctl\s+(?:--user\s+)?(?:stop|disable|mask|restart|daemon-reload)\b/i, '服务启停操作'],
  [/\b(?:killall|pkill\s+-9|kill\s+-9)\b|\btaskkill\b[^\n]*\/f\b/i, '强制终止进程'],
  [/\bgit(?:[\s_-]+push|\s+(?:-[a-zA-Z]+\s+\S+\s+)*push)\b/i, 'Git 推送远端'],
  [/\bgit\s+(?:-[a-zA-Z]+\s+\S+\s+)*(?:reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s+\.|restore\s+(?:--worktree\s+)?\.|branch\s+-D|rebase\b|filter-branch|filter-repo|tag\s+-d)\b/i, 'Git 历史/工作区破坏性操作'],
  [/\bdocker\s+(?:rm|rmi|stop|kill|system\s+prune|volume\s+(?:rm|prune))\b|\bdocker\s+compose\s+down\b[^\n]*(?:-v|--volumes)\b/i, '容器/数据卷变更'],
  [/\b(?:drop\s+(?:database|table|schema|index)|truncate\s+table|flushall|flushdb)\b/i, '数据库破坏性操作'],
  [/\bdelete\s+from\b(?![^\n]*\bwhere\b)/i, '无条件删除数据表记录'],
  [/(?<![>=<\-])>>?\s*\/(?:etc|usr|bin|sbin|boot|sys|proc|root)\//i, '写入系统目录'],
  [/\b(?:npm|pnpm|yarn)\s+publish\b|\btwine\s+upload\b|\bgh\s+(?:pr\s+merge|release\s+create|repo\s+delete)\b/i, '外部发布/仓库变更'],
];

function extractCommandText(req: PermissionRequest): string {
  if (typeof req.rawInput === 'string') return req.rawInput;
  if (req.rawInput && typeof req.rawInput === 'object' && !Array.isArray(req.rawInput)) {
    const raw = req.rawInput as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ['CommandLine', 'command', 'cmd', 'script']) {
      if (typeof raw[key] === 'string' && raw[key].trim()) parts.push(raw[key].trim());
    }
    if (Array.isArray(raw.args)) {
      const argStr = raw.args.filter((a): a is string => typeof a === 'string').join(' ').trim();
      if (argStr) parts.push(argStr);
    }
    if (parts.length > 0) return parts.join(' ');
  }
  return req.toolName || req.title;
}

function extractTargetPaths(req: PermissionRequest): string {
  if (!req.rawInput || typeof req.rawInput !== 'object' || Array.isArray(req.rawInput)) return '';
  const raw = req.rawInput as Record<string, unknown>;
  return ['path', 'file_path', 'target', 'TargetFile', 'destination', 'AbsolutePath']
    .map((k) => (typeof raw[k] === 'string' ? raw[k].trim() : ''))
    .filter(Boolean)
    .join(' ');
}

function splitShellSegments(input: string): ShellSegment[] {
  const out: ShellSegment[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let pipedFromPrev = false;
  const push = (nextPiped: boolean) => {
    const text = cur.trim();
    if (text) out.push({ text, pipedFromPrev });
    cur = '';
    pipedFromPrev = nextPiped;
  };
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '\\' && i + 1 < input.length) {
        cur += input[i + 1];
        i += 1;
      } else if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      cur += ch + input[i + 1];
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      push(false);
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n') { push(false); continue; }
    if (ch === '|') { push(true); continue; }
    cur += ch;
  }
  push(false);
  return out;
}

function stripQuoted(seg: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < seg.length) { i += 1; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += '""';
      continue;
    }
    out += ch;
  }
  return out;
}

function stripEnvPrefix(seg: string): string {
  return seg.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'[^']*'|\S*)\s+)+/, '');
}

const HAS_SHELL_REDIRECT = /(?<![>=<\-])>>?\s*\S+/;
const HAS_WATCHDOG_REDIRECT = /(?<![>=<\-])>>?\s*(?:[^\s"'`]*[\\/])?src[\\/]watchdog(?:[\\/]|\b)/i;
const HAS_MUTATION_CMD = /\b(?:tee|sed\s+-i|perl\s+-i|mv|cp|rm|rmdir|unlink|shred|chmod|chown|touch|truncate|dd|install|ln|writeFile(?:Sync)?|appendFile(?:Sync)?|write_text|write_bytes|rename(?:Sync)?|copyFile(?:Sync)?)\b|\bopen\([^)]*['"][wax+]/i;

function formatApprovalTitle(dangerReason: string, req: PermissionRequest): string {
  const rawSummary = req.rawInput && typeof req.rawInput === 'object' && !Array.isArray(req.rawInput)
    ? (req.rawInput as Record<string, unknown>).toolSummary
    : undefined;
  const base = typeof rawSummary === 'string' && rawSummary.trim()
    ? rawSummary.trim()
    : (req.title || req.toolName).replace(/\s+/g, ' ').trim();
  const label = base.length > 72 ? `${base.slice(0, 72)}…` : base;
  return `[${dangerReason}] ${label}`;
}

export function classifyDangerousPermission(req: PermissionRequest): string | null {
  const tool = `${req.toolName} ${req.title}`.toLowerCase();
  if (tool.includes('kith_') || tool.includes('kith-core') || req.kind === 'read' || req.kind === 'search') return null;
  if (req.kind === 'delete') return '删除文件/资源操作';

  const targetScope = `${extractTargetPaths(req)} ${req.title}`;
  if (req.kind === 'edit' || req.kind === 'move') {
    if (/(?:^|[\\/])src[\\/]watchdog(?:[\\/]|$)/i.test(targetScope) || /(?:^|[\\/])(?:\.ssh[\\/]id_[^\\/\s]+|secrets\.env)$/i.test(targetScope)) {
      return '修改受保护文件';
    }
  }
  if (!/\s/.test(req.toolName) && /^(?:.*[_-])?(?:publish|delete|remove|drop|destroy|purge|wipe|send_email|send_message|post_tweet|submit_payment|checkout|transfer)(?:[_-].*)?$/i.test(req.toolName)) {
    return '高风险外部/删除工具';
  }

  const fullCommand = extractCommandText(req);
  const cmdForMutation = fullCommand.replace(/\b\d*>\s*\/dev\/null\b/g, '');
  let prevHead = '';
  for (const seg of splitShellSegments(fullCommand)) {
    const head = stripEnvPrefix(seg.text);
    const unquoted = stripQuoted(seg.text);
    const isPureInspection = !seg.text.includes('$(') && !seg.text.includes('`')
      && /^(?:e?grep|fgrep|rg|ag|ack|echo|printf|git\s+(?:-[a-zA-Z]+\s+\S+\s+)*(?:log|grep|show|diff|status))\b/i.test(head)
      && !HAS_SHELL_REDIRECT.test(unquoted.replace(/\b\d*>\s*\/dev\/null\b/g, ''));
    if (seg.pipedFromPrev && /^(?:curl|wget)\b/i.test(prevHead) && /^(?:sudo\s+)?(?:ba|z|da)?sh\b/i.test(head)) {
      return '远程脚本管道直接执行';
    }
    const checkText = isPureInspection ? unquoted : seg.text;
    for (const [re, reason] of DANGER_RULES) {
      if (re.test(checkText)) return reason;
    }
    const withoutExclude = checkText.replace(/--exclude(?:-dir)?=\S+/gi, '');
    if (/(?:^|[\s"'/:])(?:\.ssh\/id_[^/\s]+|secrets\.env\b|\/etc\/(?:shadow|sudoers)\b)/i.test(withoutExclude)) {
      return '访问敏感凭据/系统认证文件';
    }
    if (!isPureInspection && /(?:^|[\\/\s])src[\\/]watchdog(?:[\\/]|\b)/i.test(checkText)
      && (HAS_MUTATION_CMD.test(cmdForMutation)
        || HAS_SHELL_REDIRECT.test(stripQuoted(cmdForMutation))
        || HAS_WATCHDOG_REDIRECT.test(cmdForMutation))) {
      return '涉及 watchdog 受保护目录';
    }
    prevHead = head;
  }
  return null;
}

export class TaskApprovalGate {
  private readonly waiters = new Map<string, PendingWaiter>();

  constructor(
    private readonly taskRepo: TaskRepo,
    private readonly approvalRepo: ApprovalRepo,
    private readonly locks: ResourceLockManager,
    private readonly notifier: NotifierPort,
    private readonly eventBus: EventBusPort
  ) {}

  async requestPermission(
    task: TaskRecord,
    resourceKeys: string[],
    req: PermissionRequest,
    traceEvents: Array<Record<string, unknown>>,
    onLocksReleased: () => void
  ): Promise<PermissionDecision> {
    const dangerReason = classifyDangerousPermission(req);
    if (!dangerReason) {
      traceEvents.push({ step: 'permission_auto_approved', toolName: req.toolName, kind: req.kind });
      const allow = req.options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ?? req.options[0];
      if (allow) return { outcome: 'selected', optionId: allow.optionId };
    }

    const approvalId = `appr_${randomUUID().slice(0, 8)}`;
    const displayTitle = formatApprovalTitle(dangerReason ?? '需人工确认', req);
    const record: ApprovalRecord = {
      id: approvalId,
      taskId: task.id,
      toolName: req.toolName,
      title: displayTitle,
      rawInputJson: req.rawInput !== undefined ? redactSecrets(JSON.stringify(req.rawInput)) : undefined,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    this.approvalRepo.create(record);
    this.taskRepo.updateStatus(task.id, 'waiting_approval');
    this.locks.releaseAll(task.id);
    traceEvents.push({ step: 'approval_paused', approvalId, toolName: req.toolName, reason: dangerReason });
    this.eventBus.emit('task.updated', { taskId: task.id, status: 'waiting_approval', summary: `Awaiting approval ${displayTitle}` });
    this.eventBus.emit('task.approval_needed', { approvalId, taskId: task.id, toolName: req.toolName, title: displayTitle });
    void this.notifier.notify('Kith 审批请求', `${task.title}: ${displayTitle}`, 'urgent');
    onLocksReleased();

    const decision = await new Promise<'approved' | 'denied'>((resolve) => {
      this.waiters.set(approvalId, { taskId: task.id, resolve });
    });

    if (decision === 'approved') {
      while (true) {
        const latest = this.taskRepo.getById(task.id);
        if (!latest || latest.status === 'cancelled') return { outcome: 'cancelled', reason: 'Task cancelled' };
        if (this.locks.acquire(task.id, resourceKeys).acquired) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      this.taskRepo.updateStatus(task.id, 'running');
      this.eventBus.emit('task.updated', { taskId: task.id, status: 'running', summary: 'Approval granted; resumed.' });
      const allow = req.options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ?? req.options[0];
      if (allow) return { outcome: 'selected', optionId: allow.optionId };
    }

    const deny = req.options.find((o) => o.kind.startsWith('reject'));
    if (deny) return { outcome: 'selected', optionId: deny.optionId };
    return { outcome: 'cancelled', reason: 'Denied by user.' };
  }

  resolve(approvalId: string, decision: 'approved' | 'denied', reason?: string): ApprovalRecord | null {
    const existing = this.approvalRepo.getById(approvalId);
    if (!existing || existing.status !== 'pending') return existing;
    const updated = this.approvalRepo.resolve(approvalId, decision, reason);
    this.eventBus.emit('task.approval_resolved', { approvalId, taskId: existing.taskId, decision });
    const waiter = this.waiters.get(approvalId);
    if (waiter) {
      this.waiters.delete(approvalId);
      waiter.resolve(decision);
    }
    return updated;
  }

  cancelForTask(taskId: string): void {
    for (const [aid, w] of this.waiters.entries()) {
      if (w.taskId === taskId) {
        this.waiters.delete(aid);
        this.approvalRepo.resolve(aid, 'denied', 'Task cancelled');
        w.resolve('denied');
      }
    }
  }
}
