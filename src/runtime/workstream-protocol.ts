import { profileName } from '../contracts/browser-profiles.js';
import { webPlatform } from './platform-catalog.js';
export { formatScopedLessonsSection } from './lesson-selector.js';

export type WorkstreamNextAction =
  | { action: 'continue'; nextGoal: string }
  | { action: 'wait'; waitFor: string; reason: string; wakeAtIso?: string }
  | { action: 'ask_user'; reason: string }
  | { action: 'done'; summary: string };

export interface ResolvedMonitorCommand {
  relPath: string;
  runner: string;
  image?: string;
  command: string;
}

const NEXT_BLOCK_RE = /```kith-next\r?\n([\s\S]*?)\r?\n```/g;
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

export function parseWorkstreamNextAction(text: string): WorkstreamNextAction | undefined {
  const matches = [...text.matchAll(NEXT_BLOCK_RE)];
  const last = matches.at(-1)?.[1]?.trim();
  if (!last) return undefined;
  try {
    const v = JSON.parse(last) as Record<string, unknown>;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    if (v.action === 'continue' && typeof v.nextGoal === 'string' && v.nextGoal.trim()) {
      return { action: 'continue', nextGoal: v.nextGoal.trim() };
    }
    if (v.action === 'wait' && typeof v.waitFor === 'string' && v.waitFor.trim() && typeof v.reason === 'string' && v.reason.trim()) {
      const wakeAtIso = typeof v.wakeAtIso === 'string' ? v.wakeAtIso.trim() : undefined;
      return { action: 'wait', waitFor: v.waitFor.trim(), reason: v.reason.trim(), wakeAtIso };
    }
    if (v.action === 'ask_user' && typeof v.reason === 'string' && v.reason.trim()) {
      return { action: 'ask_user', reason: v.reason.trim() };
    }
    if (v.action === 'done' && typeof v.summary === 'string' && v.summary.trim()) {
      return { action: 'done', summary: v.summary.trim() };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function stripWorkstreamNextBlock(text: string): string {
  return text.replace(/\r?\n?```kith-next\r?\n[\s\S]*?\r?\n```\s*$/g, '').trim();
}

export function inferWorkstreamMcpTags(ws: { platforms?: string[]; browserProfile?: string; monitor?: string }): string[] {
  if (ws.browserProfile === 'none') return [];
  if (ws.browserProfile) return ['browser:' + profileName(ws.browserProfile)];
  const platforms = ws.platforms ?? [];
  if (platforms.some(webPlatform)) return ['browser', 'web'];
  return [];
}

export function buildWorkstreamWorkerPrompt(slug: string, payload: Record<string, unknown>): string {
  const autonomy = payload.autonomy;
  const sandboxDir = typeof payload.sandboxDir === 'string' && payload.sandboxDir.trim() ? payload.sandboxDir.trim() : `sandbox/workstreams/${slug}`;
  const authRule = autonomy === 'full'
    ? 'Autonomy=FULL: User explicitly authorized full autonomous operation (publish posts, reply to comments, save drafts, update memory, and work within your assigned scope, subject to human approval of sandbox executions, email and restricted operations). Before any external publish/post, verify existing artifacts & live site state to avoid duplicate posts; call `kith_request_login` (waitForCompletion: true) if login/CAPTCHA is required.'
    : autonomy === 'manual'
      ? 'Autonomy=MANUAL: Execute only this explicit request. No autonomous continuation, external publication or sending. Ask the user before acting beyond this request.'
      : 'Autonomy=DRAFT: Research, draft, save drafts, and prepare replies autonomously; pause with `ask_user` before public publishing.';
  return [
    `This run advances long-term workstream "${slug}".`,
    authRule,
    `Method Selection (Efficiency First): Do NOT write custom monitor/polling scripts under \`workspace/tools/\` by default. Always evaluate the best path before acting: (1) Native capabilities, official APIs, or structured monitor plans (\`kith_monitor_plan_list\` / \`kith_monitor_plan_save\`, \`kith_subscription_list\` / \`kith_subscription_save\`, \`kith_notify_user\` for brief QQ/IM summaries, or \`builtin:email\` for bound IMAP mailboxes, \`kith_email_*\`, \`kith_schedule_wakeup\`, \`kith_memory_*\`, \`kith_sandbox_exec\` with workDir="${sandboxDir}"); (2) Dedicated external MCPs; (3) Browser automation (\`browser-use\`/\`playwright\` + \`kith_request_login\`) ONLY for web-only/interactive flows. Never claim monitoring is enabled unless a real plan ID exists in \`kith_monitor_plan_list\`, and use \`kith_notify_user\` ONLY after verified external outcomes or genuine blockers—never claim a QQ notification was sent without actually calling it.`,
    `Outcome & Learning Loop: Completing an action (e.g. publishing) is NOT success by itself—track real results (views, likes, replies, conversions, errors). Before repeating a pattern, review prior outcomes and apply any accumulated lessons below. Keep \`core.md\` strictly for explicit user preferences/boundaries (do NOT auto-edit it from metrics). When results underperform or a new tactic is warranted, benchmark 2-5 external high-performing peers, save ONE hypothesis via \`kith_memory_save(target: "lesson", scope: "ws:${slug}", kind: "playbook"|"invariant"|"antipattern", niche: "...", avoidWhen: "...", replaceLessonId: "optional obsolete id", summary: "...", content: "...")\`, and settle prior \`trial\` lessons with objective external outcomes via \`kith_lesson_feedback(lessonId, outcome: "win"|"fail"|"neutral", note)\`.`,
    `Always call kith_memory_save(target: "project", projectName: "${slug}") with Markdown body only (controls managed by Kith) to record verified progress, artifact paths, and next steps.`,
    'End your reply with one fenced `kith-next` JSON block choosing the next state: `{"action":"continue","nextGoal":"..."}` | `{"action":"wait","waitFor":"monitor|time|login:<site>|capability","reason":"...","wakeAtIso":"optional UTC ISO"}` | `{"action":"ask_user","reason":"..."}` | `{"action":"done","summary":"..."}`. Ongoing operations should return `wait` (or `continue` for next milestone), NOT `done`.',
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

export function parseMonitorOutput(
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

export function extractMonitorJsonError(stdout: string): string | null {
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
