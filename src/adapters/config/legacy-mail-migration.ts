import { createHash } from 'node:crypto';
import type { LocalExecutionConstraintInput, LocalExecutionConstraintRepo } from '../../contracts/memory-constraints.js';
import { ApprovalConfigError } from '../../contracts/permissions.js';
import type { KithSettings } from '../../contracts/settings-types.js';

type ObjectRow = Record<string, unknown>;
const record = (v: unknown): v is ObjectRow => !!v && typeof v === 'object' && !Array.isArray(v);
const invalid = () => new ApprovalConfigError('旧邮件权限配置无效；请修复 settings.json 后重启。');

// This is a disk-upgrade reader only, never a live API input format.
export function extractLegacyMailRules(parsed: Partial<KithSettings>) {
  const patch = structuredClone(parsed);
  const settings: unknown = patch.approvals;
  const restrictions: LocalExecutionConstraintInput[] = [];
  let changed = false;

  function take(rules: unknown, scopeKey: string, account?: string, platform = 'email') {
    if (!record(rules) || !Object.hasOwn(rules, 'mail')) return;
    const mode = rules.mail;
    if (platform !== 'email' || (typeof mode !== 'string' || !['allow','deny','ask'].includes(mode))) throw invalid();
    changed = true;
    delete rules.mail;
    if (mode === 'allow') return; // No evidence of a confirmed business delegation.
    const effect = mode === 'deny' ? 'forbid' : 'ask';
    const mailTarget = account ? { account } : {};
    const id = 'legacy-mail:' + createHash('sha256').update(JSON.stringify([scopeKey, account, effect])).digest('hex');
    const sourceText = '旧邮件权限迁移：' + scopeKey + (account ? ' / 发件账号 ' + account : '') + (effect === 'forbid' ? ' / 禁止发送' : ' / 逐封确认');
    restrictions.push({ id, scopeKey, actionKey: 'mail', effect, mailTarget, sourceText, sourceMessageId: id });
  }

  if (record(settings)) {
    take(settings.defaults, 'global');
    if (record(settings.scopes)) for (const [scope, rules] of Object.entries(settings.scopes)) take(rules, scope);
    if (Array.isArray(settings.targets)) for (const row of settings.targets) {
      if (record(row) && record(row.rules) && Object.hasOwn(row.rules, 'mail')) {
        if (typeof row.scopeId !== 'string' || typeof row.platform !== 'string'
          || (row.account !== undefined && typeof row.account !== 'string')) throw invalid();
        take(row.rules, row.scopeId, row.account, row.platform);
      }
    }
  }
  return { patch, changed, restrictions };
}

/** The normal settings validator runs before this function; never drop old
 * restrictions until all imported rows have been durably recorded.
 * A crash between DB writes and rename cannot cause a gap; source IDs
 * deduplicate even previously revoked rows. No scheduler starts until done. */
export function persistMigratedMailRules(next: KithSettings, migration: ReturnType<typeof extractLegacyMailRules>,
  repo: Pick<LocalExecutionConstraintRepo, 'upsert'> | undefined, persist: (settings: KithSettings) => void) {
  if (!migration.changed) return;
  if (migration.restrictions.length && !repo) throw new ApprovalConfigError('无法迁移旧邮件限制：本地执行策略存储不可用。');
  for (const row of migration.restrictions) repo!.upsert(row);
  const approvals = next.approvals!;
  approvals.scopes = Object.fromEntries(Object.entries(approvals.scopes).filter(([, rules]) => Object.keys(rules).length));
  if (approvals.targets) {
    approvals.targets = approvals.targets.filter(t => Object.keys(t.rules).length || Object.keys(t.notifications ?? {}).length);
    if (!approvals.targets.length) delete approvals.targets;
  }
  persist(next);
}
