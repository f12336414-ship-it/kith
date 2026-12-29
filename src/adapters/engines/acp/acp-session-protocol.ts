import type * as acp from '@agentclientprotocol/sdk';
import type {ChatAttachmentInput} from '../../../contracts/types.js';

/** The managed sandbox mode is a precondition, not a preference. Never pick one side of contradictory evidence. */
export function assertRequiredMode(required:string|undefined, options?:readonly acp.SessionConfigOption[]|null, legacy?:string){
  if(!required)return;
  const modes=(options??[]).filter(o=>o.category==='mode');
  if((!modes.length&&legacy===undefined)||modes.length>1||
     modes.some(o=>o.type!=='select'||o.currentValue!==required)||(legacy!==undefined&&legacy!==required))
    throw Error('ACP required sandbox permission mode unverified');
}

// Closed worker failure contract: callers must never surface raw process stderr.
const nativeCodes=new Set([
  'inner_namespace_unavailable','inner_daemon_directory_unavailable','inner_sandbox_os_denied',
  'inner_sandbox_binary_missing','inner_permission_configuration_rejected','inner_sandbox_command_failed',
  'inner_allowed_command_unverified','inner_pid_namespace_unverified','inner_credential_canary_readable',
  'inner_deny_proof_unverified','native_startup_unavailable','native_login_unavailable','native_adapter_unavailable',
]);
export function nativeFailureCode(stderr:string):string|undefined{
  const prefix='kith_native_error=';
  const matches=stderr.split(/\r?\n/).filter(line=>line.startsWith(prefix));
  if(matches.length!==1)return;
  const code=matches[0].slice(prefix.length);
  return nativeCodes.has(code)?code:undefined;
}

const TEXT_MIME_RE=/^(?:text\/|application\/(?:json|xml|javascript|x-yaml))/i;
export function buildAcpPromptBlocks(
  text: string,
  attachments: readonly ChatAttachmentInput[] | undefined,
  caps: { image: boolean; audio: boolean; embedded: boolean }
): acp.ContentBlock[] {
  const blocks: acp.ContentBlock[] = [{ type: 'text', text }];
  for (const att of attachments ?? []) {
    if (att.mimeType.startsWith('image/') && caps.image) {
      blocks.push({ type: 'image', data: att.dataBase64, mimeType: att.mimeType });
    } else if (att.mimeType.startsWith('audio/') && caps.audio) {
      blocks.push({ type: 'audio', data: att.dataBase64, mimeType: att.mimeType });
    } else if (caps.embedded) {
      const uri = `kith://upload/${encodeURIComponent(att.name)}`;
      if (TEXT_MIME_RE.test(att.mimeType)) {
        const decoded = Buffer.from(att.dataBase64, 'base64').toString('utf8').slice(0, 40_000);
        blocks.push({ type: 'resource', resource: { uri, mimeType: att.mimeType, text: decoded } });
      } else {
        blocks.push({ type: 'resource', resource: { uri, mimeType: att.mimeType, blob: att.dataBase64 } });
      }
    }
  }
  return blocks;
}
