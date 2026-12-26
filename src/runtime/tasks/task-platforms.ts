import type { PermissionRequest, TaskRecord, PlatformStep } from '../../contracts/types.js';
import type { ExternalActionRecord, TaskRepo } from '../../contracts/ports.js';
import type { EventBusPort } from '../../contracts/events.js';
import { redactSecrets } from '../../kernel/dlp.js';

import { platformName, hostPlatform } from '../workstreams/platform-catalog.js';

const label = { running: '进行中', done: '已完成', failed: '失败', blocked: '受阻' };

export class TaskPlatforms {
  private readonly steps = new Map<string, PlatformStep>();
  private readonly names: string[];
  private current?: string;

  constructor(
    private readonly task: TaskRecord, names: string[],
    private readonly bus: EventBusPort, private readonly repo: Pick<TaskRepo, 'updateCheckpoint'>,
    private readonly trace: Array<Record<string, unknown>>,
    private readonly actions?: () => ExternalActionRecord[],
  ) {
    this.names = names.map(platformName);
    if (this.names.length === 1) this.current = this.names[0];
  }

  private resolve(name: string): string | undefined {
    return this.names.find(n => n.toLowerCase() === platformName(name).toLowerCase());
  }

  observe(req: PermissionRequest): void {
    if (!this.names.length || !req.rawInput || typeof req.rawInput !== 'object') return;
    const raw = req.rawInput as Record<string, unknown>;
    const hint = [raw.platform, raw.site].find(v => typeof v === 'string');
    const explicit = typeof hint === 'string' ? this.resolve(hint) : undefined;
    if (explicit) { this.current = explicit; return; }
    if (!/browser|navigate|kith_read_public_page/i.test(req.toolName)) return;
    const targets = new Set<string>();
    for (const arg of [raw.url, raw.code]) {
      if (typeof arg !== 'string') continue;
      for (const match of arg.matchAll(/https?:\/\/([a-z0-9.-]+)/ig)) {
        const host = match[1].toLowerCase();
        const target = hostPlatform(host);
        const name = target && this.resolve(target);
        if (name) targets.add(name);
      }
    }
    if (targets.size) this.current = targets.size === 1 ? [...targets][0] : undefined;
  }

  report(input: PlatformStep): void {
    const platform = this.resolve(input.platform);
    if (!platform || !Object.hasOwn(label, input.status)) throw new Error('Unknown workstream platform or status');
    this.current = platform;
    const detail = redactSecrets(input.detail).replace(/\s+/g, ' ').trim().slice(0, 140);
    const step = { platform, status: input.status, detail };
    this.steps.set(platform, step);
    const at = new Date().toISOString();
    const summary = '【' + platform + '·' + label[step.status] + '】' + detail;
    this.repo.updateCheckpoint(this.task.id, JSON.stringify({ stage: 'platform', detail: summary, updatedAt: at }));
    this.trace.push({ step: 'platform', at, ...step });
    this.bus.emit('task.progress', { taskId: this.task.id, scopeId: this.task.scopeId, stage: 'platform', detail: summary, platformStep: step });
  }

  prefix(): string {
    if (!this.names.length) return '';
    if (!this.current) return '【平台未定位】';
    const step = this.steps.get(this.current);
    const operation = step?.status === 'running' ? '·' + step.detail.slice(0, 32) : '';
    return '【' + this.current + operation + '】';
  }

  summary(): string {
    if (!this.names.length) return '';
    const parts = this.issues().map(s => s.platform + label[s.status] + ' ' + s.detail.slice(0, 38));
    const states = { confirmed: '已确认', reserved: '待核验', uncertain: '待核验', failed_safe: '未发出' };
    for (const a of this.actions?.() ?? []) {
      const name = this.resolve(a.platform);
      if (name) parts.push(name + '外部操作' + states[a.status]);
    }
    return this.prefix() + (parts.length ? [...new Set(parts)].join('，') + '。' : '');
  }

  issues(final = false): PlatformStep[] {
    const issues: PlatformStep[] = [];
    for (const step of this.steps.values()) {
      if (step.status === 'failed' || step.status === 'blocked') issues.push(step);
      else if (final && step.status === 'running') {
        issues.push({ ...step, status: 'blocked', detail: '未确认执行结果 · ' + step.detail });
      }
    }
    if (final) {
      for (const action of this.actions?.() ?? []) {
        if (action.status !== 'reserved' && action.status !== 'uncertain') continue;
        const platform = this.resolve(action.platform) ?? action.platform;
        issues.push({ platform, status: 'blocked', detail: '外部操作待核实 ' + action.id });
      }
    }
    return issues;
  }
}
