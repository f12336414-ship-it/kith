const DIRECTIVE_CUE_RE = /(?:以后|今后|从此|从现在起|不要|别再|别发|禁止|严禁|不准|不得|必须|务必|一律|先审|改为|改成|取消|暂停|停止|不再|永远不|允许|恢复允许|可以自动|\b(?:never|do\s+not|don't|must\s+not|forbid|disable|always)\b)/i;

const RESTRICTIVE_RE = /(?:不要|别再|别发|禁止|严禁|不准|不得|不再|永远不|取消|暂停|停止|先审|必须先|\b(?:never|do\s+not|don't|must\s+not|forbid|disable)\b)/i;

const PERMISSIVE_RE = /(?:允许|恢复允许|可以|直接|自动|开启|放行|\b(?:allow|auto|enable|permit)\b)/i;

const NEGATION_RE = /(?:禁止|不要|别再|别发|严禁|不得|不准|不再|永远不|\b(?:never|do\s+not|don't|must\s+not|forbid|disable)\b)/i;

const STOP_BIGRAMS = new Set([
  '以后', '今后', '从此', '从现', '现在', '在起', '不要', '别再', '禁止', '严禁',
  '不准', '不得', '必须', '务必', '一律', '改为', '改成', '不再', '永远', '远不',
  '允许', '恢复', '可以', '直接', '一下', '这个', '那个', '就是', '策略', '设置',
  '规则', '要求', '注意', '记得', '默认', '所有', '平台', '请把', '帮我', '目前',
]);

const STOP_ASCII = new Set(['the', 'and', 'for', 'not', 'don', 'must', 'all', 'now', 'from', 'with', 'this', 'that']);

const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9_-]*/gi;

export function isDirectiveEvent(kind: string, body: string): boolean {
  if (kind === 'constraint' || kind === 'decision') return true;
  if (kind !== 'user_message' && kind !== 'chat.user') return false;
  return DIRECTIVE_CUE_RE.test(body);
}

export function isRestrictiveDirective(body: string): boolean {
  return RESTRICTIVE_RE.test(body);
}

export function isPermissiveStatement(text: string): boolean {
  return PERMISSIVE_RE.test(text) && !NEGATION_RE.test(text);
}

export function extractTopicTokens(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(ASCII_TOKEN_RE)) {
    const tok = match[0];
    if (tok.length >= 2 && !STOP_ASCII.has(tok)) out.add(tok);
  }
  for (const match of lower.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(match[0]);
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bg = chars[i] + chars[i + 1];
      if (!STOP_BIGRAMS.has(bg)) out.add(bg);
    }
  }
  return out;
}

export function hasTopicOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const tok of a) {
    if (b.has(tok)) return true;
  }
  return false;
}

export function scopesCompatible(directiveWorkId: string | undefined | null, memoryScope: string): boolean {
  if (!directiveWorkId || directiveWorkId === 'global' || memoryScope === 'global') return true;
  return directiveWorkId === memoryScope;
}

export function directiveConflictsWithMemory(
  directiveBody: string,
  directiveWorkId: string | undefined | null,
  directiveSeq: number,
  memory: { subject: string; value: string; appliesTo: string; seq: number }
): boolean {
  if (directiveSeq <= memory.seq) return false;
  if (!scopesCompatible(directiveWorkId, memory.appliesTo)) return false;
  if (!isRestrictiveDirective(directiveBody)) return false;
  if (!isPermissiveStatement(`${memory.subject} ${memory.value}`)) return false;
  const dirTokens = extractTopicTokens(directiveBody);
  const memTokens = extractTopicTokens(`${memory.subject} ${memory.value}`);
  return hasTopicOverlap(dirTokens, memTokens);
}
