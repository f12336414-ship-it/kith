import type { AgentPromptCallbacks, AgentPromptResult, AgentSessionHandle } from '../../contracts/ports.js';
import { combineTurns } from '../model-turn.js';

export class TaskToolBudget {
  readonly increment: number;
  private limit: number;
  private readonly seen = new Set<string>();
  private extension?: Promise<boolean>;
  private interrupted = false;
  private used = 0;
  turns = 0;
  declined = false;

  constructor(
    requested: unknown,
    private readonly ask: (limit: number, extra: number) => Promise<boolean>,
    private readonly trace: Array<Record<string, unknown>>,
    private readonly stop: () => void,
  ) {
    this.increment = typeof requested === 'number' && Number.isFinite(requested)
      ? Math.min(160, Math.max(10, Math.floor(requested))) : 90;
    this.limit = this.increment;
  }

  get count(): number { return this.used; }

  // Permission requests can precede the first progress notification. Charge the ID once.
  async permit(id?: string): Promise<boolean> {
    if (this.interrupted || this.declined) return false;
    if (id && !this.seen.has(id)) {
      this.seen.add(id);
      this.used++;
    }
    while (this.used > this.limit && !this.declined) await this.extend();
    return !this.interrupted && !this.declined;
  }

  // Some ACP-native tools only emit notifications. Stop the generation, never the task.
  observe(id: string, session: AgentSessionHandle): boolean {
    if (this.interrupted || this.declined) return false;
    if (this.seen.has(id)) return this.used <= this.limit;
    if (this.used >= this.limit) {
      if (!this.extension) {
        this.interrupted = true;
        void session.cancel().catch(() => undefined);
      }
      return false;
    }
    this.seen.add(id);
    this.used++;
    return true;
  }

  private extend(): Promise<boolean> {
    if (!this.extension) {
      this.trace.push({ step: 'tool_budget_exceeded', limit: this.limit });
      this.extension = this.ask(this.limit, this.increment).then(approved => {
        if (approved) this.limit += this.increment;
        else {
          this.declined = true;
          this.stop();
        }
        this.trace.push({ step: 'tool_budget_decision', approved, limit: this.limit });
        return approved;
      }).finally(() => { this.extension = undefined; });
    }
    return this.extension;
  }

  async run(session: AgentSessionHandle, text: string, callbacks: AgentPromptCallbacks,
    abort: Promise<never>, signal: AbortSignal): Promise<AgentPromptResult> {
    let result: AgentPromptResult | undefined;
    for (;;) {
      this.turns++;
      const next = await Promise.race([session.prompt(text, callbacks), abort]).catch(error => {
        if (!this.interrupted || signal.aborted) throw error;
        return { text: '', stopReason: 'cancelled', toolCalls: this.seen.size, durationMs: 0 };
      });
      result = result ? combineTurns(result, next) : next;
      if (this.extension) await this.extension;
      if (!this.interrupted || signal.aborted || !await this.extend()) return result;
      signal.throwIfAborted();
      this.interrupted = false;
      this.seen.clear();
      text = '用户已批准追加 ' + this.increment + ' 次工具调用。继续本会话尚未完成的步骤，保留原有全部权限约束。'
        + '先核对检查点和 kith_action_list。不得重做已完成或结果不明的外部操作。仅额度获批，不代表其他操作获批。';
    }
  }
}
