import {mailDirectiveEffect, possiblyNarrowMailStop} from '../../domain/permissions/mail-directive.js';
import type {LocalExecutionConstraint} from '../../contracts/memory-constraints.js';
import type {EventBusPort} from '../../contracts/events.js';
import type {MessageRepo} from '../../contracts/ports.js';
import type {ChatTurnOptions} from './chat-turn.js';

export type VerifiedUserPolicy = (input: {text:string;scopeId:string;messageId:string}) => readonly LocalExecutionConstraint[] | void;

// Apply owner policy before the model queue; an isolated mail command gets a factual host
// receipt, not a model's promise. A narrower, unsupported request must not silently stop all mail.
export function captureOwnerPolicy(deps: {onVerifiedUserMessage?:VerifiedUserPolicy;messageRepo:MessageRepo; eventBus:EventBusPort}, options:ChatTurnOptions, text:string,
  scopeId:string, userId:string, assistantId:string): string | undefined {
  if (options.ownerInput !== true || options.systemTrigger || options.taskId) return;
  const prior = options.requestId ? deps.messageRepo.getById?.(assistantId) : undefined;
  if (prior?.scopeId === scopeId && prior.sessionId === 'owner-policy') return '这是已经处理过的历史命令，没有重复执行。请查看当前邮件委托和本地执行约束。';
  if (prior?.scopeId === scopeId && !mailDirectiveEffect(text) && !possiblyNarrowMailStop(text)) return;
  const rows = deps.onVerifiedUserMessage?.({text,scopeId,messageId:userId});
  const expected = mailDirectiveEffect(text);
  if (!expected && !possiblyNarrowMailStop(text)) return;
  const matching = rows?.find(r => r.actionKey === 'mail' && !r.revokedAt && r.effect === expected);
  const reply = matching
    ? (matching.effect === 'forbid' ? '已禁止受控邮件发送。' : '已添加逐封确认限制；更严格的禁令仍然生效。') +
      (matching.scopeKey.startsWith('ws:') ? '仅适用于工位 ' + matching.scopeKey.slice(3) + '。' : '') +
      '已交给邮件服务商的在途发送无法撤回。'
    : '这条消息没有改变现有邮件权限。若要全部暂停，请说“先别发邮件”；若只停一份委托，请到“设置 → 邮件委托”撤销它。';
  const base = {sessionId:'owner-policy',scopeId,turnId:userId,createdAt:new Date().toISOString()};
  if (!deps.messageRepo.getById?.(userId)) deps.messageRepo.append({...base,id:userId,role:'user',content:text});
  if (!deps.messageRepo.getById?.(assistantId)) deps.messageRepo.append({...base,id:assistantId,role:'assistant',content:reply});
  deps.eventBus.emit('chat.done',{sessionId:base.sessionId,scopeId,messageId:assistantId,content:reply,stopReason:'end_turn'});
  return reply;
}
