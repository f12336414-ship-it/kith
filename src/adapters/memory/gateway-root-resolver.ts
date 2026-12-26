import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type GatewayRootSource = 'explicit' | 'env' | 'sibling' | 'home_project' | 'default_missing';

export interface ResolvedMcpGatewayRoot {
  root: string;
  scriptPath: string;
  exists: boolean;
  source: GatewayRootSource;
}

export interface ResolveMcpGatewayRootOptions {
  explicitRoot?: string;
  envRoot?: string;
  rootDir: string;
  homeDir?: string;
}

const SYNC_SCRIPT_REL = path.join('scripts', 'sync-workstreams.sh');

function result(root: string, source: GatewayRootSource): ResolvedMcpGatewayRoot {
  const resolved = path.resolve(root);
  const scriptPath = path.join(resolved, SYNC_SCRIPT_REL);
  return { root: resolved, scriptPath, exists: fs.existsSync(scriptPath), source };
}

export function resolveMcpGatewayRoot(opts: ResolveMcpGatewayRootOptions): ResolvedMcpGatewayRoot {
  const explicit = opts.explicitRoot?.trim();
  if (explicit) return result(explicit, 'explicit');

  const envVal = (opts.envRoot ?? process.env.KITH_MCP_GATEWAY_ROOT)?.trim();
  if (envVal) return result(envVal, 'env');

  const sibling = path.resolve(opts.rootDir, '..', 'mcp-gateway');
  if (fs.existsSync(path.join(sibling, SYNC_SCRIPT_REL))) return result(sibling, 'sibling');

  const homeProject = path.join(opts.homeDir ?? os.homedir(), 'project', 'mcp-gateway');
  if (fs.existsSync(path.join(homeProject, SYNC_SCRIPT_REL))) return result(homeProject, 'home_project');

  return result(sibling, 'default_missing');
}
