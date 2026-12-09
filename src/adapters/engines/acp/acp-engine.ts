import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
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
import type { AcpSettings, ConnectionTestResult } from '../../../contracts/settings-types.js';

const SAFE_ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'ComSpec', 'COMSPEC',
  'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GEMINI_BASE_URL',
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
];

function buildMinimalChildEnv(secrets?: SecretsPort, settings?: SettingsPort, profileHome?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = secrets?.get(key) ?? process.env[key];
    if (val !== undefined) env[key] = val;
  }
  if (profileHome) {
    env.HOME = profileHome;
    env.USERPROFILE = profileHome;
  }
  const proxyUrl = settings?.get().network?.proxyUrl?.trim();
  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.http_proxy = proxyUrl;
    env.https_proxy = proxyUrl;
    env.ALL_PROXY = proxyUrl;
  }
  return env;
}

function resolveWindowsNpmBin(binName: string, pkgRelJs: string): string | null {
  if (process.platform !== 'win32' || !process.env.APPDATA) return null;
  const candidate = path.join(process.env.APPDATA, 'npm', 'node_modules', ...pkgRelJs.split('/'));
  return fs.existsSync(candidate) ? candidate : null;
}

function resolveLaunch(acpCfg?: AcpSettings): { command: string; args: string[]; authMethod: string } {
  if (process.env.KITH_ACP_CMD) {
    const extra = process.env.KITH_ACP_ARGS ? process.env.KITH_ACP_ARGS.split(' ').filter(Boolean) : ['--acp'];
    return { command: process.env.KITH_ACP_CMD, args: extra, authMethod: process.env.KITH_ACP_AUTH_METHOD || '' };
  }
  const preset = acpCfg?.preset ?? 'agy';
  const authMethod = acpCfg?.authMethod ?? process.env.KITH_ACP_AUTH_METHOD ?? '';
  if (preset === 'custom' && acpCfg?.customCommand) {
    return { command: acpCfg.customCommand, args: acpCfg.customArgs ?? ['--acp'], authMethod };
  }
  if (preset === 'agy') {
    return {
      command: process.platform === 'win32' ? 'agy.exe' : 'agy',
      args: ['acp', '--include-default-customizations=false', '--disable-telemetry'],
      authMethod: authMethod === 'gemini-api-key' ? 'gemini-api-key' : '',
    };
  }
  if (preset === 'gemini') {
    const js = resolveWindowsNpmBin('gemini', '@google/gemini-cli/bundle/gemini.js');
    return js ? { command: process.execPath, args: [js, '--acp'], authMethod } : { command: 'gemini', args: ['--acp'], authMethod };
  }
  if (preset === 'codex') {
    return { command: process.platform === 'win32' ? 'codex.cmd' : 'codex', args: ['--acp'], authMethod };
  }
  if (preset === 'claude') {
    return { command: process.platform === 'win32' ? 'claude.cmd' : 'claude', args: ['--acp'], authMethod };
  }
  return { command: preset, args: ['--acp'], authMethod };
}

function killProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (!child.pid || child.killed) return;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); return; } catch {}
  }
  child.kill('SIGKILL');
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

    const clientApp = acp
      .client({ name: 'kith-core' })
      .onRequest(acp.CLIENT_METHODS.session_request_permission, async ({ params }) => {
        const decision = await options.onPermission({
          sessionId: params.sessionId,
          toolName: params.toolCall.title ?? params.toolCall.toolCallId,
          title: params.toolCall.title ?? params.toolCall.toolCallId,
          kind: params.toolCall.kind ?? undefined,
          rawInput: params.toolCall.rawInput,
          options: params.options.map((o) => ({ optionId: o.optionId, kind: o.kind, name: o.name })),
        });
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
          activeToolCalls += 1;
          activeCallbacks?.onToolUpdate?.(u.toolCallId, u.title, u.status ?? 'pending');
        } else if (u.sessionUpdate === 'tool_call_update') {
          activeCallbacks?.onToolUpdate?.(u.toolCallId, u.title ?? u.toolCallId, u.status ?? 'in_progress');
        }
      });

    const conn = clientApp.connect(stream);
    try {
      const handshake = async () => {
        const initRes = await conn.agent.request<acp.InitializeResponse>('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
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

      let activeModel = (created as { models?: { currentModelId?: string } }).models?.currentModelId;
      const desiredModel = acpCfg?.model?.trim();
      if (desiredModel && desiredModel !== activeModel) {
        try {
          await conn.agent.request('session/set_model' as never, { sessionId: created.sessionId, modelId: desiredModel } as never);
          activeModel = desiredModel;
        } catch {}
      }

      const handle: AgentSessionHandle = {
        sessionId: created.sessionId,
        prompt: async (text, callbacks) => {
          const startedAt = Date.now();
          activeCallbacks = callbacks;
          activeText = '';
          activeToolCalls = 0;
          activeFirstDeltaAt = null;
          try {
            const res = await conn.agent.request<acp.PromptResponse>('session/prompt', {
              sessionId: created.sessionId,
              prompt: [{ type: 'text', text }],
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
