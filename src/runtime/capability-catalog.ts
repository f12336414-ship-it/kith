import type { EmailAccountConfig, ExternalMcpPort, LocalToolsPort, SecretsPort, SettingsPort, SkillLoaderPort } from '../contracts/ports.js';
import type { CapabilityDescriptor } from '../contracts/types.js';
import { formatBoundSitesSummary } from './login-prompt-manager.js';

export interface CapabilityCatalogDeps {
  externalMcps: ExternalMcpPort;
  skillLoader: SkillLoaderPort;
  formatWorkstreamsSummary: () => string;
  settings: SettingsPort;
  secrets: SecretsPort;
  localTools?: Pick<LocalToolsPort, 'formatSummary'>;
}

export function formatBoundEmailsSummary(emails: EmailAccountConfig[], hasSecret: (key: string) => boolean): string {
  if (!emails.length) return '暂未绑定邮箱（可在设置 → 邮箱绑定中添加）';
  return emails
    .map((e) => {
      const st = e.lastVerifiedAt ? '已验证' : hasSecret(e.secretKey) ? '已存授权码' : '未填授权码';
      const def = e.isDefault ? ', 默认' : '';
      return `${e.label}[id=${e.id}${def}]=${e.email}(${st})`;
    })
    .join('; ');
}

export function buildDynamicCapabilities(deps: CapabilityCatalogDeps): CapabilityDescriptor[] {
  const mcps = deps.externalMcps.listConfigs();
  const mcpDesc = mcps.length
    ? mcps
        .map(
          (m) =>
            `${m.name} (${m.transport}, ${m.enabled ? 'enabled' : 'disabled'}, ${m.transport === 'stdio' ? m.command : m.url})`
        )
        .join('; ')
    : '暂未配置任何外部 MCP（未接入 browser-use / playwright 等外部浏览器工具）';
  const skills = deps.skillLoader.listSkills().map((s) => `${s.id}:${s.name}`).join(', ') || 'none';
  const cur = deps.settings.get();
  const hasSecret = (k: string) => Boolean(deps.secrets.get(k));
  const sitesSummary = formatBoundSitesSummary(cur.sites ?? [], hasSecret);
  const emailsSummary = formatBoundEmailsSummary(cur.emails ?? [], hasSecret);
  return [
    { id: 'external_mcp_status', lane: 'task', summary: `外部 MCP: ${mcpDesc}` },
    { id: 'loaded_skills', lane: 'task', summary: `Skills: ${skills}` },
    { id: 'active_workstreams', lane: 'task', summary: `长期工作: ${deps.formatWorkstreamsSummary()}` },
    { id: 'bound_sites', lane: 'task', summary: `已配置站点: ${sitesSummary}` },
    { id: 'bound_emails', lane: 'chat', summary: `已绑定邮箱: ${emailsSummary}` },
    ...(deps.localTools
      ? [{ id: 'installed_cli_tools', lane: 'task' as const, summary: `本机已装 CLI 工具（持久化复用，无需重装）: ${deps.localTools.formatSummary()}` }]
      : []),
  ];
}
