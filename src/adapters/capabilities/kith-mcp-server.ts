import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CapabilityServerPort, InternalToolHandlers } from '../../contracts/ports.js';
import type { AcpMcpServerConfig } from '../../contracts/types.js';
import { createInternalToolSpecs } from './internal-tools.js';

export class KithMcpServer implements CapabilityServerPort {
  private server: http.Server | null = null;
  private port = 0;
  private readonly authToken = randomBytes(24).toString('hex');

  constructor(private readonly handlers: InternalToolHandlers) {}

  async start(): Promise<void> {
    if (this.server) return;
    const specs = createInternalToolSpecs(this.handlers);

    this.server = http.createServer(async (req, res) => {
      if (req.url !== '/mcp') {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${this.authToken}`) {
        res.statusCode = 401;
        res.end('Unauthorized');
        return;
      }

      const mcp = new McpServer({ name: 'kith-core', version: '0.1.0' });
      for (const spec of specs) {
        mcp.registerTool(
          spec.name,
          { description: spec.description, inputSchema: spec.inputSchema },
          async (args) => {
            const output = await spec.execute(args as Record<string, unknown>);
            return {
              content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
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
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  getMcpServerConfig(): AcpMcpServerConfig {
    if (!this.server || this.port === 0) {
      throw new Error('KithMcpServer must be started before calling getMcpServerConfig().');
    }
    return {
      type: 'http',
      name: 'kith-core',
      url: `http://127.0.0.1:${this.port}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${this.authToken}` }],
    };
  }
}
