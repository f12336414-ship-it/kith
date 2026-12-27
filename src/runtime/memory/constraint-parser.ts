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

export interface ConstraintClause {
  clauseId: string;
  object: string;
  attribute: ConstraintAttribute;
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

const CONSTRAINT_RE = /仅限|只写|只能|只允许|未经|不得|不允许|禁止|必须|不要|绝不|先确认|一律|统一用|默认用|以后都|never\b|must\b|only\b|do not\b|don't\b/i;
const ASSIGN_RULE_RE = /^[\u4e00-\u9fffA-Za-z0-9_-]{2,}(?:统一|默认|必须|一律|都)?(?:改用|改为|改成|换成|换用|用)\s*[\u4e00-\u9fffA-Za-z0-9_.-]{1,14}(?:\s+[\u4e00-\u9fffA-Za-z0-9_.-]{1,14}){0,2}$/i;
const REVISION_RE = /改用|改为|改成|换成|换用|作废|废弃|取消|不再|推翻|撤回|覆盖(?:掉|了)?(?:旧|原|之前|前面|上述|该|此)?(?:约定|规则|约束)|旧约定|旧规则|原约定|原规则|不用.*改|instead\b|override\s+(?:the\s+)?(?:previous|old|earlier|former|rule)|supersede|revoke|no longer/i;
export const REPLACEMENT_RE = /改用|改为|改成|换成|换用|以后|必须|只|仅|一律|统一|默认|instead\b|use\b|no longer/i;
export const GLOBAL_REVOKE_RE = /(?:旧约定|旧规则|原约定|原规则|之前.{0,8}(?:约定|规则|约束)|前面.{0,8}(?:约定|规则|约束)|(?:全部|所有)(?:约定|规则|约束)).{0,8}(?:作废|废弃|取消|推翻|撤回|覆盖)|(?:作废|废弃|推翻|撤回).{0,6}(?:全部|所有|上述)?(?:旧约定|旧规则|原约定|原规则)|(?:earlier|previous|former)\s+rules?\b.{0,12}(?:override|supersede|revoke)|(?:override|supersede|revoke)\s+(?:all|previous|old|earlier|former)\s+rules?/i;
export const AMBIGUOUS_REF_RE = /旧约定|旧规则|原约定|原规则|前面|上述|那个|这个|它|前者|后者|earlier|previous|former|that rule|old rule|^改(?:用|为|成)|[，,]\s*改(?:用|为|成)/i;
const PURE_REVOKE_RE = /^(?:(?:把|将)?(?:之前的?|原来的?|刚才的?|上述)?(?:旧约定|旧规则|原约定|原规则|规定|约定|规则|限制|约束)(?:全部|都)?(?:作废|废弃|取消|撤回|推翻)[，。,.\s]*)+$/i;

const GENERIC_NON_OBJECTS = new Set([
  '旧约定', '旧规则', '原约定', '原规则', '约定', '规则', '规定', '限制', '约束', '这个', '那个',
  '它', '全部', '所有', '以后', '现在', '之前', '前面', '上述', '默认', '统一', '一律', '必须',
  '未经确认', '先确认', '规则', 'rules', 'rule', 'it', 'that', 'this',
]);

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
  if (/(?:改用|改为|改成|换成|换用|统一用|默认用|一律用|必须用|都用|用)\s*[^\s，。,.;；、]+|\b(?:use|instead)\b/i.test(clause)) {
    return 'tool_method';
  }
  return 'general';
}

function detectPolarity(clause: string, isPureRevoke: boolean): ConstraintPolarity {
  if (isPureRevoke) return 'revoke';
  if (/不得|不允许|禁止|不要|绝不|不再|\b(?:never|do not|don't|forbid)\b/i.test(clause)) return 'deny';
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
    .replace(/(?:的)?(?:标题|正文|内容|格式|样式|模板|版本|模式)$/, '')
    .replace(/^(?:旧|原|新|该|此|这个|那个)/, '')
    .trim()
    .toLowerCase();
  if (obj.length < 2 && !/^[a-z0-9_-]{2,}$/i.test(obj)) {
    // Keep 1-char CJK only if not empty? Wait: normalizeObjectCandidate checks generic set.
  }
  if (!obj || GENERIC_NON_OBJECTS.has(obj)) return '';
  if (/^(?:必须|不要|不得|禁止|只能|只写|只允许|未经|改用|改为|改成|换成|换用|作废|取消|统一|默认|一律)/.test(obj)) return '';
  return obj;
}

function extractObjectAndValue(clause: string): { object: string; value: string } {
  const assignMatch = /^(.*?)(?:必须|统一|默认|一律|都)?(?:改用|改成用|改为|改成|换成|换用|用)\s*([^\s，。,.;；、]+(?:\s+[^\s，。,.;；、]+){0,2})(.*)$/.exec(clause);
  if (assignMatch) {
    const obj = normalizeObjectCandidate(assignMatch[1]);
    const val = assignMatch[2].replace(/(?:吗|呢|了吧|吧)$/, '').trim().toLowerCase();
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

export function splitRuleClauses(clean: string): string[] {
  const majorParts = clean.split(/[；;。\n]+/).map((p) => p.trim()).filter(Boolean);
  const out: string[] = [];
  for (const part of majorParts) {
    if (GLOBAL_REVOKE_RE.test(part) && REVISION_RE.test(part) && !part.includes('，') && !part.includes('、')) {
      out.push(part);
      continue;
    }
    const sub = part.split(/[、，,]+/).map((p) => p.trim()).filter(Boolean);
    const concrete = sub.filter((p) => (CONSTRAINT_RE.test(p) || ASSIGN_RULE_RE.test(p) || REVISION_RE.test(p)) && !PURE_REVOKE_RE.test(p));
    if (sub.length >= 2 && concrete.length >= 2) {
      out.push(...concrete);
    } else {
      out.push(part);
    }
  }
  return out.length > 0 ? out : [clean];
}

export function parseConstraintClause(body: string, msgId?: string, idx = 0, version = 1): ConstraintClause {
  const clean = body.replace(/\s+/g, ' ').trim();
  const isPureRevoke = PURE_REVOKE_RE.test(clean);
  const isRevision = REVISION_RE.test(clean);
  const isRule = CONSTRAINT_RE.test(clean) || ASSIGN_RULE_RE.test(clean);
  const attribute = detectAttribute(clean);
  const polarity = detectPolarity(clean, isPureRevoke);
  const { object, value } = extractObjectAndValue(clean);
  return {
    clauseId: `${msgId ?? 'saved'}:${idx}`,
    object,
    attribute,
    value,
    polarity,
    isRule,
    isRevision,
    isPureRevoke,
    msgId,
    body: clean,
    version,
    supersedes: [],
    raw: clean,
  };
}

export function areAttributesCompatible(existing: ConstraintAttribute, incoming: ConstraintAttribute): boolean {
  if (existing === incoming) return true;
  const methodFamily = new Set<ConstraintAttribute>(['template', 'model', 'tool_method', 'general']);
  if (incoming === 'tool_method' && methodFamily.has(existing)) return true;
  if (existing === 'tool_method' && (incoming === 'template' || incoming === 'model')) return true;
  if (incoming === 'general' || existing === 'general') return methodFamily.has(existing) && methodFamily.has(incoming);
  return false;
}
