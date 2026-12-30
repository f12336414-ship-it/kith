import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CdpBrowserDriver } from './cdp-browser-driver.js';

function okJson(data: unknown) {
  const text = JSON.stringify(data);
  const clipped = text.length > 48_000 ? `${text.slice(0, 48_000)}\n...[truncated]` : text;
  return { content: [{ type: 'text' as const, text: clipped }] };
}

function errResult(err: unknown) {
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }],
  };
}

async function wrap(fn: () => Promise<unknown>) {
  try { return okJson(await fn()); }
  catch (err) { return errResult(err); }
}

export function createBrowserMcpServer(driver: CdpBrowserDriver): McpServer {
  const server = new McpServer({ name: 'kith-browser', version: '0.1.0' });

  server.registerTool(
    'browser_tabs',
    {
      description: 'List, open (background), select, or close tabs in the logged-in persistent browser.',
      inputSchema: {
        action: z.enum(['list', 'new', 'select', 'close']).default('list'),
        targetId: z.string().optional(),
        index: z.number().int().min(0).optional(),
        url: z.string().optional(),
      },
    },
    (args) => wrap(async () => {
      if (args.action === 'new') return driver.newTab(args.url);
      if (args.action === 'select') return driver.selectTab(args.targetId, args.index);
      if (args.action === 'close') return driver.closeTab(args.targetId, args.index);
      return driver.listTabs();
    })
  );

  server.registerTool(
    'browser_navigate',
    {
      description: 'Navigate to an HTTP/HTTPS URL using a background tab in the logged-in persistent browser.',
      inputSchema: {
        url: z.string().min(1),
        waitMs: z.number().int().min(0).max(15_000).optional(),
      },
    },
    (args) => wrap(() => driver.navigate(args.url, args.waitMs))
  );

  server.registerTool(
    'browser_go_back',
    {
      description: 'Navigate back in the current browser tab history.',
      inputSchema: { waitMs: z.number().int().min(0).max(15_000).optional() },
    },
    (args) => wrap(() => driver.goBack(args.waitMs))
  );

  server.registerTool(
    'browser_get_state',
    {
      description: 'Inspect current page URL, title, scroll metrics, and indexed visible interactive elements.',
      inputSchema: { maxElements: z.number().int().min(1).max(200).optional() },
    },
    (args) => wrap(() => driver.getState(args.maxElements))
  );

  server.registerTool(
    'browser_extract',
    {
      description: 'Extract readable text and HTTP/HTTPS links from the current page or a CSS selector.',
      inputSchema: {
        selector: z.string().optional(),
        includeLinks: z.boolean().optional(),
        maxChars: z.number().int().min(200).max(40_000).optional(),
        maxLinks: z.number().int().min(0).max(200).optional(),
      },
    },
    (args) => wrap(() => driver.extract(args))
  );

  server.registerTool(
    'browser_snapshot',
    {
      description: 'Capture extracted text, links, scroll metrics, and interactive elements of the current page in one call.',
      inputSchema: {
        maxChars: z.number().int().min(200).max(40_000).optional(),
        maxElements: z.number().int().min(1).max(200).optional(),
      },
    },
    (args) => wrap(() => driver.snapshot(args))
  );

  server.registerTool(
    'browser_scroll',
    {
      description: 'Scroll the page or a scrollable container up, down, top, or bottom.',
      inputSchema: {
        direction: z.enum(['up', 'down', 'top', 'bottom']).default('down'),
        amount: z.number().int().min(50).max(10_000).optional(),
        selector: z.string().optional(),
      },
    },
    (args) => wrap(() => driver.scroll(args))
  );

  server.registerTool(
    'browser_wait',
    {
      description: 'Wait for a duration or until a visible CSS selector or text substring appears on the page.',
      inputSchema: {
        ms: z.number().int().min(50).max(15_000).optional(),
        selector: z.string().optional(),
        text: z.string().optional(),
        timeoutMs: z.number().int().min(200).max(15_000).optional(),
      },
    },
    (args) => wrap(() => driver.wait(args))
  );

  server.registerTool(
    'browser_screenshot',
    {
      description: 'Capture a screenshot of the current page (optionally saving inside workspace/artifacts/).',
      inputSchema: {
        fullPage: z.boolean().optional(),
        format: z.enum(['jpeg', 'png']).optional(),
        quality: z.number().int().min(10).max(100).optional(),
        path: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const res = await driver.screenshot(args);
        const { base64, mimeType, ...meta } = res;
        const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
          { type: 'text', text: JSON.stringify(meta) },
        ];
        if (base64.length <= 2_000_000) content.push({ type: 'image', data: base64, mimeType });
        return { content };
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'browser_click',
    {
      description: 'Click an element by data-kith-idx index, CSS selector, or viewport x/y coordinates.',
      inputSchema: {
        index: z.number().int().min(0).optional(),
        selector: z.string().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        button: z.enum(['left', 'right', 'middle']).optional(),
        clickCount: z.number().int().min(1).max(3).optional(),
      },
    },
    (args) => wrap(() => driver.click(args))
  );

  server.registerTool(
    'browser_type',
    {
      description: 'Focus and type text into an input, textarea, or contenteditable element.',
      inputSchema: {
        index: z.number().int().min(0).optional(),
        selector: z.string().optional(),
        text: z.string(),
        clear: z.boolean().optional(),
        submit: z.boolean().optional(),
      },
    },
    (args) => wrap(() => driver.type(args))
  );

  server.registerTool(
    'browser_press_key',
    {
      description: 'Send a keyboard key event (e.g. Enter, Escape, Tab, ArrowDown) to the active page.',
      inputSchema: { key: z.string().min(1).max(24) },
    },
    (args) => wrap(() => driver.pressKey(args.key))
  );

  server.registerTool(
    'browser_select',
    {
      description: 'Choose an option in a <select> element by value or visible label.',
      inputSchema: {
        index: z.number().int().min(0).optional(),
        selector: z.string().optional(),
        value: z.string().optional(),
        label: z.string().optional(),
      },
    },
    (args) => wrap(() => driver.select(args))
  );

  server.registerTool(
    'browser_upload',
    {
      description: 'Attach non-sensitive workspace files to a file input element.',
      inputSchema: {
        index: z.number().int().min(0).optional(),
        selector: z.string().optional(),
        filePath: z.string().optional(),
        files: z.array(z.string().min(1)).optional(),
      },
    },
    (args) => wrap(() => driver.upload(args))
  );

  server.registerTool(
    'browser_evaluate',
    {
      description: 'Evaluate a JavaScript expression in the current page context (mutating/non-read-only).',
      inputSchema: { expression: z.string().min(1).max(16_000) },
    },
    (args) => wrap(() => driver.evaluate(args.expression))
  );

  return server;
}

const isMain = Boolean(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url);
if (isMain) {
  const cdpUrl = process.env.BU_CDP_URL?.trim() || 'http://127.0.0.1:9222';
  const workspaceDir = process.env.KITH_WORKSPACE_DIR?.trim() || undefined;
  const buName = process.env.BU_NAME?.trim() || '';
  const profileDir = workspaceDir
    ? (buName.startsWith('kith-') && buName.length > 5
        ? path.join(workspaceDir, 'browser-profiles', buName.slice(5))
        : path.join(workspaceDir, 'browser-profile'))
    : undefined;
  const driver = new CdpBrowserDriver({ cdpUrl, workspaceDir, profileDir });
  const server = createBrowserMcpServer(driver);
  const transport = new StdioServerTransport();
  void server.connect(transport).catch((err) => {
    process.stderr.write(`[kith-browser] Fatal MCP error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
