export type ConstraintAttribute =
  | 'approval'
  | 'language'
  | 'publish'
  | 'overwrite'
  | 'template'
  | 'model'
  | 'tool_method'
  | 'general';

export type ConstraintPolarity = 'require' | 'deny' | 'allow' | 'assign' | 'revoke';
export type ConstraintOperation = 'assign' | 'replace' | 'revoke' | 'deny' | 'require' | 'allow' | 'verbatim';

export interface ConstraintClause {
  clauseId: string;
  operation: ConstraintOperation;
  object: string;
  attribute: ConstraintAttribute;
  previousValue?: string;
  value: string;
  polarity: ConstraintPolarity;
  isRule: boolean;
  isRevision: boolean;
  isPureRevoke: boolean;
  msgId?: string;
  body: string;
  version: number;
  supersedes: string[];
  raw: string;
}

const QUESTION_RE = /[?？]$|(?:吗|么|呢)[?？。！!]*$|(?:是否|能不能|可不可以|要不要|是不是|能否|行不行|会怎样|怎么办)/;
const HYPOTHETICAL_RE = /^(?:如果|假如|假设|要是|万一|倘若|if\b|suppose\b|what\s+if\b)/i;
const QUOTED_EXAMPLE_RE = /(?:他说|她说|别人说|引用|例如|比如|举例|示例|quote|example)\s*[:：]?\s*[「“"']/i;

// Ordered longest-first so "使用" is NEVER split as "使" + "用".
const DROP_VERBS = '不再使用|不再采用|不再用|不要再使用|不要再采用|不要再用|不要使用|不要采用|不要用|别再使用|别再采用|别再用|别使用|别采用|别用|不再用了|不要用了|别再用了|别用了|不用了|不用';
const REPLACE_VERBS = '改用|改成用|改为|改成|换用|换成|替换成|替换为|切到|切换为|切换到|改回|换回|恢复为|恢复用';
const REV_VERBS = `${DROP_VERBS}|${REPLACE_VERBS}`;
const ASSIGN_VERBS = '统一使用|默认使用|一律使用|必须使用|固定使用|统一采用|默认采用|一律采用|必须采用|统一用|默认用|一律用|必须用|固定用|只使用|仅使用|只采用|仅采用|只用|仅用|保持用|保持为|保持|使用|采用|选用|定为|设为|固定为|用';
const ALL_VERBS = `${REV_VERBS}|${ASSIGN_VERBS}`;
const ASSIGN_VERB_RE = new RegExp(`^(.*?)(?:必须|统一|默认|一律|固定|直接|都)?(${ALL_VERBS})\\s*([^，。,.;；、]{1,40})$`);
const EXPLICIT_POLICY_VERB_RE = new RegExp(`^(?:${REV_VERBS}|统一使用|默认使用|一律使用|必须使用|固定使用|统一采用|默认采用|一律采用|必须采用|统一用|默认用|一律用|必须用|固定用|只使用|仅使用|只采用|仅采用|只用|仅用|保持用|保持为|定为|设为|固定为)$`);
const NARRATIVE_SUBJ_RE = /^(?:(?:我|你|他|她|我们|他们|大家)?(?:昨天|前天|今天|刚才|刚刚|上次|昨晚|上午|下午|晚上|之前|以前)|(?:我|他|她)(?:刚|已经|曾经|也|还|正|在))/;
const NARRATIVE_VAL_RE = /(?:了|过|着|给我|帮我|一下|一个|一张|一次|一篇|一段)/;
const POSITIVE_POLICY_VERBS = '统一使用|默认使用|一律使用|必须使用|固定使用|统一采用|默认采用|一律采用|必须采用|统一用|默认用|一律用|必须用|固定用|只使用|仅使用|只采用|仅采用|只用|仅用|使用|采用|用';
const SUBJECTLESS_REPLACE_RE = new RegExp(`^(?:先|再|现在|之后|以后|直接|全都|全部|都)?(${REPLACE_VERBS}|${POSITIVE_POLICY_VERBS})\\s*([^，。,.;；、]{1,40})$`);
const DROP_CLAUSE_RE = new RegExp(`^(.{1,20}?)(?:${DROP_VERBS})\\s*([^，。,.;；、]{0,40})$`);
const NEGATION_IN_OBJECT_RE = /(?:别|勿|不要|不得|不能|不可|不再|禁止|不许|不准|不用|未|没|非|无|不)/;

const CONSTRAINT_RE = /仅限|只写|只能|只允许|未经|不得|不允许|禁止|必须|不要再用|不要用|不要|别再用|别用|别再|绝不|先确认|一律|统一用|默认用|以后都|never\b|must\b|only\b|do not\b|don't\b/i;
const REVISION_RE = /不再使用|不再采用|不再用|不要再用|不要用|别再用|别用|别再|改用|改为|改成|换成|换用|替换成|替换为|切换为|切换到|切到|改回|换回|恢复为|恢复用|作废|废弃|取消|不再|推翻|撤回|覆盖(?:掉|了)?(?:旧|原|之前|前面|上述|该|此)?(?:约定|规则|约束)|旧约定|旧规则|原约定|原规则|不用.*改|instead\b|override\s+(?:the\s+)?(?:previous|old|earlier|former|rule)|supersede|revoke|no longer/i;
export const REPLACEMENT_RE = /改用|改为|改成|换成|换用|替换成|替换为|切换为|切换到|切到|改回|换回|恢复为|恢复用|以后|必须|只|仅|一律|统一|默认|instead\b|use\b|no longer/i;
export const GLOBAL_REVOKE_RE = /(?:旧约定|旧规则|原约定|原规则|之前.{0,8}(?:约定|规则|约束)|前面.{0,8}(?:约定|规则|约束)|(?:全部|所有)(?:约定|规则|约束)).{0,8}(?:作废|废弃|取消|推翻|撤回|覆盖)|(?:作废|废弃|推翻|撤回).{0,6}(?:全部|所有|上述)?(?:旧约定|旧规则|原约定|原规则)|(?:earlier|previous|former)\s+rules?\b.{0,12}(?:override|supersede|revoke)|(?:override|supersede|revoke)\s+(?:all|previous|old|earlier|former)\s+rules?/i;
export const AMBIGUOUS_REF_RE = /旧约定|旧规则|原约定|原规则|前面|上述|那个|这个|它|前者|后者|earlier|previous|former|that rule|old rule|^改(?:用|为|成)|[，,]\s*改(?:用|为|成)/i;
const PURE_REVOKE_RE = /^(?:(?:把|将)?(?:之前的?|原来的?|刚才的?|上述)?(?:旧约定|旧规则|原约定|原规则|规定|约定|规则|限制|约束)(?:全部|都)?(?:作废|废弃|取消|撤回|推翻)[，。,.\s]*)+$/i;

const GENERIC_NON_OBJECTS = new Set([
  '旧约定', '旧规则', '原约定', '原规则', '约定', '规则', '规定', '限制', '约束', '这个', '那个',
  '它', '全部', '所有', '以后', '现在', '之前', '前面', '上述', '默认', '统一', '一律', '必须',
  '也', '还', '并且', '而且', '同时', '另外', '此外',
  '未经确认', '先确认', 'rules', 'rule', 'it', 'that', 'this',
]);

function isNonRuleSentence(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (QUESTION_RE.test(trimmed)) return true;
  if (HYPOTHETICAL_RE.test(trimmed)) return true;
  if (QUOTED_EXAMPLE_RE.test(trimmed)) return true;
  return false;
}

function detectAttribute(clause: string): ConstraintAttribute {
  if (/英文|中文|日文|双语|\b(?:english|chinese|japanese|bilingual)\b/i.test(clause) || /语言|语种/.test(clause)) {
    return 'language';
  }
  if (/覆盖|覆写|删除|清空|\b(?:overwrite|delete|clobber)\b/i.test(clause) && !/旧约定|旧规则|原约定|原规则/.test(clause)) {
    return 'overwrite';
  }
  if (/发布|外发|上线|草稿|\b(?:publish|draft)\b/i.test(clause)) {
    return 'publish';
  }
  if (/先确认|未经确认|先审批|批准后|确认后再|\b(?:must confirm|before sending|approval)\b/i.test(clause)) {
    return 'approval';
  }
  if (/模板|格式|样式|\b(?:template|format|style)\b/i.test(clause)) {
    return 'template';
  }
  if (/模型|\bmodel\b/i.test(clause)) {
    return 'model';
  }
  if (ASSIGN_VERB_RE.test(clause) || /\b(?:use|instead)\b/i.test(clause)) {
    return 'tool_method';
  }
  return 'general';
}

function detectPolarity(clause: string, isPureRevoke: boolean): ConstraintPolarity {
  if (isPureRevoke) return 'revoke';
  if (/不得|不允许|禁止|不要再用|不要用|不要|别再用|别用|别再|绝不|不再|\b(?:never|do not|don't|forbid)\b/i.test(clause)) return 'deny';
  if (/必须|先确认|未经|只能|只允许|仅限|只写|\bmust\b|\bonly\b/i.test(clause)) return 'require';
  if (/允许|\ballow\b/i.test(clause)) return 'allow';
  return 'assign';
}

function normalizeObjectCandidate(raw: string): string {
  let obj = raw
    .trim()
    .replace(/^(?:以后|现在|目前|当前|后续|所有|全部|任何|每次|若|如果|当)?/, '')
    .replace(/^(?:把|将|对|关于|给|向)/, '')
    .replace(/^(?:发送|发出|发|写|编写|撰写|生成|制作|编辑|修改|调整|操作)/, '')
    .replace(/(?:的)?(?:标题|正文|内容|格式|样式|模板|版本|模式)$/, '');
  let prev = '';
  while (obj !== prev) {
    prev = obj;
    obj = obj.replace(/(?:以后|今后|从此|之后|后续|现在|目前|当前|全都|全部|所有|一律|统一|默认|固定|直接|都|先|再)+$/, '').trim();
  }
  obj = obj.replace(/^(?:旧|原|新|该|此|这个|那个)/, '').trim().toLowerCase();
  if (!obj || GENERIC_NON_OBJECTS.has(obj)) return '';
  if (NEGATION_IN_OBJECT_RE.test(obj)) return '';
  if (/^(?:必须|不要|不得|禁止|只能|只写|只允许|未经|改用|改为|改成|换成|换用|作废|取消|统一|默认|一律)/.test(obj)) return '';
  return obj;
}

function extractObjectAndValue(clause: string): { object: string; value: string } {
  const assignMatch = ASSIGN_VERB_RE.exec(clause);
  if (assignMatch) {
    const obj = normalizeObjectCandidate(assignMatch[1]);
    const val = assignMatch[3].replace(/(?:吗|呢|了吧|了|吧)$/, '').trim().toLowerCase();
    return { object: obj, value: val };
  }

  const verbObjMatch = /(?:发布|外发|覆盖|覆写|删除|清空|发送|发出|修改|编辑)\s*([^\s，。,.;；、]{1,16})$/.exec(clause);
  if (verbObjMatch) {
    const obj = normalizeObjectCandidate(verbObjMatch[1]);
    if (obj) return { object: obj, value: '' };
  }

  const prefixMatch = /^([^\s，。,.;；、]{2,16}?)(?:必须|未经|不得|不允许|禁止|只能|只写|只允许|不要|绝不|一律|只)/.exec(clause);
  if (prefixMatch) {
    const obj = normalizeObjectCandidate(prefixMatch[1]);
    if (obj) return { object: obj, value: '' };
  }

  const enMatch = /^([a-z][a-z0-9_-]{1,24})\s+(?:must|should|never|only|use)\b/i.exec(clause);
  if (enMatch) {
    return { object: normalizeObjectCandidate(enMatch[1]), value: '' };
  }
  return { object: '', value: '' };
}

function isAssignRuleClause(clean: string): boolean {
  const m = ASSIGN_VERB_RE.exec(clean);
  if (!m) return false;
  const obj = normalizeObjectCandidate(m[1]);
  const val = m[3].trim();
  if (obj.length < 2 || val.length < 1 || val.length > 40) return false;
  if (!EXPLICIT_POLICY_VERB_RE.test(m[2])) {
    if (NARRATIVE_SUBJ_RE.test(m[1].trim()) || NARRATIVE_VAL_RE.test(val)) return false;
  }
  return true;
}

function inferOperation(polarity: ConstraintPolarity, isRevision: boolean, isPureRevoke: boolean): ConstraintOperation {
  if (isPureRevoke || polarity === 'revoke') return 'revoke';
  if (polarity === 'deny') return 'deny';
  if (isRevision) return 'replace';
  if (polarity === 'require') return 'require';
  if (polarity === 'allow') return 'allow';
  return 'assign';
}

export function parseRuleClauses(clean: string, msgId?: string): ConstraintClause[] {
  const majorParts = clean.split(/[；;。\n]+/).map((p) => p.trim()).filter(Boolean);
  const out: ConstraintClause[] = [];
  let seq = 0;
  const pushText = (body: string, raw = body) => {
    const c = parseConstraintClause(body, msgId, seq++, 1);
    c.raw = raw;
    out.push(c);
  };
  for (const part of majorParts) {
    if (isNonRuleSentence(part)) continue;
    if (GLOBAL_REVOKE_RE.test(part) && REVISION_RE.test(part) && !part.includes('，') && !part.includes('、')) {
      pushText(part);
      continue;
    }
    const sub = part.split(/[、，,]+/).map((p) => p.trim()).filter(Boolean);
    if (sub.length < 2) { pushText(part); continue; }
    // Subject carry-over: preserve structured operation='replace' + previousValue across "X别再用A，用C".
    const merged: ConstraintClause[] = [];
    let lastSubject = '';
    let unsafeCarry = false;
    for (let i = 0; i < sub.length; i += 1) {
      const cur = sub[i];
      const dropMatch = DROP_CLAUSE_RE.exec(cur);
      const next = sub[i + 1];
      if (dropMatch) {
        const rawSubj = dropMatch[1].trim();
        const prevVal = (dropMatch[2] ?? '').replace(/(?:了|吧|呢)$/, '').trim().toLowerCase() || undefined;
        const subj = !NEGATION_IN_OBJECT_RE.test(rawSubj) ? normalizeObjectCandidate(rawSubj) : '';
        if (subj.length >= 2 && next && SUBJECTLESS_REPLACE_RE.test(next) && !NEGATION_IN_OBJECT_RE.test(next)) {
          const synth = `${subj}${next.trim()}`;
          const parsedSynth = parseConstraintClause(synth, msgId, seq++, 1);
          if (parsedSynth.polarity !== 'deny' && parsedSynth.object === subj) {
            lastSubject = subj;
            merged.push({ ...parsedSynth, operation: 'replace', isRevision: true, isRule: true, previousValue: prevVal, raw: `${cur}，${next}` });
            i += 1;
            continue;
          }
          unsafeCarry = true;
          break;
        }
        if (next && SUBJECTLESS_REPLACE_RE.test(next)) { unsafeCarry = true; break; }
        if (subj.length >= 2) lastSubject = subj;
        else if (lastSubject) { unsafeCarry = true; break; }
      } else if (SUBJECTLESS_REPLACE_RE.test(cur)) {
        if (lastSubject && !NEGATION_IN_OBJECT_RE.test(cur) && !NEGATION_IN_OBJECT_RE.test(lastSubject)) {
          const synth = `${lastSubject}${cur.trim()}`;
          const parsedSynth = parseConstraintClause(synth, msgId, seq++, 1);
          if (parsedSynth.polarity !== 'deny' && parsedSynth.object === lastSubject) {
            merged.push({ ...parsedSynth, raw: cur });
            continue;
          }
        }
        unsafeCarry = true;
        break;
      } else {
        const extracted = extractObjectAndValue(cur);
        if (extracted.object && !NEGATION_IN_OBJECT_RE.test(extracted.object)) lastSubject = extracted.object;
      }
      const single = parseConstraintClause(cur, msgId, seq++, 1);
      merged.push(single);
    }
    if (unsafeCarry) { pushText(part); continue; }
    const concrete = merged.filter((c) => (c.isRule || c.isRevision) && !c.isPureRevoke);
    if (concrete.length >= 2) out.push(...concrete);
    else if (merged.length < sub.length && concrete.length === 1) out.push(concrete[0]);
    else pushText(part);
  }
  return out;
}

export function splitRuleClauses(clean: string): string[] {
  return parseRuleClauses(clean).map((c) => c.body);
}

export function parseConstraintClause(body: string, msgId?: string, idx = 0, version = 1): ConstraintClause {
  const clean = body.replace(/\s+/g, ' ').trim();
  const nonRule = isNonRuleSentence(clean);
  const isPureRevoke = !nonRule && PURE_REVOKE_RE.test(clean);
  const isRevision = !nonRule && REVISION_RE.test(clean);
  const isRule = !nonRule && (CONSTRAINT_RE.test(clean) || isAssignRuleClause(clean));
  const attribute = detectAttribute(clean);
  const polarity = detectPolarity(clean, isPureRevoke);
  const operation = nonRule ? 'verbatim' : inferOperation(polarity, isRevision, isPureRevoke);
  const { object, value } = nonRule ? { object: '', value: '' } : extractObjectAndValue(clean);
  return { clauseId: `${msgId ?? 'saved'}:${idx}`, operation, object, attribute, value, polarity, isRule, isRevision, isPureRevoke, msgId, body: clean, version, supersedes: [], raw: clean };
}

export function areAttributesCompatible(existing: ConstraintAttribute, incoming: ConstraintAttribute): boolean {
  if (existing === incoming) return true;
  const methodFamily = new Set<ConstraintAttribute>(['template', 'model', 'tool_method', 'general']);
  if (incoming === 'tool_method' && methodFamily.has(existing)) return true;
  if (existing === 'tool_method' && (incoming === 'template' || incoming === 'model')) return true;
  if (incoming === 'general' || existing === 'general') return methodFamily.has(existing) && methodFamily.has(incoming);
  return false;
}
