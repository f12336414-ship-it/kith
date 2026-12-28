/** Local lesson lookup follows the active goal, never the reusable executor.
 * The main scope may use shared/general lessons; workstream tasks may only read
 * their own scoped and historical bare-slug lessons. */
export function lessonVisibleToScope(lessonScope: string, scopeId?: string): boolean {
  if (scopeId === undefined) return true;
  return lessonScope === scopeId || lessonScope.startsWith(scopeId + ':') ||
    (scopeId === 'main' && lessonScope === 'general') ||
    (scopeId.startsWith('ws:') && lessonScope === scopeId.slice(3));
}
