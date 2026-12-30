import type { RuleTarget, InternalToolName, Rule } from '../../contracts/permissions.js';
import type { ExternalActionRecord } from '../../contracts/ports.js';
import type { PermissionRequest } from '../../contracts/types.js';
import { redactSecrets } from '../../kernel/dlp.js';
import { hostPlatform, platformName } from '../workstreams/platform-catalog.js';

export function platformId(value: string): string {
  const label = platformName(value).toLowerCase();
  const ids: Record<string, string> = { '博客园': 'cnblogs', '稀土掘金': 'juejin', '抖音': 'douyin' };
  return Object.hasOwn(ids, label) ? ids[label] : label;
}

function id(value: unknown) {
  if (typeof value !== 'string' || redactSecrets(value) !== value) return;
  const v = value.trim().toLowerCase();
  return /^[\p{L}\p{N}@+_.-]{1,96}$/u.test(v) ? v : undefined;
}

export type ActionLookup = (id: string) => ExternalActionRecord | null;

// Use only structured execution arguments or the stored reservation, never a title or the last active tab.
export function operationTarget(scopeId: string, tool: InternalToolName | undefined, req: PermissionRequest,
  lookup?: ActionLookup): RuleTarget {
  const target: RuleTarget = { scopeId };
  const raw = (req.rawInput ?? {}) as Record<string, unknown>;
  if (tool === 'kith_send_email') return { scopeId, platform: 'email', account: id(raw.account) };
  if (tool === 'kith_csdn_publish') return { scopeId, platform: 'csdn', account: id(raw.account) };
  if (tool === 'kith_hf_files') return { scopeId, platform: 'huggingface' };
  if (tool === 'kith_read_public_page') {
    try {
      const name = hostPlatform(new URL(String(raw.url)).hostname);
      if (name) target.platform = platformId(name);
    } catch { /* The public page tool rejects invalid URLs. */ }
  }
  if (tool === 'kith_action_reserve' || tool === 'kith_action_reconcile') {
    const action = tool === 'kith_action_reserve' ? raw : lookup?.(String(raw.actionId));
    if (!action || (tool === 'kith_action_reconcile' && action.scopeId !== scopeId)) return target;
    const platform = id(action.platform);
    if (platform) return { scopeId, platform: platformId(platform), account: id(action.account) };
  }
  return target;
}

export function reserveRule(actionType: unknown): Rule {
  const type = String(actionType ?? '').toLowerCase().trim();
  if (/^(?:reply|comment|respond|comment_reply|reply_comment)$/.test(type)) return 'reply';
  if (/^(?:draft|draft_save|save_draft|save_to_draft|draft_upload|video_draft|article_draft)$/.test(type)) return 'draft';
  if (/^(?:publish|post|thread|article|update|edit|article_publish|article_update|publish_article|update_article|edit_article|post_update|publish_video|video_publish|video_post|post_video|upload_video)$/.test(type)) return 'publish';
  return 'restricted';
}
