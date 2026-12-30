import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createKnowledgeRoutes } from '../dist/adapters/channels/web-routes-knowledge.js';
import { rewriteInlineImageLinks } from '../dist/adapters/storage/inline-media.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { canonicalPath } from '../dist/adapters/storage/canonical-path.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { renderMarkdown } from '../web/markdown.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-inline-img-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 }); } catch {}
    });
}

test('rewriteInlineImageLinks stages allowlisted screenshots safely and blocks sensitive/external paths', async () => {
  await withTempDir(async (root) => {
    const ws = path.join(root, 'workspace');
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const brainImg = path.join(ws, 'auth-profiles', 'agy', 'p1', '.gemini', 'antigravity-cli', 'brain', 'b1', '.system_generated', 'steps', '27', 'media_0.png');
      const sbxImg = path.join(ws, 'sandbox', 'tasks', 't1', 'qr.png');
      const artImg = path.join(ws, 'artifacts', 'csdn', 'ep02.png');
      const secretImg = path.join(ws, 'config', 'secrets.png');
      const tokenImg = path.join(ws, 'auth-profiles', 'agy', 'p1', 'oauth.png');
      const externalImg = path.join(root, 'outside.png');
      for (const f of [brainImg, sbxImg, artImg, secretImg, tokenImg, externalImg]) {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, PNG_1X1);
      }

      const input = [
        `Brain link: [media_0.png](${pathToFileURL(brainImg).href})`,
        `Sandbox img: ![qr](${sbxImg})`,
        'Artifact direct: ![ep02](artifacts/csdn/ep02.png)',
        'Already normalized: ![ok](/api/artifacts?path=artifacts%2Fcsdn%2Fep02.png&raw=1)',
        `Disallowed config: ![cfg](${pathToFileURL(secretImg).href})`,
        `Disallowed token dir: ![tok](${tokenImg})`,
        `Disallowed external: ![ext](${pathToFileURL(externalImg).href})`,
      ].join('\n');

      const out = rewriteInlineImageLinks(input, { workspaceDir: ws, artifacts: storage.artifacts, ownerId: 'task_img_1' });
      const apiMatches = [...out.matchAll(/!\[([^\]]*)\]\((\/api\/artifacts\?path=([^&\s)]+)&raw=1)\)/g)];
      assert.equal(apiMatches.length, 4, `Unexpected rewritten markdown:\n${out}`);

      // Copied brain image returns exact PNG bytes via readArtifactBinary
      const brainRel = decodeURIComponent(apiMatches[0][3]);
      assert.match(brainRel, /^artifacts\/\d{4}-\d{2}\/task_img_1\/media_0\.png$/);
      const bin = storage.artifacts.readArtifactBinary(brainRel);
      assert.equal(bin?.contentType, 'image/png');
      assert.deepEqual(bin?.data, PNG_1X1);

      // Existing artifact path reused directly without duplicate copy
      assert.equal(decodeURIComponent(apiMatches[2][3]), 'artifacts/csdn/ep02.png');

      // Disallowed paths stay un-staged and never converted to /api/artifacts
      assert.equal(out.includes('/api/artifacts?path=' + encodeURIComponent('config/secrets.png')), false);
      assert.equal(out.includes('![cfg](/api/artifacts'), false);
      assert.equal(out.includes('![tok](/api/artifacts'), false);
      assert.equal(out.includes('![ext](/api/artifacts'), false);
    } finally {
      storage.close();
    }
  });
});

test('renderMarkdown renders safe /api/artifacts inline images and rejects file:/javascript: images', () => {
  const safeHtml = renderMarkdown('请扫码：\n\n![Douyin QR](/api/artifacts?path=artifacts%2F2026-12%2Ft1%2Fmedia_0.png&raw=1)');
  assert.match(safeHtml, /<img class="md-inline-img" src="\/api\/artifacts\?path=artifacts%2F2026-12%2Ft1%2Fmedia_0\.png&amp;raw=1" alt="Douyin QR"/);
  assert.match(safeHtml, /data-preview-src=/);

  const unsafeFile = renderMarkdown('![bad](file:///etc/passwd.png)');
  assert.equal(unsafeFile.includes('<img'), false);

  const unsafeJs = renderMarkdown('![xss](javascript:alert(1))');
  assert.equal(unsafeJs.includes('<img'), false);
  assert.equal(unsafeJs.includes('href="javascript:'), false);
});

test('ChatLane end-to-end rewrites assistant reply brain screenshots into /api/artifacts URLs before chat.done', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const memory = new MemoryService(ws, storage.memory, bus, false);
    memory.init();
    const tasks = new TaskStoreService(storage.tasks, bus, undefined, storage.workstreams);
    const billing = new BillingService(storage.usage);

    const qrPath = path.join(ws, 'auth-profiles', 'agy', 'acc1', '.gemini', 'antigravity-cli', 'brain', 'sess1', '.system_generated', 'steps', '5', 'qr.png');
    fs.mkdirSync(path.dirname(qrPath), { recursive: true });
    fs.writeFileSync(qrPath, PNG_1X1);

    const chat = new ChatLane({
      chatRoDir: ws,
      canonicalizePath: canonicalPath,
      workspaceDir: ws,
      engine: {
        name: 'stub:img',
        async createSession() {
          return {
            sessionId: 'sess_img',
            async prompt() {
              return { text: `请扫码登录：[qr.png](${pathToFileURL(qrPath).href})`, stopReason: 'end_turn', toolCalls: 0, durationMs: 5 };
            },
            async cancel() {},
            async close() {},
          };
        },
        async dispose() {},
      },
      capabilityServer: { async start() {}, async stop() {}, getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0', headers: [] }; } },
      memory,
      tasks,
      billing,
      messageRepo: storage.messages,
      maintenance: storage.maintenance,
      eventBus: bus,
    });

    const doneEvents = [];
    bus.on('chat.done', (e) => doneEvents.push(e));
    try {
      const res = await chat.sendMessage('显示二维码', { scopeId: 'main' });
      assert.match(res.reply, /!\[qr\.png\]\(\/api\/artifacts\?path=artifacts%2F\d{4}-\d{2}%2F[^&]+%2Fqr\.png&raw=1\)/);
      assert.equal(doneEvents.length, 1);
      assert.equal(doneEvents[0].content, res.reply);
      const saved = storage.messages.listRecent(10, 'main').find((m) => m.role === 'assistant');
      assert.equal(saved?.content, res.reply);
    } finally {
      await chat.dispose();
      storage.close();
    }
  });
});

test('Artifact videos serve with video/mp4 + 206 Range support, rewrite links safely, and render inline HTML5 video + doc modal links', async () => {
  await withTempDir(async (root) => {
    const ws = path.join(root, 'workspace');
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const mp4Art = path.join(ws, 'artifacts', 'douyin-ops', 'day02.mp4');
      const mdArt = path.join(ws, 'artifacts', 'douyin-ops', 'day02-copy.md');
      const cfgMd = path.join(ws, 'config', 'secret.md');
      for (const f of [mp4Art, mdArt, cfgMd]) {
        fs.mkdirSync(path.dirname(f), { recursive: true });
      }
      const fakeMp4 = Buffer.from('01234567', 'ascii');
      fs.writeFileSync(mp4Art, fakeMp4);
      fs.writeFileSync(mdArt, '# Day 2 Copy');
      fs.writeFileSync(cfgMd, 'secret');

      // 1. rewriteInlineImageLinks embeds workspace/artifacts mp4 as ![]() and .md as clickable artifact []() link; blocks config/
      const rewritten = rewriteInlineImageLinks(
        `视频：[day02.mp4](${pathToFileURL(mp4Art).href})\n文案：[day02-copy.md](${pathToFileURL(mdArt).href})\n禁止：[secret.md](${pathToFileURL(cfgMd).href})`,
        { workspaceDir: ws, artifacts: storage.artifacts, ownerId: 'task_vid_1' }
      );
      assert.match(rewritten, /!\[day02\.mp4\]\(\/api\/artifacts\?path=artifacts%2Fdouyin-ops%2Fday02\.mp4&raw=1\)/);
      assert.match(rewritten, /\[day02-copy\.md\]\(\/api\/artifacts\?path=artifacts%2Fdouyin-ops%2Fday02-copy\.md&raw=1\)/);
      assert.equal(rewritten.includes('secret.md](/api/artifacts'), false);

      // 2. Binary video serving + 206 Partial Content Range support
      const bin = storage.artifacts.readArtifactBinary('artifacts/douyin-ops/day02.mp4');
      assert.equal(bin?.contentType, 'video/mp4');
      const listed = storage.artifacts.listScopedArtifacts({ explicitDir: 'douyin-ops' });
      assert.equal(listed.find((a) => a.name === 'day02.mp4')?.kind, 'video');

      const route = createKnowledgeRoutes({
        memory: {},
        skills: { listSkills: () => [], readSkill: () => null },
        artifacts: storage.artifacts,
      });
      const callArtifact = async (rangeHeader) => {
        const headers = {};
        let body = null;
        const res = {
          statusCode: 0,
          setHeader(k, v) { headers[k.toLowerCase()] = String(v); },
          end(buf) { body = buf; },
        };
        const handled = await route.handle({
          method: 'GET',
          url: new URL('http://127.0.0.1/api/artifacts?path=artifacts%2Fdouyin-ops%2Fday02.mp4&raw=1'),
          req: { headers: rangeHeader ? { range: rangeHeader } : {} },
          res,
          readJson: async () => ({}),
          sendJson: (c, d) => { res.statusCode = c; body = d; },
        });
        assert.equal(handled, true);
        return { statusCode: res.statusCode, headers, body };
      };
      const fullRes = await callArtifact();
      assert.equal(fullRes.statusCode, 200);
      assert.equal(fullRes.headers['content-type'], 'video/mp4');
      assert.equal(fullRes.headers['accept-ranges'], 'bytes');
      assert.deepEqual(fullRes.body, fakeMp4);

      const rangeRes = await callArtifact('bytes=0-3');
      assert.equal(rangeRes.statusCode, 206);
      assert.equal(rangeRes.headers['content-range'], 'bytes 0-3/8');
      assert.deepEqual(rangeRes.body, Buffer.from('0123', 'ascii'));

      const badRange = await callArtifact('bytes=99-120');
      assert.equal(badRange.statusCode, 416);

      // 3. renderMarkdown renders inline <video> for both rewritten URLs and legacy file:///.../workspace/artifacts/*.mp4
      const legacyHtml = renderMarkdown('成片：[day02-openai-skydive.mp4](file:///home/fdl/kith/workspace/artifacts/douyin-ops/day02-openai-skydive.mp4)\n文案：[day02-copy.md](file:///home/fdl/kith/workspace/artifacts/douyin-ops/day02-copy.md)');
      assert.match(legacyHtml, /<video class="md-inline-video" src="\/api\/artifacts\?path=artifacts%2Fdouyin-ops%2Fday02-openai-skydive\.mp4&amp;raw=1" controls/);
      assert.match(legacyHtml, /data-preview-video="/);
      assert.match(legacyHtml, /data-artifact-preview="artifacts%2Fdouyin-ops%2Fday02-copy\.md"/);
      assert.equal(renderMarkdown('![bad](file:///etc/passwd.mp4)').includes('<video'), false);
    } finally {
      storage.close();
    }
  });
});
