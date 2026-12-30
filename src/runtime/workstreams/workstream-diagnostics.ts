import type { ExternalActionRecord } from '../../contracts/external-action-types.js';
import type { TaskTraceView } from '../../contracts/runtime-types.js';
import type { TaskHumanCheckReason, TaskRecord } from '../../contracts/types.js';
import type { WorkstreamActivityItem, WorkstreamDiagnosis, WorkstreamFixAction, WorkstreamPlatformHealth, WorkstreamRecord } from '../../contracts/workstream-types.js';
import { platformName, webPlatform } from './platform-catalog.js';

const HUMAN_CHECK_COPY: Partial<Record<TaskHumanCheckReason, readonly [title: string, cause: string, guide: string]>> = {
  approval_interrupted: ['审批因服务重启中断，需重新确认', '上次等待你审批敏感操作时服务重启，已暂停自动续跑。', '请确认是否仍要执行该操作；点「直接重跑一轮」会重新发起流程并在敏感步骤再次请求审批。'],
  model_review: ['原模型连接、凭据或工具配置不可用', '任务绑定的模型、凭据版本或 MCP 配置需要核对，已暂停自动重跑。', '请先核对模型与连接、外部工具配置，再手动重跑。'],
  receipt_unavailable: ['任务结果落盘异常，需核实线上状态', '任务已执行结束但结果未能写入数据库，为防重复外发已暂停。', '请先让 Kith 只读核查线上实际状态，确认后再继续。'],
};

export type TraceReader = (task: TaskRecord) => TaskTraceView;

function mapPlatStatus(raw: unknown, runStatus?: TaskRecord['status']): WorkstreamPlatformHealth['status'] {
  if (raw === 'done') return 'ok';
  if (raw === 'failed') return 'error';
  if (raw === 'blocked') return 'warn';
  if (raw === 'running') {
    if (!runStatus || runStatus === 'running') return 'running';
    if (runStatus === 'done') return 'ok';
    if (runStatus === 'failed') return 'error';
    if (runStatus === 'needs_human_check') return 'warn';
  }
  return 'idle';
}

function readRetryCount(task: TaskRecord): number {
  try {
    const parsed = JSON.parse(task.payloadJson) as Record<string, unknown>;
    return typeof parsed.retryCount === 'number' ? parsed.retryCount : 0;
  } catch { return 0; }
}

export function buildPlatformHealth(
  ws: Pick<WorkstreamRecord, 'platforms' | 'waitFor' | 'recentRuns' | 'circuit'>,
  unresolvedActions: readonly ExternalActionRecord[] = [],
  readTrace?: TraceReader,
  inFlightActions: readonly ExternalActionRecord[] = [],
): WorkstreamPlatformHealth[] {
  const latestRun = ws.recentRuns[0];
  const runningRun = ws.recentRuns.find((r) => r.status === 'running');
  const humanCheckRun = ws.recentRuns.find((r) => r.status === 'needs_human_check');
  const ordered: string[] = [];
  const addName = (raw?: string) => {
    const name = raw ? platformName(raw) : '';
    if (name && !ordered.some((x) => x.toLowerCase() === name.toLowerCase())) ordered.push(name);
  };
  for (const p of ws.platforms) addName(p);
  for (const i of latestRun?.receipt?.platformIssues ?? []) addName(i.platform);
  for (const a of inFlightActions) addName(a.platform);
  for (const a of unresolvedActions) addName(a.platform);
  if (ordered.length === 0) return [];

  const map = new Map<string, WorkstreamPlatformHealth>();
  for (const p of ordered) map.set(p.toLowerCase(), { platform: p, status: 'idle' });

  if (latestRun && readTrace) {
    const recent = ws.recentRuns.slice(0, 3);
    const hasLivePlat = (r: TaskRecord) => r.status !== 'cancelled' && readTrace(r).traceEvents.some((e) => e.step === 'platform');
    const scanRuns = (recent.some(hasLivePlat) ? recent.filter((r) => r.status !== 'cancelled') : recent).slice().reverse();
    for (const run of scanRuns) {
      for (const ev of readTrace(run).traceEvents) {
        if (ev.step !== 'platform' || typeof ev.platform !== 'string') continue;
        const key = platformName(ev.platform).toLowerCase();
        const cur = map.get(key);
        if (!cur) continue;
        map.set(key, {
          platform: cur.platform, status: mapPlatStatus(ev.status, run.status),
          detail: typeof ev.detail === 'string' ? ev.detail : undefined,
          updatedAt: typeof ev.at === 'string' ? ev.at : run.updatedAt, taskId: run.id,
        });
      }
    }
  }

  for (const issue of latestRun?.receipt?.platformIssues ?? []) {
    const name = platformName(issue.platform);
    const key = name.toLowerCase();
    map.set(key, {
      platform: map.get(key)?.platform ?? name, status: issue.status === 'failed' ? 'error' : 'warn',
      detail: issue.detail, updatedAt: latestRun?.receipt?.finishedAt ?? latestRun?.updatedAt, taskId: latestRun?.id,
    });
  }

  const applyActions = (actions: readonly ExternalActionRecord[], status: 'running' | 'warn', fallbackTaskId?: string) => {
    for (const act of actions) {
      const name = platformName(act.platform);
      const key = name.toLowerCase();
      const cur = map.get(key);
      if (status === 'warn' && cur?.status === 'error') continue;
      map.set(key, {
        platform: cur?.platform ?? name, status,
        detail: status === 'running' ? `外发执行中 (${act.id})` : `外发结果待核实 (${act.id})`,
        updatedAt: act.updatedAt, taskId: act.taskId ?? fallbackTaskId,
        ...(status === 'warn' ? { uncertainActionId: act.id } : {}),
      });
    }
  };
  applyActions(inFlightActions, 'running', runningRun?.id ?? latestRun?.id);
  applyActions(unresolvedActions, 'warn', latestRun?.id);

  if (ws.waitFor?.toLowerCase().startsWith('login:')) {
    const loginTarget = platformName(ws.waitFor.slice(6)).toLowerCase();
    const cur = map.get(loginTarget);
    if (cur) map.set(loginTarget, { ...cur, status: 'error', detail: '登录态失效，需要重新扫码或确认登录' });
  }

  const ckptLower = ((humanCheckRun ?? latestRun)?.checkpointJson ?? '').toLowerCase();
  const cleanDone = !runningRun && latestRun?.status === 'done' && !latestRun.receipt?.platformIssues?.length
    && !ws.circuit && !ws.waitFor?.toLowerCase().startsWith('login:');
  for (const [key, item] of map.entries()) {
    if (cleanDone && !item.uncertainActionId && item.taskId && item.taskId !== latestRun.id) {
      map.set(key, { ...item, status: 'ok', detail: '最近一轮已完成', taskId: latestRun.id, updatedAt: latestRun.receipt?.finishedAt ?? latestRun.updatedAt });
      continue;
    }
    if (item.status !== 'idle' || !latestRun) continue;
    if (runningRun) {
      map.set(key, { ...item, status: 'running', detail: '本轮执行中', taskId: runningRun.id, updatedAt: runningRun.updatedAt });
    } else if (latestRun.status === 'done') {
      map.set(key, { ...item, status: 'ok', detail: '最近一轮已完成', taskId: latestRun.id, updatedAt: latestRun.receipt?.finishedAt ?? latestRun.updatedAt });
    } else if (latestRun.status === 'failed' && ordered.length === 1) {
      map.set(key, { ...item, status: 'error', detail: latestRun.receipt?.summary?.replace(/\s+/g, ' ').slice(0, 100) || '最近一轮执行失败', taskId: latestRun.id, updatedAt: latestRun.updatedAt });
    } else if (humanCheckRun && (ordered.length === 1 || ckptLower.includes(item.platform.toLowerCase()))) {
      map.set(key, { ...item, status: 'warn', detail: '任务曾中断，需核对是否已生效', taskId: humanCheckRun.id, updatedAt: humanCheckRun.updatedAt });
    } else if (latestRun.status === 'queued' && ordered.length === 1) {
      map.set(key, { ...item, detail: '已排队等待恢复执行', taskId: latestRun.id, updatedAt: latestRun.updatedAt });
    }
  }
  return ordered.map((p) => map.get(p.toLowerCase())!);
}

export function extractRecoveryEvents(
  slug: string, runs: readonly TaskRecord[], readTrace?: TraceReader
): WorkstreamActivityItem[] {
  const out: WorkstreamActivityItem[] = [];
  for (const r of runs.slice(0, 3)) {
    const retryCount = readRetryCount(r);
    if (retryCount > 0) {
      out.push({
        id: `rec-retry-${r.id}`, slug, kind: 'recovery', status: 'warn',
        taskId: r.id, summary: `自动退避重试（第 ${retryCount} 次）：${r.title}`, at: r.createdAt,
      });
    }
    const events = readTrace?.(r).traceEvents ?? [];
    let hadRecovery = retryCount > 0;
    events.forEach((ev, idx) => {
      const at = typeof ev.at === 'string' && ev.at ? ev.at : r.updatedAt;
      if (ev.step === 'shell_recovery') {
        hadRecovery = true;
        out.push({ id: `rec-${r.id}-${idx}`, slug, kind: 'recovery', status: 'warn', taskId: r.id, summary: '宿主机命令被拦截，已自动切换内置工具方案继续执行', at });
      } else if (ev.step === 'permission_auto_denied' && ev.decision === 'redirect') {
        hadRecovery = true;
        out.push({ id: `rec-${r.id}-${idx}`, slug, kind: 'recovery', status: 'warn', taskId: r.id, summary: `命令已自动改道至安全工具：${String(ev.toolName || '')}`, at });
      } else if (ev.step === 'platform' && typeof ev.platform === 'string') {
        out.push({ id: `plat-${r.id}-${idx}`, slug, kind: 'tool', platform: platformName(ev.platform), status: mapPlatStatus(ev.status) === 'idle' ? 'running' : (mapPlatStatus(ev.status) as WorkstreamActivityItem['status']), taskId: r.id, summary: `【${platformName(ev.platform)}】${String(ev.detail || ev.status || '')}`, at });
      } else if (ev.step === 'lessons') {
        const count = Array.isArray(ev.lessonIds) ? ev.lessonIds.length : 0;
        out.push({ id: `les-${r.id}-${idx}`, slug, kind: 'recovery', status: 'ok', taskId: r.id, summary: ev.cleanBaseline ? '洁净基线对照轮：暂不注入历史套路' : `已按生态位注入 ${count} 条经验规则`, at });
      } else if (ev.step === 'error') {
        out.push({ id: `err-${r.id}-${idx}`, slug, kind: 'recovery', status: 'error', taskId: r.id, summary: `执行异常：${String(ev.error || '').slice(0, 140)}`, at });
      } else if (ev.step === 'worker_failed') {
        out.push({ id: `fail-${r.id}-${idx}`, slug, kind: 'recovery', status: 'error', taskId: r.id, summary: `本轮未通过（调用工具 ${Number(ev.toolCalls || 0)} 次）`, at });
      } else if (ev.step === 'worker_done' && hadRecovery) {
        out.push({ id: `done-${r.id}-${idx}`, slug, kind: 'recovery', status: 'ok', taskId: r.id, summary: `自动恢复后已完成本轮（工具调用 ${Number(ev.toolCalls || 0)} 次）`, at });
      }
    });
  }
  return out;
}

export function buildWorkstreamDiagnosis(
  ws: Pick<WorkstreamRecord, 'slug' | 'title' | 'status' | 'phase' | 'waitFor' | 'waitReason' | 'recentRuns' | 'circuit' | 'blocker' | 'legacyWakeAtWarning'>,
  platformHealth: readonly WorkstreamPlatformHealth[] = [],
  unresolvedActions: readonly ExternalActionRecord[] = [],
  recoveryEvents: readonly WorkstreamActivityItem[] = []
): WorkstreamDiagnosis | null {
  if (ws.status === 'done' || ws.status === 'archived') return null;
  const latestRun = ws.recentRuns[0];
  const waitingApprovalRun = ws.recentRuns.find((r) => r.status === 'waiting_approval');
  const humanCheckRun = ws.recentRuns.find((r) => r.status === 'needs_human_check');
  const isRunning = ws.phase === 'running' || ws.recentRuns.some((r) => r.status === 'running');
  const recoveryCount = recoveryEvents.filter((e) => e.kind === 'recovery').length;
  const recoverySummary = recoveryCount > 0 ? `已采集 ${recoveryCount} 条异常与自动恢复记录` : undefined;
  const badPlatforms = platformHealth.filter((p) => p.status === 'error' || p.status === 'warn');
  const badNames = badPlatforms.map((p) => p.platform);

  if (waitingApprovalRun) {
    return {
      code: 'approval_pending', severity: 'warn', title: '等待你审批敏感操作',
      cause: waitingApprovalRun.title, guide: '打工人正在等你放行顶部审批条里的高风险操作，确认后会自动继续。',
      platforms: badNames.length ? badNames : undefined, recoverySummary,
      actions: [{ kind: 'open_approvals', label: '定位到顶部审批条', primary: true }, { kind: 'open_trace', label: '查看卡住步骤', taskId: waitingApprovalRun.id }],
    };
  }
  if (humanCheckRun) {
    const custom = humanCheckRun.humanCheckReason ? HUMAN_CHECK_COPY[humanCheckRun.humanCheckReason] : undefined;
    return {
      code: 'human_check', severity: 'warn', title: custom?.[0] ?? '任务曾中断，需核对是否已生效',
      cause: custom?.[1] ?? (humanCheckRun.receipt?.summary || humanCheckRun.title),
      guide: custom?.[2] ?? '为防重复外发，系统暂停了自动重试。建议让 Kith 先只读核查线上状态再继续。',
      platforms: badNames.length ? badNames : undefined, recoverySummary,
      actions: [
        { kind: 'ask_fix', label: '让 Kith 核查并收口', primary: true, prompt: `请只读核查任务 ${humanCheckRun.id} 的外部影响与进度，确认无重复风险后继续推进本工位。` },
        { kind: 'open_trace', label: '查看步骤', taskId: humanCheckRun.id },
        { kind: 'retry_now', label: '直接重跑一轮' },
      ],
    };
  }
  if (ws.waitFor?.toLowerCase().startsWith('login:')) {
    const site = platformName(ws.waitFor.slice(6));
    return {
      code: 'login_required', severity: 'error', title: `${site} 登录态失效`,
      cause: ws.waitReason || `${site} 需要扫码、验证码或重新登录。`,
      guide: `点「去登录 ${site}」在内置窗口完成登录后，点重跑即可续接。`,
      platforms: [site], recoverySummary,
      actions: [
        { kind: 'open_login', label: `去登录 ${site}`, primary: true, platform: site },
        { kind: 'open_live_browser', label: '实时浏览器查看' },
        { kind: 'retry_now', label: '登录后重跑' },
      ],
    };
  }
  if (unresolvedActions.length > 0) {
    const sites = [...new Set(unresolvedActions.map((a) => platformName(a.platform)))];
    const ids = unresolvedActions.map((a) => `${platformName(a.platform)}:${a.id}`).join(', ');
    return {
      code: 'uncertain_action', severity: 'warn', title: `有 ${unresolvedActions.length} 条外发结果待核实`,
      cause: `未决记录：${ids}`,
      guide: '防重台账已阻断后续自动外发。请打开线上页面确认实际状态后，在监控面板手动确认已生效或未发出。',
      platforms: sites, recoverySummary,
      actions: [
        { kind: 'open_monitoring', label: '去监控面板人工核验', primary: true },
        { kind: 'open_live_browser', label: '打开浏览器自查' },
      ],
    };
  }
  if (ws.phase === 'circuit_open' || (!isRunning && latestRun?.status === 'failed')) {
    const failedRun = latestRun?.status === 'failed' ? latestRun : ws.recentRuns.find((r) => r.status === 'failed');
    const diagRun = failedRun ?? latestRun;
    const rawReason = (latestRun?.status === 'failed' ? latestRun.receipt?.summary : ws.waitReason)
      || failedRun?.receipt?.summary || ws.waitReason || '最近一次执行失败并触发保护熔断';
    const isBudget = /budget exhausted|额度/i.test(rawReason);
    const isLogin = /login|登录|验证码|captcha/i.test(rawReason);
    const actions: WorkstreamFixAction[] = [
      {
        kind: 'ask_fix', label: '让 Kith 诊断并修复', primary: true,
        prompt: `工位当前异常（任务 ${diagRun?.id ?? 'unknown'}${badNames.length ? `，异常平台：${badNames.join('/')}` : ''}，原因：${rawReason.slice(0, 140)}）。请先只读排查断点与原因，不要重复外发已发布内容，修复或给出明确方案。`,
      },
      ...(isLogin ? [{ kind: 'open_login' as const, label: badNames[0] ? `重登 ${badNames[0]}` : '去网站登录', platform: badNames[0] }] : []),
      { kind: 'retry_now', label: '清除熔断并重跑' },
      ...(diagRun ? [{ kind: 'open_trace' as const, label: '查看失败日志', taskId: diagRun.id }] : []),
    ];
    return {
      code: ws.phase === 'circuit_open' ? 'circuit_open' : 'task_failed', severity: 'error',
      title: isBudget ? '工具步数耗尽并熔断' : badNames.length ? `${badNames.join(' / ')} 执行失败` : '执行异常并已熔断',
      cause: isBudget ? '单轮工具调用额度用尽（默认上限 25 步），系统主动中止。' : rawReason.slice(0, 180),
      guide: isBudget ? '建议让 Kith 从断点续做或拆分本轮平台目标，也可直接重跑。' : '建议先看异常平台与失败日志，或一键交由 Kith 从断点恢复。',
      platforms: badNames.length ? badNames : undefined, recoverySummary, actions,
    };
  }
  if (!isRunning && (ws.legacyWakeAtWarning || ws.blocker?.kind === 'time_unregistered' || ws.waitReason?.includes('定时未登记'))) {
    return {
      code: 'missing_timer', severity: 'warn', title: '定时唤醒未登记', cause: ws.waitReason || '定时未登记，等待 Kith 自动排期。',
      guide: '该工位当前没有生效的系统定时器，不会自动唤醒。点「让 Kith 自动排期」或「立即跑一轮」即可由 Kith 自行重新登记。',
      recoverySummary,
      actions: [
        { kind: 'ask_fix', label: '让 Kith 自动排期', primary: true, prompt: '请根据本工位当前推进节奏与目标窗口，调用 kith_schedule_wakeup 自动登记下次执行时间（无需我手动设置）。' },
        { kind: 'retry_now', label: '立即跑一轮' },
      ],
    };
  }
  if (ws.phase === 'waiting_user') {
    return {
      code: 'human_check', severity: 'warn', title: '等待你的确认后继续',
      cause: ws.waitReason || '工位暂停并等待人工决策。', guide: '已完成确认可点「确认并解除等待」恢复正常排期；需要马上执行则点「立即跑一轮」。',
      recoverySummary,
      actions: [{ kind: 'clear_wait', label: '确认并解除等待', primary: true }, { kind: 'retry_now', label: '立即跑一轮' }, { kind: 'ask_fix', label: '在作业聊天回复' }],
    };
  }
  if (badPlatforms.length > 0) {
    const hasNeedsCheck = badPlatforms.some((p) => p.detail?.includes('待人工核实'));
    const severity = badPlatforms.some((p) => p.status === 'error') ? 'error' : 'warn';
    return {
      code: 'platform_issue', severity, title: `部分平台异常（${badNames.join(' / ')}）`,
      cause: badPlatforms.map((p) => `${p.platform}：${p.detail || p.status}`).join('；'),
      guide: hasNeedsCheck ? '有事件待人工核实，点「去核实事件」直接确认已处理、重新派发或忽略。' : '其他平台不受影响，可单独排查受阻平台或核验配置。',
      platforms: badNames, recoverySummary,
      actions: [
        ...(hasNeedsCheck ? [{ kind: 'open_monitoring' as const, label: '去核实事件', primary: true }] : []),
        { kind: 'ask_fix', label: `只排查 ${badNames[0]}`, ...(!hasNeedsCheck ? { primary: true } : {}), prompt: `请只检查并恢复 ${badNames.join('、')} 平台的阻塞问题，已完成平台保持不动。` },
        ...(webPlatform(badNames[0]) ? [{ kind: 'open_login' as const, label: `检查 ${badNames[0]} 登录`, platform: badNames[0] }] : []),
        ...(latestRun ? [{ kind: 'open_trace' as const, label: '查看执行步骤', taskId: latestRun.id }] : []),
      ],
    };
  }
  return null;
}
