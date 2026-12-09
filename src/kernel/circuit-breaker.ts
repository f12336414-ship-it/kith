export class CircuitBreakerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CircuitBreakerError';
    this.code = code;
  }
}

export interface CircuitBreakerOptions {
  maxToolCallsPerTurn?: number;
  maxRepeatedCalls?: number;
  maxTasksPerHour?: number;
}

export class CircuitBreaker {
  private readonly maxToolCallsPerTurn: number;
  private readonly maxRepeatedCalls: number;
  private readonly maxTasksPerHour: number;
  private readonly recentTaskTimestamps: number[] = [];

  constructor(options: CircuitBreakerOptions = {}) {
    this.maxToolCallsPerTurn = options.maxToolCallsPerTurn ?? 24;
    this.maxRepeatedCalls = options.maxRepeatedCalls ?? 4;
    this.maxTasksPerHour = options.maxTasksPerHour ?? 60;
  }

  createTurnGuard(): { recordToolCall: (signature: string) => void } {
    let total = 0;
    let lastSig = '';
    let repeatCount = 0;

    return {
      recordToolCall: (signature: string) => {
        total += 1;
        if (total > this.maxToolCallsPerTurn) {
          throw new CircuitBreakerError(
            'MAX_TOOL_CALLS',
            `Turn exceeded ${this.maxToolCallsPerTurn} tool calls.`
          );
        }
        repeatCount = signature === lastSig ? repeatCount + 1 : 1;
        lastSig = signature;
        if (repeatCount > this.maxRepeatedCalls) {
          throw new CircuitBreakerError(
            'LOOP_DETECTED',
            `Repeated identical tool signature '${signature}' > ${this.maxRepeatedCalls} times.`
          );
        }
      },
    };
  }

  checkTaskDispatchQuota(nowMs = Date.now()): void {
    const cutoff = nowMs - 3_600_000;
    while (this.recentTaskTimestamps.length > 0 && this.recentTaskTimestamps[0] < cutoff) {
      this.recentTaskTimestamps.shift();
    }
    if (this.recentTaskTimestamps.length >= this.maxTasksPerHour) {
      throw new CircuitBreakerError(
        'HOURLY_TASK_QUOTA',
        `Hourly task dispatch quota (${this.maxTasksPerHour}/h) reached.`
      );
    }
    this.recentTaskTimestamps.push(nowMs);
  }
}
