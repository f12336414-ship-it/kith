import type { ExternalMcpPort, SecretsPort, SettingsPort, SkillLoaderPort } from '../contracts/ports.js';
import type { CapabilityDescriptor } from '../contracts/types.js';
import { formatBoundSitesSummary } from './login-prompt-manager.js';

export interface CapabilityCatalogDeps {
  externalMcps: ExternalMcpPort;
  skillLoader: SkillLoaderPort;
  formatWorkstreamsSummary: () => string;
  settings: SettingsPort;
  secrets: SecretsPort;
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
  const sitesSummary = formatBoundSitesSummary(
    deps.settings.get().sites ?? [],
    (k) => Boolean(deps.secrets.get(k))
  );
  return [
    { id: 'external_mcp_status', lane: 'task', summary: `外部 MCP: ${mcpDesc}` },
    { id: 'loaded_skills', lane: 'task', summary: `Skills: ${skills}` },
    { id: 'active_workstreams', lane: 'task', summary: `长期工作: ${deps.formatWorkstreamsSummary()}` },
    { id: 'bound_sites', lane: 'task', summary: `已配置站点: ${sitesSummary}` },
  ];
}
