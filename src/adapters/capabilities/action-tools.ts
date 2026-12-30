import type {
  DefineToolFn,
  ExternalActionStatus,
  InternalToolHandlers,
  InternalToolSpec,
} from '../../contracts/ports.js';

const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const optStrArray = (v: unknown): string[] | undefined => (
  Array.isArray(v) && v.every((item) => typeof item === 'string') ? v : undefined
);

export function createActionToolSpecs(handlers: InternalToolHandlers, defineTool: DefineToolFn): InternalToolSpec[] {
  const specs: InternalToolSpec[] = [];

  if (handlers.actionReserve) {
    const fn = handlers.actionReserve;
    specs.push(
      defineTool(
        'kith_action_reserve',
        'MANDATORY pre-publish idempotency guard: reserve a unique external publish/post before clicking publish or calling external APIs. Blocks duplicate or uncertain re-posts.',
        {
          platform: { type: 'string', min: 1, description: 'Platform slug, e.g. x, douyin, csdn, cnblogs, email' },
          account: { type: 'string', min: 1, description: 'Required account handle or ID (never omit), e.g. @MBene99866, smilexmr' },
          actionType: { type: 'string', min: 1, description: 'Action type: publish, draft_save, thread, reply, or send' },
          content: { type: 'string', min: 1, description: 'Full text/body to hash for duplicate detection' },
          title: { type: 'string', optional: true, description: 'Optional article title or subject' },
          mediaKeys: { type: 'string_array', min: 1, optional: true, description: 'Optional attached image/media filenames or hashes' },
          targetHint: { type: 'string', optional: true, description: 'Optional target URL/recipient hint' },
          targetKey: { type: 'string', optional: true, description: 'Business uniqueness key (e.g. comment:5432771) to block duplicate replies' },
          publishIntentId: { type: 'string', optional: true, description: 'Stable publish intent key across retries/copy revisions' },
        },
        (p, ctx) => fn({
          platform: String(p.platform),
          account: String(p.account),
          actionType: String(p.actionType),
          content: String(p.content),
          title: optStr(p.title),
          mediaKeys: optStrArray(p.mediaKeys),
          targetHint: optStr(p.targetHint),
          targetKey: optStr(p.targetKey),
          publishIntentId: optStr(p.publishIntentId),
        }, ctx),
      ),
    );
  }

  if (handlers.actionFinish) {
    const fn = handlers.actionFinish;
    specs.push(
      defineTool(
        'kith_action_finish',
        'Finalize a reserved external action after waiting & hard-reloading to verify live state. Use confirmed (with URL/ID), uncertain (never retry automatically), or failed_safe (verified NOT posted).',
        {
          actionId: { type: 'string', min: 1, description: 'actionId returned by kith_action_reserve' },
          status: { type: 'enum', values: ['confirmed', 'uncertain', 'failed_safe'], description: 'Verified outcome state' },
          externalId: { type: 'string', optional: true, description: 'Confirmed remote post/article/message ID' },
          externalUrl: { type: 'string', optional: true, description: 'Confirmed live URL on the platform' },
          note: { type: 'string', optional: true, description: 'Verification details or ambiguity reason' },
        },
        (p, ctx) => fn({
          actionId: String(p.actionId),
          status: p.status === 'confirmed' || p.status === 'uncertain' || p.status === 'failed_safe' ? p.status : 'uncertain',
          externalId: optStr(p.externalId),
          externalUrl: optStr(p.externalUrl),
          note: optStr(p.note),
        }, ctx),
      ),
    );
  }

  if (handlers.actionReconcile) {
    const reconcile = handlers.actionReconcile;
    specs.push(defineTool(
      'kith_action_reconcile',
      'Reconcile an uncertain action in this workstream with verified evidence (note + optional externalId/externalUrl).',
      {
        actionId: { type: 'string', min: 1, description: 'Uncertain action ID' },
        status: { type: 'enum', values: ['confirmed', 'failed_safe'], description: 'Verified outcome' },
        note: { type: 'string', min: 1, description: 'Verification evidence' },
        externalId: { type: 'string', optional: true, description: 'Verified external ID' },
        externalUrl: { type: 'string', optional: true, description: 'Verified URL' },
      },
      (args, ctx) => reconcile({
        actionId: String(args.actionId),
        status: args.status === 'confirmed' ? 'confirmed' : 'failed_safe',
        note: String(args.note),
        externalId: optStr(args.externalId),
        externalUrl: optStr(args.externalUrl),
      }, ctx),
    ));
  }

  if (handlers.actionList) {
    const fn = handlers.actionList;
    specs.push(
      defineTool(
        'kith_action_list',
        'List recent external publish/send ledger records and reconcile uncertain or confirmed actions.',
        {
          platform: { type: 'string', optional: true, description: 'Filter by platform slug' },
          account: { type: 'string', optional: true, description: 'Filter by account handle' },
          status: { type: 'enum', values: ['reserved', 'uncertain', 'confirmed', 'failed_safe'], optional: true, description: 'Filter by state' },
          limit: { type: 'number', integer: true, min: 1, max: 50, optional: true, description: 'Max records to return (default 20)' },
        },
        (p, ctx) => fn({
          platform: optStr(p.platform),
          account: optStr(p.account),
          status: optStr(p.status) as ExternalActionStatus | undefined,
          limit: typeof p.limit === 'number' ? p.limit : undefined,
        }, ctx),
      ),
    );
  }

  if (handlers.csdnPublish) {
    const fn = handlers.csdnPublish;
    specs.push(
      defineTool(
        'kith_csdn_publish',
        'Save a CSDN draft or publish a CSDN article through the controlled host adapter (Task Lane; matched csdn.draft/csdn.publish mandate or exact one-time confirmation; automatic dedup and verified receipt).',
        {
          account: { type: 'string', min: 1, max: 64, description: 'CSDN account ID/handle' },
          operation: { type: 'enum', values: ['csdn.draft', 'csdn.publish'], description: 'Controlled operation: csdn.draft or csdn.publish' },
          title: { type: 'string', min: 1, max: 200, description: 'Article title' },
          markdownContent: { type: 'string', min: 1, description: 'Full markdown body' },
          tags: { type: 'string_array', min: 1, optional: true, description: 'Optional article tags' },
          categories: { type: 'string_array', min: 1, optional: true, description: 'Optional article categories' },
          description: { type: 'string', optional: true, description: 'Optional short summary' },
          publishIntentId: { type: 'string', optional: true, description: 'Stable idempotency key across retries' },
          articleId: { type: 'string', optional: true, description: 'Optional existing CSDN draft/article ID to update' },
        },
        (p, ctx) => fn({
          account: String(p.account),
          operation: p.operation === 'csdn.draft' ? 'csdn.draft' : 'csdn.publish',
          title: String(p.title),
          markdownContent: String(p.markdownContent),
          tags: optStrArray(p.tags),
          categories: optStrArray(p.categories),
          description: optStr(p.description),
          publishIntentId: optStr(p.publishIntentId),
          articleId: optStr(p.articleId),
        }, ctx),
      ),
    );
  }

  return specs;
}
