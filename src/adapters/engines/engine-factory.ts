import { mkdirSync } from 'node:fs';
import { isLocalModelUrl } from '../../contracts/model-types.js';
import type { InternalToolSpec, ModelEngineFactory, OAuthPort, SecretsPort } from '../../contracts/ports.js';
import { AcpEngine } from './acp/acp-engine.js';
import { ModelProviderEngine } from './llm/model-provider-engine.js';

export function createEngineFactory(
  oauth: OAuthPort,
  secrets: Pick<SecretsPort, 'get'>,
  tools: readonly InternalToolSpec[],
  opts?: { workspaceDir?: string },
): ModelEngineFactory {
  return (target, model, proxy, testKey) => {
    const key = target.secretName ? testKey ?? secrets.get(target.secretName) : undefined;
    if (target.secretName && !key) throw new Error('连接密钥不可用，请重新验证');
    if (target.kind === 'acp') {
      const { preset, profileId } = target.acp;
      const home = profileId && profileId !== 'default' ? oauth.resolveProfileHome(preset, profileId) : undefined;
      if (home && !key && !oauth.listProfiles(preset).some(p => p.id === profileId && p.loggedIn)) {
        throw new Error('登录档案缺失，请重新授权');
      }
      if (key && home) mkdirSync(home, { recursive: true, mode: 0o700 });
      const managedHome = !home && opts?.workspaceDir
        ? { workspaceDir: opts.workspaceDir, connectionId: target.id }
        : undefined;
      return new AcpEngine({ ...target.acp, model }, key, home, 12000, proxy, managedHome);
    }
    if(target.requiredTransport==='acp-api')throw Error('Required isolated ACP API transport unavailable in this engine');
    const { provider, baseUrl, temperature, secretName } = target;
    const local = isLocalModelUrl(baseUrl);
    if (!key && !(local && provider === 'openai-compatible')) throw new Error('缺少 API 密钥');
    return new ModelProviderEngine(
      { provider, model, baseUrl, temperature, apiKeySecretName: secretName },
      testKey ? { get: () => testKey } : secrets, tools, local ? undefined : proxy,
    );
  };
}
