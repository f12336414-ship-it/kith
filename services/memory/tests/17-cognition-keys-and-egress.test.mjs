import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  loadActiveSubjectKeyHints,
  loadSecretFromEnvFile,
  normalizeCognitionSubjectKey,
  parseSensitivitiesCsv,
  resolveCognitionEgressPolicy,
} from '../dist/cognition-keys.js';
import { OpenAICompatibleCognitionExtractor } from '../dist/cognition-llm.js';
import { startMemoryDaemon } from '../dist/daemon.js';
import { RuleBasedMemoryExtractor } from '../dist/extractor.js';
import { MemoryJobWorker } from '../dist/job-worker.js';
import { MemoryCoreStore } from '../dist/store.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('normalizeCognitionSubjectKey normalizes formats, aligns DB decisions, and snaps to existingKeys', () => {
  assert.equal(
    normalizeCognitionSubjectKey({
      rawKey: 'personal-tools/dependency-preference',
      kind: 'preference',
      appliesTo: 'global',
      subject: '个人工具依赖偏好',
      value: '倾向少依赖',
    }),
    'preference:personal_tools_dependency_preference:global',
  );
  assert.equal(
    normalizeCognitionSubjectKey({
      rawKey: 'architecture.microservices',
      kind: 'viewpoint',
      appliesTo: 'global',
      subject: '微服务观点',
      value: '单进程更靠谱',
    }),
    'viewpoint:architecture_microservices:global',
  );
  assert.equal(
    normalizeCognitionSubjectKey({
      rawKey: 'personal_memory_primary_database',
      kind: 'decision',
      appliesTo: 'global',
      subject: '个人长期记忆主库',
      value: 'SQLite',
    }),
    'decision:database:personal:global',
  );
  assert.equal(
    normalizeCognitionSubjectKey({
      rawKey: 'team-collaboration-project-database',
      kind: 'decision',
      appliesTo: 'global',
      subject: '团队协作项目数据库',
      value: 'PostgreSQL',
    }),
    'decision:database:team:global',
  );
  assert.equal(
    normalizeCognitionSubjectKey({
      rawKey: 'database.primary',
      kind: 'decision',
      appliesTo: 'global',
      subject: '主库选型',
      value: 'DuckDB',
    }),
    'decision:database:primary:global',
  );
  assert.equal(
    normalizeCognitionSubjectKey({
      rawKey: 'preference:dependency-style:global',
      kind: 'preference',
      appliesTo: 'global',
      subject: '依赖偏好',
      value: '引入少量依赖',
      existingKeys: [{ subjectKey: 'preference:dependency_style:global', kind: 'preference', subject: '依赖偏好', appliesTo: 'global' }],
    }),
    'preference:dependency_style:global',
  );
});

test('Multi-turn cognition converges subjectKey in shadow and evolves memory revision in verified_apply', async () => {
  for (const mode of ['shadow', 'verified_apply']) {
    const dir = tmpDir(`kith-cog-conv-${mode}-`);
    const store = new MemoryCoreStore(dir);
    const seenPayloads = [];
    let call = 0;
    try {
      const extractor = new OpenAICompatibleCognitionExtractor({
        baseUrl: 'http://localhost.invalid',
        model: 'mock',
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init.body));
          seenPayloads.push(JSON.parse(body.messages[1].content));
          call += 1;
          const item = call === 1
            ? {
                kind: 'preference',
                subjectKey: 'personal-tools/dependency-style',
                subject: '个人工具依赖偏好',
                value: '倾向少依赖、纯标准库',
                evidenceQuote: '倾向少依赖、纯标准库',
                modality: 'committed',
              }
            : {
                kind: 'preference',
                subjectKey: 'personal_tools_dependency_style',
                subject: '个人工具依赖偏好',
                value: '个人工具依赖偏好改为少量成熟依赖',
                evidenceQuote: '个人工具依赖偏好改为少量成熟依赖',
                modality: 'committed',
              };
          return Response.json({ choices: [{ message: { content: JSON.stringify({ items: [item] }) } }] });
        },
      });
      const worker = new MemoryJobWorker({
        store,
        extractor: new RuleBasedMemoryExtractor(),
        cognition: { extractor, mode },
      });

      store.appendEvents('o', 's', [{
        sourceEventId: 't1', kind: 'chat.user', actor: 'user',
        body: '以后个人工具我倾向少依赖、纯标准库。', occurredAt: '2026-01-01T00:00:00Z', context: { originScope: 'main' },
      }]);
      await worker.extractPendingForOwner('o');
      await worker.processPendingCognitionJobs();

      store.appendEvents('o', 's', [{
        sourceEventId: 't2', kind: 'chat.user', actor: 'user',
        body: '现在个人工具依赖偏好改为少量成熟依赖。', occurredAt: '2026-01-02T00:00:00Z', context: { originScope: 'main' },
      }]);
      await worker.extractPendingForOwner('o');
      await worker.processPendingCognitionJobs();

      assert.ok(seenPayloads[1].existingKeys.some((k) => k.subjectKey === 'preference:personal_tools_dependency_style:global'));
      if (mode === 'shadow') {
        const props = store.db.prepare("SELECT subject_key, status FROM cognition_proposals WHERE status = 'shadow'").all();
        assert.equal(props.length, 2);
        assert.equal(props[0].subject_key, 'preference:personal_tools_dependency_style:global');
        assert.equal(props[1].subject_key, 'preference:personal_tools_dependency_style:global');
      } else {
        const active = store.db.prepare("SELECT memory_id, revision, subject_key, value FROM memories WHERE status = 'active' AND basis = 'model_inferred'").all();
        assert.equal(active.length, 1);
        assert.equal(active[0].revision, 2);
        assert.equal(active[0].subject_key, 'preference:personal_tools_dependency_style:global');
      }
      assert.ok(loadActiveSubjectKeyHints(store, 'o').length >= 1);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Cloud cognition pre-egress gate blocks private/sensitive by default and honors opt-in allowlist', async () => {
  const defaultCloud = resolveCognitionEgressPolicy('https://api.deepseek.com/v1');
  assert.equal(defaultCloud.trustZone, 'cloud');
  assert.deepEqual(defaultCloud.allowedSensitivities, ['public']);

  const localPolicy = resolveCognitionEgressPolicy('http://127.0.0.1:8080/v1');
  assert.equal(localPolicy.trustZone, 'local');
  assert.deepEqual(localPolicy.allowedSensitivities, ['public', 'work', 'private', 'sensitive']);

  const dir = tmpDir('kith-cog-egress-');
  const store = new MemoryCoreStore(dir);
  let httpCalls = 0;
  try {
    const extractor = new OpenAICompatibleCognitionExtractor({
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      fetchImpl: async () => {
        httpCalls += 1;
        return Response.json({ choices: [{ message: { content: JSON.stringify({ items: [] }) } }] });
      },
    });
    const workerDefault = new MemoryJobWorker({
      store,
      extractor: new RuleBasedMemoryExtractor(),
      cognition: { extractor, mode: 'shadow', egressPolicy: defaultCloud },
    });

    store.appendEvents('o', 's', [
      { sourceEventId: 'e_priv', kind: 'chat.user', actor: 'user', body: '私密测试内容', sensitivity: 'private', occurredAt: '2026-01-01T00:00:00Z', context: { originScope: 'main' } },
      { sourceEventId: 'e_sens', kind: 'chat.user', actor: 'user', body: '敏感测试内容', sensitivity: 'sensitive', occurredAt: '2026-01-01T00:01:00Z', context: { originScope: 'main' } },
      { sourceEventId: 'e_pub', kind: 'chat.user', actor: 'user', body: '公开测试内容', sensitivity: 'public', occurredAt: '2026-01-01T00:02:00Z', context: { originScope: 'main' } },
    ]);
    await workerDefault.extractPendingForOwner('o');
    await workerDefault.processPendingCognitionJobs();
    assert.equal(httpCalls, 1);
    const skips = store.db.prepare("SELECT action, detail_json FROM audit_log WHERE action = 'cognition_egress_skipped'").all();
    assert.equal(skips.length, 2);
    assert.ok(!skips.some((s) => String(s.detail_json).includes('私密测试') || String(s.detail_json).includes('敏感测试')));

    const optInCloud = resolveCognitionEgressPolicy('https://api.deepseek.com/v1', undefined, parseSensitivitiesCsv('public,work,private'));
    assert.deepEqual(optInCloud.allowedSensitivities, ['public', 'work', 'private']);
    const workerOptIn = new MemoryJobWorker({
      store,
      extractor: new RuleBasedMemoryExtractor(),
      cognition: { extractor, mode: 'shadow', egressPolicy: optInCloud },
    });
    store.appendEvents('o', 's', [
      { sourceEventId: 'e_priv2', kind: 'chat.user', actor: 'user', body: '第二条私密内容', sensitivity: 'private', occurredAt: '2026-01-01T00:03:00Z', context: { originScope: 'main' } },
      { sourceEventId: 'e_sens2', kind: 'chat.user', actor: 'user', body: '第二条敏感内容', sensitivity: 'sensitive', occurredAt: '2026-01-01T00:04:00Z', context: { originScope: 'main' } },
    ]);
    await workerOptIn.extractPendingForOwner('o');
    await workerOptIn.processPendingCognitionJobs();
    assert.equal(httpCalls, 2);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSecretFromEnvFile parses quotes safely and /v1/health exposes non-secret cognition status', async () => {
  const dir = tmpDir('kith-cog-health-');
  const secretsFile = path.join(dir, 'secrets.env');
  const fakeSecret = 'sk-super-secret-never-expose-12345';
  fs.writeFileSync(secretsFile, `# comment\nOTHER=1\nMEMORY_COGNITION_API_KEY="${fakeSecret}"\n`, { mode: 0o600 });
  assert.equal(loadSecretFromEnvFile(secretsFile, 'MEMORY_COGNITION_API_KEY'), fakeSecret);
  assert.equal(loadSecretFromEnvFile(secretsFile, 'MISSING'), undefined);

  const daemon = await startMemoryDaemon({
    dataDir: dir,
    port: 0,
    cognitionUrl: 'https://api.deepseek.com/v1',
    cognitionModel: 'deepseek-flash',
    cognitionApiKey: fakeSecret,
    cognitionMode: 'shadow',
    cognitionAllowedSensitivities: ['public', 'work', 'private'],
    registerSignalHandlers: false,
  });
  try {
    const tok = daemon.authStore.issueToken({ ownerId: 'o', role: 'supervisor-reader' }, 'test').token;
    const res = await fetch(`${daemon.url}/v1/health`, { headers: { Authorization: `Bearer ${tok}` } });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.ok(!text.includes(fakeSecret));
    const json = JSON.parse(text);
    assert.deepEqual(json.cognition, {
      configured: true,
      mode: 'shadow',
      model: 'deepseek-flash',
      trustZone: 'cloud',
      allowedSensitivities: ['public', 'work', 'private'],
    });
  } finally {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
