const EDGE_TRIM_RE = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu;
const PURE_SYMBOL_OR_SHORT_DIGIT_RE = /^[\p{P}\p{S}\d\s]+$/u;
const FOUR_DIGIT_YEAR_RE = /^(?:19|20)\d{2}$/;
const TRAILING_MODAL_RE = /[呀啊呢啦嘛哦噢哈呗咯~～]+$/u;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

const SMALL_TALK_PHRASES = new Set([
  // Chinese greetings and acknowledgements
  '你好', '您好', '嗨', '哈喽', '早', '早安', '早上好', '中午好', '下午好', '晚上好', '晚安',
  '在吗', '在不在', '谢谢', '感谢', '多谢', '辛苦', '辛苦了', '不客气',
  '好的', '好', '行', '可以', '可以的',
  '嗯', '嗯嗯', '哦', '噢', '收到', '明白', '明白了', '了解', '知道了', '懂了',
  '没问题', '太好了', '不错', '棒', '赞',
  '再见', '拜拜', '先这样', '算了', '不用', '不用了', '取消', '停止',
  '好的收到', '收到谢谢', '嗯好的', '好的谢谢', '谢谢你', '好的多谢',
  // English greetings and acknowledgements
  'hi', 'hello', 'hey', 'yo',
  'good morning', 'good afternoon', 'good evening', 'good night',
  'thanks', 'thank you', 'thx', 'ty',
  'ok', 'okay', 'k', 'kk', 'yes', 'yeah', 'yep', 'yup', 'no', 'nope', 'sure',
  'got it', 'understood', 'noted', 'sounds good', 'great', 'nice', 'cool',
  'bye', 'goodbye', 'cancel', 'stop',
]);

// Bare control words skip auto-recall ONLY in warm sessions that already hold live context.
const WARM_ONLY_CONTROL_PHRASES = new Set([
  '继续', '开始', '下一步',
  'continue', 'go ahead', 'proceed', 'next',
]);

export interface RecallEntryGateOptions {
  isWarmSession?: boolean;
}

export interface RecallEntryGateResult {
  allow: boolean;
  reason: 'empty' | 'small_talk_or_ack' | 'warm_control' | 'substantive_query';
}

function normalizePhrase(raw: string): string {
  const stripped = raw.trim().replace(EDGE_TRIM_RE, '').toLowerCase();
  return stripped.replace(/[\s,，、。!！?？~～]+/g, ' ').trim();
}

function stripTrailingModalParticles(compact: string): string {
  if (!CJK_CHAR_RE.test(compact) || Array.from(compact).length > 8) return compact;
  let cur = compact;
  while (cur.length > 1 && TRAILING_MODAL_RE.test(cur)) {
    cur = cur.replace(TRAILING_MODAL_RE, '').trim();
  }
  return cur;
}

export function shouldAutoRecallForChat(rawQuery: string, opts?: RecallEntryGateOptions): RecallEntryGateResult {
  const trimmed = rawQuery.trim();
  if (!trimmed) return { allow: false, reason: 'empty' };
  const normalized = normalizePhrase(trimmed);
  if (!normalized) return { allow: false, reason: 'small_talk_or_ack' };
  if (FOUR_DIGIT_YEAR_RE.test(normalized)) {
    return { allow: true, reason: 'substantive_query' };
  }
  if (normalized.length <= 4 && PURE_SYMBOL_OR_SHORT_DIGIT_RE.test(normalized)) {
    return { allow: false, reason: 'small_talk_or_ack' };
  }
  const compact = normalized.replace(/\s+/g, '');
  const demodalized = stripTrailingModalParticles(compact);
  if (SMALL_TALK_PHRASES.has(normalized) || SMALL_TALK_PHRASES.has(compact) || SMALL_TALK_PHRASES.has(demodalized)) {
    return { allow: false, reason: 'small_talk_or_ack' };
  }
  if (opts?.isWarmSession === true && (
    WARM_ONLY_CONTROL_PHRASES.has(normalized)
    || WARM_ONLY_CONTROL_PHRASES.has(compact)
    || WARM_ONLY_CONTROL_PHRASES.has(demodalized)
  )) {
    return { allow: false, reason: 'warm_control' };
  }
  return { allow: true, reason: 'substantive_query' };
}
