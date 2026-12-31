import type {
  ExternalActionFinishInput,
  ExternalActionRecord,
  ExternalActionReserveInput,
  ExternalActionReserveResult,
} from '../../contracts/external-action-types.js';
import {
  isValidCsdnArticleId,
  isValidCsdnArticleUrl,
  type CsdnActionInput,
  type CsdnDispatchPermit,
  type CsdnMandateStore,
  type CsdnPublishResult,
} from '../../contracts/csdn-mandates.js';
import { buildCsdnAction } from '../permissions/csdn-intent.js';

export interface CsdnActionLedgerGuard {
  reserve(input: ExternalActionReserveInput, recordInTx?: (id: string) => void): ExternalActionReserveResult;
  finish(
    input: ExternalActionFinishInput,
    owner: { taskId: string; scopeId: string },
    expected?: 'reserved' | 'uncertain',
    evidenceSource?: string,
  ): { updated: boolean; action: ExternalActionRecord | null };
}

/**
 * Guarded CSDN draft/publish execution:
 * 1. Normalizes payload via host adapter (`buildCsdnAction`)
 * 2. Reserves in `external_actions` atomically alongside `csdnMandates.recordReservation`
 * 3. Commits quota/permit via `csdnMandates.commitToDispatch` (marks `failed_safe` on pre-send reject)
 * 4. Dispatches through controlled `CsdnPublisherPort` and requires verified receipt (`adapter` evidence)
 *    before confirming; any ambiguity or missing live URL locks as `uncertain`!
 */
export async function guardCsdnPublish(
  guard: CsdnActionLedgerGuard,
  store: CsdnMandateStore | undefined,
  input: CsdnActionInput,
  taskId: string,
  scopeId: string,
  publishFn: (input: CsdnActionInput) => Promise<CsdnPublishResult>,
  permit?: CsdnDispatchPermit,
  attemptId?: string,
): Promise<CsdnPublishResult> {
  if (!store || !permit || permit.taskId !== taskId) {
    throw new Error('Authenticated CSDN approval required');
  }
  const normalized = buildCsdnAction(input);
  const { intent } = normalized;
  const cleanInput = normalized.input;
  const actionType = intent.operation === 'csdn.draft' ? 'draft_save' : 'publish';
  const owner = { taskId, scopeId };

  const resv = guard.reserve(
    {
      platform: 'csdn',
      account: intent.account,
      actionType,
      title: intent.title,
      content: cleanInput.markdownContent,
      mediaKeys: [...intent.tags, ...intent.categories],
      targetHint: intent.articleId ? `article:${intent.articleId}` : undefined,
      publishIntentId: intent.publishIntentId,
      taskId,
      attemptId,
      scopeId,
    },
    (id) => store.recordReservation(id, intent, permit),
  );
  if (!resv.allowed || !resv.actionId) {
    throw new Error(`Duplicate or uncertain CSDN action blocked (${resv.status}): ${resv.reason || 'check kith_action_list'}`);
  }

  try {
    store.commitToDispatch(resv.actionId, intent, permit);
  } catch (err) {
    guard.finish({ actionId: resv.actionId, status: 'failed_safe', note: 'CSDN dispatch not started' }, owner, 'reserved', 'adapter');
    throw err;
  }

  let result: CsdnPublishResult;
  let complete = false;
  try {
    result = await publishFn(cleanInput);
    const expectedStatus = intent.operation === 'csdn.draft' ? 'draft' : 'published';
    const articleId = result.articleId?.trim() ?? '';
    const hasId = isValidCsdnArticleId(articleId);
    const hasValidUrl = intent.operation === 'csdn.draft'
      ? (!result.articleUrl || isValidCsdnArticleUrl(result.articleUrl, { operation: 'csdn.draft', account: intent.account, articleId }))
      : isValidCsdnArticleUrl(result.articleUrl, { operation: 'csdn.publish', account: intent.account, articleId });
    complete = Boolean(
      result.ok
      && result.operation === intent.operation
      && result.account.trim().toLowerCase() === intent.account
      && result.status === expectedStatus
      && hasId
      && hasValidUrl,
    );
  } catch (err) {
    guard.finish({ actionId: resv.actionId, status: 'uncertain', note: 'CSDN 发布请求异常，结果待核实' }, owner, 'reserved', 'adapter');
    throw err;
  }

  const finalStatus = complete ? 'confirmed' : 'uncertain';
  const settled = guard.finish(
    {
      actionId: resv.actionId,
      status: finalStatus,
      externalId: result.articleId?.trim() || undefined,
      externalUrl: result.articleUrl?.trim() || undefined,
      note: result.note ? `CSDN ${finalStatus}: ${result.note}` : `CSDN ${finalStatus}`,
    },
    owner,
    'reserved',
    'adapter',
  );
  if (!settled.updated || finalStatus === 'uncertain') {
    throw new Error('CSDN 操作结果待核实，已锁定防重，请勿重复提交');
  }
  return result;
}
