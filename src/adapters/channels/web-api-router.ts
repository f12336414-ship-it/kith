import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebChannelHandlers } from '../../contracts/ports.js';
import type { ProactiveSignalInput } from '../../contracts/runtime-types.js';
import type { DispatchTaskInput } from '../../contracts/types.js';
import { handleSettingsAndOpsApi } from './web-settings-router.js';

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1024 * 1024) throw new Error('Request body exceeds 1MB.');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

export function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

export async function handleWebApi(
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  handlers: WebChannelHandlers
): Promise<void> {
  if (await handleSettingsAndOpsApi(method, url, req, res, handlers)) return;

  const p = url.pathname;
  if (method === 'GET' && p === '/api/health') {
    return sendJson(res, 200, { ok: true, status: handlers.getStatus() });
  }
  if (method === 'GET' && p === '/api/chat/history') {
    return sendJson(res, 200, { messages: handlers.getHistory(Number(url.searchParams.get('limit') || 50)) });
  }
  if (method === 'POST' && p === '/api/chat/send') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, await handlers.sendMessage(String(body.text ?? '')));
  }
  if (method === 'POST' && p === '/api/chat/stop') {
    return sendJson(res, 200, await handlers.stopActive());
  }
  if (method === 'POST' && p === '/api/emergency-stop') {
    return sendJson(res, 200, await handlers.emergencyStopAll());
  }
  if (method === 'GET' && p === '/api/tasks') {
    return sendJson(res, 200, { tasks: handlers.listTasks(50) });
  }
  if (method === 'POST' && p === '/api/tasks') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, await handlers.dispatchTask(body as unknown as DispatchTaskInput));
  }
  if (method === 'POST' && /^\/api\/tasks\/[^/]+\/cancel$/.test(p)) {
    return sendJson(res, 200, await handlers.cancelTask(decodeURIComponent(p.split('/')[3])));
  }
  if (method === 'GET' && p === '/api/approvals') {
    return sendJson(res, 200, { approvals: handlers.listApprovals() });
  }
  if (method === 'POST' && /^\/api\/approvals\/[^/]+\/resolve$/.test(p)) {
    const id = decodeURIComponent(p.split('/')[3]);
    const body = await readJsonBody(req);
    const decision = body.decision === 'approved' ? 'approved' : 'denied';
    return sendJson(res, 200, await handlers.resolveApproval(id, decision, typeof body.reason === 'string' ? body.reason : undefined));
  }
  if (method === 'GET' && p === '/api/memory') {
    return sendJson(res, 200, {
      core: handlers.getCoreMemory(),
      inbox: handlers.getInboxMemory(),
      projects: handlers.listProjects(),
      lessons: handlers.listLessons(),
      skills: handlers.listSkills(),
    });
  }
  if (method === 'PUT' && p === '/api/memory/core') {
    const body = await readJsonBody(req);
    handlers.saveCoreMemory(String(body.content ?? ''), typeof body.reason === 'string' ? body.reason : 'web edit');
    return sendJson(res, 200, { ok: true });
  }
  if (method === 'GET' && p === '/api/memory/search') {
    return sendJson(res, 200, await handlers.searchMemory(url.searchParams.get('q') ?? '', 10));
  }
  if (method === 'POST' && p === '/api/memory/forget') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, await handlers.forgetTopic(String(body.topic ?? '')));
  }
  if (method === 'GET' && p === '/api/skills') {
    return sendJson(res, 200, { skills: handlers.listSkills() });
  }
  if (method === 'GET' && p === '/api/proactive') {
    return sendJson(res, 200, handlers.listProactive());
  }
  if (method === 'POST' && p === '/api/proactive/signal') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, await handlers.ingestSignal(body as unknown as ProactiveSignalInput));
  }
  if (method === 'POST' && p === '/api/proactive/ack') {
    const body = await readJsonBody(req);
    handlers.ackProactive(String(body.topicKey ?? ''), body.outcome === 'ignored' ? 'ignored' : 'acked');
    return sendJson(res, 200, { ok: true });
  }
  if (method === 'GET' && p === '/api/evolution') {
    return sendJson(res, 200, { runs: handlers.listEvolutionRuns() });
  }
  if (method === 'POST' && p === '/api/evolution/l1-skill') {
    const body = await readJsonBody(req);
    const run = await handlers.createL1Skill(
      String(body.name ?? ''),
      String(body.description ?? ''),
      String(body.scope ?? 'general'),
      String(body.content ?? '')
    );
    return sendJson(res, 200, { run });
  }
  if (method === 'POST' && /^\/api\/evolution\/[^/]+\/approve$/.test(p)) {
    return sendJson(res, 200, { run: await handlers.approveL3Run(decodeURIComponent(p.split('/')[3])) });
  }
  if (method === 'POST' && /^\/api\/evolution\/[^/]+\/reject$/.test(p)) {
    return sendJson(res, 200, { run: await handlers.rejectL3Run(decodeURIComponent(p.split('/')[3])) });
  }
  if (method === 'GET' && p === '/api/usage') {
    return sendJson(res, 200, { usage: handlers.getUsageSummary(), status: handlers.getStatus() });
  }
  if (method === 'POST' && p === '/api/maintenance') {
    return sendJson(res, 200, handlers.runMaintenance());
  }
  if (method === 'POST' && p === '/api/archive') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, handlers.runArchive(typeof body.retentionDays === 'number' ? body.retentionDays : 90));
  }
  sendJson(res, 404, { error: 'Not Found' });
}
