// MCP authority requires an unambiguous mounted namespace, never a description.
export function sanitizeMcpIdentifier(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'tool';
}
export const CORE_MCP_NAME = 'kith-core';
export const DELEGATED_MEMORY_MCP_NAME = 'kith-memory-delegated';
const HOST_NAMES = new Set([CORE_MCP_NAME, DELEGATED_MEMORY_MCP_NAME]);
export class McpNamespaceError extends Error {
  constructor(message: string) { super(message); this.name = 'McpNamespaceError'; }
}
/** Only host-created session mounts may contain reserved names, exactly spelled. */
export function assertMcpNamespaces(servers: readonly { name: string }[], hostMounts = false): void {
  const seen = new Set<string>();
  for (const server of servers) {
    const raw = server?.name;
    if (typeof raw !== 'string' || !raw.trim()) throw new McpNamespaceError('MCP 服务必须有非空名称。');
    const key = sanitizeMcpIdentifier(raw).toLowerCase();
    if (raw.includes('__') || key.includes('__')) throw new McpNamespaceError('MCP 服务名称不能包含双下划线分隔符。');
    if (HOST_NAMES.has(key) && (!hostMounts || raw !== key)) {
      throw new McpNamespaceError('MCP 服务名称与 Kith 保留的内部命名空间冲突：' + key);
    }
    if (seen.has(key)) throw new McpNamespaceError('MCP 服务名称重复或规范化后冲突：' + key);
    seen.add(key);
  }
}
