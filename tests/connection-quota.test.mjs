import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseAgyUsageJson,
  parseDeepSeekBalance,
  parseGatewayBilling,
  parseOpenRouterCredits,
} from '../dist/adapters/engines/connection-quota.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { SecretsStore } from '../dist/adapters/secrets/secrets-store.js';
import { createModelRoutes } from '../dist/adapters/channels/web-routes-models.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION } from '../dist/adapters/storage/sqlite-migrations.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';
import { estimateApiCostUsd } from '../dist/domain/billing/model-pricing.js';
import { ModelService } from '../dist/runtime/model-service.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-quota-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
}

test('Quota parsers decode agy usage --json, TSV fallback, OpenRouter, DeepSeek, and NewAPI billing', () => {
  const agyRaw = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.81019, reset_time: '2026-12-20T02:45:53Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.83992, reset_time: '2026-12-14T12:14:36Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [{ id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 }],
          },
        ],
      },
    },
  });
  const groups = parseAgyUsageJson(agyRaw);
  assert.equal(groups?.length, 2);
  assert.equal(groups[0].buckets[0].remainingPct, 81);
  assert.equal(groups[0].buckets[0].label, '每周额度');
  assert.equal(groups[0].buckets[1].remainingPct, 84);
  assert.equal(groups[0].buckets[1].label, '5 小时额度');
  assert.equal(groups[1].buckets[0].remainingPct, 100);

  const tsvOnly = JSON.stringify({
    response: 'Gemini Models\tWeekly Limit Remaining\t56%\t2026-12-16T16:25:06Z\nGemini Models\tFive Hour Limit Remaining\t100%\t\n',
  });
  const tsvGroups = parseAgyUsageJson(tsvOnly);
  assert.equal(tsvGroups?.[0]?.buckets?.[0]?.remainingPct, 56);
  assert.equal(tsvGroups?.[0]?.buckets?.[1]?.remainingPct, 100);

  const orCredits = parseOpenRouterCredits({ data: { total_credits: 25, total_usage: 6.25 } });
  assert.equal(orCredits?.remaining, 18.75);
  assert.equal(orCredits?.used, 6.25);

  const dsBal = parseDeepSeekBalance({ balance_infos: [{ currency: 'CNY', total_balance: '42.50' }] });
  assert.equal(dsBal?.currency, 'CNY');
  assert.equal(dsBal?.remaining, 42.5);

  const gwBal = parseGatewayBilling({ hard_limit_usd: 20 }, { total_usage: 350 });
  assert.equal(gwBal?.limit, 20);
  assert.equal(gwBal?.used, 3.5);
  assert.equal(gwBal?.remaining, 16.5);
  assert.equal(parseGatewayBilling({ hard_limit_usd: 100 }, null), null);
  assert.equal(parseGatewayBilling({ hard_limit_usd: 100 }, {}), null);
});

test('SQLite v12 tracks usage_ledger.connection_id, estimates API spend, and serves cached/forced quotas via API route', async () => {
  await withTempDir(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    assert.equal(store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.equal(LATEST_SCHEMA_VERSION, 12);

    const billing = new BillingService(store.usage);
    assert.ok(estimateApiCostUsd('gpt-4o-mini', 1_000_000, 1_000_000) > 1.9);
    billing.record({
      lane: 'chat', connectionId: 'conn_api_1', engine: 'api:openai', model: 'gpt-4o',
      billingMode: 'api_token', inputTokens: 100_000, outputTokens: 20_000, durationMs: 500,
    });
    billing.record({
      lane: 'task', connectionId: 'conn_acp_1', engine: 'acp:agy', model: 'gemini-4-neon',
      billingMode: 'acp_subscription', inputTokens: 50_000, outputTokens: 5_000, durationMs: 900,
    });

    const byConn = store.usage.summaryByConnection();
    assert.equal(byConn.conn_api_1.calls, 1);
    assert.equal(byConn.conn_api_1.todayCalls, 1);
    assert.equal(byConn.conn_api_1.totalCostUsd, 0.45);
    assert.equal(byConn.conn_acp_1.calls, 1);
    assert.equal(byConn.conn_acp_1.totalCostUsd, 0);

    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    secrets.modelKeys.set('KITH_MODEL_API_1', 'sk-test-123');
    settings.update({
      models: {
        revision: 1,
        defaults: {},
        workstreams: {},
        connections: [
          {
            id: 'conn_acp_1', name: 'Agy 1', version: 1, maxTasks: 1, models: ['gemini-4-neon'],
            verifiedAt: '2026-12-14T00:00:00Z', httpMcp: true, kind: 'acp', acp: { preset: 'agy', profileId: 'p1' },
          },
          {
            id: 'conn_acp_missing', name: 'Agy Expired', version: 1, maxTasks: 1, models: [],
            verifiedAt: '2026-12-14T00:00:00Z', httpMcp: true, kind: 'acp', acp: { preset: 'agy', profileId: 'p2' },
          },
          {
            id: 'conn_api_1', name: 'OpenAI Key', version: 1, maxTasks: 1, models: ['gpt-4o'],
            verifiedAt: '2026-12-14T00:00:00Z', httpMcp: false, secretName: 'KITH_MODEL_API_1', kind: 'api', provider: 'openai',
          },
        ],
      },
    });

    let probeCalls = 0;
    const service = new ModelService({
      settings,
      keys: secrets.modelKeys,
      factory: () => { throw new Error('unused'); },
      oauth: {
        listProfiles: () => [{ id: 'p1', loggedIn: true, account: 'a@gmail.com' }, { id: 'p2', loggedIn: false, account: 'b@gmail.com' }],
        resolveProfileHome: (_p, id) => path.join(ws, 'auth', id),
      },
      mcps: { listConfigs: () => [], getServersForLane: () => [] },
      tasks: store.tasks,
      workstreams: store.workstreams,
      usage: store.usage,
      quotaProbe: async (c) => {
        probeCalls += 1;
        if (c.kind === 'acp') {
          return {
            status: 'ok',
            fetchedAt: new Date().toISOString(),
            groups: [{ name: 'Gemini Models', buckets: [{ id: 'g5', label: '5 小时额度', window: '5h', remainingPct: 84 }] }],
          };
        }
        return {
          status: 'ok',
          fetchedAt: new Date().toISOString(),
          balance: { source: 'local', currency: 'USD', note: 'local estimate' },
        };
      },
      onChange: () => {},
    });

    const first = await service.inspectQuotas();
    assert.equal(probeCalls, 2);
    assert.equal(first.quotas.conn_acp_1.groups[0].buckets[0].remainingPct, 84);
    assert.equal(first.quotas.conn_acp_missing.status, 'error');
    assert.match(first.quotas.conn_acp_missing.detail, /完成授权/);
    assert.equal(first.quotas.conn_api_1.balance.used, 0.45);
    assert.equal(first.quotas.conn_api_1.balance.todayUsd, 0.45);

    // Cached within TTL
    await service.inspectQuotas();
    assert.equal(probeCalls, 2);

    // HTTP route supports id + refresh=1
    const route = createModelRoutes(service);
    let statusCode = 0;
    let body;
    const handled = await route.handle({
      method: 'GET',
      url: new URL('http://127.0.0.1/api/models/quotas?id=conn_acp_1&refresh=1'),
      readJson: async () => ({}),
      sendJson: (code, data) => { statusCode = code; body = data; },
    });
    assert.equal(handled, true);
    assert.equal(statusCode, 200);
    assert.equal(probeCalls, 3);
    assert.ok(body.quotas.conn_acp_1);
    assert.equal(body.quotas.conn_api_1, undefined);

    store.close();
  });
});
