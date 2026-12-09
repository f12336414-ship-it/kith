import { randomUUID } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, stepCountIs, streamText, tool, type LanguageModel, type ModelMessage } from 'ai';
import { z } from 'zod';
import type {
  AgentEnginePort,
  AgentSessionHandle,
  AgentSessionOptions,
  InternalToolHandlers,
  SecretsPort,
  SettingsPort,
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

function buildAiSdkTools(handlers: InternalToolHandlers) {
  return {
    kith_memory_search: tool({
      description: 'Search Kith shared Markdown consensus memory and scoped lessons.',
      inputSchema: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(20).optional() }),
      execute: async ({ query, limit }) => handlers.memorySearch(query, limit),
    }),
    kith_memory_save: tool({
      description: 'Save consensus memory updates, project files, proactive inbox drafts, or scoped lessons.',
      inputSchema: z.object({
        target: z.enum(['core', 'inbox', 'lesson', 'project']),
        content: z.string().min(1),
        scope: z.string().optional(),
        summary: z.string().optional(),
        reason: z.string().optional(),
        projectName: z.string().min(1).optional(),
      }),
      execute: async (input) => handlers.memorySave(input),
    }),
    kith_dispatch_task: tool({
      description: 'Delegate heavy, external, or side-effecting work to a background Task Lane.',
      inputSchema: z.object({
        kind: z.string().min(1),
        title: z.string().min(1),
        queueProfile: z.enum(['fast', 'workspace', 'heavy']).optional(),
        payload: z.record(z.string(), z.unknown()),
        sideEffect: z.boolean().optional(),
        skillIds: z.array(z.string().min(1)).optional(),
        resourceKeys: z.array(z.string().min(1)).optional(),
      }),
      execute: async (input) => handlers.dispatchTask(input),
    }),
    kith_inspect_task: tool({
      description: 'Inspect a background task status, receipt, and artifact path.',
      inputSchema: z.object({ taskId: z.string().min(1) }),
      execute: async ({ taskId }) => (await handlers.inspectTask(taskId)) ?? { found: false, taskId },
    }),
    kith_cancel_task: tool({
      description: 'Immediately cancel an active or queued background task.',
      inputSchema: z.object({ taskId: z.string().min(1) }),
      execute: async ({ taskId }) => handlers.cancelTask(taskId),
    }),
    ...(handlers.skillRead ? { kith_read_skill: tool({ description: 'Load full instructions of a workspace SKILL.md on demand.', inputSchema: z.object({ skillId: z.string().min(1) }), execute: async ({ skillId }) => (await handlers.skillRead!(skillId)) ?? { found: false, skillId } }) } : {}),
    ...(handlers.skillSave ? { kith_save_skill: tool({ description: 'Create or update an L1 workspace SKILL.md workflow autonomously.', inputSchema: z.object({ name: z.string().min(1), description: z.string().min(1), scope: z.string().min(1), content: z.string().min(1) }), execute: async (input) => handlers.skillSave!(input) }) } : {}),
    ...(handlers.scheduleWakeup ? { kith_schedule_wakeup: tool({ description: 'Schedule a proactive wake_when follow-up reminder on a topic.', inputSchema: z.object({ topicKey: z.string().min(1), note: z.string().min(1), wakeAtIso: z.string().min(1) }), execute: async (input) => handlers.scheduleWakeup!(input) }) } : {}),
  };
}

export class ModelProviderEngine implements AgentEnginePort {
  private readonly controllers = new Set<AbortController>();

  constructor(
    private readonly settings: SettingsPort,
    private readonly secrets: SecretsPort,
    private readonly toolHandlers: InternalToolHandlers
  ) {}

  get name(): string {
    const cfg = this.settings.get().modelProvider;
    return `api:${cfg.provider}/${cfg.model}`;
  }

  async createSession(_options: AgentSessionOptions): Promise<AgentSessionHandle> {
    const sessionId = `api_${randomUUID().slice(0, 12)}`;
    const history: ModelMessage[] = [];
    const tools = buildAiSdkTools(this.toolHandlers);
    let activeAbort: AbortController | null = null;

    return {
      sessionId,
      prompt: async (text, callbacks) => {
        const cfg = this.settings.get().modelProvider;
        const apiKey = this.secrets.get(cfg.apiKeySecretName) ?? '';
        if (!apiKey) {
          throw new Error(`Missing API key secret '${cfg.apiKeySecretName}' for ${cfg.provider}.`);
        }

        const model = createLanguageModel(cfg, apiKey);
        history.push({ role: 'user', content: text });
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
