import readline from 'node:readline';

function parseHeaders(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function extractMessages(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return [JSON.stringify(JSON.parse(trimmed))];
  }
  const out: string[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    try { out.push(JSON.stringify(JSON.parse(payload))); } catch {}
  }
  return out;
}

async function main(): Promise<void> {
  const url = process.env.MCP_GATEWAY_URL?.trim();
  if (!url) throw new Error('MCP_GATEWAY_URL environment variable is required');
  const baseHeaders = parseHeaders(process.env.MCP_GATEWAY_HEADERS_JSON);
  if (!Object.keys(baseHeaders).some((k) => k.toLowerCase() === 'authorization') && process.env.MCP_GATEWAY_TOKEN?.trim()) {
    baseHeaders.Authorization = `Bearer ${process.env.MCP_GATEWAY_TOKEN.trim()}`;
  }

  let sessionId: string | undefined;
  let queue: Promise<void> = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  const forward = async (line: string): Promise<void> => {
    let msg: { id?: unknown; method?: string } | null = null;
    try { msg = JSON.parse(line) as { id?: unknown; method?: string }; } catch { return; }
    const hasId = Boolean(msg && typeof msg === 'object' && msg.id !== undefined && msg.id !== null);
    const headers: Record<string, string> = {
      ...baseHeaders,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    };
    try {
      const res = await fetch(url, { method: 'POST', headers, body: line });
      const nextSid = res.headers.get('mcp-session-id');
      if (nextSid) sessionId = nextSid;
      if (res.status === 202 || res.status === 204) return;
      const text = await res.text();
      if (!res.ok) {
        if (hasId) {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg!.id,
            error: { code: -32000, message: `Gateway HTTP ${res.status}: ${text.slice(0, 240)}` },
          }) + '\n');
        }
        return;
      }
      const messages = extractMessages(text);
      for (const outLine of messages) process.stdout.write(outLine + '\n');
    } catch (err) {
      if (hasId) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg!.id,
          error: { code: -32001, message: err instanceof Error ? err.message : String(err) },
        }) + '\n');
      }
    }
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    queue = queue.then(() => forward(trimmed));
  });
  await new Promise<void>((resolve) => {
    rl.on('close', () => { void queue.finally(resolve); });
  });
}

void main().catch((err) => {
  process.stderr.write(`[mcp-stdio-shim] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
