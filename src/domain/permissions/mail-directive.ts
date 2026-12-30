import type {LocalExecutionConstraintEffect} from '../../contracts/memory-constraints.js';

// Do not infer a blanket ban from “别给小王发邮件”, reported speech, or a question.
const lead = /^(?:(?:从现在起|从现在开始|以后|今后|现在|暂时|先|请你|请|你|一律|所有工位|全部工位|全局)[，,\s]*)+/u;
const stop = /^(?:请勿|别再|别|严禁|禁止|暂停|停止|不要|不得|不允许|不许|不再|取消)(?:再)?(?:替我|帮我)?(自动|直接)?(?:发送?|寄)?(?:任何|所有|一切)?(?:电子)?(?:邮件|电邮|信)(?:了)?$/u;
const review = /^(?:发|发送|寄)(?:电子)?(?:邮件|信)(?:之前|前|时)?(?:先)?(?:让我|由我|需要我|需要|必须|人工)(?:确认|审批|审核)$/u;
const enStop = /^(?:please\s+)?(?:stop|pause|never|do not|don't)\s+(?:(automatically)\s+)?(?:send(?:ing)?\s+)?(?:emails?|mail)(?:\s+(automatically))?$/i;
export function mailDirectiveEffect(raw:string): LocalExecutionConstraintEffect | undefined {
  const s = raw.trim().replace(/[。！!.]+$/u,'').trim().replace(lead,'');
  if (review.test(s) || /^(?:ask|confirm) before (?:sending )?(?:email|mail)s?$/i.test(s)) return 'ask';
  const zh = stop.exec(s);
  if (zh) return zh[1] && !/^(?:停止|暂停|取消)/u.test(s) ? 'ask' : 'forbid';
  const en = enStop.exec(s);
  return en ? en[1] || en[2] ? 'ask' : 'forbid' : undefined;
}

// Only standalone, direct mail commands can return a system-written receipt. Other chat
// (including stories, quotations and conditional questions) stays ordinary chat.
export function possiblyNarrowMailStop(raw:string): boolean {
  const s = raw.trim().replace(/[。！!.]+$/u,'').trim();
  return s.length <= 120 && !/[，,。；;？?\n「」“”"']/u.test(s) && !/(?:可能|如果|假设|是否|吗|呢|例如|举例|怎么|能否|能不能)/u.test(s)
    && /^(?:别|不要|禁止|严禁|暂停|停止)/u.test(s.replace(lead,'')) && /邮件|发信|电邮/u.test(s);
}
