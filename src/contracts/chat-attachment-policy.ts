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

import type {ChatAttachmentInput} from './types.js';
/** One strict shared policy; never silently drop a submitted file or honor caller paths. */
export function validateChatAttachments(raw:unknown):ChatAttachmentInput[]{
  if(raw===undefined)return [];
  const {maxCount,maxTotalBytes,maxFileBytes,mediaTypes}=CHAT_ATTACHMENT_LIMITS;
  if(!Array.isArray(raw)||raw.length>maxCount)throw Error('附件数量或格式无效');
  let total=0;
  return raw.map(x=>{
    if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).some(k=>!['name','mimeType','dataBase64'].includes(k))||typeof x.name!=='string'||typeof x.mimeType!=='string'||typeof x.dataBase64!=='string')throw Error('附件格式无效');
    const mimeType=chatAttachmentMimeType(x.mimeType),size=chatAttachmentByteLength(x.dataBase64);
    if(!mimeType||!size||size>maxFileBytes||(total+=size)>maxTotalBytes)throw Error('附件类型、内容或大小超限');
    const ext=mediaTypes[mimeType as keyof typeof mediaTypes][0],name=x.name.trim().replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g,'_').slice(0,80)||'attachment';
    const extensions:readonly string[]=mediaTypes[mimeType as keyof typeof mediaTypes];
    const safe=extensions.some(e=>name.toLowerCase().endsWith('.'+e))?name:name+'.'+ext;
    return {name:safe,mimeType,dataBase64:x.dataBase64};
  });
}
