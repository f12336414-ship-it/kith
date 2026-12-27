const ACTIVE_TASK_PRIORITY: Record<string, number> = {
  waiting_approval: 0,
  needs_human_check: 1,
  running: 2,
  queued: 3,
};

export function prioritizeActiveTasks<T extends { status: string }>(tasks: readonly T[]): T[] {
  return [...tasks].sort((a, b) => (ACTIVE_TASK_PRIORITY[a.status] ?? 4) - (ACTIVE_TASK_PRIORITY[b.status] ?? 4));
}
