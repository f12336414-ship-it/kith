import { desktopTag } from '../contracts/runtime-types.js';
import type { EmailAccountConfig, ExternalMcpPort, LocalToolsPort, SecretsPort, SettingsPort, SkillLoaderPort } from '../contracts/ports.js';
import type { CapabilityDescriptor } from '../contracts/types.js';
import { formatBoundSitesSummary } from './sessions/login-prompt-manager.js';

export interface CapabilityCatalogDeps {
  externalMcps: ExternalMcpPort;
  skillLoader: SkillLoaderPort;
  settings: SettingsPort;
  secrets: SecretsPort;
  localTools?: Pick<LocalToolsPort, 'formatSummary'>;
}

function formatBoundEmailsSummary(emails: EmailAccountConfig[], hasSecret: (key: string) => boolean): string {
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
            `${m.name} (${m.transport}, ${m.enabled ? 'enabled' : 'disabled'}, ${m.transport === 'stdio' ? m.command : m.url})` +
            (desktopTag(m) ? ` 仅明确请求桌面控制时派发 sideEffect=true, payload.mcpTags=["${desktopTag(m)}"]，需用户审批` : '')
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
    { id: 'task_utilities', lane: 'task', summary: '派发目标和约束即可。后台有环境检查、公开模型文件统计、博客读取和 Drive 授权工具。不要指定临时脚本、读凭据或清理进程，不为被自动拦截的脚本重复派单。' },
    { id: 'loaded_skills', lane: 'task', summary: `Skills: ${skills}` },
    { id: 'bound_sites', lane: 'chat', summary: `已配置站点: ${sitesSummary}（可用 kith_site_credential_check 只读核验托管 Token 的账号/权限/有效期）` },
    { id: 'bound_emails', lane: 'chat', summary: `已绑定邮箱: ${emailsSummary}` },
    ...(deps.localTools
      ? [{ id: 'installed_cli_tools', lane: 'task' as const, summary: `本机已装 CLI 工具（持久化复用，无需重装）: ${deps.localTools.formatSummary()}` }]
      : []),
  ];
}
