import type { MaintenancePort } from '../../contracts/ports.js';
import type { ChatAttachmentInput } from '../../contracts/types.js';
import { CHAT_ATTACHMENT_LIMITS, chatAttachmentByteLength, chatAttachmentMimeType } from '../../contracts/chat-attachment-policy.js';

export function sanitizeChatAttachments(raw: unknown): ChatAttachmentInput[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: ChatAttachmentInput[] = [];
  let total = 0;
  const { maxCount, maxFileBytes, maxTotalBytes, mediaTypes } = CHAT_ATTACHMENT_LIMITS;
  if (raw.length > maxCount) throw new Error('Too many chat attachments');
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawMime = typeof rec.mimeType === 'string' ? rec.mimeType.split(';')[0].trim().toLowerCase() : '';
    const mimeType = chatAttachmentMimeType(rawMime);
    const rawData = typeof rec.dataBase64 === 'string' ? rec.dataBase64.trim() : '';
    if (!mimeType || !rawData) continue;

    const stripped = rawData.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    const size = chatAttachmentByteLength(stripped);
    if (size === 0 || size > maxFileBytes) continue;
    total += size;
    if (total > maxTotalBytes) throw new Error('Attachments exceed total size limit');

    const rawName = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : `file.${mimeType.split('/')[1] || 'bin'}`;
    const extensions: readonly string[] = mediaTypes[mimeType as keyof typeof mediaTypes];
    let name = rawName.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_').slice(0, 80) || 'attachment';
    if (!extensions.some((ext) => name.toLowerCase().endsWith('.' + ext))) name += '.' + extensions[0];
    out.push({ name, mimeType, dataBase64: stripped });
  }
  return out;
}

export function persistChatAttachments(
  attachments: readonly ChatAttachmentInput[],
  sessionId: string,
  msgId: string,
  maintenance: MaintenancePort
): { persisted: ChatAttachmentInput[]; historySuffix: string; promptSuffix: string } {
  if (attachments.length === 0) return { persisted: [], historySuffix: '', promptSuffix: '' };
  const persisted: ChatAttachmentInput[] = [];
  const historyLines: string[] = [];
  const promptLabels: string[] = [];

  for (let i = 0; i < attachments.length; i += 1) {
    const att = attachments[i];
    const savedRelPath = maintenance.offloadArtifactBinary?.(
      sessionId,
      `${msgId}-${i + 1}-${att.name}`,
      Buffer.from(att.dataBase64, 'base64')
    );
    persisted.push({ ...att, ...(savedRelPath ? { savedRelPath } : {}) });
    promptLabels.push(`${att.name} (${att.mimeType}${savedRelPath ? `, saved=${savedRelPath}` : ''})`);
    if (savedRelPath) {
      const url = `/api/artifacts?path=${encodeURIComponent(savedRelPath)}&raw=1`;
      historyLines.push(att.mimeType.startsWith('image/') ? `![${att.name}](${url})` : `[📎 ${att.name}](${url})`);
    } else {
      historyLines.push(`[📎 ${att.name} (${att.mimeType})]`);
    }
  }

  return {
    persisted,
    historySuffix: historyLines.length ? `\n\n${historyLines.join('\n')}` : '',
    promptSuffix: `\n[Attached ${persisted.length} file(s): ${promptLabels.join('; ')}]`,
  };
}
