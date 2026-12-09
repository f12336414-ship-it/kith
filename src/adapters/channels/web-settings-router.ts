import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebChannelHandlers } from '../../contracts/ports.js';
import type { ExternalMcpConfig } from '../../contracts/runtime-types.js';
import type { AcpPreset, AuthorizeInput, KithSettings } from '../../contracts/settings-types.js';
import { readJsonBody, readRawBody, sendJson } from './web-api-router.js';

export async function handleSettingsAndOpsApi(
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  handlers: WebChannelHandlers
): Promise<boolean> {
  const p = url.pathname;

  if (method === 'GET' && p === '/api/settings') {
    const s = handlers.getSettings();
    sendJson(res, 200, {
      settings: s,
      clis: handlers.detectClis(),
      authStatus: handlers.getAuthStatus(),
      profiles: handlers.listAuthProfiles(s.acp.preset),
    });
    return true;
  }
  if (method === 'PUT' && p === '/api/settings') {
    const body = (await readJsonBody(req)) as Partial<KithSettings>;
    sendJson(res, 200, { settings: await handlers.updateSettings(body) });
    return true;
  }
  if (method === 'POST' && p === '/api/auth/authorize') {
    const body = (await readJsonBody(req)) as AuthorizeInput;
    sendJson(res, 200, await handlers.authorizeAndTest(body));
    return true;
  }
  if (method === 'GET' && p === '/api/auth/profiles') {
    const preset = (url.searchParams.get('preset') || handlers.getSettings().acp.preset) as AcpPreset;
    sendJson(res, 200, { profiles: handlers.listAuthProfiles(preset) });
    return true;
  }
  if (method === 'POST' && p === '/api/auth/profiles/select') {
    const body = await readJsonBody(req);
    const preset = String(body.preset ?? handlers.getSettings().acp.preset) as AcpPreset;
    const profileId = String(body.profileId ?? 'default');
    sendJson(res, 200, await handlers.selectAuthProfile(preset, profileId));
    return true;
  }
  if (method === 'DELETE' && /^\/api\/auth\/profiles\/[^/]+\/[^/]+$/.test(p)) {
    const parts = p.split('/');
    sendJson(res, 200, handlers.deleteAuthProfile(decodeURIComponent(parts[4]) as AcpPreset, decodeURIComponent(parts[5])));
    return true;
  }
  if (method === 'POST' && p === '/api/auth/oauth/start') {
    const body = await readJsonBody(req);
    const preset = String(body.preset ?? 'gemini') as AcpPreset;
    const flow = await handlers.startOAuthFlow({
      preset,
      label: typeof body.label === 'string' ? body.label : undefined,
      profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
      proxyUrl: typeof body.proxyUrl === 'string' ? body.proxyUrl : undefined,
    });
    sendJson(res, 200, { flow });
    return true;
  }
  if (method === 'POST' && p === '/api/network/probe') {
    const body = await readJsonBody(req);
    const proxyUrl = typeof body.proxyUrl === 'string' ? body.proxyUrl : undefined;
    sendJson(res, 200, await handlers.probeNetwork(proxyUrl));
    return true;
  }
  if (method === 'POST' && p === '/api/observability/test') {
    sendJson(res, 200, await handlers.testObservability());
    return true;
  }
  if (method === 'GET' && p === '/api/channels/qqbot/status') {
    sendJson(
      res,
      200,
      handlers.getQqBotStatus
        ? handlers.getQqBotStatus()
        : { enabled: false, configured: false, mode: 'websocket', sandbox: false, connected: false, webhookPath: '/api/channels/qqbot/webhook' }
    );
    return true;
  }
  if (method === 'POST' && p === '/api/channels/qqbot/test') {
    if (!handlers.testQqBot) sendJson(res, 501, { error: 'QQBot test unavailable' });
    else sendJson(res, 200, await handlers.testQqBot());
    return true;
  }
  if (method === 'POST' && p === '/api/channels/qqbot/webhook') {
    if (!handlers.handleQqWebhook) {
      sendJson(res, 404, { error: 'QQBot webhook unavailable' });
      return true;
    }
    const rawBody = await readRawBody(req);
    const sigHeader = req.headers['x-signature-ed25519'];
    const tsHeader = req.headers['x-signature-timestamp'];
    const out = await handlers.handleQqWebhook(rawBody, {
      signature: Array.isArray(sigHeader) ? sigHeader[0] : sigHeader,
      timestamp: Array.isArray(tsHeader) ? tsHeader[0] : tsHeader,
    });
    sendJson(res, out.statusCode, out.body);
    return true;
  }
  if (method === 'GET' && p === '/api/observability/open' && handlers.openObservabilityUrl) {
    const opened = await handlers.openObservabilityUrl(req.headers.host, url.searchParams.get('path') ?? '/');
    if (opened.setCookies.length > 0) res.setHeader('Set-Cookie', opened.setCookies);
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = 302;
    res.setHeader('Location', opened.location);
    res.end();
    return true;
  }
  if (method === 'GET' && /^\/api\/auth\/oauth\/[^/]+$/.test(p)) {
    const flow = handlers.getOAuthFlow(decodeURIComponent(p.split('/')[4]));
    if (!flow) sendJson(res, 404, { error: 'OAuth flow not found' });
    else sendJson(res, 200, { flow });
    return true;
  }
  if (method === 'POST' && /^\/api\/auth\/oauth\/[^/]+\/code$/.test(p)) {
    const body = await readJsonBody(req);
    const flow = await handlers.submitOAuthCode(decodeURIComponent(p.split('/')[4]), String(body.code ?? ''));
    sendJson(res, 200, { flow });
    return true;
  }
  if (method === 'POST' && /^\/api\/auth\/oauth\/[^/]+\/cancel$/.test(p)) {
    sendJson(res, 200, handlers.cancelOAuthFlow(decodeURIComponent(p.split('/')[4])));
    return true;
  }
  if (method === 'GET' && p === '/api/secrets') {
    sendJson(res, 200, { secrets: handlers.listMaskedSecrets() });
    return true;
  }
  if (method === 'PUT' && p === '/api/secrets') {
    const body = await readJsonBody(req);
    await handlers.setSecret(String(body.key ?? ''), String(body.value ?? ''));
    sendJson(res, 200, { ok: true, secrets: handlers.listMaskedSecrets() });
    return true;
  }
  if (method === 'DELETE' && /^\/api\/secrets\/[^/]+$/.test(p)) {
    await handlers.removeSecret(decodeURIComponent(p.split('/')[3]));
    sendJson(res, 200, { ok: true, secrets: handlers.listMaskedSecrets() });
    return true;
  }
  if (method === 'POST' && p === '/api/engine/test') {
    const body = await readJsonBody(req);
    const target = body.target === 'task' ? 'task' : 'chat';
    sendJson(res, 200, await handlers.testEngineConnection(target));
    return true;
  }
  if (method === 'GET' && p === '/api/mcps') {
    sendJson(res, 200, { servers: handlers.listExternalMcps() });
    return true;
  }
  if (method === 'PUT' && p === '/api/mcps') {
    const body = await readJsonBody(req);
    const servers = Array.isArray(body.servers) ? (body.servers as ExternalMcpConfig[]) : [];
    handlers.saveExternalMcps(servers);
    sendJson(res, 200, { ok: true, servers: handlers.listExternalMcps() });
    return true;
  }
  if (method === 'GET' && p === '/api/doctor') {
    sendJson(res, 200, await handlers.runDoctor());
    return true;
  }
  if (method === 'GET' && p === '/api/artifacts') {
    const rel = url.searchParams.get('path') ?? '';
    if (url.searchParams.get('raw') === '1') {
      const bin = handlers.readArtifactBinary?.(rel);
      if (!bin) {
        sendJson(res, 404, { error: 'Artifact not found' });
        return true;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', bin.contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      res.end(bin.data);
      return true;
    }
    const content = handlers.readArtifact(rel);
    if (content === null) {
      sendJson(res, 404, { error: 'Artifact not found' });
    } else {
      sendJson(res, 200, { path: rel, content });
    }
    return true;
  }
  if (method === 'GET' && p === '/api/memory/inbox') {
    sendJson(res, 200, { content: handlers.getInboxMemory() });
    return true;
  }
  if (method === 'GET' && p === '/api/memory/projects') {
    const name = url.searchParams.get('name');
    if (name) {
      sendJson(res, 200, { name, content: handlers.readProject(name) });
    } else {
      sendJson(res, 200, { projects: handlers.listProjects() });
    }
    return true;
  }
  if (method === 'PUT' && p === '/api/memory/projects') {
    const body = await readJsonBody(req);
    handlers.writeProject(String(body.name ?? ''), String(body.content ?? ''));
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (method === 'DELETE' && /^\/api\/lessons\/[^/]+$/.test(p)) {
    const id = decodeURIComponent(p.split('/')[3]);
    sendJson(res, 200, { deleted: handlers.deleteLesson(id) });
    return true;
  }
  if (method === 'GET' && p === '/api/memory/history') {
    sendJson(res, 200, { history: handlers.listMemoryHistory(30) });
    return true;
  }
  if (method === 'GET' && p === '/api/memory/diff') {
    const hash = url.searchParams.get('hash') ?? '';
    sendJson(res, 200, { hash, diff: handlers.getMemoryDiff(hash) });
    return true;
  }
  if (method === 'POST' && p === '/api/memory/revert') {
    const body = await readJsonBody(req);
    sendJson(res, 200, { ok: handlers.revertMemoryCommit(String(body.hash ?? '')) });
    return true;
  }
  if (method === 'GET' && p === '/api/backup/export') {
    const { filename, buffer } = await handlers.exportBackup();
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.end(buffer);
    return true;
  }

  return false;
}
