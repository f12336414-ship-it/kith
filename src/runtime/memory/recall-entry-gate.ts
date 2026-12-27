const EDGE_TRIM_RE = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu;
const PURE_SYMBOL_OR_SHORT_DIGIT_RE = /^[\p{P}\p{S}\d\s]+$/u;

const SMALL_TALK_PHRASES = new Set([
  // Chinese greetings, acknowledgements, and bare control replies
  '你好', '您好', '嗨', '哈喽', '早', '早安', '早上好', '中午好', '下午好', '晚上好', '晚安',
  '在吗', '在不在', '谢谢', '感谢', '多谢', '辛苦了', '不客气',
  '好的', '好', '好啊', '好吧', '行', '行吧', '可以', '可以的',
  '嗯', '嗯嗯', '哦', '噢', '收到', '明白', '明白了', '了解', '知道了', '懂了',
  '没问题', '太好了', '不错', '棒', '赞',
  '继续', '开始', '下一步', '再见', '拜拜', '先这样', '算了', '不用了', '取消', '停止',
  // Compound short acks without substantive topic references
  '好的收到', '收到谢谢', '嗯好的', '好的谢谢', '谢谢你',
  // English greetings, acknowledgements, and bare control replies
  'hi', 'hello', 'hey', 'yo',
  'good morning', 'good afternoon', 'good evening', 'good night',
  'thanks', 'thank you', 'thx', 'ty',
  'ok', 'okay', 'k', 'kk', 'yes', 'yeah', 'yep', 'yup', 'no', 'nope', 'sure',
  'got it', 'understood', 'noted', 'sounds good', 'great', 'nice', 'cool',
  'continue', 'go ahead', 'proceed', 'next', 'bye', 'goodbye', 'cancel', 'stop',
]);

export interface RecallEntryGateResult {
  allow: boolean;
  reason: 'empty' | 'small_talk_or_ack' | 'substantive_query';
}

function normalizePhrase(raw: string): string {
  const stripped = raw.trim().replace(EDGE_TRIM_RE, '').toLowerCase();
  return stripped.replace(/[\s,，、。!！?？~～]+/g, ' ').trim();
}

export function shouldAutoRecallForChat(rawQuery: string): RecallEntryGateResult {
  const trimmed = rawQuery.trim();
  if (!trimmed) return { allow: false, reason: 'empty' };
  const normalized = normalizePhrase(trimmed);
  if (!normalized) return { allow: false, reason: 'small_talk_or_ack' };
  if (normalized.length <= 4 && PURE_SYMBOL_OR_SHORT_DIGIT_RE.test(normalized)) {
    return { allow: false, reason: 'small_talk_or_ack' };
  }
  const compact = normalized.replace(/\s+/g, '');
  if (SMALL_TALK_PHRASES.has(normalized) || SMALL_TALK_PHRASES.has(compact)) {
    return { allow: false, reason: 'small_talk_or_ack' };
  }
  return { allow: true, reason: 'substantive_query' };
}
