import { randomUUID } from 'node:crypto';
import type { SandboxExecRequest, SandboxExecResult, TaskRepo } from '../../contracts/ports.js';
import type { TaskRecord } from '../../contracts/types.js';

export interface SystemSandboxRun {
  request: SandboxExecRequest;
  resolve: (result: SandboxExecResult) => void;
  reject: (error: Error) => void;
}

// Only the durable envelope enters the queue. The caller's signal and script stay in memory.
export class SystemSandbox {
  private readonly pending = new Map<string, SystemSandboxRun>();
  constructor(
    private readonly repo: Pick<TaskRepo, 'create'>,
    private readonly kick: () => void,
    private readonly cancel: (id: string) => Promise<unknown>,
    private readonly getStopGeneration: () => number = () => 0,
  ) {}

  get(id: string) { return this.pending.get(id); }
  keys() { return this.pending.keys(); }
  reject(id: string, reason: string) { this.pending.get(id)?.reject(new Error(reason)); }

  async run(req: SandboxExecRequest, source: 'doctor' | 'monitor'): Promise<SandboxExecResult> {
    req.signal?.throwIfAborted();
    const id = 'system_' + randomUUID();
    const now = new Date().toISOString();
    const task: TaskRecord = {
      id, kind: 'system-sandbox', title: source === 'doctor' ? 'Sandbox health check' : 'Workstream monitor',
      scopeId: req.scopeId,
      status: 'queued', queueProfile: 'workspace', sideEffect: source !== 'monitor',
      stopGeneration: this.getStopGeneration(),
      payloadJson: JSON.stringify({
        systemSource: source,
        ...(req.monitorPlatform ? { monitorPlatform: req.monitorPlatform } : {}),
      }),
      resourceKeys: ['system:sandbox'], idempotencyKey: id, createdAt: now, updatedAt: now,
    };
    const onAbort = () => { void this.cancel(id).catch(() => undefined); };
    try {
      return await new Promise<SandboxExecResult>((resolve, reject) => {
        this.repo.create(task);
        this.pending.set(id, { request: req, resolve, reject });
        req.signal?.addEventListener('abort', onAbort, { once: true });
        this.kick();
      });
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
      this.pending.delete(id);
    }
  }
}
