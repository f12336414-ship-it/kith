import { createHash } from 'node:crypto';
import {
  normalizeCsdnAccount,
  type CsdnActionInput,
  type CsdnActionIntent,
  type CsdnOperation,
} from '../../contracts/csdn-mandates.js';
import { redactJson } from '../../kernel/dlp.js';

function cleanList(raw: unknown, maxLen: number, itemMax: number, name: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > maxLen) throw new Error('Invalid CSDN ' + name);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('Invalid CSDN ' + name);
    const trimmed = item.trim().replace(/[\r\n]+/g, ' ');
    if (!trimmed || trimmed.length > itemMax) throw new Error('Invalid CSDN ' + name);
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out.sort();
}

/** Normalize once, verify no secrets would be redacted in preview, and compute canonical CSDN digest. */
export function buildCsdnAction(raw: CsdnActionInput): { input: CsdnActionInput; intent: CsdnActionIntent } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid CSDN payload');
  const account = normalizeCsdnAccount(raw.account);
  const operation: CsdnOperation = raw.operation === 'csdn.draft' || raw.operation === 'csdn.publish'
    ? raw.operation
    : (() => { throw new Error('Invalid CSDN operation'); })();
  if (typeof raw.title !== 'string' || typeof raw.markdownContent !== 'string') throw new Error('Invalid CSDN article content');
  const title = raw.title.replace(/[\r\n]+/g, ' ').trim();
  if (!title || title.length > 200) throw new Error('Invalid CSDN title');
  const markdownContent = raw.markdownContent.replace(/\r\n/g, '\n').trim();
  if (!markdownContent) throw new Error('Empty CSDN markdown content');
  const tags = cleanList(raw.tags, 10, 40, 'tags');
  const categories = cleanList(raw.categories, 5, 60, 'categories');
  const description = typeof raw.description === 'string' && raw.description.trim()
    ? raw.description.replace(/[\r\n]+/g, ' ').trim().slice(0, 300)
    : undefined;
  const publishIntentId = typeof raw.publishIntentId === 'string' && raw.publishIntentId.trim()
    ? raw.publishIntentId.trim().toLowerCase().slice(0, 128)
    : undefined;
  const articleId = typeof raw.articleId === 'string' && raw.articleId.trim()
    ? raw.articleId.trim().slice(0, 64)
    : undefined;
  const input: CsdnActionInput = {
    account,
    operation,
    title,
    markdownContent,
    ...(tags.length ? { tags } : {}),
    ...(categories.length ? { categories } : {}),
    ...(description ? { description } : {}),
    ...(publishIntentId ? { publishIntentId } : {}),
    ...(articleId ? { articleId } : {}),
  };
  if (redactJson(input) !== JSON.stringify(input)) {
    throw new Error('CSDN 内容包含将被脱敏的敏感凭据，不能自动发布或盲批');
  }
  const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const intent: CsdnActionIntent = {
    operation, account, title, tags, categories,
    ...(publishIntentId ? { publishIntentId } : {}),
    ...(articleId ? { articleId } : {}),
    digest,
  };
  return { input, intent };
}
