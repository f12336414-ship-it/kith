import { assertMcpNamespaces } from '../../../contracts/mcp-names.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import type {
  AgentEnginePort,
  AgentPromptCallbacks,
  AgentSessionHandle,
  AgentSessionOptions,
} from '../../../contracts/ports.js';
import type { AcpSettings } from '../../../contracts/model-types.js';
import type { ConnectionTestResult } from '../../../contracts/settings-types.js';
import type { ChatAttachmentInput, EffortTier } from '../../../contracts/types.js';
import { fileURLToPath } from 'node:url';
import { buildMinimalChildEnv, bridgeHttpMcpServers, killProcessTree, resolveEffortModelId, resolveLaunch } from './acp-launch.js';
import { AcpToolCallTracker, normalizeAcpPermissionRequest } from './acp-tool-call.js';

const TEXT_MIME_RE = /^(?:text\/|application\/(?:json|xml|javascript|x-yaml))/i;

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

export class AcpEngine implements AgentEnginePort {
  private readonly sessions = new Set<() => Promise<void>>();
  private disposed = false;

  constructor(
    private readonly cfg: AcpSettings,
    private readonly apiKey?: string,
    private readonly profileHome?: string,
    private readonly initTimeoutMs = 12_000,
    private readonly proxyUrl?: string,
    private readonly managedHome?: { workspaceDir?: string; connectionId?: string; sourceHomeDir?: string },
  ) {}

  get name(): string {
    return `acp:${this.cfg.preset}`;
  }

  async createSession(options: AgentSessionOptions): Promise<AgentSessionHandle> {
    options.signal?.throwIfAborted();
    assertMcpNamespaces(options.mcpServers, true);
    if (this.disposed) throw new Error('ACP engine is closed.');
    const acpCfg = this.cfg;
    const { command, args, authMethod } = resolveLaunch(acpCfg);
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: buildMinimalChildEnv(acpCfg, this.apiKey, this.profileHome, this.proxyUrl, {
        ...this.managedHome,
        extraEnv: options.lane === 'task' ? options.extraEnv : undefined,
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    let stderrLog = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrLog = `${stderrLog}${chunk.toString('utf8')}`.slice(-2000);
    });

    let closeConnection: ((error: Error) => void) | undefined;
    let closeReason: Error | undefined;
    let cleanup: Promise<void> | undefined;
    const close = (reason = new Error('ACP session closed.')): Promise<void> => {
      if (cleanup) return cleanup;
      closeReason = reason;
      clearTimeout(initTimer);
      options.signal?.removeEventListener('abort', onAbort);
      closeConnection?.(reason);
      cleanup = killProcessTree(child).finally(() => { this.sessions.delete(close); });
      return cleanup;
    };
    const onAbort = () => { void close(new Error('ACP session cancelled.')); };
    const initTimer = setTimeout(() => { void close(new Error('ACP initialization timeout.')); }, this.initTimeoutMs);
    this.sessions.add(close);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => {
      void close(new Error('ACP process error (' + (err as NodeJS.ErrnoException).code + ').'));
    });
    child.once('exit', (code, signal) => {
      void close(new Error('ACP process exited (code=' + code + ', signal=' + signal + ').'));
    });

    let activeCallbacks: AgentPromptCallbacks | undefined;
    let activeText = '';
    let activeToolCalls = 0;
    let activeFirstDeltaAt: number | null = null;
    const toolCalls = new AcpToolCallTracker();

    const clientApp = acp
      .client({ name: 'kith-core' })
      .onRequest(acp.CLIENT_METHODS.session_request_permission, async ({ params, signal }) => {
        const permReq = normalizeAcpPermissionRequest(
          {
            sessionId: params.sessionId,
            toolCall: params.toolCall,
            options: params.options.map((o) => ({ optionId: o.optionId, kind: o.kind, name: o.name })),
          },
          toolCalls
        );
        const decision = await options.onPermission(permReq, signal);
        return !signal.aborted && (!options.isExecutionActive || options.isExecutionActive()) && decision.outcome === 'selected'
          ? { outcome: { outcome: 'selected', optionId: decision.optionId } }
          : { outcome: { outcome: 'cancelled' } };
      })
      .onNotification(acp.CLIENT_METHODS.session_update, ({ params }) => {
        const u = params.update;
        if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
          if (activeFirstDeltaAt === null) activeFirstDeltaAt = Date.now();
          activeText += u.content.text;
          activeCallbacks?.onTextDelta?.(u.content.text);
        } else if (u.sessionUpdate === 'agent_thought_chunk' && u.content.type === 'text') {
          if (activeFirstDeltaAt === null) activeFirstDeltaAt = Date.now();
          activeCallbacks?.onThoughtDelta?.(u.content.text);
        } else if (u.sessionUpdate === 'plan' && Array.isArray(u.entries) && u.entries.length > 0) {
          const planText = u.entries.map((e) => `- [${e.status}] ${e.content}`).join('\n');
          activeCallbacks?.onThoughtDelta?.(`\n[执行计划]\n${planText}\n`);
        } else if (u.sessionUpdate === 'tool_call') {
          toolCalls.record(u);
          activeToolCalls += 1;
          activeCallbacks?.onToolUpdate?.(u.toolCallId, u.title, u.status ?? 'pending');
        } else if (u.sessionUpdate === 'tool_call_update') {
          toolCalls.record(u);
          const resolved = toolCalls.resolve(u);
          activeCallbacks?.onToolUpdate?.(u.toolCallId, resolved.title ?? u.toolCallId, u.status ?? 'in_progress');
        }
      });

    try {
      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      );
      const conn = clientApp.connect(stream);
      closeConnection = (error) => conn.close(error);
      let promptCaps = { image: true, audio: false, embedded: true };
      let supportsHttpMcp = false;
      const handshake = async () => {
        const initRes = await conn.agent.request<acp.InitializeResponse>('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
        const pc = initRes.agentCapabilities?.promptCapabilities;
        if (pc) {
          promptCaps = { image: Boolean(pc.image), audio: Boolean(pc.audio), embedded: Boolean(pc.embeddedContext) };
        }
        if (authMethod) {
          await conn.agent.request('authenticate', { methodId: authMethod });
        }
        supportsHttpMcp = Boolean(initRes.agentCapabilities?.mcpCapabilities?.http);
        const shimPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'capabilities', 'mcp-stdio-shim.js');
        return conn.agent.request<acp.NewSessionResponse>('session/new', {
          cwd: options.cwd,
          mcpServers: supportsHttpMcp ? options.mcpServers : bridgeHttpMcpServers(options.mcpServers, shimPath),
        });
      };
      const created = await handshake();

      const modelMeta = (created as { models?: { currentModelId?: string; availableModels?: Array<{ modelId: string }> } }).models;
      const option = created.configOptions?.find(o => o.category === 'model' && o.type === 'select');
      const select = option?.type === 'select' ? option : undefined;
      let activeModel = select?.currentValue ?? modelMeta?.currentModelId;
      const availableModels = select
        ? select.options.flatMap(m => 'options' in m ? m.options.map(o => o.value) : [m.value])
        : (modelMeta?.availableModels ?? []).map(m => m.modelId);
      const setModel = async (modelId: string) => {
        const sessionId = created.sessionId;
        const timeout = { cancellationSignal: AbortSignal.timeout(5000), stopWaitingOnCancel: true };
        if (select) {
          const result = await conn.agent.request<acp.SetSessionConfigOptionResponse>('session/set_config_option',
            { sessionId, configId: select.id, value: modelId }, timeout);
          if (!result.configOptions.some(o => o.id === select.id && o.currentValue === modelId)) throw new Error('ACP model rejected');
        } else {
          await conn.agent.request('session/set_model', { sessionId, modelId }, timeout);
        }
        activeModel = modelId;
      };
      const desiredModel = acpCfg.model?.trim();
      if (desiredModel && desiredModel !== activeModel) {
        if (availableModels.length && !availableModels.includes(desiredModel)) throw new Error('ACP model unavailable');
        await setModel(desiredModel);
      }
      if (closeReason) throw closeReason;
      clearTimeout(initTimer);
      return {
        sessionId: created.sessionId,
        metadata: { models: availableModels, httpMcp: supportsHttpMcp, currentModel: activeModel },
        setEffort: async (tier: EffortTier) => {
          const target = resolveEffortModelId(activeModel, availableModels, tier, acpCfg.model);
          if (!target || target === activeModel) return activeModel;
          try { await setModel(target); } catch {}
          return activeModel;
        },
        prompt: async (text, callbacks, attachments) => {
          const startedAt = Date.now();
          activeCallbacks = callbacks;
          activeText = '';
          activeToolCalls = 0;
          activeFirstDeltaAt = null;
          try {
            const res = await conn.agent.request<acp.PromptResponse>('session/prompt', {
              sessionId: created.sessionId,
              prompt: buildAcpPromptBlocks(text, attachments, promptCaps),
            });
            const usage = (res as { usage?: { inputTokens?: number; outputTokens?: number; thoughtTokens?: number } }).usage;
            return {
              text: activeText,
              stopReason: res.stopReason,
              toolCalls: activeToolCalls,
              durationMs: Date.now() - startedAt,
              ttftMs: activeFirstDeltaAt !== null ? activeFirstDeltaAt - startedAt : undefined,
              inputTokens: usage?.inputTokens,
              outputTokens: usage?.outputTokens,
              thoughtTokens: usage?.thoughtTokens,
              model: activeModel,
            };
          } finally {
            activeCallbacks = undefined;
          }
        },
        cancel: async () => {
          try { await conn.agent.notify('session/cancel', { sessionId: created.sessionId }); } catch {}
        },
        close,
      };
    } catch (err) {
      const detail = closeReason?.message ?? String(err);
      await close();
      const diagnostic = detail + ' ' + stderrLog;
      if (/no longer supported for Gemini Code Assist|IneligibleTierError/i.test(diagnostic)) {
        throw new Error('ACP authorization failed (IneligibleTierError).');
      }
      if (/timeout|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|fetch failed/i.test(diagnostic)) {
        throw new Error('ACP initialization timeout or network error.');
      }
      if (/^Error: ACP model /.test(detail)) throw new Error('ACP 拒绝指定模型，请重新验证连接');
      if (closeReason && detail === closeReason.message) throw closeReason;
      throw new Error(/key|auth/i.test(diagnostic) ? 'ACP authentication failed.' : 'ACP session initialization failed.');
    }
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const started = Date.now();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-acp-probe-'));
    try {
      const s = await this.createSession({
        cwd: tmp, mcpServers: [], onPermission: async () => ({ outcome: 'cancelled', reason: 'probe' }),
      });
      await s.close();
      return { ok: true, engine: this.name, latencyMs: Date.now() - started, detail: 'ACP 会话已建立', ...s.metadata };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const actionHint = /no longer supported for Gemini Code Assist|IneligibleTierError/i.test(detail)
        ? 'Google 已停用旧版 gemini CLI 的个人账号 OAuth，请使用 Antigravity CLI 重新授权，或改用 API Key。'
        : /timeout|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|fetch failed/i.test(detail)
          ? '连接超时或无法访问上游服务。如在 WSL2 / 国内网络下使用官方 OAuth/API，请展开下方「网络代理」填写可达代理（宿主机代理需开启允许局域网连接），或切换为国内可直连的 API 中转站。'
          : /key|auth/i.test(detail)
            ? '请检查密钥或重新登录后验证连接。'
            : '请检查所选 ACP CLI 是否已安装并在 PATH 中可用。';
      return { ok: false, engine: this.name, latencyMs: Date.now() - started, detail, actionHint };
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 })
        .catch(() => console.warn('[kith] ACP probe directory could not be removed.'));
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.sessions].map((close) => close()));
  }
}
