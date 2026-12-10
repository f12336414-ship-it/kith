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
  SecretsPort,
  SettingsPort,
} from '../../../contracts/ports.js';
import type { ConnectionTestResult } from '../../../contracts/settings-types.js';
import type { ChatAttachmentInput, EffortTier } from '../../../contracts/types.js';
import { buildMinimalChildEnv, killProcessTree, resolveEffortModelId, resolveLaunch } from './acp-launch.js';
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
  private readonly sessions = new Set<AgentSessionHandle>();

  constructor(
    private readonly settings?: SettingsPort,
    private readonly secrets?: SecretsPort,
    private readonly resolveProfileHome?: (preset: string, profileId?: string) => string | undefined
  ) {}

  get name(): string {
    const preset = this.settings?.get().acp.preset ?? 'agy';
    return `acp:${preset}`;
  }

  async createSession(options: AgentSessionOptions): Promise<AgentSessionHandle> {
    const acpCfg = this.settings?.get().acp;
    const { command, args, authMethod } = resolveLaunch(acpCfg);
    const profileHome = acpCfg ? this.resolveProfileHome?.(acpCfg.preset, acpCfg.profileId) : undefined;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: buildMinimalChildEnv(this.secrets, this.settings, profileHome),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stderrLog = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrLog = `${stderrLog}${chunk.toString('utf8')}`.slice(-2000);
    });

    let settledInit = false;
    let rejectInit: ((err: Error) => void) | null = null;
    const spawnFailPromise = new Promise<never>((_resolve, reject) => {
      rejectInit = reject;
    });
    spawnFailPromise.catch(() => {});

    child.on('error', (err) => {
      if (!settledInit && rejectInit) {
        rejectInit(err instanceof Error ? err : new Error(String(err)));
      }
    });
    child.once('exit', (code, signal) => {
      if (!settledInit && rejectInit) {
        rejectInit(new Error(`ACP process exited early (code=${code ?? 'null'}, signal=${signal ?? 'none'})`));
      }
    });

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
    );

    let activeCallbacks: AgentPromptCallbacks | undefined;
    let activeText = '';
    let activeToolCalls = 0;
    let activeFirstDeltaAt: number | null = null;
    const toolCalls = new AcpToolCallTracker();

    const clientApp = acp
      .client({ name: 'kith-core' })
      .onRequest(acp.CLIENT_METHODS.session_request_permission, async ({ params }) => {
        const permReq = normalizeAcpPermissionRequest(
          {
            sessionId: params.sessionId,
            toolCall: params.toolCall,
            options: params.options.map((o) => ({ optionId: o.optionId, kind: o.kind, name: o.name })),
          },
          toolCalls
        );
        const decision = await options.onPermission(permReq);
        return decision.outcome === 'selected'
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

    const conn = clientApp.connect(stream);
    try {
      let promptCaps = { image: true, audio: false, embedded: true };
      const handshake = async () => {
        const initRes = await conn.agent.request<acp.InitializeResponse>('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
        const pc = initRes.agentCapabilities?.promptCapabilities;
        if (pc) {
          promptCaps = { image: Boolean(pc.image), audio: Boolean(pc.audio), embedded: Boolean(pc.embeddedContext) };
        }
        if (authMethod) {
          await conn.agent.request('authenticate', { methodId: authMethod });
        }
        const supportsHttpMcp = Boolean(initRes.agentCapabilities?.mcpCapabilities?.http);
        return conn.agent.request<acp.NewSessionResponse>('session/new', {
          cwd: options.cwd,
          mcpServers: supportsHttpMcp
            ? options.mcpServers
            : options.mcpServers.filter((s) => !('type' in s) || s.type !== 'http'),
        });
      };
      const created = await Promise.race([handshake(), spawnFailPromise]);
      settledInit = true;

      const modelMeta = (created as { models?: { currentModelId?: string; availableModels?: Array<{ modelId: string }> } }).models;
      let activeModel = modelMeta?.currentModelId;
      const availableModels = (modelMeta?.availableModels ?? []).map((m) => m.modelId);
      const desiredModel = acpCfg?.model?.trim();
      const initialTarget = desiredModel && (availableModels.length === 0 || availableModels.includes(desiredModel))
        ? desiredModel
        : undefined;
      if (initialTarget && initialTarget !== activeModel) {
        try {
          await conn.agent.request('session/set_model' as never, { sessionId: created.sessionId, modelId: initialTarget } as never);
          activeModel = initialTarget;
        } catch {}
      }

      const handle: AgentSessionHandle = {
        sessionId: created.sessionId,
        setEffort: async (tier: EffortTier) => {
          const target = resolveEffortModelId(activeModel, availableModels, tier, acpCfg?.model);
          if (!target || target === activeModel) return activeModel;
          try {
            await conn.agent.request('session/set_model' as never, { sessionId: created.sessionId, modelId: target } as never);
            activeModel = target;
          } catch {}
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
        close: async () => {
          this.sessions.delete(handle);
          try { conn.close(); } finally { killProcessTree(child); }
        },
      };

      this.sessions.add(handle);
      return handle;
    } catch (err) {
      conn.close();
      killProcessTree(child);
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`ACP session init failed (${detail})${stderrLog ? ` | stderr: ${stderrLog.trim()}` : ''}`);
    }
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const started = Date.now();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-acp-probe-'));
    try {
      const s = await Promise.race([
        this.createSession({ cwd: tmp, mcpServers: [], onPermission: async () => ({ outcome: 'cancelled', reason: 'probe' }) }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('ACP probe timeout (12s)')), 12_000)),
      ]);
      const sid = s.sessionId;
      await s.close();
      return { ok: true, engine: this.name, latencyMs: Date.now() - started, detail: `Session established (${sid.slice(0, 8)})` };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const actionHint = /no longer supported for Gemini Code Assist|IneligibleTierError/i.test(detail)
        ? 'Google 已停用旧版 gemini CLI 的个人账号 OAuth，请将「默认 CLI」切换为 agy (Antigravity CLI) 后重新授权，或改用 API Key。'
        : /timeout|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|fetch failed/i.test(detail)
          ? '连接超时或无法访问上游服务。如在 WSL2 / 国内网络下使用官方 OAuth/API，请展开下方「网络代理」填写可达代理（宿主机代理需开启允许局域网连接），或切换为国内可直连的 API 中转站。'
          : /key|auth/i.test(detail)
            ? '当前尚未完成鉴权：请直接在本页粘贴 API Key，或选择本机账号登录后点击「保存并验证授权」。'
            : '请检查所选 ACP CLI 是否已安装并在 PATH 中可用。';
      return { ok: false, engine: this.name, latencyMs: Date.now() - started, detail, actionHint };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.sessions].map((s) => s.close()));
  }
}
