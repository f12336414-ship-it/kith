import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CapabilityServerPort, InternalToolSpec } from '../../contracts/ports.js';
import type { AcpMcpServerConfig } from '../../contracts/types.js';
import { toZodRawShape } from './internal-tools.js';

type ToolLane = 'chat' | 'task';

interface TaskTokenBinding {
  taskId: string;
  attemptId?: string;
  scopeKey: string;
}

function filterToolSpecsForLane(specs: readonly InternalToolSpec[], lane: ToolLane): InternalToolSpec[] {
  return specs.filter((spec) => spec.lane === 'both' || spec.lane === lane);
}

function tokenScopeKey(taskId: string, attemptId?: string): string {
  return attemptId ? `${taskId}\0${attemptId}` : taskId;
}

export class KithMcpServer implements CapabilityServerPort {
  private server: http.Server | null = null;
  private port = 0;
  private readonly chatToken = randomBytes(24).toString('hex');
  private readonly taskToken = randomBytes(24).toString('hex');
  private readonly taskTokens = new Map<string, TaskTokenBinding>();
  private readonly scopeKeyToToken = new Map<string, string>();

  constructor(private readonly specs: readonly InternalToolSpec[]) {}

  async start(): Promise<void> {
    if (this.server) return;

    this.server = http.createServer(async (req, res) => {
      const resolved = this.authorizeRequest(req.url ?? '', req.headers.authorization);
      if (resolved === 'not_found') {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      if (resolved === 'unauthorized') {
        res.statusCode = 401;
        res.end('Unauthorized');
        return;
      }

      const laneSpecs = filterToolSpecsForLane(this.specs, resolved.lane);
      const mcp = new McpServer({ name: 'kith-core', version: '0.1.0' });
      const execCtx = {
        lane: resolved.lane,
        ...(resolved.taskId ? { taskId: resolved.taskId } : {}),
        ...(resolved.attemptId ? { attemptId: resolved.attemptId } : {}),
      };
      for (const spec of laneSpecs) {
        mcp.registerTool(
          spec.name,
          { description: spec.description, inputSchema: toZodRawShape(spec.parameters) },
          async (args, extra) => {
            const output = await spec.execute(args as Record<string, unknown>, { ...execCtx, signal: extra.signal });
            const compact = JSON.stringify(output);
            const truncated = spec.name !== 'kith_context_expand' && compact.length > 12_000
              ? `${compact.slice(0, 12_000)}\n...[truncated for token budget]`
              : compact;
            return {
              content: [{ type: 'text', text: truncated }],
            };
          }
        );
      }

      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close();
        void mcp.close();
      });

      try {
        await mcp.connect(transport);
        await transport.handleRequest(req, res);
      } catch (err) {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end(err instanceof Error ? err.message : 'MCP Server Error');
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    this.taskTokens.clear();
    this.scopeKeyToToken.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  getMcpServerConfig(lane: ToolLane = 'task', scope?: { taskId?: string; attemptId?: string }): AcpMcpServerConfig {
    if (!this.server || this.port === 0) {
      throw new Error('KithMcpServer must be started before calling getMcpServerConfig().');
    }
    let token: string;
    if (lane === 'chat') {
      token = this.chatToken;
    } else if (scope?.taskId) {
      const key = tokenScopeKey(scope.taskId, scope.attemptId);
      const existing = this.scopeKeyToToken.get(key);
      if (existing) {
        token = existing;
      } else {
        // Issuing a token for a new attempt immediately revokes stale tokens for the same task.
        this.revokeOtherTaskTokens(scope.taskId, key);
        token = randomBytes(24).toString('hex');
        this.taskTokens.set(token, { taskId: scope.taskId, attemptId: scope.attemptId, scopeKey: key });
        this.scopeKeyToToken.set(key, token);
      }
    } else {
      token = this.taskToken;
    }
    return {
      type: 'http',
      name: 'kith-core',
      url: `http://127.0.0.1:${this.port}/mcp/${lane}`,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    };
  }

  releaseTaskToken(taskId: string, attemptId?: string): void {
    if (attemptId) {
      const key = tokenScopeKey(taskId, attemptId);
      const token = this.scopeKeyToToken.get(key);
      if (!token) return;
      this.scopeKeyToToken.delete(key);
      this.taskTokens.delete(token);
      return;
    }
    this.revokeOtherTaskTokens(taskId);
  }

  private revokeOtherTaskTokens(taskId: string, keepScopeKey?: string): void {
    for (const [token, binding] of this.taskTokens.entries()) {
      if (binding.taskId !== taskId || binding.scopeKey === keepScopeKey) continue;
      this.taskTokens.delete(token);
      if (this.scopeKeyToToken.get(binding.scopeKey) === token) {
        this.scopeKeyToToken.delete(binding.scopeKey);
      }
    }
  }

  private tokenMatches(authHeader: string | undefined, expectedToken: string): boolean {
    if (!authHeader) return false;
    const expected = `Bearer ${expectedToken}`;
    const a = Buffer.from(authHeader, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private resolveTaskToken(authHeader?: string): { matched: boolean; taskId?: string; attemptId?: string } {
    for (const [token, binding] of this.taskTokens.entries()) {
      if (this.tokenMatches(authHeader, token)) {
        return { matched: true, taskId: binding.taskId, attemptId: binding.attemptId };
      }
    }
    if (this.tokenMatches(authHeader, this.taskToken)) return { matched: true };
    return { matched: false };
  }

  private authorizeRequest(
    urlPath: string,
    authHeader?: string
  ): { lane: ToolLane; taskId?: string; attemptId?: string } | 'not_found' | 'unauthorized' {
    let pathname = urlPath;
    try {
      pathname = new URL(urlPath, 'http://127.0.0.1').pathname;
    } catch {
      return 'not_found';
    }
    if (pathname === '/mcp/chat') {
      return this.tokenMatches(authHeader, this.chatToken) ? { lane: 'chat' } : 'unauthorized';
    }
    if (pathname === '/mcp/task') {
      const taskAuth = this.resolveTaskToken(authHeader);
      return taskAuth.matched ? { lane: 'task', taskId: taskAuth.taskId, attemptId: taskAuth.attemptId } : 'unauthorized';
    }
    return 'not_found';
  }
}
