#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const KITH_ROOT = path.resolve(process.env.KITH_ROOT || path.join(SCRIPT_DIR, '..'));
const WORKSPACE_DIR = path.resolve(process.env.KITH_WORKSPACE_DIR || path.join(KITH_ROOT, 'workspace'));
const args = new Set(process.argv.slice(2));
const JSON_MODE = args.has('--json');
const RECOVER_MODE = args.has('--recover');

const SUPERVISOR_TOOLS = ['memory_recall', 'memory_reflect', 'memory_source', 'memory_timeline'];
const MUTATOR_TOOLS = ['memory_correct', 'memory_forget', 'memory_recall', 'memory_reflect', 'memory_source', 'memory_timeline'];
const WORK_TOOLS = ['memory_recall', 'memory_source', 'memory_timeline'];
const SECRET_RE = /\b(?:mgw|kms|medge|sk|ghp|xox[abp])_[A-Za-z0-9._-]{6,}\b|Bearer\s+[A-Za-z0-9._-]+/gi;

function loadSecrets(filePath) {
  const map = new Map();
  if (!fs.existsSync(filePath)) return map;
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      try { val = val.startsWith('"') ? JSON.parse(val) : val.slice(1, -1); }
      catch { val = val.slice(1, -1); }
    }
    if (key) map.set(key, val);
  }
  return map;
}

function loadSettings(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return {}; }
}

const secrets = loadSecrets(path.join(WORKSPACE_DIR, 'config', 'secrets.env'));
const settings = loadSettings(path.join(WORKSPACE_DIR, 'config', 'settings.json'));
const knownSecretValues = [...secrets.values()].filter((v) => typeof v === 'string' && v.length >= 6);

function resolveGatewayRoot() {
  const scriptRel = path.join('scripts', 'sync-workstreams.sh');
  const explicit = settings?.memoryService?.mcpGatewayRoot?.trim();
  if (explicit) return path.resolve(explicit);
  const envVal = process.env.KITH_MCP_GATEWAY_ROOT?.trim();
  if (envVal) return path.resolve(envVal);
  const sibling = path.resolve(KITH_ROOT, '..', 'mcp-gateway');
  if (fs.existsSync(path.join(sibling, scriptRel))) return sibling;
  const homeProject = path.join(os.homedir(), 'project', 'mcp-gateway');
  if (fs.existsSync(path.join(homeProject, scriptRel))) return homeProject;
  return sibling;
}

const GATEWAY_ROOT = resolveGatewayRoot();
const GATEWAY_SYNC_SCRIPT = path.join(GATEWAY_ROOT, 'scripts', 'sync-workstreams.sh');

function redact(input) {
  let out = String(input ?? '').replace(SECRET_RE, '[REDACTED]');
  for (const val of knownSecretValues) {
    if (out.includes(val)) out = out.split(val).join('[REDACTED]');
  }
  return out.slice(0, 400);
}

function getSecret(key) {
  return (secrets.get(key) || process.env[key] || '').trim();
}

function slugToKeySuffix(slug) {
  return slug.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function listActiveWorkstreams() {
  const dbPath = path.join(WORKSPACE_DIR, 'kith.db');
  if (!fs.existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const rows = db.prepare("SELECT slug FROM workstreams WHERE status = 'active' ORDER BY slug ASC").all();
    return rows.map((r) => String(r.slug)).filter(Boolean);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function readMemoryReconciliationState(workspaceDir = WORKSPACE_DIR) {
  const dbPath = path.join(workspaceDir, 'kith.db');
  if (!fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const row = db.prepare(
      `SELECT status, missing_event_ids_json, recoverable_event_ids_json, unrecoverable_event_ids_json,
              tombstoned_event_ids_json, detected_at, resolved_at, resolution
       FROM memory_reconcile_state WHERE key = 'changes_seq'`
    ).get();
    if (!row) return { status: 'clean', missingCount: 0, recoverableCount: 0, unrecoverableCount: 0, tombstonedCount: 0, resolution: null };
    const countJson = (raw) => { try { const a = JSON.parse(String(raw ?? '[]')); return Array.isArray(a) ? a.length : 0; } catch { return 0; } };
    return {
      status: String(row.status || 'clean'),
      missingCount: countJson(row.missing_event_ids_json),
      recoverableCount: countJson(row.recoverable_event_ids_json),
      unrecoverableCount: countJson(row.unrecoverable_event_ids_json),
      tombstonedCount: countJson(row.tombstoned_event_ids_json),
      detectedAt: typeof row.detected_at === 'string' ? row.detected_at : null,
      resolvedAt: typeof row.resolved_at === 'string' ? row.resolved_at : null,
      resolution: typeof row.resolution === 'string' ? row.resolution : null,
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function formatReconciliationWarning(reconciliation) {
  if (!reconciliation || reconciliation.status === 'clean') return null;
  return (
    `memory-reconciliation: status=${reconciliation.status}, missing=${reconciliation.missingCount} `
    + `(recoverable=${reconciliation.recoverableCount}, unrecoverable=${reconciliation.unrecoverableCount}, tombstoned=${reconciliation.tombstonedCount}); `
    + 'resolve via GET/POST /api/memory/reconcile'
  );
}

async function runCmd(cmd, cmdArgs, timeoutMs = 4000) {
  try {
    const res = await execFileAsync(cmd, cmdArgs, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 1024 * 1024 });
    return { ok: true, stdout: String(res.stdout ?? '').trim(), stderr: String(res.stderr ?? '').trim() };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout ?? '').trim(),
      stderr: redact(err?.stderr || err?.message || err),
    };
  }
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, { ...opts, signal: controller.signal });
    const text = await res.text();
    return { reached: true, status: res.status, ok: res.ok, text };
  } catch (err) {
    return { reached: false, status: 0, ok: false, error: redact(err instanceof Error ? err.message : String(err)) };
  } finally {
    clearTimeout(timer);
  }
}

function parseMcpTools(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return [];
  let jsonStr = trimmed;
  if (!trimmed.startsWith('{')) {
    const dataLines = trimmed.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
    if (!dataLines.length) throw new Error('no SSE data payload');
    jsonStr = dataLines[dataLines.length - 1];
  }
  const parsed = JSON.parse(jsonStr);
  if (parsed?.error) throw new Error(parsed.error.message || 'MCP error');
  return Array.isArray(parsed?.result?.tools)
    ? parsed.result.tools.map((t) => String(t?.name ?? '')).filter(Boolean).sort()
    : [];
}

function exactSetEqual(actual, expected) {
  return actual.length === expected.length && expected.every((t, i) => actual[i] === t);
}

async function dockerState(name) {
  const res = await runCmd('docker', ['inspect', '--format', '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}', name]);
  if (!res.ok) return { exists: false, status: 'missing', health: 'unknown', detail: res.stderr };
  const [status = 'unknown', health = 'none'] = res.stdout.split('|');
  return { exists: true, status, health, detail: `${status}/${health}` };
}

async function probeMcpRole(gatewayBase, rolePath, token, expectedTools) {
  if (!token) return { ok: false, reason: 'missing token', code: 'missing_token' };
  const res = await fetchWithTimeout(`${gatewayBase}${rolePath}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  }, 2500);
  if (!res.reached) return { ok: false, reason: res.error, code: 'unreachable' };
  if (!res.ok) return { ok: false, reason: `HTTP ${res.status}`, code: res.status === 401 || res.status === 404 ? 'auth_or_route' : 'http_error' };
  try {
    const tools = parseMcpTools(res.text);
    if (!exactSetEqual(tools, expectedTools)) {
      return { ok: false, reason: `RBAC mismatch [${tools.join(',')}]`, code: 'rbac_mismatch' };
    }
    return { ok: true, tools };
  } catch (err) {
    return { ok: false, reason: redact(err instanceof Error ? err.message : String(err)), code: 'bad_payload' };
  }
}

async function probeDelegatedRouteClosed(gatewayBase) {
  let delegatedUrl;
  try {
    delegatedUrl = `${new URL(gatewayBase).origin}/mcp/memory/delegated`;
  } catch {
    return { ok: false, reason: 'invalid gateway URL', code: 'bad_url' };
  }
  const res = await fetchWithTimeout(delegatedUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  }, 2500);
  if (!res.reached) return { ok: false, reason: res.error, code: 'unreachable' };
  if (res.status === 401) return { ok: true, status: 401, url: delegatedUrl };
  return { ok: false, reason: `expected HTTP 401, got HTTP ${res.status}`, code: 'unexpected_status', status: res.status };
}

async function checkAll() {
  const kithPort = Number(process.env.KITH_WEB_PORT || 3190);
  const memBase = (settings?.memoryService?.baseUrl || 'http://127.0.0.1:3195').replace(/\/+$/, '');
  const gwBase = (settings?.memoryService?.mcpGatewayUrl || 'http://127.0.0.1:3000/mcp/kith/memory').replace(/\/+$/, '');
  const activeSlugs = listActiveWorkstreams();
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;

  const [agent, memory, hub, edge, hindsight, pg, llama] = await Promise.all([
    (async () => {
      const r = await fetchWithTimeout(`http://127.0.0.1:${kithPort}/api/health`);
      return { id: 'com.kith.agent', kind: 'launchd', ok: r.ok, detail: r.ok ? `HTTP ${r.status} on :${kithPort}` : redact(r.error || `HTTP ${r.status}`) };
    })(),
    (async () => {
      const tok = getSecret('MEMORY_SUPERVISOR_TOKEN') || getSecret('MEMORY_SYNC_TOKEN');
      if (!tok) return { id: 'com.kith.memory', kind: 'launchd', ok: false, detail: 'MEMORY_SUPERVISOR_TOKEN/MEMORY_SYNC_TOKEN missing' };
      const r = await fetchWithTimeout(`${memBase}/v1/health`, { headers: { Authorization: `Bearer ${tok}` } });
      if (!r.ok) return { id: 'com.kith.memory', kind: 'launchd', ok: false, detail: redact(r.error || `HTTP ${r.status}`) };
      try {
        const j = JSON.parse(r.text);
        const datasetId = typeof j.datasetId === 'string' && j.datasetId.trim() ? j.datasetId.trim() : null;
        const epoch = Number.isInteger(j.epoch) ? j.epoch : null;
        const generationId = typeof j.generationId === 'string' && j.generationId.trim() ? j.generationId.trim() : null;
        const committedSeq = Number.isInteger(j.committedSeq) ? j.committedSeq : null;
        const cogRaw = j.cognition && typeof j.cognition === 'object' ? j.cognition : null;
        const cognition = cogRaw
          ? {
              configured: Boolean(cogRaw.configured),
              mode: typeof cogRaw.mode === 'string' ? redact(cogRaw.mode) : 'unknown',
              ...(typeof cogRaw.model === 'string' && cogRaw.model.trim() ? { model: redact(cogRaw.model.trim()) } : {}),
              ...(Array.isArray(cogRaw.allowedSensitivities)
                ? { allowedSensitivities: cogRaw.allowedSensitivities.map((s) => redact(String(s))).filter(Boolean) }
                : {}),
            }
          : null;
        const cogExtras = [
          cognition?.model ? `model=${cognition.model}` : '',
          cognition?.allowedSensitivities?.length ? `allowedSensitivities=${cognition.allowedSensitivities.join('|')}` : '',
        ].filter(Boolean);
        const cogSummary = cognition
          ? (cogExtras.length > 0 ? `${cognition.mode}(${cogExtras.join(', ')})` : cognition.mode)
          : 'unknown';
        const info = [
          `datasetId=${datasetId ?? 'n/a'}`,
          `epoch=${epoch ?? '?'}`,
          `generationId=${generationId ?? 'n/a'}`,
          `seq=${committedSeq ?? '?'}`,
          `lag=${j.indexLagSeq ?? '?'}`,
          `engine=${j.engineStatus ?? '?'}`,
          `cognition=${cogSummary}`,
        ].join(', ');
        return {
          id: 'com.kith.memory',
          kind: 'launchd',
          ok: Boolean(j.ok),
          detail: info,
          lineage: { datasetId, epoch, generationId, committedSeq },
          ...(cognition ? { cognition } : {}),
        };
      } catch {
        return { id: 'com.kith.memory', kind: 'launchd', ok: false, detail: 'invalid health JSON' };
      }
    })(),
    (async () => {
      const d = await dockerState('mcp-gateway-hub');
      const dockerOk = d.status === 'running' && (d.health === 'healthy' || d.health === 'none');
      if (!dockerOk) return { id: 'mcp-gateway-hub', kind: 'docker', ok: false, dockerState: d, needsSync: false, detail: `container ${d.detail}` };
      const checks = [
        ['supervisor', '/supervisor', getSecret('GW_KEY_KITH_MEM_SUPERVISOR'), SUPERVISOR_TOOLS],
        ['mutator', '/mutator', getSecret('GW_KEY_KITH_MEM_MUTATOR'), MUTATOR_TOOLS],
        ...activeSlugs.map((slug) => [`work:${slug}`, `/work/${encodeURIComponent(slug)}`, getSecret(`GW_KEY_KITH_MEM_WORK_${slugToKeySuffix(slug)}`), WORK_TOOLS]),
      ];
      const [settled, delegated] = await Promise.all([
        Promise.all(checks.map(async ([label, route, tok, exp]) => ({ label, ...(await probeMcpRole(gwBase, route, tok, exp)) }))),
        probeDelegatedRouteClosed(gwBase),
      ]);
      const failed = settled.filter((c) => !c.ok);
      const syncScriptOk = fs.existsSync(GATEWAY_SYNC_SCRIPT);
      const needsSync = failed.some((f) => f.label.startsWith('work:') && (f.code === 'auth_or_route' || f.code === 'missing_token' || f.code === 'rbac_mismatch'));
      const ok = failed.length === 0 && delegated.ok && syncScriptOk;
      return {
        id: 'mcp-gateway-hub',
        kind: 'docker',
        ok,
        dockerState: d,
        needsSync,
        delegatedRoute: { path: '/mcp/memory/delegated', unauthenticatedStatus: delegated.status ?? 0, ok: delegated.ok },
        detail: ok
          ? `container ${d.detail}; RBAC OK (${settled.length} role(s)); delegated=/mcp/memory/delegated(unauth=401); syncScript=ok (${GATEWAY_ROOT})`
          : [
              failed.length > 0 ? `RBAC/route failures: ${failed.map((f) => `${f.label}(${f.reason})`).join(', ')}` : '',
              !delegated.ok ? `delegated route /mcp/memory/delegated failed (${delegated.reason})` : '',
              !syncScriptOk ? `sync script missing at ${GATEWAY_SYNC_SCRIPT}` : '',
            ].filter(Boolean).join('; '),
      };
    })(),
    (async () => {
      const http = await fetchWithTimeout('http://127.0.0.1:3101/');
      let launchdDetail = 'non-darwin';
      let launchdOk = true;
      if (os.platform() === 'darwin') {
        const lc = await runCmd('launchctl', ['print', `gui/${uid}/com.mcp-gateway.edge`]);
        launchdOk = lc.ok && /state\s*=\s*running/i.test(lc.stdout);
        launchdDetail = launchdOk ? 'running' : (lc.ok ? 'not running' : 'not loaded');
      }
      const ok = launchdOk && http.reached;
      return {
        id: 'com.mcp-gateway.edge',
        kind: 'launchd',
        ok,
        detail: `launchd=${launchdDetail}; :3101=${http.reached ? `HTTP ${http.status}` : http.error}`,
      };
    })(),
    (async () => {
      const [d, http] = await Promise.all([dockerState('kith-hindsight'), fetchWithTimeout('http://127.0.0.1:8888/health')]);
      const dockerOk = d.status === 'running' && (d.health === 'healthy' || d.health === 'none');
      return { id: 'kith-hindsight', kind: 'docker', ok: dockerOk && http.ok, dockerState: d, detail: `container=${d.detail}; /health=${http.ok ? http.status : redact(http.error || http.status)}` };
    })(),
    (async () => {
      const d = await dockerState('kith-pg');
      const dockerOk = d.status === 'running' && (d.health === 'healthy' || d.health === 'none');
      const ready = dockerOk ? await runCmd('docker', ['exec', 'kith-pg', 'pg_isready', '-h', '127.0.0.1']) : { ok: false, stderr: 'container not running' };
      return { id: 'kith-pg', kind: 'docker', ok: dockerOk && ready.ok, dockerState: d, detail: `container=${d.detail}; pg_isready=${ready.ok ? 'ok' : redact(ready.stderr)}` };
    })(),
    (async () => {
      const r = await fetchWithTimeout('http://127.0.0.1:8080/v1/models');
      return { id: 'llama-swap', kind: 'external', ok: r.ok, detail: r.ok ? `HTTP ${r.status} on :8080` : redact(r.error || `HTTP ${r.status}`) };
    })(),
  ]);

  return [agent, memory, hub, edge, hindsight, pg, llama];
}

async function attemptRecovery(components) {
  const actions = [];
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  for (const c of components) {
    if (c.ok) continue;
    if (c.kind === 'docker') {
      const state = c.dockerState?.status;
      if (state && state !== 'running') {
        const res = await runCmd('docker', ['start', c.id], 15_000);
        actions.push(`docker start ${c.id}: ${res.ok ? 'ok' : res.stderr}`);
      } else if (state === 'running' && c.dockerState?.health === 'unhealthy') {
        const res = await runCmd('docker', ['restart', c.id], 20_000);
        actions.push(`docker restart ${c.id}: ${res.ok ? 'ok' : res.stderr}`);
      }
      if (c.id === 'mcp-gateway-hub' && c.needsSync) {
        if (fs.existsSync(GATEWAY_SYNC_SCRIPT)) {
          const res = await runCmd('bash', [GATEWAY_SYNC_SCRIPT, '--kith-root', KITH_ROOT, '--kith-workspace', WORKSPACE_DIR, '--reload'], 60_000);
          actions.push(`sync-workstreams.sh --reload: ${res.ok ? 'ok' : res.stderr}`);
        } else {
          actions.push(`sync-workstreams.sh not found at ${GATEWAY_SYNC_SCRIPT} (skipped)`);
        }
      }
    } else if (c.kind === 'launchd' && os.platform() === 'darwin') {
      const res = await runCmd('launchctl', ['kickstart', '-k', `gui/${uid}/${c.id}`], 15_000);
      actions.push(`launchctl kickstart ${c.id}: ${res.ok ? 'ok' : res.stderr}`);
    }
  }
  return actions;
}

async function main() {
  let components = await checkAll();
  let recovered = false;
  let recoveryActions = [];

  if (RECOVER_MODE && components.some((c) => !c.ok)) {
    recoveryActions = await attemptRecovery(components);
    if (recoveryActions.length > 0) {
      recovered = true;
      await new Promise((r) => setTimeout(r, 1500));
      components = await checkAll();
    }
  }

  const allOk = components.every((c) => c.ok);
  const reconciliation = readMemoryReconciliationState();
  const warning = formatReconciliationWarning(reconciliation);
  const warnings = warning ? [warning] : [];
  const payload = {
    checkedAt: new Date().toISOString(),
    ok: allOk,
    recovered,
    recoveryActions,
    ...(reconciliation ? { reconciliation } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    components: components.map(({ id, ok, detail, lineage, cognition, delegatedRoute }) => ({
      id,
      ok,
      detail: redact(detail),
      ...(lineage ? { lineage } : {}),
      ...(cognition ? { cognition } : {}),
      ...(delegatedRoute ? { delegatedRoute } : {}),
    })),
  };

  if (JSON_MODE) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    const okCount = payload.components.filter((c) => c.ok).length;
    console.log(`Kith Stack Doctor: ${okCount}/${payload.components.length} healthy`);
    for (const c of payload.components) {
      console.log(`  [${c.ok ? 'OK' : 'FAIL'}] ${c.id} — ${c.detail}`);
    }
    for (const w of warnings) {
      console.log(`  [WARN] ${redact(w)}`);
    }
    if (recoveryActions.length > 0) {
      console.log('Recovery actions:');
      for (const a of recoveryActions) console.log(`  - ${redact(a)}`);
    }
  }
  process.exit(allOk ? 0 : 1);
}

const resolveReal = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const isCli = Boolean(process.argv[1]) && resolveReal(process.argv[1]) === resolveReal(fileURLToPath(import.meta.url));
if (isCli) {
  main().catch((err) => {
    console.error(redact(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
}
