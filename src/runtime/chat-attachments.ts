import type { MaintenancePort } from '../contracts/ports.js';
import type { ChatAttachmentInput } from '../contracts/types.js';

export const MAX_CHAT_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_BYTES = 6 * 1024 * 1024;

const ALLOWED_MIME_RE =
  /^(?:image\/(?:png|jpeg|jpg|webp|gif)|audio\/(?:mpeg|mp3|wav|ogg|webm|mp4|m4a)|application\/(?:pdf|json)|text\/(?:plain|markdown|csv|html|xml))$/i;

export function sanitizeChatAttachments(raw: unknown): ChatAttachmentInput[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: ChatAttachmentInput[] = [];
  for (const item of raw.slice(0, MAX_CHAT_ATTACHMENTS)) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawMime = typeof rec.mimeType === 'string' ? rec.mimeType.split(';')[0].trim().toLowerCase() : '';
    const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    const rawData = typeof rec.dataBase64 === 'string' ? rec.dataBase64.trim() : '';
    if (!ALLOWED_MIME_RE.test(mimeType) || !rawData) continue;

    const stripped = rawData.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    const buf = Buffer.from(stripped, 'base64');
    if (buf.length === 0 || buf.length > MAX_ATTACHMENT_BYTES) continue;

    const rawName = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : `file.${mimeType.split('/')[1] || 'bin'}`;
    const name = rawName.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_').slice(0, 80) || 'attachment';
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
      `${msgId.slice(0, 8)}-${i + 1}-${att.name}`,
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
