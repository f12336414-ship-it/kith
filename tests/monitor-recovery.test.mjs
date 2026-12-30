import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pollInbox } from '../dist/adapters/email/email-inbox.js';
import { defaultEmailClientFactory } from '../dist/adapters/email/email-client-factory.js';
import { EmailService } from '../dist/adapters/email/email-service.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { QqBotChannel } from '../dist/adapters/channels/qqbot-channel.js';
import { CompositeNotifier } from '../dist/adapters/channels/im-notifier.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';

const account = {
  id: 'demo', email: 'demo@example.invalid', label: 'Demo', imapHost: 'imap.example.invalid',
  imapPort: 993, imapSecure: true, secretKey: 'TEST_MAIL_PASSWORD', provider: 'custom',
};

function inboxFixture() {
  const calls = [];
  const mailbox = { uidValidity: 88n, exists: 3 };
  const client = {
    mailbox,
    async connect() { calls.push('connect'); },
    async getMailboxLock(folder, options) {
      assert.equal(folder, 'INBOX');
      assert.deepEqual(options, { readOnly: true });
      return { release: () => calls.push('release') };
    },
    async fetchOne(seq, query) {
      assert.equal(seq, '*');
      assert.deepEqual(query, { uid: true });
      calls.push('latest');
      return { uid: client.latest };
    },
    latest: 85,
    async search({ uid }, options) {
      assert.equal(options.uid, true);
      calls.push(uid);
      return [89, 91, 89, 85, 99];
    },
    async fetchAll(uids, query, options) {
      assert.equal(options.uid, true);
      assert.equal(query.source, undefined);
      return uids.map(uid => ({ uid, envelope: { subject: 'new ' + uid } }));
    },
    async logout() { calls.push('logout'); },
  };
  return { client, calls, mailbox };
}

test('Missing UIDNEXT uses a read-only UID probe and keeps the same checkpoint across deletion and real increments', async () => {
  const { client, calls, mailbox } = inboxFixture();
  const first = await pollInbox(client, account);
  assert.equal(first.baseline, true);
  assert.equal(first.cursor.throughUid, 85);
  assert.deepEqual(first.messages, []);
  assert.deepEqual(calls, ['connect', 'latest', 'release', 'logout']);
  client.latest = 71;
  assert.deepEqual((await pollInbox(client, account, first.cursor)).cursor, first.cursor);
  client.latest = 91;
  const next = await pollInbox(client, account, first.cursor);
  assert.deepEqual(next.messages.map(m => m.uid), [89, 91]);
  assert.equal(next.cursor.throughUid, 91);
  assert.ok(calls.includes('86:91'));
  mailbox.uidNext = 92;
  const fresh = await pollInbox(client, account, next.cursor);
  assert.equal(fresh.messages.length, 0);
  assert.equal(calls.filter(x => x === 'latest').length, 3);
  delete mailbox.uidNext;
  mailbox.uidValidity = 92n;
  client.latest = 5;
  const reset = await pollInbox(client, account, next.cursor);
  assert.equal(reset.baseline, true);
  assert.equal(reset.cursor.throughUid, 5);
});

test('An empty mailbox needs no UID fetch. Uncertain identity or failed probe must never fabricate a checkpoint', async () => {
  const { client, calls, mailbox } = inboxFixture();
  mailbox.exists = 0;
  const empty = await pollInbox(client, account);
  assert.equal(empty.cursor.throughUid, 0);
  assert.ok(!calls.includes('latest'));
  mailbox.exists = 2;
  client.latest = undefined;
  await assert.rejects(pollInbox(client, account, empty.cursor), /UID/);
  assert.deepEqual(calls.slice(-2), ['release', 'logout']);
  mailbox.uidValidity = 0n;
  await assert.rejects(pollInbox(client, account, empty.cursor), /UIDVALIDITY/);
  assert.equal(calls.filter(x => x === 'latest').length, 1);
  assert.deepEqual(calls.slice(-2), ['release', 'logout']);
});

function monitorFixture(t, { email, sandbox, targets } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-monitor-'));
  const qqPosts = [];
  const events = [];
  const tasks = [];
  const config = { enabled: true, notifyEnabled: true, appId: '123', appSecretName: 'FAKE', allowedOpenIds: ['owner'] };
  const qq = new QqBotChannel({
    settings: { get: () => ({ im: { qqBot: config } }) }, secrets: { get: () => 'fixture' },
    tokenUrl: 'https://example.invalid/token', apiBaseOverride: 'https://example.invalid',
    fetchImpl: async (url, options) => {
      if (url.endsWith('/token')) return Response.json({ access_token: 'fake', expires_in: 7200 });
      qqPosts.push({ url, text: JSON.parse(options.body).content });
      return Response.json({ id: 'sent' });
    },
  });
  const notifier = new CompositeNotifier([qq]);
  const monitored = targets ?? [{ slug: 'mail', title: '邮箱工作', monitor: 'builtin:email' }];
  const workstreams = {
    automaticTargets: () => monitored.map(w => ({ ...w, monitorIntervalSec: 60, status: 'active', autonomy: 'draft', platforms: [], keywords: [], skillIds: [], cadence: '', monitorNetwork: false, maxTurnsPerBurst: 3, updatedAt: new Date().toISOString() })),
    listMonitorTargets: () => monitored.map(w => ({ ...w, monitorIntervalSec: 60, status: 'active', autonomy: 'draft', isRunning: false })),
    getWorkstream: slug => ({ ...monitored.find(w => w.slug === slug), status: 'active', autonomy: 'draft', skills: [], platforms: [], keywords: [] }),
  };
  let state;
  function close() {
    state.runtime.dispose();
    state.proactive.dispose();
    state.store.close();
  }
  function reopen() {
    if (state) close();
    const store = createSqliteStorage(path.join(root, 'test.db'), root);
    for (const w of monitored) {
      if (store.monitors.getPlan(`p_${w.slug}`)) continue;
      store.monitors.upsertPlan({
        id: `p_${w.slug}`, slug: w.slug, name: w.monitor === 'builtin:email' ? w.title : w.monitor,
        platform: w.monitor === 'builtin:email' ? 'email' : 'web',
        kind: w.monitor === 'builtin:email' ? 'builtin_email' : 'l2_script',
        target: w.monitor, eventType: w.monitor === 'builtin:email' ? 'email.inbound' : 'monitor.change',
        intervalSec: 60, nextRunAt: new Date(0).toISOString(),
      });
    }
    const bus = new EventBus();
    bus.on('proactive.notify', e => events.push(e));
    const proactive = new ProactiveEngine(store.proactive, {}, notifier, bus);
    const activity = new WorkstreamActivityTracker({ eventBus: bus, findWorkstreamByTaskId: () => null });
    const runtime = new WorkstreamRuntime({
      workspaceDir: root, workstreams, email, sandbox, activity, notifier, proactive, eventBus: bus,
      monitors: store.monitors, subscriptions: store.subscriptions, events: store.events,
      schedule: store.schedule, proactiveRepo: store.proactive, messageRepo: store.messages,
      tasks: { dispatchTask: task => { tasks.push(task); return { task: { ...task, id: 't' + tasks.length }, deduplicated: false }; } },
    });
    runtime.start();
    state = { store, runtime, activity, proactive };
  }
  reopen();
  let now = 0;
  t.after(() => {
    close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    qqPosts, events, tasks, reopen,
    tickNow: () => state.runtime.tickMonitors(),
    async tick() {
      const triggered = await state.runtime.tickMonitors(now += 600_000);
      await new Promise(resolve => setImmediate(resolve));
      return triggered;
    },
    last: (slug = 'mail') => state.activity.getLastMonitor(slug),
    main: () => state.store.messages.listRecent(50, 'main').map(m => m.content),
    storage: () => state.store,
    checkpoint: id => state.store.proactive.getSignalCursor('email-monitor:mail:' + id + ':INBOX'),
  };
}

test('A wall clock correction cannot skip a due poll, force an early poll or distort its duration', async t => {
  let elapsed = 0;
  let wall = Date.now();
  let polls = 0;
  const h = monitorFixture(t, { email: {
    listAccounts: () => [{ ...account, hasPassword: true }],
    async pollInbox() {
      polls++;
      elapsed += 15;
      wall -= 2_000;
      return { baseline: polls === 1, cursor: { mailboxId: 'demo', uidValidity: '1', throughUid: 22 }, messages: [] };
    },
  } });
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(Date, 'now', () => wall);
  await h.tickNow();
  assert.equal(polls, 1);
  elapsed = 60_000;
  wall += 57_000;
  await h.tickNow();
  assert.equal(polls, 2);
  assert.match(h.last().detail, /\(15ms\)$/);
  elapsed = 119_999;
  wall += 120_000;
  await h.tickNow();
  assert.equal(polls, 2);
  elapsed = 120_000;
  await h.tickNow();
  assert.equal(polls, 3);
});

test('An unresolved mailbox failure reaches main chat and QQ once, survives restart, recovers once and can recur', async t => {
  const { client, mailbox } = inboxFixture();
  const service = new EmailService({ get: () => ({ emails: [account] }) }, { get: () => 'fixture' }, { createImapClient: () => client });
  const h = monitorFixture(t, { email: service });
  await h.tick();
  assert.match(h.last().summary, /UIDNEXT/);
  assert.equal(h.last().status, 'ok');
  const cursor = h.checkpoint('demo');
  assert.equal(JSON.parse(cursor).throughUid, 85);
  assert.equal(h.events.length, 0);
  mailbox.uidValidity = 0n;
  for (let cycle = 0; cycle < 5; cycle++) {
    if (cycle === 2) h.reopen();
    await h.tick();
  }
  assert.equal(h.last().status, 'error');
  assert.equal(h.tasks.length, 0);
  assert.equal(h.main().length, 1);
  assert.match(h.main()[0], /邮箱工作.*巡检异常|巡检异常.*邮箱工作/);
  assert.match(h.main()[0], /UIDVALIDITY/);
  assert.equal(h.qqPosts.length, 1);
  assert.match(h.qqPosts[0].url, /users\/owner\/messages/);
  assert.match(h.qqPosts[0].text, /巡检异常/);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].topicKey, 'ws:mail');
  assert.equal(h.checkpoint('demo'), cursor);
  mailbox.uidValidity = 88n;
  h.reopen();
  await h.tick();
  await h.tick();
  assert.equal(h.last().status, 'ok');
  assert.equal(h.main().length, 2);
  assert.equal(h.qqPosts.length, 2);
  assert.match(h.qqPosts[1].text, /巡检恢复/);
  assert.match(h.main()[1], /巡检恢复/);
  mailbox.uidValidity = 0n;
  await h.tick();
  assert.equal(h.qqPosts.length, 3);
  assert.equal(h.main().length, 3);
});

test('A transient disconnect retries once from the same cursor, but persistent failures escalate without an auth retry loop', async t => {
  let attempts = 0;
  let error = 'ECONNRESET';
  const email = {
    listAccounts: () => [{ ...account, hasPassword: true }],
    async pollInbox(id, previous) {
      attempts++;
      if (attempts !== 2) throw Object.assign(new Error(error + ' password=do-not-log-this'), { code: error });
      assert.equal(previous, undefined);
      return { baseline: true, cursor: { mailboxId: 'demo', uidValidity: '1', throughUid: 22 }, messages: [] };
    },
  };
  const h = monitorFixture(t, { email });
  await h.tick();
  assert.equal(attempts, 2);
  assert.equal(h.last().status, 'ok');
  assert.match(h.last().summary, /重试/);
  assert.equal(h.events.length, 0);
  await h.tick();
  assert.equal(attempts, 4);
  assert.equal(h.main().length, 1);
  assert.doesNotMatch(JSON.stringify([h.last(), h.events, h.qqPosts, h.main()]), /do-not-log-this/);
  error = 'AUTHENTICATIONFAILED';
  await h.tick();
  assert.equal(attempts, 5);
  assert.equal(h.last().status, 'error');
  assert.doesNotMatch(h.last().summary, /do-not-log-this/);
});

test('A healthy inbox can deliver a message while another fails. A partial success never resolves the incident', async t => {
  let broken = true;
  let throughUid = 1;
  const email = {
    listAccounts: () => ['first', 'other'].map(id => ({ id, label: id, email: id + '@example.invalid', hasPassword: true })),
    async pollInbox(id, previous) {
      if (id === 'first' && broken) throw new Error('IMAP auth failed');
      return {
        baseline: !previous, cursor: { mailboxId: id, uidValidity: '1', throughUid },
        messages: previous && throughUid > previous.throughUid ? [
          { uid: throughUid, from: 'user@example.invalid', subject: 'please respond', seen: false },
        ] : [],
      };
    },
  };
  const h = monitorFixture(t, { email });
  await h.tick();
  assert.equal(h.events.length, 1);
  throughUid = 2;
  assert.equal(await h.tick(), 1);
  assert.equal(h.last().status, 'error');
  assert.match(h.last().summary, /first@example.invalid/);
  assert.equal(h.tasks.length, 1);
  assert.equal(h.tasks[0].payload.trigger.data.messages[0].accountId, 'other');
  assert.equal(h.checkpoint('first'), undefined);
  assert.equal(JSON.parse(h.checkpoint('other')).throughUid, 2);
  assert.equal(h.events.length, 2);
  assert.match(h.events[1].title, /新邮件/);
  assert.doesNotMatch(h.events[1].body, /IMAP auth failed/);
  broken = false;
  await h.tick();
  assert.equal(h.events.length, 3);
  assert.match(h.events[2].title, /巡检恢复/);
  assert.equal(h.last().status, 'ok');
});

test('Script failures are isolated by work and notified once, without replaying scripts or waking workers', async t => {
  let calls = 0;
  let broken = true;
  const targets = [
    { slug: 'a', title: 'A', monitor: 'tools/a.py' },
    { slug: 'b', title: 'B', monitor: 'tools/b.py' },
  ];
  const sandbox = { async exec(req) {
    calls++;
    if (broken && req.command.includes('a.py')) throw new Error('offline token=example-secret-123');
    return { exitCode: 0, timedOut: false, stdout: JSON.stringify({ changed: false }), stderr: '' };
  } };
  const h = monitorFixture(t, { sandbox, targets });
  await h.tick();
  await h.tick();
  assert.equal(h.last('a').status, 'error');
  assert.equal(h.last('b').status, 'ok');
  assert.equal(h.qqPosts.length, 1);
  assert.doesNotMatch(h.qqPosts[0].text, /example-secret/);
  assert.equal(h.events[0].topicKey, 'ws:a');
  broken = false;
  await h.tick();
  assert.equal(calls, 6);
  assert.equal(h.tasks.length, 0);
  assert.equal(h.qqPosts.length, 2);
  assert.match(h.qqPosts[1].text, /巡检恢复/);
});

test('A previously monitored account losing its credential remains unhealthy even with a second healthy account', async t => {
  let configured = true;
  const email = {
    listAccounts: () => ['first', 'other'].map(id => ({ id, email: id + '@example.invalid', hasPassword: id === 'other' || configured })),
    pollInbox: async id => ({ messages: [], cursor: { mailboxId: id, uidValidity: '1', throughUid: 3 } }),
  };
  const h = monitorFixture(t, { email });
  await h.tick();
  const saved = h.checkpoint('first');
  configured = false;
  await h.tick();
  assert.equal(h.last().status, 'error');
  assert.match(h.main()[0], /授权码/);
  assert.equal(h.checkpoint('first'), saved);
  configured = true;
  await h.tick();
  assert.match(h.main()[1], /巡检恢复/);
});

test('When main chat storage fails, QQ receives the alarm and the next tick repairs only the missing chat entry', async t => {
  const h = monitorFixture(t);
  const messages = h.storage().messages;
  const failure = t.mock.method(messages, 'append', () => { throw Error('busy'); });
  await h.tick();
  await h.tick();
  assert.equal(h.main().length, 0);
  assert.equal(h.qqPosts.length, 1);
  failure.mock.restore();
  await h.tick();
  await h.tick();
  assert.equal(h.qqPosts.length, 1);
  assert.equal(h.main().length, 1);
  assert.match(h.main()[0], /巡检异常/);
});

test('Recovering some accounts does not repeat an existing alert. A different account failure is announced', async t => {
  const faulty = new Set(['a', 'b']);
  const email = {
    listAccounts: () => ['a', 'b', 'c'].map(id => ({ id, email: id + '@example.invalid', hasPassword: true })),
    async pollInbox(id) {
      if (faulty.has(id)) throw Error('authentication failed');
      return { messages: [], cursor: { mailboxId: id, uidValidity: '8', throughUid: 3 } };
    },
  };
  const h = monitorFixture(t, { email });
  await h.tick();
  assert.equal(h.qqPosts.length, 1);
  faulty.delete('b');
  await h.tick();
  assert.equal(h.qqPosts.length, 1);
  h.reopen();
  faulty.add('c');
  await h.tick();
  assert.equal(h.qqPosts.length, 2);
  assert.match(h.qqPosts[1].text, /c@example.invalid/);
  faulty.clear();
  await h.tick();
  assert.equal(h.qqPosts.length, 3);
  assert.match(h.qqPosts[2].text, /巡检恢复/);
});

test('A partial UID fetch keeps the prior progress available for retry', async () => {
  const { client } = inboxFixture();
  const { cursor } = await pollInbox(client, account);
  client.latest = 91;
  const fetch = client.fetchAll;
  client.fetchAll = async (...args) => (await fetch(...args)).slice(0, 1);
  await assert.rejects(pollInbox(client, account, cursor), /UID/);
  assert.equal(cursor.throughUid, 85);
  client.fetchAll = fetch;
  assert.deepEqual((await pollInbox(client, account, cursor)).messages.map(m => m.uid), [89, 91]);
});

test('Late IMAP transport errors cannot crash the monitor process or log credentials', t => {
  const log = t.mock.method(console, 'warn', () => {});
  const client = defaultEmailClientFactory.createImapClient(account, 'test-only');
  try {
    const failure = Object.assign(new Error('password=fixture-sensitive'), { code: 'ECONNRESET' });
    assert.doesNotThrow(() => client.emit('error', failure));
    assert.doesNotMatch(JSON.stringify(log.mock.calls.map(c => c.arguments)), /fixture-sensitive/);
  } finally { client.close(); }
});

test('A health cursor write failure is retried without sending the same QQ alert again', async t => {
  const h = monitorFixture(t);
  const broken = t.mock.method(h.storage().monitors, 'commitPoll', () => { throw Error('storage busy'); });
  await assert.rejects(() => h.tick(), /storage busy/);
  await assert.rejects(() => h.tick(), /storage busy/);
  broken.mock.restore();
  await h.tick();
  await h.tick();
  h.reopen();
  await h.tick();
  assert.equal(h.main().length, 1);
  assert.equal(h.qqPosts.length, 1);
});
