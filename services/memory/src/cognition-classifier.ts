import type { ClauseModality } from './cognition-types.js';

export const HYPOTHETICAL_RE = /(?:如果|假如|假设|要是|倘若|万一|试想|设想|倘使|\b(?:if\s+i|what\s+if|suppose|assuming|hypothetically)\b)/i;
export const QUESTION_RE = /(?:[?？]\s*$|会有什么|有什么风险|怎么样|好不好|行不行|可行吗|靠谱吗|是不是|能不能|要不要|吗$|呢$|么$|\b(?:should\s+i|would\s+it|what\s+are\s+the\s+risks)\b)/i;
export const QUOTED_RE = /(?:有人说|别人说|他说|她说|他们说|网上说|文章说|同事说|某人说|据称|听说|转述|引用|会议纪要|纪要里|文档里|记录里|聊天记录|日志里|摘录|备忘录里|邮件里|报告里|原文写着|写着|写道|记录着|记载|\b(?:someone\s+said|according\s+to)\b)/i;
export const UNDECIDED_RE = /(?:还没(?:有)?(?:决定|选定|确定|定下来|拍板)|尚未(?:决定|选定|确定)|暂未(?:决定|选定|确定)|没(?:有)?决定|并没有决定|不打算|不想用|\b(?:haven't|have\s+not|not\s+yet)\s+(?:decided|chosen|settled)\b)/i;
export const TENTATIVE_RE = /(?:也许|可能|待定|考虑一下|回头再看|先想想|暂未决定|\b(?:maybe|might|considering|not\s+sure)\b)/i;
export const REJECTED_RE = /(?:排除|否决|否掉|淘汰|不考虑|放弃方案|没采用|不采用)/i;
const SELF_CORRECT_PREFIX_RE = /^(?:算了|不对|换一下|重新定|改一下|更正一下)[，,：:\s]+/;
const REPORTED_QUOTE_WRAP_RE = /(?:里|写|说|提|记|称|引|据)[^「『“"]{0,8}[「『“"][^」』”"]+[」』”"]/;

export const DECISION_CUE_RE = /(?:我决定|决定用|决定采用|选择用|选定|就定|定为|定成|定下来|拍板|改用|换成|改为|改成|迁到|迁移到|不再用|不再使用|最终选择|采纳|确认采用|定方案|就用[^，,。；;？?]{1,24}吧|\b(?:decided?\s+to|settled\s+on|going\s+with|switched?\s+to|migrate\s+to)\b)/i;
const COMMITTED_REPLACE_RE = /(?:改用|换成|改为|改成|迁到|迁移到|决定用|决定采用|最终选择|选定|就定|定为|定成|拍板|确认采用|\b(?:switched?\s+to|decided?\s+to|settled\s+on|going\s+with|migrate\s+to)\b)/i;

const RATIONALE_EXPLICIT_RE = /(?:因为|由于|考虑到|为了|原因(?:是|在于)|\bbecause\b|\bsince\b)\s*([^。！？!?；;\r\n]{2,160})/i;
const REPLACES_AFTER_RE = /(?:不再用|不再使用|放弃|替代|替换|淘汰|停用)\s*([A-Za-z0-9_+#.-]{2,32}|[\u4e00-\u9fff]{2,16})/i;
const REPLACES_BEFORE_RE = /(?:从|把|将)\s*([A-Za-z0-9_+#.-]{2,32}|[\u4e00-\u9fff]{2,16})\s*(?:改用|换成|改为|改成|迁到|迁移到|替换为)/i;
const GENERIC_REPLACE_STOP = new Set(['这个', '那个', '原来', '之前', '旧的', '方案', '它', 'them', 'it', 'that', 'this', 'old']);
const SHORT_CHOICE_RE = /(?:用|选|走|采用|改为|改成|换成|迁到)\s*[A-Za-z0-9\u4e00-\u9fff]/i;

const TARGET_RULES: Readonly<Record<string, ReadonlyArray<{ key: string; label: string; re: RegExp }>>> = {
  database: [
    { key: 'personal', label: '个人数据库', re: /(?:个人|本地|单人|私人|\b(?:personal|local)\b)/i },
    { key: 'team', label: '团队数据库', re: /(?:团队|多人|协作|\b(?:team|shared)\b)/i },
    { key: 'analytics', label: '分析库', re: /(?:分析库|数仓|报表|\b(?:olap|analytics)\b)/i },
    { key: 'cache', label: '缓存', re: /(?:缓存|\bcache\b)/i },
    { key: 'vector', label: '向量库', re: /(?:向量库|语义索引|sidecar|\bvector\b)/i },
    { key: 'primary', label: '产品主库', re: /(?:主库|主数据库|业务库|产品主库|\b(?:primary|oltp)\b)/i },
  ],
  model: [
    { key: 'chat', label: '对话模型', re: /(?:对话|聊天|\bchat\b)/i },
    { key: 'task', label: '任务模型', re: /(?:任务|后台|执行|\btask\b)/i },
    { key: 'embedding', label: '嵌入模型', re: /(?:向量|嵌入|\bembedding\b)/i },
    { key: 'cognition', label: '认知模型', re: /(?:认知|抽取|记忆提取|\bcognition\b)/i },
  ],
  browser: [
    { key: 'headless', label: '无头浏览器', re: /(?:无头|\bheadless\b)/i },
    { key: 'cdp', label: 'CDP 浏览器', re: /\bcdp\b/i },
    { key: 'automation', label: '自动化浏览器', re: /(?:自动化|采集|发布|\bautomation\b)/i },
  ],
  sandbox: [
    { key: 'code', label: '代码沙箱', re: /(?:代码|脚本|\bcode\b)/i },
    { key: 'browser', label: '浏览器沙箱', re: /(?:浏览器|\bbrowser\b)/i },
    { key: 'ci', label: 'CI 沙箱', re: /(?:\bci\b|测试)/i },
  ],
  memory_engine: [
    { key: 'vector', label: '向量引擎', re: /(?:向量|语义|\bvector\b)/i },
    { key: 'primary', label: '主记忆引擎', re: /(?:主库|主引擎|\bprimary\b)/i },
  ],
  style: [
    { key: 'report', label: '报告风格', re: /(?:报告|总结|\breport\b)/i },
    { key: 'chat', label: '对话风格', re: /(?:对话|回复|\bchat\b)/i },
    { key: 'code', label: '代码风格', re: /(?:代码|注释|\bcode\b)/i },
  ],
};

export function splitSentences(text: string): string[] {
  const raw = text.split(/(?<=[。！？!?])\s*|[\r\n]+/);
  return raw.map((s) => s.trim()).filter(Boolean);
}

export function splitSubClauses(sentence: string): string[] {
  return sentence.split(/[，,；;]+/).map((s) => s.trim()).filter(Boolean);
}

export function classifyClauseModality(clause: string): ClauseModality {
  const trimmed = clause.trim().replace(SELF_CORRECT_PREFIX_RE, '').trim();
  if (!trimmed) return 'tentative';
  if (HYPOTHETICAL_RE.test(trimmed)) return 'hypothetical';
  if (QUESTION_RE.test(trimmed)) return 'question';
  if (QUOTED_RE.test(trimmed) || REPORTED_QUOTE_WRAP_RE.test(trimmed)) return 'quoted';
  if (UNDECIDED_RE.test(trimmed) || TENTATIVE_RE.test(trimmed)) return 'tentative';
  if (REJECTED_RE.test(trimmed) && !COMMITTED_REPLACE_RE.test(trimmed)) return 'rejected';
  return 'committed';
}

export function isNonCommittedStatement(text: string): boolean {
  const m = classifyClauseModality(text);
  return m === 'hypothetical' || m === 'question' || m === 'quoted' || m === 'tentative';
}

export function extractTargetObject(text: string, domainKey: string): string {
  const rules = TARGET_RULES[domainKey];
  if (!rules) return 'default';
  for (const r of rules) {
    if (r.re.test(text)) return r.key;
  }
  return 'default';
}

export function targetObjectLabel(domainKey: string, targetObject: string, fallback: string): string {
  if (targetObject === 'default') return fallback;
  const match = TARGET_RULES[domainKey]?.find((r) => r.key === targetObject);
  return match ? match.label : fallback;
}

export function buildSubjectKey(kind: string, domainKey: string, targetObject: string, appliesTo: string): string {
  return targetObject !== 'default'
    ? `${kind}:${domainKey}:${targetObject}:${appliesTo}`
    : `${kind}:${domainKey}:${appliesTo}`;
}

export function extractRationale(text: string, trailingClause?: string): string | undefined {
  const explicit = RATIONALE_EXPLICIT_RE.exec(text);
  if (explicit) {
    const cleaned = explicit[1].trim().replace(/[，,。；;！!]+$/, '').trim();
    if (cleaned.length >= 2) return cleaned.slice(0, 200);
  }
  if (trailingClause) {
    const clean = trailingClause.trim().replace(/[。；;！!]+$/, '').trim();
    if (clean.length >= 4 && !DECISION_CUE_RE.test(clean) && !isNonCommittedStatement(clean) && classifyClauseModality(clean) === 'committed') {
      return clean.slice(0, 200);
    }
  }
  return undefined;
}

export function extractReplacesMention(text: string): string | undefined {
  for (const re of [REPLACES_BEFORE_RE, REPLACES_AFTER_RE]) {
    const m = re.exec(text);
    if (!m) continue;
    const candidate = m[1].trim().replace(/[，,。；;！!]+$/, '').trim();
    if (candidate.length >= 2 && !GENERIC_REPLACE_STOP.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return undefined;
}

export interface ClauseDecisionSlice {
  text: string;
  targetObject: string;
  rationale?: string;
  replacesMention?: string;
  evidenceQuote: string;
}

export function hasMultiTargetDecision(sentence: string, domainKey: string): boolean {
  const trimmed = sentence.trim().replace(/[。]+$/, '').trim().replace(SELF_CORRECT_PREFIX_RE, '').trim();
  if (!trimmed || HYPOTHETICAL_RE.test(trimmed) || QUESTION_RE.test(trimmed)) return false;
  const parts = splitSubClauses(trimmed);
  if (parts.length < 2) return false;
  const targets = new Set<string>();
  for (const p of parts) {
    if (classifyClauseModality(p) !== 'committed') continue;
    const t = extractTargetObject(p, domainKey);
    if (t !== 'default' && (DECISION_CUE_RE.test(p) || SHORT_CHOICE_RE.test(p))) targets.add(t);
  }
  return targets.size >= 2;
}

export function splitDecisionSlices(
  sentence: string,
  domainKey: string,
  isForcedDecision: boolean
): ClauseDecisionSlice[] {
  const trimmed = sentence.trim().replace(/[。]+$/, '').trim().replace(SELF_CORRECT_PREFIX_RE, '').trim();
  if (!trimmed) return [];
  if (HYPOTHETICAL_RE.test(trimmed) || QUESTION_RE.test(trimmed)) return [];
  const parts = splitSubClauses(trimmed);
  if (parts.length <= 1) {
    const mod = classifyClauseModality(trimmed);
    if (mod !== 'committed') return [];
    return [{
      text: trimmed,
      targetObject: extractTargetObject(trimmed, domainKey),
      rationale: extractRationale(trimmed),
      replacesMention: extractReplacesMention(trimmed),
      evidenceQuote: trimmed,
    }];
  }

  // Detect multi-target decisions (e.g. "主库用 PostgreSQL，分析库用 DuckDB").
  const perPart = parts.map((p) => ({
    text: p,
    mod: classifyClauseModality(p),
    target: extractTargetObject(p, domainKey),
    hasChoice: isForcedDecision || DECISION_CUE_RE.test(p) || SHORT_CHOICE_RE.test(p),
  }));
  const distinctTargets = new Set(perPart.filter((p) => p.mod === 'committed' && p.hasChoice && p.target !== 'default').map((p) => p.target));
  if (distinctTargets.size >= 2) {
    const slices: ClauseDecisionSlice[] = [];
    for (const p of perPart) {
      if (p.mod !== 'committed' || !p.hasChoice || p.target === 'default') continue;
      slices.push({
        text: p.text,
        targetObject: p.target,
        rationale: extractRationale(p.text),
        replacesMention: extractReplacesMention(p.text),
        evidenceQuote: p.text,
      });
    }
    return slices;
  }

  // Otherwise check if sentence has a committed decision clause plus optional rationale/replaces context.
  const committedChoiceIdx = perPart.findIndex((p) => p.mod === 'committed' && (isForcedDecision || DECISION_CUE_RE.test(p.text)));
  if (committedChoiceIdx < 0) return [];
  const choicePart = perPart[committedChoiceIdx];
  const trailing = perPart.slice(committedChoiceIdx + 1).find((p) => !/(?:因为|由于|考虑到|为了|原因|\bbecause\b|\bsince\b)/i.test(p.text) && p.mod === 'committed')?.text;
  const fullContext = perPart.filter((p) => p.mod === 'committed' || p.mod === 'rejected').map((p) => p.text).join('，');
  const targetObject = choicePart.target !== 'default'
    ? choicePart.target
    : extractTargetObject(fullContext, domainKey);
  return [{
    text: fullContext || choicePart.text,
    targetObject,
    rationale: extractRationale(fullContext || choicePart.text, trailing),
    replacesMention: extractReplacesMention(fullContext || trimmed),
    evidenceQuote: choicePart.text,
  }];
}
