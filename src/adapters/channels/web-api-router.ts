import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebChannelHandlers } from '../../contracts/ports.js';
import type { CreateWorkstreamInput, ProactiveSignalInput, UpdateWorkstreamInput, WorkstreamAutonomy } from '../../contracts/runtime-types.js';
import type { DispatchTaskInput } from '../../contracts/types.js';
import { handleSettingsAndOpsApi } from './web-settings-router.js';

export async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1024 * 1024) throw new Error('Request body exceeds 1MB.');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req)).trim();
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
  if (method === 'GET' && p === '/api/login-requests') {
    return sendJson(res, 200, { requests: handlers.listLoginRequests?.() ?? [] });
  }
  if (method === 'POST' && p === '/api/login-requests') {
    if (!handlers.createLoginRequest) return sendJson(res, 501, { error: 'Login request handler unavailable' });
    const body = await readJsonBody(req);
    try {
      const result = await handlers.createLoginRequest({
        site: String(body.site ?? ''),
        url: String(body.url ?? ''),
        reason: String(body.reason ?? '请完成网站登录'),
        secretPrefix: typeof body.secretPrefix === 'string' ? body.secretPrefix : undefined,
        waitForCompletion: false,
        autoLaunch: typeof body.autoLaunch === 'boolean' ? body.autoLaunch : true,
      });
      return sendJson(res, 200, { result });
    } catch (err) {
      return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (method === 'POST' && /^\/api\/login-requests\/[^/]+\/launch-browser$/.test(p)) {
    const id = decodeURIComponent(p.split('/')[3]);
    const request = handlers.relaunchLoginBrowser ? await handlers.relaunchLoginBrowser(id) : null;
    return request ? sendJson(res, 200, { request }) : sendJson(res, 404, { error: 'Login request not found' });
  }
  if (method === 'POST' && /^\/api\/login-requests\/[^/]+\/complete$/.test(p)) {
    const id = decodeURIComponent(p.split('/')[3]);
    const body = await readJsonBody(req);
    const result = handlers.completeLoginRequest
      ? await handlers.completeLoginRequest(id, {
          username: typeof body.username === 'string' ? body.username : undefined,
          password: typeof body.password === 'string' ? body.password : undefined,
          cookie: typeof body.cookie === 'string' ? body.cookie : undefined,
          note: typeof body.note === 'string' ? body.note : undefined,
        })
      : null;
    return result ? sendJson(res, 200, { result }) : sendJson(res, 404, { error: 'Login request not found' });
  }
  if (method === 'POST' && /^\/api\/login-requests\/[^/]+\/cancel$/.test(p)) {
    const id = decodeURIComponent(p.split('/')[3]);
    const request = handlers.cancelLoginRequest ? handlers.cancelLoginRequest(id) : null;
    return request ? sendJson(res, 200, { request }) : sendJson(res, 404, { error: 'Login request not found' });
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
    const id = url.searchParams.get('id');
    if (id) {
      const skill = handlers.readSkill(id);
      return skill ? sendJson(res, 200, { skill }) : sendJson(res, 404, { error: 'Skill not found' });
    }
    return sendJson(res, 200, { skills: handlers.listSkills() });
  }
  if (method === 'GET' && p === '/api/workstreams') {
    return sendJson(res, 200, { workstreams: handlers.listWorkstreams?.() ?? [] });
  }
  if (method === 'POST' && p === '/api/workstreams') {
    if (!handlers.createWorkstream) return sendJson(res, 501, { error: 'Workstream handler unavailable' });
    const body = await readJsonBody(req);
    try {
      const workstream = handlers.createWorkstream({
        title: String(body.title ?? ''),
        slug: typeof body.slug === 'string' ? body.slug : undefined,
        platforms: Array.isArray(body.platforms) ? body.platforms.map(String) : undefined,
        cadence: typeof body.cadence === 'string' ? body.cadence : undefined,
        goal: typeof body.goal === 'string' ? body.goal : undefined,
        nextStep: typeof body.nextStep === 'string' ? body.nextStep : undefined,
        artifactDir: typeof body.artifactDir === 'string' ? body.artifactDir : undefined,
        autonomy: body.autonomy === 'full' || body.autonomy === 'draft' || body.autonomy === 'manual' ? (body.autonomy as WorkstreamAutonomy) : undefined,
        monitor: typeof body.monitor === 'string' ? body.monitor : undefined,
        monitorIntervalSec: typeof body.monitorIntervalSec === 'number' ? body.monitorIntervalSec : undefined,
        maxTurnsPerBurst: typeof body.maxTurnsPerBurst === 'number' ? body.maxTurnsPerBurst : undefined,
      } as CreateWorkstreamInput);
      return sendJson(res, 200, { workstream });
    } catch (err) {
      return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (method === 'PATCH' && /^\/api\/workstreams\/[^/]+$/.test(p)) {
    if (!handlers.updateWorkstream) return sendJson(res, 501, { error: 'Workstream handler unavailable' });
    const slug = decodeURIComponent(p.split('/')[3]);
    const body = (await readJsonBody(req)) as UpdateWorkstreamInput;
    const workstream = handlers.updateWorkstream(slug, body);
    return workstream ? sendJson(res, 200, { workstream }) : sendJson(res, 404, { error: 'Workstream not found' });
  }
  if (method === 'POST' && /^\/api\/workstreams\/[^/]+\/trigger$/.test(p)) {
    if (!handlers.triggerWorkstream) return sendJson(res, 501, { error: 'Workstream runtime unavailable' });
    const slug = decodeURIComponent(p.split('/')[3]);
    const body = await readJsonBody(req);
    const result = handlers.triggerWorkstream(slug, typeof body.note === 'string' ? body.note : undefined);
    return result.reason === 'not_found' ? sendJson(res, 404, { error: 'Workstream not found' }) : sendJson(res, 200, result);
  }
  if (method === 'POST' && /^\/api\/workstreams\/[^/]+\/events$/.test(p)) {
    if (!handlers.ingestWorkstreamEvent) return sendJson(res, 501, { error: 'Workstream runtime unavailable' });
    const slug = decodeURIComponent(p.split('/')[3]);
    const body = await readJsonBody(req);
    const result = handlers.ingestWorkstreamEvent(slug, {
      eventId: typeof body.eventId === 'string' ? body.eventId : undefined,
      summary: typeof body.summary === 'string' ? body.summary : '收到外部事件',
      payload: body.payload,
    });
    return result.reason === 'not_found' ? sendJson(res, 404, { error: 'Workstream not found' }) : sendJson(res, 200, result);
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
