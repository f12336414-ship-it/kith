import assert from 'node:assert/strict';
import test from 'node:test';
import { INTERNAL_TOOLS } from '../dist/contracts/permissions.js';
import { redactSecrets } from '../dist/kernel/dlp.js';
import { createSiteCredentialProbe } from '../dist/adapters/capabilities/site-credential-probe.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { KithMcpServer } from '../dist/adapters/capabilities/kith-mcp-server.js';
import { buildMinimalChildEnv } from '../dist/adapters/engines/acp/acp-launch.js';
import { buildDynamicCapabilities } from '../dist/runtime/capability-catalog.js';
import { canReuse } from '../dist/runtime/permissions/permission-match.js';
import { decideTaskPermission, isL0ChatPermissionAllowed } from '../dist/runtime/permissions/permission-policy.js';
import {
  buildTaskCredentialEnv,
  isTaskEligibleForSiteCredentials,
  parseRequestedSiteCredentials,
  resolveApprovedTaskCredentialEnv,
} from '../dist/runtime/tasks/task-site-credentials.js';

function makeSettings(sites) {
  return {
    get: () => ({ sites, emails: [], network: { proxyUrl: '' } }),
    update: () => { throw new Error('Probe must stay read-only'); },
    detectAcpClis: () => [],
  };
}

function makeSecrets(map) {
  return {
    get: (k) => map[k],
    pick: () => ({}),
    set: () => { throw new Error('Probe must stay read-only'); },
    remove: () => { throw new Error('Probe must stay read-only'); },
    listMasked: () => [],
  };
}

test('redactSecrets redacts both classic ghp_ and fine-grained github_pat_ tokens', () => {
  const classic = 'ghp_1234567890abcdefghijklmnopqrstuvwx';
  const fineGrained = 'github_pat_11AABBCCDDEE_0123456789abcdefghijklmnopqrstuvwxyz';
  const redacted = redactSecrets(`classic=${classic} fine=${fineGrained}`);
  assert.equal(redacted.includes(classic), false);
  assert.equal(redacted.includes(fineGrained), false);
  assert.match(redacted, /\[REDACTED_GITHUB_TOKEN\]/);
});

test('createSiteCredentialProbe verifies GitHub/Gitee safely without leaking tokens', async () => {
  const ghToken = 'ghp_TESTSECRETTOKEN1234567890abcdef1234';
  const giteeToken = 'gitee_secret_value_should_never_leak_999';
  const sites = [
    { id: 'github', name: 'GitHub', url: 'https://github.com/', authMode: 'token', secretPrefix: 'GITHUB' },
    { id: 'gitee', name: 'Gitee', url: 'https://gitee.com/', authMode: 'token', secretPrefix: 'GITEE' },
    { id: 'custom', name: 'CustomAPI', url: 'https://example.com/', authMode: 'token', secretPrefix: 'CUSTOM' },
    { id: 'csdn', name: 'CSDN', url: 'https://mp.csdn.net/', authMode: 'browser', secretPrefix: 'CSDN' },
  ];
  const calls = [];
  const probe = createSiteCredentialProbe({
    settings: makeSettings(sites),
    secrets: makeSecrets({
      GITHUB_TOKEN: ghToken,
      GITEE_TOKEN: '',
      CUSTOM_TOKEN: 'custom_opaque_token_123456',
    }),
    fetchFn: async (url, init) => {
      calls.push({ url: String(url), headers: init?.headers });
      return new Response(
        JSON.stringify({ login: 'f12336414-ship-it', name: 'Tester', id: 42, type: 'User', email: 'hidden@example.com' }),
        {
          status: 200,
          headers: {
            'x-oauth-scopes': 'repo, workflow, user',
            'github-authentication-token-expiration': '2027-01-31 00:00:00 UTC',
            'x-ratelimit-remaining': '4991',
          },
        },
      );
    },
  });

  const report = await probe.check();
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(ghToken), false);
  assert.equal(serialized.includes('custom_opaque_token_123456'), false);
  assert.equal(serialized.includes('hidden@example.com'), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/user');

  const gh = report.items.find((i) => i.id === 'github');
  assert.deepEqual(gh, {
    id: 'github',
    name: 'GitHub',
    url: 'https://github.com/',
    authMode: 'token',
    secretKey: 'GITHUB_TOKEN',
    configured: true,
    status: 'valid',
    liveVerified: true,
    statusCode: 200,
    account: { login: 'f12336414-ship-it', name: 'Tester', id: 42, type: 'User' },
    scopes: ['repo', 'workflow', 'user'],
    tokenExpiration: '2027-01-31 00:00:00 UTC',
    rateLimitRemaining: 4991,
  });

  const gitee = report.items.find((i) => i.id === 'gitee');
  assert.equal(gitee.status, 'not_configured');
  assert.equal(gitee.configured, false);

  const custom = report.items.find((i) => i.id === 'custom');
  assert.equal(custom.status, 'configured_unverified');
  assert.equal(custom.liveVerified, false);

  const missing = await probe.check({ site: 'nonexistent' });
  assert.deepEqual(missing.items, []);

  const errProbe = createSiteCredentialProbe({
    settings: makeSettings(sites),
    secrets: makeSecrets({ GITHUB_TOKEN: ghToken, GITEE_TOKEN: giteeToken }),
    fetchFn: async (url) => {
      if (String(url).includes('gitee.com')) {
        throw new Error(`network fail echoing ${giteeToken}`);
      }
      return new Response(`bad credentials ${ghToken}`, { status: 401 });
    },
  });
  const errReport = await errProbe.check({ site: 'github' });
  assert.equal(errReport.items[0].status, 'invalid_or_expired');
  assert.equal(JSON.stringify(errReport).includes(ghToken), false);

  const giteeErr = await errProbe.check({ site: 'gitee' });
  assert.equal(giteeErr.items[0].status, 'network_error');
  assert.equal(JSON.stringify(giteeErr).includes(giteeToken), false);
});

test('kith_site_credential_check is exposed on both /mcp/chat and /mcp/task and bound_sites is in chat lane', async () => {
  assert.deepEqual(INTERNAL_TOOLS.kith_site_credential_check, { lane: 'both', access: 'read' });
  assert.equal(
    isL0ChatPermissionAllowed({ sessionId: 's', toolName: 'kith_site_credential_check', title: 'check', rawInput: { site: 'github' }, options: [] }),
    true,
  );

  const specs = createInternalToolSpecs({
    memorySearch: async () => ({ memories: [], lessons: [] }),
    memorySave: async () => ({ ok: true, detail: 'ok' }),
    dispatchTask: async () => ({ taskId: 't', deduplicated: false, status: 'queued' }),
    inspectTask: async () => null,
    cancelTask: async () => ({ cancelled: false, task: null, cleanupPending: false }),
    siteCredentialCheck: async ({ site }) => ({
      checkedAt: '2026-12-27T00:00:00.000Z',
      items: [{ id: site ?? 'github', name: 'GitHub', url: 'https://github.com/', authMode: 'token', secretKey: 'GITHUB_TOKEN', configured: true, status: 'valid', liveVerified: true }],
      note: 'ok',
    }),
  });

  const server = new KithMcpServer(specs);
  await server.start();
  try {
    for (const lane of ['chat', 'task']) {
      const cfg = server.getMcpServerConfig(lane);
      const auth = cfg.headers[0].value;
      const listRes = await fetch(cfg.url, {
        method: 'POST',
        headers: {
          Authorization: auth,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(listRes.status, 200);
      const body = await listRes.text();
      assert.equal(body.includes('kith_site_credential_check'), true, `missing on /mcp/${lane}`);
    }
  } finally {
    await server.stop();
  }

  const caps = buildDynamicCapabilities({
    externalMcps: { listConfigs: () => [], saveConfigs: () => {}, getServersForLane: () => [] },
    skillLoader: { listSkills: () => [], readSkill: () => null },
    settings: makeSettings([
      { id: 'github', name: 'GitHub', url: 'https://github.com/', authMode: 'token', secretPrefix: 'GITHUB' },
    ]),
    secrets: makeSecrets({ GITHUB_TOKEN: 'ghp_1234567890abcdefghijklmnopqrstuvwx' }),
  });
  const boundSites = caps.find((c) => c.id === 'bound_sites');
  assert.ok(boundSites);
  assert.equal(boundSites.lane, 'chat');
  assert.match(boundSites.summary, /GitHub\[token\]=https:\/\/github\.com\/\(已存凭据\)/);
  assert.match(boundSites.summary, /kith_site_credential_check/);
});

test('buildMinimalChildEnv only passes allowlisted GH_TOKEN via extraEnv', () => {
  const env = buildMinimalChildEnv(
    { preset: 'agy' },
    undefined,
    undefined,
    undefined,
    {
      baseEnv: { PATH: '/usr/bin', GITHUB_TOKEN: 'should_not_inherit', GH_TOKEN: 'should_not_inherit' },
      extraEnv: {
        GH_TOKEN: 'ghp_TASKONLY1234567890abcdefghijkl',
        MEMORY_SYNC_TOKEN: 'kms_must_drop',
        OPENAI_API_KEY: 'sk-must-drop',
        GITHUB_TOKEN: 'must_drop',
      },
    },
  );
  assert.equal(env.GH_TOKEN, 'ghp_TASKONLY1234567890abcdefghijkl');
  assert.equal(env.MEMORY_SYNC_TOKEN, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);

  const defaultEnv = buildMinimalChildEnv(
    { preset: 'agy' },
    undefined,
    undefined,
    undefined,
    { baseEnv: { PATH: '/usr/bin', GITHUB_TOKEN: 'nope', GH_TOKEN: 'nope' } },
  );
  assert.equal(defaultEnv.GH_TOKEN, undefined);
  assert.equal(defaultEnv.GITHUB_TOKEN, undefined);
});

test('site_credential_mount permission gating and task credential helpers', async () => {
  const req = { sessionId: 't1', toolName: 'site_credential_mount', title: 'mount', rawInput: { sites: ['github'] }, options: [] };
  const normal = decideTaskPermission(req, { scopeId: 'main', policy: { defaults: { restricted: 'ask' }, scopes: {} } });
  assert.equal(normal.decision, 'ask');
  assert.equal(normal.rule, 'siteCredential');
  assert.equal(canReuse(normal.facts, normal.rule), false);

  // Immune to allowAll and defaults.restricted='allow' on main and eligible full workstreams.
  const allowAllPolicy = { allowAll: true, defaults: { restricted: 'allow' }, scopes: {} };
  for (const ctx of [
    { scopeId: 'main', policy: allowAllPolicy },
    { scopeId: 'main', policy: { defaults: { restricted: 'allow' }, scopes: {} } },
    { scopeId: 'ws:csdn-ops', fullWorkstream: true, limited: false, policy: allowAllPolicy },
  ]) {
    const verdict = decideTaskPermission(req, ctx);
    assert.equal(verdict.decision, 'ask');
    assert.equal(verdict.rule, 'siteCredential');
    assert.equal(canReuse(verdict.facts, verdict.rule), false);
  }

  // Restricted / limited tasks are ALWAYS hard-denied ('protected'), even when allowAll=true!
  for (const ctx of [
    { scopeId: 'main', readOnly: true },
    { scopeId: 'main', readOnly: true, policy: allowAllPolicy },
    { scopeId: 'main', denyPlatformWrites: true, policy: allowAllPolicy },
    { scopeId: 'main', ephemeralWorker: true, policy: allowAllPolicy },
    { scopeId: 'ws:discovery', policy: allowAllPolicy },
    { scopeId: 'ws:csdn-ops', limited: true },
    { scopeId: 'ws:csdn-ops', limited: true, policy: allowAllPolicy },
  ]) {
    const verdict = decideTaskPermission(req, ctx);
    assert.equal(verdict.decision, 'deny');
    assert.equal(verdict.rule, 'protected');
  }

  assert.deepEqual(parseRequestedSiteCredentials({ siteCredentials: ['GitHub', 'github'] }), ['github']);
  assert.throws(() => parseRequestedSiteCredentials({ siteCredentials: ['unknown'] }), /暂不支持/);

  const baseTask = { id: 't1', kind: 'code-edit', title: 'gh', queueProfile: 'fast', status: 'running', sideEffect: true, payloadJson: '{}', resourceKeys: [], createdAt: '', updatedAt: '', scopeId: 'main' };
  assert.equal(isTaskEligibleForSiteCredentials(baseTask, {}), true);
  assert.equal(isTaskEligibleForSiteCredentials({ ...baseTask, sideEffect: false }, {}), false);
  assert.equal(isTaskEligibleForSiteCredentials(baseTask, { readOnly: true }), false);
  assert.equal(
    isTaskEligibleForSiteCredentials({ ...baseTask, kind: 'workstream-step', scopeId: 'ws:csdn-ops', payloadJson: JSON.stringify({ autonomy: 'draft' }) }, {}),
    false,
  );
  assert.deepEqual(buildTaskCredentialEnv(['github'], (k) => k === 'GITHUB_TOKEN' ? 'ghp_OK1234567890abcdefghijklmno' : undefined), {
    GH_TOKEN: 'ghp_OK1234567890abcdefghijklmno',
  });
  await assert.rejects(
    () => resolveApprovedTaskCredentialEnv(baseTask, { siteCredentials: ['github'] }, async () => false, () => ({ GH_TOKEN: 'x' })),
    /未获批准/,
  );
});
