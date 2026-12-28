import { z } from 'zod';
import { profileName } from '../../contracts/browser-profiles.js';
import type { EventRequiredOutcome, IngestEventInput, MonitorPlanRecord } from '../../contracts/ports.js';
import { webPlatform } from './platform-catalog.js';
export { formatScopedLessonsSection } from '../memory/lesson-selector.js';

export interface ResolvedMonitorCommand {
  relPath: string;
  runner: string;
  image?: string;
  command: string;
}

const SAFE_REL_RE = /^[a-zA-Z0-9._/-]+$/;

export interface MonitorImageOverrides {
  node?: string;
  python?: string;
}

function getMonitorRunners(overrides?: MonitorImageOverrides): Record<string, { runner: string; image?: string }> {
  return {
    '.mjs': { runner: 'node', image: overrides?.node || process.env.KITH_MONITOR_NODE_IMAGE || 'node:24.13.0-bookworm-slim' },
    '.js': { runner: 'node', image: overrides?.node || process.env.KITH_MONITOR_NODE_IMAGE || 'node:24.13.0-bookworm-slim' },
    '.py': { runner: 'python3', image: overrides?.python || process.env.KITH_MONITOR_PYTHON_IMAGE || 'python:3.12-slim' },
    '.sh': { runner: 'sh' },
  };
}

export function inferWorkstreamMcpTags(ws: { platforms?: string[]; browserProfile?: string; monitor?: string }): string[] {
  if (ws.browserProfile === 'none') return [];
  if (ws.browserProfile) return ['browser:' + profileName(ws.browserProfile)];
  const platforms = ws.platforms ?? [];
  if (platforms.some(webPlatform)) return ['browser', 'web'];
  return [];
}

export function buildWorkstreamWorkerPrompt(slug: string, payload: Record<string, unknown>, opts?: { coreRetired?: boolean }): string {
  const autonomy = payload.autonomy;
  const sandboxDir = typeof payload.sandboxDir === 'string' && payload.sandboxDir.trim() ? payload.sandboxDir.trim() : `sandbox/workstreams/${slug}`;
  return [
    `You are an execution worker for workstream "${slug}", NOT its coordinator. Execute only the assigned objective and acceptance criteria; local sequencing of tools is allowed.`,
    `Current execution ceiling=${String(autonomy ?? 'manual')}. This is not authorization to publish, send, change a plan, schedule, or grant tools; all actual permission gates still apply.`,
    `Use dedicated tools/APIs first, sandbox commands only within "${sandboxDir}", browser automation only when needed. Observe actual results; external changes require the real permission/receipt path. Never re-send an uncertain action.`,
    `Return delivered artifacts, verified results and any missing evidence. ${opts?.coreRetired ? 'Personal long-term memory is managed by kith-memory-service.' : 'Do not edit core.md.'} Scoped lessons may record concrete evidence; do not write the global workstream Markdown/progress/next step, create a mission, dispatch another task, or change monitoring/wakeups. The coordinator decides what happens next.`,
    'End with a fenced kith-result JSON observation: {"status":"completed","summary":"what this fragment actually produced"} | {"status":"incomplete","summary":"what is still unfulfilled"} | {"status":"blocked","summary":"observed blocker","blocker":"user|time|monitor|login:<site>|capability"}. A blocker is an observation, not a scheduler command. Never choose the next objective or announce the long-term goal complete.',
  ].join('\n');
}

export function resolveMonitorCommand(monitor: string, imageOverrides?: MonitorImageOverrides): ResolvedMonitorCommand | null {
  const normalized = monitor.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^tools\//, '').trim();
  if (!normalized || !SAFE_REL_RE.test(normalized)) return null;
  if (normalized.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return null;

  const dot = normalized.lastIndexOf('.');
  const ext = dot >= 0 ? normalized.slice(dot).toLowerCase() : '';
  const entry = getMonitorRunners(imageOverrides)[ext];
  if (!entry) return null;

  const containerPath = `/work/tools/${normalized}`;
  return {
    relPath: normalized,
    runner: entry.runner,
    image: entry.image,
    command: `[ -f "${containerPath}" ] && ${entry.runner} "${containerPath}"`,
  };
}

function parseMonitorOutput(
  stdout: string,
  hashFn: (s: string) => string
): { cursor: string; summary: string; data?: unknown } | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  let cursor = hashFn(trimmed);
  let summary = trimmed.slice(0, 200);
  let data: unknown;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      if (obj.changed !== true) return null;
      cursor = String(obj.eventKey || cursor);
      summary = String(obj.summary || 'Monitor 检测到状态变更');
      data = obj.data;
    }
  } catch {
    // Plain stdout fallback treated as raw signal text.
  }
  return { cursor, summary, data };
}

function stringifyErrorEntry(entry: unknown): string {
  if (typeof entry === 'string') return entry.trim();
  if (entry && typeof entry === 'object') {
    const rec = entry as Record<string, unknown>;
    const msg = typeof rec.error === 'string' ? rec.error.trim() : typeof rec.message === 'string' ? rec.message.trim() : '';
    const who = typeof rec.email === 'string' ? rec.email.trim() : typeof rec.account === 'string' ? rec.account.trim() : '';
    if (msg && who) return `${who}: ${msg}`;
    if (msg) return msg;
  }
  return '';
}

function extractMonitorJsonError(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (obj.changed === true) return null;
    if (typeof obj.error === 'string' && obj.error.trim()) return obj.error.trim().slice(0, 120);
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      const parts = obj.errors.map(stringifyErrorEntry).filter(Boolean);
      return (parts.length > 0 ? parts.join('；') : `${obj.errors.length} 个错误`).slice(0, 120);
    }
    if (obj.ok === false && typeof obj.summary === 'string' && obj.summary.trim()) {
      return obj.summary.trim().slice(0, 120);
    }
  } catch {
    // Non-JSON stdout is handled elsewhere.
  }
  return null;
}

export function readStep(payloadJson: string) {
  try {
    const p = JSON.parse(payloadJson) as Record<string, unknown>;
    return {
      autonomy: p.autonomy,
      slug: typeof p.project === 'string' ? p.project.trim() : '',
      burstTurn: typeof p.burstTurn === 'number' ? p.burstTurn : 0,
      retryCount: typeof p.retryCount === 'number' ? p.retryCount : 0,
    };
  } catch {
    return { slug: '', burstTurn: 0, retryCount: 0 };
  }
}

const EventEntrySchema = z.object({
  eventType: z.string().min(1).optional(),
  platform: z.string().min(1).optional(),
  rawEventId: z.string().min(1).optional(),
  businessKey: z.string().min(1).optional(),
  requiredOutcome: z.enum(['action_confirmed', 'read_only', 'count_check', 'dismissed']).optional(),
  title: z.string().optional(),
  summary: z.string().optional(),
  payload: z.unknown().optional(),
}).passthrough();

const MonitorJsonSchema = z.object({
  ok: z.boolean().optional(),
  changed: z.boolean().optional(),
  error: z.string().optional(),
  errors: z.array(z.unknown()).optional(),
  cursor: z.string().optional(),
  eventKey: z.string().optional(),
  summary: z.string().optional(),
  events: z.array(EventEntrySchema).optional(),
  data: z.unknown().optional(),
}).passthrough();

function defaultRequiredOutcome(eventType: string): EventRequiredOutcome {
  if (/comment|reply|publish|dm/i.test(eventType)) return 'action_confirmed';
  return 'action_confirmed';
}

export function parseMonitorScriptOutput(rawStdout: string, plan: MonitorPlanRecord, hashFn: (s: string) => string): {
  ok: boolean;
  cursor?: string;
  error?: string;
  events: IngestEventInput[];
  summary: string;
} {
  let cfgProtocol: string | undefined;
  let cfgOutcome: EventRequiredOutcome | undefined;
  try {
    const cfg = JSON.parse(plan.configJson || '{}') as { protocol?: unknown; requiredOutcome?: unknown };
    if (cfg.protocol === 'text') cfgProtocol = 'text';
    if (cfg.requiredOutcome === 'read_only' || cfg.requiredOutcome === 'action_confirmed') cfgOutcome = cfg.requiredOutcome;
  } catch {}
  const trimmed = rawStdout.trim();
  if (cfgProtocol === 'text') {
    if (!trimmed) return { ok: true, events: [], summary: '静默巡检完成，暂无新动态' };
    if (!trimmed.startsWith('{')) {
      const fallback = parseMonitorOutput(trimmed, hashFn);
      if (!fallback) return { ok: true, events: [], summary: '静默巡检完成，暂无新动态' };
      return {
        ok: true, cursor: fallback.cursor, summary: fallback.summary,
        events: [{
          source: 'monitor', sourceAccount: plan.target, eventType: plan.eventType, platform: plan.platform,
          rawEventId: `${plan.id}:${fallback.cursor}`, targetSlug: plan.slug, planId: plan.id, priority: plan.priority,
          requiredOutcome: cfgOutcome ?? defaultRequiredOutcome(plan.eventType),
          title: `${plan.name} 新变化`, summary: fallback.summary, payload: fallback.data,
        }],
      };
    }
  }
  if (!trimmed) return { ok: false, error: '巡检脚本未输出 JSON 结果', events: [], summary: '巡检输出为空' };
  let parsedRaw: unknown;
  try { parsedRaw = JSON.parse(trimmed); } catch {
    return { ok: false, error: '巡检输出不是有效 JSON', events: [], summary: '巡检输出解析失败（非有效 JSON）' };
  }
  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    return { ok: false, error: '巡检输出必须为 JSON 对象', events: [], summary: '巡检输出格式校验失败' };
  }
  const checked = MonitorJsonSchema.safeParse(parsedRaw);
  if (!checked.success) return { ok: false, error: '巡检输出不满足契约结构', events: [], summary: '巡检输出格式校验失败' };
  const obj = checked.data;
  const hasExplicitContract = typeof obj.ok === 'boolean' || typeof obj.changed === 'boolean' || Array.isArray(obj.events);
  const errStr = obj.error?.trim() || extractMonitorJsonError(trimmed);
  if (obj.ok === false || errStr || (obj.errors && obj.errors.length > 0)) {
    const msg = (errStr || (obj.summary ? String(obj.summary) : '巡检脚本返回错误')).slice(0, 180);
    return { ok: false, error: msg, events: [], summary: msg };
  }
  if (!hasExplicitContract) {
    return { ok: false, error: '巡检输出缺少明确状态字段（ok/changed/events）', events: [], summary: '巡检输出契约不完整' };
  }
  const nextCursor = obj.cursor ?? obj.eventKey;
  if (Array.isArray(obj.events)) {
    const events: IngestEventInput[] = obj.events.map((ev, i) => {
      const eventType = ev.eventType ?? plan.eventType;
      const planFloor = cfgOutcome ?? defaultRequiredOutcome(eventType);
      const effectiveOutcome = planFloor === 'action_confirmed' ? 'action_confirmed' : (ev.requiredOutcome ?? planFloor);
      return {
        source: 'monitor', sourceAccount: plan.target, eventType, platform: ev.platform ?? plan.platform,
        rawEventId: ev.rawEventId ?? `${plan.id}:${nextCursor ?? hashFn(JSON.stringify(ev))}:${i}`,
        businessKey: ev.businessKey,
        requiredOutcome: effectiveOutcome,
        targetSlug: plan.slug, planId: plan.id, priority: plan.priority,
        title: ev.title ?? `${plan.platform} 新事件`,
        summary: ev.summary ?? String(obj.summary || '发现新事件'),
        payload: ev.payload ?? ev,
      };
    });
    return { ok: true, cursor: nextCursor, events, summary: String(obj.summary || (events.length ? `发现 ${events.length} 条新事件` : '静默巡检完成')) };
  }
  if (obj.changed === true) {
    const cursor = obj.eventKey ?? obj.cursor ?? hashFn(trimmed);
    const sum = String(obj.summary || 'Monitor 检测到状态变更');
    return {
      ok: true, cursor, summary: sum,
      events: [{
        source: 'monitor', sourceAccount: plan.target, eventType: plan.eventType, platform: plan.platform,
        rawEventId: `${plan.id}:${cursor}`, targetSlug: plan.slug, planId: plan.id, priority: plan.priority,
        requiredOutcome: cfgOutcome ?? defaultRequiredOutcome(plan.eventType),
        title: `${plan.name} 新变化`, summary: sum, payload: obj.data ?? obj,
      }],
    };
  }
  return { ok: true, cursor: nextCursor, events: [], summary: String(obj.summary || '静默巡检完成，暂无新动态') };
}
