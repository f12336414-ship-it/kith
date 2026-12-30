import { createHash, randomUUID } from 'node:crypto';
import {
  generateText,
  jsonSchema,
  stepCountIs,
  streamText,
  tool,
  type JSONSchema7,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import type {
  AgentEnginePort,
  AgentSessionHandle,
  AgentSessionOptions,
  InternalToolSpec,
  SecretsPort,
  ToolParamField,
} from '../../../contracts/ports.js';
import type { ModelProviderSettings } from '../../../contracts/model-types.js';
import type { ConnectionTestResult } from '../../../contracts/settings-types.js';
import { buildUserMessage, createLanguageModel, createProviderProxy, safeModelError } from './model-provider-client.js';
import { connectExternalMcpTools } from './mcp-tool-bridge.js';

function fieldToJsonSchema(field: ToolParamField): JSONSchema7 {
  const base: JSONSchema7 = {};
  if (field.type === 'string') {
    base.type = 'string';
    if (field.min !== undefined) base.minLength = field.min;
    if (field.max !== undefined) base.maxLength = field.max;
  } else if (field.type === 'number') {
    base.type = field.integer ? 'integer' : 'number';
    if (field.min !== undefined) base.minimum = field.min;
    if (field.max !== undefined) base.maximum = field.max;
  } else if (field.type === 'boolean') {
    base.type = 'boolean';
  } else if (field.type === 'enum') {
    base.type = 'string';
    if (field.values?.length) base.enum = [...field.values];
  } else if (field.type === 'string_array') {
    base.type = 'array';
    base.items = field.min !== undefined ? { type: 'string', minLength: field.min } : { type: 'string' };
  } else if (field.type === 'record_array') {
    base.type = 'array';
    base.items = { type: 'object', additionalProperties: true };
  } else {
    base.type = 'object';
    base.additionalProperties = true;
  }
  if (field.description) base.description = field.description;
  return base;
}

function buildParametersJsonSchema(parameters: Record<string, ToolParamField>): JSONSchema7 {
  const properties: Record<string, JSONSchema7> = {};
  const required: string[] = [];
  for (const [key, field] of Object.entries(parameters)) {
    properties[key] = fieldToJsonSchema(field);
    if (!field.optional) required.push(key);
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

export function buildModelProviderTools(
  specs: readonly InternalToolSpec[],
  sessionId: string,
  options: AgentSessionOptions
): ToolSet {
  const lane = options.lane ?? 'chat';
  const out: ToolSet = {};
  for (const spec of specs) {
    if (spec.lane !== 'both' && spec.lane !== lane) continue;
    out[spec.name] = tool({
      description: spec.description,
      inputSchema: jsonSchema(buildParametersJsonSchema(spec.parameters)),
      execute: async (args, execution) => {
        const signal = execution?.abortSignal;
        signal?.throwIfAborted();
        const decision = await options.onPermission({
          toolCallId: execution?.toolCallId,
          sessionId,
          toolName: spec.name,
          title: spec.name,
          kind: spec.name === 'kith_sandbox_exec' ? 'execute' : 'other',
          rawInput: args,
          options: [
            { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
            { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
          ],
        }, signal);
        signal?.throwIfAborted();
        if (decision.outcome !== 'selected' || decision.optionId !== 'allow') {
          return { denied: true, tool: spec.name, reason: decision.outcome === 'cancelled' ? decision.reason : 'Denied' };
        }
        return spec.execute(args as Record<string, unknown>, { lane, taskId: options.taskId, attemptId: options.attemptId, signal });
      },
    });
  }
  return out;
}

export class ModelProviderEngine implements AgentEnginePort {
  private readonly controllers = new Set<AbortController>();
  private disposed = false;

  constructor(
    private readonly cfg: ModelProviderSettings,
    private readonly secrets: Pick<SecretsPort, 'get'>,
    private readonly toolSpecs: readonly InternalToolSpec[],
    private readonly proxyUrl?: string,
  ) {}

  get name(): string {
    const cfg = this.cfg;
    return `api:${cfg.provider}/${cfg.model}`;
  }

  async createSession(options: AgentSessionOptions): Promise<AgentSessionHandle> {
    options.signal?.throwIfAborted();
    if (this.disposed) throw new Error('Model provider engine is closed.');
    const sessionId = `api_${randomUUID().slice(0, 12)}`;
    const cfg = { ...this.cfg };
    const proxyUrl = this.proxyUrl;
    const credentialId = (key: string) => createHash('sha256').update(key).digest('hex');
    const initialCredential = credentialId(cfg.apiKeySecretName ? this.secrets.get(cfg.apiKeySecretName) ?? '' : 'local');
    const history: ModelMessage[] = [];
    const internalTools = buildModelProviderTools(this.toolSpecs, sessionId, options);
    const mcpBridge = await connectExternalMcpTools(options.mcpServers, sessionId, options);
    const tools: ToolSet = { ...mcpBridge.tools, ...internalTools };
    if (mcpBridge.warnings.length > 0) {
      history.push({
        role: 'system',
        content: `Note: Some external MCP servers failed to connect (${mcpBridge.warnings.join('; ')}); do not claim to have invoked them.`,
      });
    }
    let activeAbort: AbortController | null = null;
    let closed = false;

    return {
      sessionId,
      prompt: async (text, callbacks, attachments, promptOpts) => {
        if (closed || this.disposed || activeAbort) throw new Error('Model provider session is closed or busy.');
        options.signal?.throwIfAborted();
        const apiKey = cfg.apiKeySecretName ? this.secrets.get(cfg.apiKeySecretName) ?? '' : 'local';
        if (!apiKey) throw new Error('Missing API key secret ' + cfg.apiKeySecretName + ' for ' + cfg.provider + '.');

        if (credentialId(apiKey) !== initialCredential) throw new Error('Model credential changed. Start a new session.');
        const request = buildUserMessage(text, attachments);
        const historyRequest = promptOpts?.historyText !== undefined
          ? buildUserMessage(promptOpts.historyText, attachments)
          : request;
        const proxy = createProviderProxy(proxyUrl);
        const startedAt = Date.now();
        const ac = new AbortController();
        const signal = options.signal ? AbortSignal.any([ac.signal, options.signal]) : ac.signal;
        activeAbort = ac;
        this.controllers.add(ac);

        let fullText = '';
        let toolCalls = 0;
        let failure: Error | undefined;
        const promptResult = () => ({ text: fullText, toolCalls, durationMs: Date.now() - startedAt, model: cfg.model });
        try {
          const result = streamText({
            model: createLanguageModel(cfg, apiKey, proxy),
            messages: [...history, request],
            allowSystemInMessages: true,
            tools,
            stopWhen: options.lane === 'task'
              ? ({ steps }) => steps.length >= 12 && steps.slice(-12).every(step => !step.toolResults.length)
              : stepCountIs(12),
            temperature: cfg.temperature,
            abortSignal: signal,
            onError: ({ error }) => { failure ??= safeModelError(error); },
          });

          for await (const part of result.fullStream) {
            if (part.type === 'text-delta') {
              fullText += part.text;
              callbacks?.onTextDelta?.(part.text);
            } else if (part.type === 'reasoning-delta') {
              callbacks?.onThoughtDelta?.(part.text);
            } else if (part.type === 'tool-call') {
              toolCalls += 1;
              callbacks?.onToolUpdate?.(part.toolCallId, part.toolName, 'running');
            } else if (part.type === 'tool-result' && !part.preliminary) {
              const output = part.output as { denied?: boolean; tool?: string } | null;
              const denied = output?.denied === true && output.tool === part.toolName;
              callbacks?.onToolUpdate?.(part.toolCallId, part.toolName, denied ? 'denied' : 'completed');
            } else if (part.type === 'tool-error') {
              callbacks?.onToolUpdate?.(part.toolCallId, part.toolName, 'failed');
            } else if (part.type === 'error') {
              failure ??= safeModelError(part.error);
            }
          }

          signal.throwIfAborted();
          if (failure) throw failure;
          const [usage, finishReason, messages] = await Promise.all([result.totalUsage, result.finishReason, result.responseMessages]);
          signal.throwIfAborted();
          if (finishReason === 'stop') history.push(historyRequest, ...messages);
          return {
            ...promptResult(),
            stopReason: finishReason,
            inputTokens: usage.inputTokens ?? 0,
            outputTokens: usage.outputTokens ?? 0,
          };
        } catch (error) {
          if (signal.aborted) return { ...promptResult(), stopReason: 'cancelled' };
          throw failure ?? safeModelError(error);
        } finally {
          this.controllers.delete(ac);
          activeAbort = null;
          await proxy?.destroy().catch(() => undefined);
        }
      },
      cancel: async () => {
        activeAbort?.abort();
      },
      close: async () => {
        closed = true;
        activeAbort?.abort();
        await mcpBridge.close();
      },
    };
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const started = Date.now();
    const cfg = { ...this.cfg };
    const apiKey = cfg.apiKeySecretName ? this.secrets.get(cfg.apiKeySecretName) ?? '' : 'local';
    if (!apiKey) {
      return {
        ok: false,
        engine: this.name,
        latencyMs: 0,
        detail: '缺少 API 密钥',
        actionHint: '请重新验证该连接。',
      };
    }
    let proxy: ReturnType<typeof createProviderProxy>;
    try {
      proxy = createProviderProxy(this.proxyUrl);
      await generateText({
        model: createLanguageModel(cfg, apiKey, proxy),
        prompt: 'Reply with OK only.',
        maxOutputTokens: 8,
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(12_000),
      });
      return { ok: true, engine: this.name, latencyMs: Date.now() - started, detail: 'API 验证成功' };
    } catch (err) {
      return {
        ok: false,
        engine: this.name,
        latencyMs: Date.now() - started,
        detail: safeModelError(err).message,
        actionHint: '请核对 Provider、Model ID、Base URL 及 API Key 是否匹配。',
      };
    } finally {
      await proxy?.destroy().catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const c of this.controllers) c.abort();
    this.controllers.clear();
  }
}
