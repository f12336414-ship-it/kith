export const CHAT_ATTACHMENT_LIMITS = {
  maxCount: 4,
  maxFileBytes: 6 * 1024 * 1024,
  maxTotalBytes: 11 * 1024 * 1024,
  maxBodyBytes: 16 * 1024 * 1024,
  mediaTypes: {
    'image/png': ['png'],
    'image/jpeg': ['jpg', 'jpeg'],
    'image/webp': ['webp'],
    'image/gif': ['gif'],
    'audio/mpeg': ['mp3'],
    'audio/wav': ['wav'],
    'audio/ogg': ['ogg', 'oga'],
    'audio/webm': ['webm'],
    'audio/mp4': ['m4a', 'mp4'],
    'application/pdf': ['pdf'],
    'application/json': ['json'],
    'text/plain': ['txt'],
    'text/markdown': ['md', 'markdown'],
    'text/csv': ['csv'],
    'text/html': ['html', 'htm'],
    'text/xml': ['xml'],
  },
} as const;

export function chatAttachmentMimeType(raw: string): string | undefined {
  const clean = raw.split(';')[0].trim().toLowerCase();
  const aliases: Record<string, string> = {
    'image/jpg': 'image/jpeg',
    'audio/mp3': 'audio/mpeg',
    'audio/x-wav': 'audio/wav',
    'audio/m4a': 'audio/mp4',
    'audio/x-m4a': 'audio/mp4',
    'application/xml': 'text/xml',
  };
  const mimeType = aliases[clean] ?? clean;
  return Object.hasOwn(CHAT_ATTACHMENT_LIMITS.mediaTypes, mimeType) ? mimeType : undefined;
}

export function chatAttachmentByteLength(dataBase64: string): number {
  if (!dataBase64 || dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) return 0;
  const padding = dataBase64.endsWith('==') ? 2 : dataBase64.endsWith('=') ? 1 : 0;
  return dataBase64.length / 4 * 3 - padding;
}
