import { randomUUID } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  generateText,
  jsonSchema,
  stepCountIs,
  streamText,
  tool,
  type JSONSchema7,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import type {
  AgentEnginePort,
  AgentSessionHandle,
  AgentSessionOptions,
  InternalToolSpec,
  SecretsPort,
  SettingsPort,
  ToolParamField,
} from '../../../contracts/ports.js';
import type { ConnectionTestResult, ModelProviderSettings } from '../../../contracts/settings-types.js';

function createLanguageModel(cfg: ModelProviderSettings, apiKey: string): LanguageModel {
  if (cfg.provider === 'google') {
    const p = createGoogleGenerativeAI({ apiKey, baseURL: cfg.baseUrl || undefined });
    return p(cfg.model || 'gemini-2.5-flash');
  }
  if (cfg.provider === 'openai') {
    const p = createOpenAI({ apiKey, baseURL: cfg.baseUrl || undefined });
    return p(cfg.model || 'gpt-4o-mini');
  }
  if (cfg.provider === 'anthropic') {
    const p = createAnthropic({ apiKey, baseURL: cfg.baseUrl || undefined });
    return p(cfg.model || 'claude-sonnet-4-5');
  }
  const compat = createOpenAICompatible({
    name: 'kith-compatible',
    apiKey,
    baseURL: cfg.baseUrl || 'https://api.openai.com/v1',
  });
  return compat.chatModel(cfg.model || 'gpt-4o-mini');
}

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
      execute: async (args) => {
        const decision = await options.onPermission({
          sessionId,
          toolName: spec.name,
          title: spec.name,
          kind: spec.name === 'kith_sandbox_exec' ? 'execute' : 'other',
          rawInput: args,
          options: [
            { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
            { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
          ],
        });
        if (decision.outcome !== 'selected' || decision.optionId !== 'allow') {
          return { denied: true, tool: spec.name, reason: decision.outcome === 'cancelled' ? decision.reason : 'Denied' };
        }
        return spec.execute(args as Record<string, unknown>, { lane, taskId: options.taskId });
      },
    });
  }
  return out;
}

export class ModelProviderEngine implements AgentEnginePort {
  private readonly controllers = new Set<AbortController>();

  constructor(
    private readonly settings: SettingsPort,
    private readonly secrets: SecretsPort,
    private readonly toolSpecs: readonly InternalToolSpec[]
  ) {}

  get name(): string {
    const cfg = this.settings.get().modelProvider;
    return `api:${cfg.provider}/${cfg.model}`;
  }

  async createSession(options: AgentSessionOptions): Promise<AgentSessionHandle> {
    const sessionId = `api_${randomUUID().slice(0, 12)}`;
    const history: ModelMessage[] = [];
    const tools = buildModelProviderTools(this.toolSpecs, sessionId, options);
    const externalMcps = options.mcpServers.filter((s) => s.name !== 'kith-core').map((s) => s.name);
    if (externalMcps.length > 0) {
      history.push({
        role: 'system',
        content: `Note: Direct Model Provider engine runs in cwd "${options.cwd}" with built-in kith tools only. External MCP servers (${externalMcps.join(', ')}) are not mounted on this engine; do not claim to have invoked them.`,
      });
    }
    let activeAbort: AbortController | null = null;

    return {
      sessionId,
      prompt: async (text, callbacks, attachments) => {
        const cfg = this.settings.get().modelProvider;
        const apiKey = this.secrets.get(cfg.apiKeySecretName) ?? '';
        if (!apiKey) {
          throw new Error(`Missing API key secret '${cfg.apiKeySecretName}' for ${cfg.provider}.`);
        }

        const model = createLanguageModel(cfg, apiKey);
        if (attachments && attachments.length > 0) {
          const parts: Array<Record<string, unknown>> = [{ type: 'text', text }];
          for (const att of attachments) {
            if (att.mimeType.startsWith('image/')) {
              parts.push({ type: 'image', image: att.dataBase64, mediaType: att.mimeType });
            } else {
              parts.push({ type: 'file', data: att.dataBase64, mediaType: att.mimeType, filename: att.name });
            }
          }
          history.push({ role: 'user', content: parts as never });
        } else {
          history.push({ role: 'user', content: text });
        }
        const startedAt = Date.now();
        const ac = new AbortController();
        activeAbort = ac;
        this.controllers.add(ac);

        let fullText = '';
        let toolCalls = 0;
        try {
          const result = streamText({
            model,
            messages: history,
            tools,
            stopWhen: stepCountIs(12),
            temperature: cfg.temperature,
            abortSignal: ac.signal,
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
            } else if (part.type === 'tool-result') {
              callbacks?.onToolUpdate?.(part.toolCallId, part.toolName, 'completed');
            }
          }

          const usage = await result.totalUsage;
          const finishReason = await result.finishReason;
          history.push({ role: 'assistant', content: fullText });
          return {
            text: fullText,
            stopReason: String(finishReason ?? 'stop'),
            toolCalls,
            durationMs: Date.now() - startedAt,
            inputTokens: usage.inputTokens ?? 0,
            outputTokens: usage.outputTokens ?? 0,
            model: cfg.model,
          };
        } finally {
          this.controllers.delete(ac);
          if (activeAbort === ac) activeAbort = null;
        }
      },
      cancel: async () => {
        activeAbort?.abort();
      },
      close: async () => {
        activeAbort?.abort();
      },
    };
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const started = Date.now();
    const cfg = this.settings.get().modelProvider;
    const apiKey = this.secrets.get(cfg.apiKeySecretName) ?? '';
    if (!apiKey) {
      return {
        ok: false,
        engine: this.name,
        latencyMs: 0,
        detail: `未配置密钥 ${cfg.apiKeySecretName}`,
        actionHint: '请在下方密钥管理中保存对应 API Key 后重试。',
      };
    }
    try {
      const model = createLanguageModel(cfg, apiKey);
      const res = await generateText({
        model,
        prompt: 'Reply with OK only.',
        maxOutputTokens: 8,
        abortSignal: AbortSignal.timeout(12_000),
      });
      return { ok: true, engine: this.name, latencyMs: Date.now() - started, detail: `Connected: ${res.text.trim() || 'OK'}` };
    } catch (err) {
      return {
        ok: false,
        engine: this.name,
        latencyMs: Date.now() - started,
        detail: err instanceof Error ? err.message : String(err),
        actionHint: '请核对 Provider、Model ID、Base URL 及 API Key 是否匹配。',
      };
    }
  }

  async dispose(): Promise<void> {
    for (const c of this.controllers) c.abort();
    this.controllers.clear();
  }
}
