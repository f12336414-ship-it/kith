import type { TaskRecord } from '../contracts/types.js';

const ACTIVE_TASK_PRIORITY: Record<string, number> = {
  waiting_approval: 0,
  needs_human_check: 1,
  running: 2,
  queued: 3,
};

const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303F\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (CJK_OR_FULLWIDTH_RE.test(text[i])) cjkCount += 1;
    else otherCount += 1;
  }
  return Math.ceil(cjkCount * 1.5 + otherCount * 0.25);
}

export function prioritizeActiveTasks<T extends { status: string }>(tasks: readonly T[]): T[] {
  return [...tasks].sort((a, b) => (ACTIVE_TASK_PRIORITY[a.status] ?? 4) - (ACTIVE_TASK_PRIORITY[b.status] ?? 4));
}

export function formatActiveTaskLine(t: TaskRecord): string {
  return `- [${t.id} | ${t.queueProfile} | ${t.status}] ${t.title}`;
}

export function selectVisibleActiveTasks(
  activeTasks: readonly TaskRecord[],
  opts: { seeded: boolean; coreMemoryTokens: number; coreMemory?: string }
): TaskRecord[] {
  const ordered = prioritizeActiveTasks(activeTasks);
  if (opts.seeded) return ordered.slice(0, 8);
  const prefix = opts.coreMemory !== undefined
    ? `## Core Memory\n${opts.coreMemory.trim() || '(empty)'}\n\n## Active Tasks\n`
    : '## Active Tasks\n';
  const out: TaskRecord[] = [];
  let text = prefix;
  for (const task of ordered.slice(0, 12)) {
    const line = formatActiveTaskLine(task);
    const next = out.length === 0 ? `${text}${line}` : `${text}\n${line}`;
    if (estimateTokenCount(next) > opts.coreMemoryTokens) break;
    text = next;
    out.push(task);
  }
  return out;
}
