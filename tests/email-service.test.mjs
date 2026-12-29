import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { KithMcpServer } from '../dist/adapters/capabilities/kith-mcp-server.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createAuthSettingsRoutes } from '../dist/adapters/channels/web-routes-auth-settings.js';
import { EmailAccounts } from '../dist/adapters/config/email-accounts.js';
import { WebSessions } from '../dist/adapters/channels/web-sessions.js';
import { createEmailRoutes } from '../dist/adapters/channels/web-routes-emails.js';
import { sanitizeEmails } from '../dist/adapters/config/email-settings.js';
import { OAuthManager } from '../dist/adapters/config/oauth-manager.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { EmailService } from '../dist/adapters/email/email-service.js';
import { defaultEmailClientFactory } from '../dist/adapters/email/email-client-factory.js';
import { MAX_EMAIL_ACCOUNTS } from '../dist/contracts/email-types.js';
import { EventRouter } from '../dist/runtime/workstreams/event-router.js';
import { MonitorCoordinator } from '../dist/runtime/workstreams/monitor-coordinator.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { SecretsStore } from '../dist/adapters/secrets/secrets-store.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { AuthService } from '../dist/runtime/auth-service.js';
import { buildDynamicCapabilities } from '../dist/runtime/capability-catalog.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import {
  decideTaskPermission,
  isL0ChatPermissionAllowed,
} from '../dist/runtime/permissions/permission-policy.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-email-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function createMockMailFactory(options = {}) {
  const calls = { sent: [], closedTransports: 0, lockedReleases: 0, imapLogouts: 0 };
  const sampleMsgs = options.messages ?? [
    {
      uid: 101,
      envelope: {
        subject: 'Old newsletter',
        from: [{ name: 'News', address: 'news@example.com' }],
        to: [{ address: 'me@qq.com' }],
        date: new Date('2026-12-01T10:00:00Z'),
      },
      flags: new Set(['\\Seen']),
      bodyStructure: { type: 'text/plain' },
    },
    {
      uid: 105,
      envelope: {
        subject: 'Build Alert Urgent',
        from: [{ name: 'CI', address: 'ci@github.com' }],
        to: [{ address: 'me@qq.com' }],
        date: new Date('2026-12-02T12:00:00Z'),
      },
      flags: new Set(),
      bodyStructure: {
        type: 'multipart/mixed',
        childNodes: [
          { type: 'text/plain' },
          { type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'report.pdf' } },
        ],
      },
    },
  ];

  const factory = {
    createImapClient(account, password, proxyUrl) {
      return {
        mailbox: { exists: sampleMsgs.length },
        async connect() {
          if (options.imapError) throw new Error(options.imapError);
        },
        async logout() {
          calls.imapLogouts += 1;
        },
        close() {},
        async getMailboxLock() {
          return {
            release() {
              calls.lockedReleases += 1;
            },
          };
        },
        async search(query) {
          if (query?.unseenOnly || query?.seen === false) {
            return sampleMsgs.filter((m) => !m.flags.has('\\Seen')).map((m) => m.uid);
          }
          return sampleMsgs.map((m) => m.uid);
        },
        async fetchAll(range) {
          if (Array.isArray(range)) return sampleMsgs.filter((m) => range.includes(m.uid));
          return sampleMsgs;
        },
        async fetchOne(seq) {
          const uid = Number(seq);
          const found = sampleMsgs.find((m) => m.uid === uid);
          if (!found) return false;
          return {
            ...found,
            source: Buffer.from(`From: ${found.envelope.from[0].address}\r\nSubject: ${found.envelope.subject}\r\n\r\nRaw body`),
          };
        },
        _debug: { account, password, proxyUrl },
      };
    },
    createSmtpTransport(account, password, proxyUrl) {
      return {
        async verify() {
          if (options.smtpError) throw new Error(options.smtpError);
          return true;
        },
        async sendMail(mail) {
          calls.sent.push({ mail, account, password, proxyUrl });
          return {
            messageId: '<msg-001@kith.local>',
            accepted: mail.to,
            rejected: [],
          };
        },
        close() {
          calls.closedTransports += 1;
        },
      };
    },
    async parseRawEmail() {
      return options.parsedEmail ?? {
        subject: 'Secret report',
        from: 'CI <ci@github.com>',
        to: ['me@qq.com'],
        cc: [],
        date: '2026-12-02T12:00:00.000Z',
        messageId: '<msg-105@github.com>',
        text: options.rawBodyText ?? 'A'.repeat(600),
        attachments: [{ filename: 'report.pdf', contentType: 'application/pdf', size: 1234 }],
      };
    },
  };

  return { factory, calls };
}

test('sanitizeEmails auto-detects providers, strips stray passwords, validates hosts/ports, and keeps single default', () => {
  const cleaned = sanitizeEmails([
    {
      id: '',
      label: '个人 QQ',
      email: 'USER@QQ.COM',
      provider: 'unknown',
      imapHost: '',
      imapPort: 99999,
      smtpHost: '',
      smtpPort: 0,
      secretKey: '',
      isDefault: false,
      password: 'LEAKED_PASSWORD_MUST_NOT_PERSIST',
    },
    {
      id: 'bad',
      label: 'Bad Host',
      email: 'bad@custom.org',
      provider: 'custom',
      imapHost: 'http://bad/host',
      imapPort: 993,
      smtpHost: '-inject',
      smtpPort: 465,
      secretKey: 'X',
      isDefault: false,
    },
    {
      id: '',
      label: 'Gmail Work',
      email: 'work@gmail.com',
      provider: 'gmail',
      imapHost: '',
      imapPort: 993,
      smtpHost: '',
      smtpPort: 465,
      secretKey: 'EMAIL_GMAIL_CUSTOM',
      isDefault: true,
    },
    {
      id: '',
      label: 'Another Default',
      email: 'second@163.com',
      provider: '163',
      imapHost: '',
      imapPort: 993,
      smtpHost: '',
      smtpPort: 465,
      secretKey: '',
      isDefault: true,
    },
  ]);

  assert.equal(cleaned.length, 3);
  assert.equal(cleaned[0].provider, 'qq');
  assert.equal(cleaned[0].email, 'user@qq.com');
  assert.equal(cleaned[0].imapHost, 'imap.qq.com');
  assert.equal(cleaned[0].imapPort, 993);
  assert.equal(cleaned[0].smtpHost, 'smtp.qq.com');
  assert.equal(cleaned[0].smtpPort, 465);
  assert.equal('password' in cleaned[0], false);
  assert.match(cleaned[0].secretKey, /^EMAIL_.*_PASSWORD$/);

  // Only first account marked isDefault remains default
  assert.equal(cleaned[0].isDefault, false);
  assert.equal(cleaned[1].isDefault, true);
  assert.equal(cleaned[2].isDefault, false);
  assert.equal(cleaned[2].imapHost, 'imap.163.com');

  // If no default specified, first entry becomes default
  const autoDefault = sanitizeEmails([
    { ...cleaned[0], isDefault: false },
    { ...cleaned[2], isDefault: false },
  ]);
  assert.equal(autoDefault[0].isDefault, true);
  assert.equal(autoDefault[1].isDefault, false);
});

test('EmailService supports multiple accounts, search, read truncation, send validation, and error hints', async () => {
  await withTempWs(async (ws) => {
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    secrets.set('EMAIL_QQ_MAIN_PASSWORD', 'auth-code-qq-123456');
    secrets.set('EMAIL_WORK_163_PASSWORD', 'auth-code-163-654321');
    settings.update({
      network: { proxyUrl: 'http://127.0.0.1:7890' },
      emails: [
        {
          id: 'qq_main',
          label: '个人QQ',
          email: 'me@qq.com',
          provider: 'qq',
          imapHost: 'imap.qq.com',
          imapPort: 993,
          imapSecure: true,
          smtpHost: 'smtp.qq.com',
          smtpPort: 465,
          smtpSecure: true,
          secretKey: 'EMAIL_QQ_MAIN_PASSWORD',
          isDefault: true,
        },
        {
          id: 'work_163',
          label: '公司163',
          email: 'work@163.com',
          provider: '163',
          imapHost: 'imap.163.com',
          imapPort: 993,
          imapSecure: true,
          smtpHost: 'smtp.163.com',
          smtpPort: 465,
          smtpSecure: true,
          secretKey: 'EMAIL_WORK_163_PASSWORD',
          isDefault: false,
          useProxy: true,
        },
      ],
    });

    const { factory, calls } = createMockMailFactory();
    const svc = new EmailService(settings, secrets, factory);

    const accounts = svc.listAccounts();
    assert.equal(accounts.length, 2);
    assert.equal(accounts[0].hasPassword, true);
    assert.equal(accounts[0].maskedPassword, 'aut...456');
    assert.equal(JSON.stringify(accounts).includes('auth-code-qq-123456'), false);

    // List newest-first using default account
    const inbox = await svc.listMessages({ limit: 10 });
    assert.equal(inbox.account.id, 'qq_main');
    assert.equal(inbox.messages.length, 2);
    assert.equal(inbox.messages[0].uid, 105);
    assert.equal(inbox.messages[0].hasAttachments, true);
    assert.equal(inbox.messages[1].uid, 101);
    assert.equal(inbox.messages[1].hasAttachments, false);

    // Search unseen by label selector
    const unseen = await svc.listMessages({ account: '公司163', unseenOnly: true, limit: 5 });
    assert.equal(unseen.account.id, 'work_163');
    assert.equal(unseen.messages.length, 1);
    assert.equal(unseen.messages[0].uid, 105);

    // Read message with maxChars truncation
    const msg = await svc.readMessage({ account: 'work@163.com', uid: 105, maxChars: 500 });
    assert.equal(msg.message.uid, 105);
    assert.equal(msg.message.truncated, true);
    assert.equal(msg.message.text.length, 500);
    assert.equal(msg.message.attachments[0].filename, 'report.pdf');

    // Header injection guard + valid send
    await assert.rejects(
      () => svc.sendEmail({ to: ['bad\r\n@example.com'], subject: 'Hi', text: 'Body' }),
      /Invalid email address/
    );
    await assert.rejects(()=>svc.sendEmail({account:'公司163',to:['bob@example.com'],subject:'guarded',text:'fixture'},{signal:AbortSignal.timeout(1000),confirm:()=>false}),/scope ended before dispatch/);
    assert.equal(calls.sent.length,0);
    const sent = await svc.sendEmail({
      account: '公司163',
      to: ['bob@example.com'],
      cc: ['cc@example.com'],
      subject: 'Hello\r\nWorld',
      text: 'Plain text',
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.from, 'work@163.com');
    assert.equal(calls.sent[0].mail.subject, 'Hello World');
    assert.equal(calls.sent[0].proxyUrl, 'http://127.0.0.1:7890');
    assert.ok(calls.closedTransports >= 1);
    assert.ok(calls.lockedReleases >= 3);
    assert.ok(calls.imapLogouts >= 3);

    // Test connection failure produces Chinese hint
    const badSvc = new EmailService(settings, secrets, createMockMailFactory({ imapError: 'Unsafe Login rejected' }).factory);
    const badRes = await badSvc.testAccount({ accountId: 'work_163' });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.imapOk, false);
    assert.equal(badRes.smtpOk, true);
    assert.match(badRes.actionHint, /网易邮箱/);
  });
});

test('Email tools obey Chat/Task lane isolation, approval gate, DLP redaction, and dynamic capabilities', async () => {
  await withTempWs(async (ws) => {
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    secrets.set('EMAIL_QQ_PASSWORD', 'secret-auth-code');
    settings.update({
      emails: [
        {
          id: 'qq',
          label: '个人QQ',
          email: 'me@qq.com',
          provider: 'qq',
          imapHost: 'imap.qq.com',
          imapPort: 993,
          imapSecure: true,
          smtpHost: 'smtp.qq.com',
          smtpPort: 465,
          smtpSecure: true,
          secretKey: 'EMAIL_QQ_PASSWORD',
          isDefault: true,
        },
      ],
    });

    const { factory } = createMockMailFactory({
      rawBodyText: 'Token leaked here: sk-abcdefghijklmnopqrstuvwxyz123456',
    });
    const emailSvc = new EmailService(settings, secrets, factory);
    const specs = createInternalToolSpecs(
      createInternalToolHandlers({
        workspaceDir: ws,
        memory: { search: async () => ({ memories: [], lessons: [] }), writeCore() {}, writeProject() {}, appendInbox() {}, upsertLesson: () => ({ id: 'l1', hitCount: 1 }) },
        tasks: { dispatchTask: async () => ({ taskId: 't1', status: 'queued', deduplicated: false }), inspectTask: async () => null, cancelTask: async () => ({ cancelled: false, task: null }) },
        sandbox: { name: 'stub', exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) },
        skillLoader: { listSkills: () => [], readSkill: () => null },
        evolution: { applyL1Skill: async () => ({ id: 'e1', tier: 'L1', status: 'applied', summary: 'ok', createdAt: '' }), validateAndRegisterL2Tool: async () => ({ id: 'e2', tier: 'L2', status: 'applied', summary: 'ok', createdAt: '' }) },
        proactive: { scheduleWakeup() {} },
        loginPrompts: { request: async () => ({ requestId: 'r1', status: 'cancelled' }) },
        email: emailSvc,
      })
    );

    const mcp = new KithMcpServer(specs);
    await mcp.start();
    try {
      const chatClient = new Client({ name: 'chat-test', version: '1.0.0' });
      const chatCfg = mcp.getMcpServerConfig('chat');
      await chatClient.connect(
        new StreamableHTTPClientTransport(new URL(chatCfg.url), {
          requestInit: { headers: { Authorization: chatCfg.headers[0].value } },
        })
      );
      const chatToolNames = (await chatClient.listTools()).tools.map((t) => t.name);
      assert.ok(chatToolNames.includes('kith_email_accounts'));
      assert.ok(chatToolNames.includes('kith_email_list'));
      assert.ok(chatToolNames.includes('kith_email_read'));
      assert.equal(chatToolNames.includes('kith_send_email'), false);
      await chatClient.close();

      const taskClient = new Client({ name: 'task-test', version: '1.0.0' });
      const taskCfg = mcp.getMcpServerConfig('task', { taskId: 'task_email_1' });
      await taskClient.connect(
        new StreamableHTTPClientTransport(new URL(taskCfg.url), {
          requestInit: { headers: { Authorization: taskCfg.headers[0].value } },
        })
      );
      const taskToolNames = (await taskClient.listTools()).tools.map((t) => t.name);
      assert.ok(taskToolNames.includes('kith_send_email'));
      await taskClient.close();
    } finally {
      await mcp.stop();
    }

    assert.equal(isL0ChatPermissionAllowed({ sessionId: 's', toolName: 'kith_email_list', title: 'list', kind: 'other', options: [] }), true);
    assert.equal(isL0ChatPermissionAllowed({ sessionId: 's', toolName: 'kith_send_email', title: 'send', kind: 'other', options: [] }), false);
    assert.equal(decideTaskPermission({ sessionId: 's', toolName: 'kith_email_read', title: 'read', kind: 'other', options: [] }).reason, null);
    assert.equal(decideTaskPermission({ sessionId: 's', toolName: 'kith_send_email', title: 'send', kind: 'other', options: [] }).reason, '向外部发送邮件');

    const readSpec = specs.find((s) => s.name === 'kith_email_read');
    const readOut = await readSpec.execute({ uid: 105 });
    assert.match(readOut.message.text, /\[REDACTED_API_KEY\]/);
    assert.equal(readOut.message.text.includes('sk-abcdefghijklmnopqrstuvwxyz123456'), false);

    const caps = buildDynamicCapabilities({
      externalMcps: { listConfigs: () => [], getServersForLane: () => [], saveConfigs() {} },
      skillLoader: { listSkills: () => [], readSkill: () => null },
      settings,
      secrets,
    });
    const mailCap = caps.find((c) => c.id === 'bound_emails');
    assert.ok(mailCap);
    assert.equal(mailCap.lane, 'chat');
    assert.match(mailCap.summary, /me@qq\.com/);
    assert.equal(mailCap.summary.includes('secret-auth-code'), false);
  });
});

test('WebChannel /api/emails supports multi-account bind, default switch, live test stamp, and orphan secret cleanup', async () => {
  await withTempWs(async (ws) => {
    const bus = new EventBus();
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    const oauth = new OAuthManager(ws, settings);
    const authSvc = new AuthService({
      settings,
      secrets,
      oauth,
      inspector: {
        inspectAuthStatus: () => ({ authorized: true, mode: 'acp', method: 'oauth', summary: 'ok', localCliAuth: {} }),
        probeUpstreamNetwork: async () => ({ ok: true, latencyMs: 1, detail: 'ok' }),
      },
    });
    const emailSvc = new EmailService(settings, secrets, createMockMailFactory().factory);

    const sessions = new WebSessions(ws, path.join(ws, 'web-state'));
    const web = new WebChannel(
      path.resolve('web'),
      [
        createAuthSettingsRoutes({
          settings,
          updateSettings: async (p) => settings.update(p),
          auth: authSvc,
          externalMcps: { getServersForLane: () => [], listConfigs: () => [], saveConfigs: () => {} },
        }),
        createEmailRoutes({ bindings: new EmailAccounts(settings, secrets), email: emailSvc }),
      ],
      bus,
      { port: 0, sessions }
    );
    await web.start();
    const base = `http://127.0.0.1:${web.getPort()}`;
    const pair = await fetch(base+'/api/session/pair', {method:'POST',headers:{Origin:base,'Content-Type':'application/json'},
      body:JSON.stringify({code:sessions.issue()})});
    assert.equal(pair.status,200);
    const headers = {Cookie:pair.headers.get('set-cookie').split(';')[0],Origin:base,'Content-Type':'application/json'};
    const rejected = await fetch(base+'/api/emails',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+web.getAuthToken()},
      body:JSON.stringify({email:'synthetic@example.invalid'})});
    assert.equal(rejected.status,403);

    try {
      const initRes = await (await fetch(`${base}/api/emails`, { headers })).json();
      assert.equal(initRes.accounts.length, 0);
      assert.ok(initRes.presets.some((p) => p.id === 'qq'));

      // Bind two mailboxes
      const r1 = await (await fetch(`${base}/api/emails`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ account: { email: 'one@qq.com', label: '邮箱一' }, password: 'qq-auth-password-111' }),
      })).json();
      assert.equal(r1.ok, true);
      assert.equal(r1.accounts.length, 1);
      assert.equal(r1.accounts[0].isDefault, true);
      assert.equal(r1.accounts[0].hasPassword, true);

      const r2 = await (await fetch(`${base}/api/emails`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ account: { email: 'two@163.com', label: '邮箱二' }, password: '163-auth-password-222' }),
      })).json();
      assert.equal(r2.accounts.length, 2);

      // settings.json must NOT contain passwords; secrets.env DOES
      const settingsJson = fs.readFileSync(path.join(ws, 'config', 'settings.json'), 'utf8');
      assert.equal(settingsJson.includes('qq-auth-password-111'), false);
      assert.equal(settingsJson.includes('163-auth-password-222'), false);
      const secList = await (await fetch(`${base}/api/secrets`, { headers })).json();
      assert.ok(secList.secrets.some((s) => s.key === r1.account.secretKey && s.configured));
      assert.ok(secList.secrets.some((s) => s.key === r2.account.secretKey && s.configured));

      // Switch default to mailbox #2
      const defRes = await (await fetch(`${base}/api/emails/${encodeURIComponent(r2.account.id)}/default`, {
        method: 'POST',
        headers,
        body: '{}',
      })).json();
      assert.equal(defRes.accounts.find((a) => a.id === r2.account.id).isDefault, true);
      assert.equal(defRes.accounts.find((a) => a.id === r1.account.id).isDefault, false);

      // Test connection updates lastVerifiedAt
      const testRes = await (await fetch(`${base}/api/emails/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ accountId: r2.account.id }),
      })).json();
      assert.equal(testRes.result.ok, true);
      assert.ok(testRes.accounts.find((a) => a.id === r2.account.id).lastVerifiedAt);

      // Deleting mailbox removes orphan secret
      const delRes = await (await fetch(`${base}/api/emails/${encodeURIComponent(r1.account.id)}`, {
        method: 'DELETE',
        headers,
      })).json();
      assert.equal(delRes.deleted, true);
      assert.equal(delRes.accounts.length, 1);
      assert.equal(secrets.get(r1.account.secretKey), undefined);
    } finally {
      await web.stop();
    }
  });
});

test('mail transports require STARTTLS when configured for a non-implicit TLS connection', (t) => {
  const old = nodemailer.createTransport;
  const smtp = [];
  nodemailer.createTransport = (options) => {
    smtp.push(options);
    return { verify: async () => true, close() {} };
  };
  t.after(() => { nodemailer.createTransport = old; });
  const account = {
    email: 'owner@example.invalid', imapHost: 'imap.example.invalid', imapPort: 143, imapSecure: false,
    smtpHost: 'smtp.example.invalid', smtpPort: 587, smtpSecure: false,
  };
  assert.equal(defaultEmailClientFactory.createImapClient(account, 'dummy').options.doSTARTTLS, true);
  assert.equal(defaultEmailClientFactory.createImapClient({ ...account, imapSecure: true }, 'dummy').options.doSTARTTLS, undefined);
  defaultEmailClientFactory.createSmtpTransport(account, 'dummy');
  defaultEmailClientFactory.createSmtpTransport({ ...account, smtpSecure: true }, 'dummy');
  assert.deepEqual(smtp.map(({ secure, requireTLS }) => [secure, requireTLS]), [[false, true], [true, false]]);
});

test('an email account beyond the limit cannot overwrite a previously saved password', async () => {
  const ws = await withTempWs(async (workspace) => {
    const settings = new SettingsStore(workspace);
    const secrets = new SecretsStore(workspace);
    const rows = Array.from({ length: MAX_EMAIL_ACCOUNTS }, (_, n) => ({
      email: 'mail' + n + '@example.invalid', provider: 'custom',
      imapHost: 'imap.example.invalid', smtpHost: 'smtp.example.invalid',
    }));
    const before = settings.update({ emails: rows });
    const last = before.emails.at(-1);
    secrets.set(last.secretKey, 'previous dummy password');
    const route = createEmailRoutes({ bindings: new EmailAccounts(settings, secrets), email: {} });
    await assert.rejects(route.handle({
      method: 'POST',
      url: new URL('http://127.0.0.1/api/emails'), ownerSessionKey:'synthetic-owner',
      readJson: async () => ({
        account: { ...rows[0], email: 'new@example.invalid' }, password: 'different dummy password',
      }),
      sendJson: () => assert.fail('over-limit additions cannot report success'),
    }), (error) => error.statusCode === 409);
    assert.equal(secrets.get(last.secretKey), 'previous dummy password');
    assert.deepEqual(settings.get().emails, before.emails);
  });
  assert.equal(ws, undefined);
});

test('email monitor pages all new UIDs, retries unacknowledged results after restart, and re-baselines UIDVALIDITY', async () => {
  await withTempWs(async (workspace) => {
    const config = sanitizeEmails([{
      email: 'owner@example.invalid', provider: 'custom', imapHost: 'imap.example.invalid', smtpHost: 'smtp.example.invalid',
    }]);
    const accounts = { get: () => ({ emails: config, network: { proxyUrl: '' } }) };
    const key = 'email-monitor:inbox-watch:' + config[0].id + ':INBOX';
    let uids = Array.from({ length: 80 }, (_, i) => i + 1);
    let uidNext = 81;
    let uidValidity = 1n;
    let failedPage = false;
    const fetched = [];
    const service = new EmailService(accounts, { get: () => 'dummy' }, {
      createImapClient: () => ({
        get mailbox() { return { exists: uids.length, uidNext, uidValidity }; },
        async connect() {},
        async logout() {},
        async getMailboxLock(_folder, { readOnly }) {
          assert.equal(readOnly, true);
          return { release() {} };
        },
        async search(query, options) {
          assert.equal(options.uid, true);
          const [from, through] = query.uid.split(':').map(Number);
          return uids.filter((uid) => uid >= from && uid <= through).reverse();
        },
        async fetchAll(batch, _query, options) {
          assert.equal(options.uid, true);
          fetched.push(batch);
          if (failedPage && batch[0] === 131) throw new Error('synthetic later page failure');
          return batch.map((uid) => ({ uid, envelope: { subject: 'Customer message ' + uid } }));
        },
      }),
    });
    const dbName = path.join(workspace, 'isolated.db');
    let store = createSqliteStorage(dbName, workspace);
    store.monitors.upsertPlan({
      id: 'plan_email', slug: 'inbox-watch', name: 'Email Monitor', platform: 'email',
      kind: 'builtin_email', target: 'builtin:email', eventType: 'email', intervalSec: 30, status: 'active',
    });
    const t0 = Date.now() + 60_000;
    let accept = false;
    const delivered = [];
    const notices = [];
    const health = [];
    const createRunner = () => {
      const router = new EventRouter({
        subscriptions: store.subscriptions, events: store.events,
        onScheduleWorkstream: () => {},
      });
      return new MonitorCoordinator({
        workspaceDir: workspace,
        monitors: store.monitors,
        subscriptions: store.subscriptions,
        events: store.events,
        router,
        sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
        proactiveRepo: store.proactive,
        email: service,
        listWorkstreams: () => [{ slug: 'inbox-watch', status: 'active', autonomy: 'full' }],
        onTriggerScheduled: () => false,
        onWakeMailWorker: (_slug, _summary, data) => {
          if (accept) delivered.push(data.messages.map(({ uid }) => uid));
          return accept;
        },
        onDirectNotify: (_slug, title, body) => {
          if (title.includes('巡检')) health.push(title);
          else notices.push(body);
        },
      });
    };
    try {
      let runner = createRunner();
      assert.equal(await runner.tick(t0), 0);
      assert.equal(JSON.parse(store.proactive.getSignalCursor(key)).throughUid, 80);
      uids.push(...Array.from({ length: 105 }, (_, i) => 81 + i));
      uidNext = 186;
      failedPage = true;
      assert.equal(await runner.tick(t0 + 35_000), 0);
      assert.equal(JSON.parse(store.proactive.getSignalCursor(key)).throughUid, 80);
      failedPage = false;
      assert.equal(await runner.tick(t0 + 110_000), 1);
      assert.equal(delivered.length, 0);
      assert.equal(JSON.parse(store.proactive.getSignalCursor(key)).throughUid, 80);
      assert.deepEqual(fetched.slice(-3).map((batch) => batch.length), [50, 50, 5]);
      assert.equal(health.length, 2);
      assert.match(health[0], /巡检异常/);
      assert.match(health[1], /巡检恢复/);
      assert.equal(notices.length, 0);

      store.close();
      store = createSqliteStorage(dbName, workspace);
      runner = createRunner();
      accept = true;
      assert.equal(await runner.tick(t0 + 150_000), 1);
      assert.deepEqual(delivered[0], Array.from({ length: 105 }, (_, i) => 81 + i));
      assert.equal(JSON.parse(store.proactive.getSignalCursor(key)).throughUid, 185);
      assert.equal(notices.length, 1);
      uids = uids.filter((uid) => uid < 178);
      assert.equal(await runner.tick(t0 + 190_000), 0);
      assert.equal(notices.length, 1);

      uidValidity = 2n;
      uids = [1, 2];
      uidNext = 3;
      assert.equal(await runner.tick(t0 + 230_000), 0);
      assert.equal(JSON.parse(store.proactive.getSignalCursor(key)).uidValidity, '2');
      uids.push(3);
      uidNext = 4;
      assert.equal(await runner.tick(t0 + 270_000), 1);
      assert.deepEqual(delivered[1], [3]);
    } finally {
      store.close();
    }
  });
});

test('builtin:email suppresses AI wakeup for automated invoice/noreply emails while keeping 0-token direct notify', async () => {
  const { runBuiltinEmailMonitor, isLowValueAutomatedEmail } = await import('../dist/runtime/workstreams/builtin-email-monitor.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-emailmon-'));
  try {
    const store = createSqliteStorage(path.join(tmp, 'kith.db'), tmp);
    const mailLists = [
      [{ uid: 1, subject: 'Old baseline', from: 'a@example.com', date: '2026-12-09', seen: true }],
      [{ uid: 1, subject: 'Old baseline', from: 'a@example.com', date: '2026-12-09', seen: true }, { uid: 2, subject: 'Your Microsoft invoice G100', from: 'microsoft-noreply@microsoft.com', date: '2026-12-10', seen: false }],
      [{ uid: 1, subject: 'Old baseline', from: 'a@example.com', date: '2026-12-09', seen: true }, { uid: 2, subject: 'Your Microsoft invoice G100', from: 'microsoft-noreply@microsoft.com', date: '2026-12-10', seen: false }, { uid: 3, subject: '项目合作咨询', from: 'alice@partner.com', date: '2026-12-10', seen: false }],
    ];
    let callIdx = 0;
    const mockEmail = {
      listAccounts: () => [{ id: 'acc_qq', email: 'me@qq.com', label: 'QQ', hasPassword: true, provider: 'qq', imapHost: 'imap.qq.com', imapPort: 993, smtpHost: 'smtp.qq.com', smtpPort: 465, isDefault: true, secure: true }],
      pollInbox: async (_accountId, cursor) => {
        const rows = mailLists[Math.min(callIdx++, mailLists.length - 1)];
        return {
          cursor: { mailboxId: 'mock', uidValidity: '1', throughUid: rows.at(-1).uid },
          baseline: !cursor,
          messages: cursor ? rows.filter((row) => row.uid > cursor.throughUid) : [],
        };
      },
    };

    assert.equal(isLowValueAutomatedEmail({ from: 'microsoft-noreply@microsoft.com', subject: 'Invoice' }), true);
    assert.equal(isLowValueAutomatedEmail({ from: 'alice@partner.com', subject: '项目合作咨询' }), false);

    // First call -> baseline only (read-only collector returns cursorUpdates for coordinator commit)
    const r0 = await runBuiltinEmailMonitor('email-ops', 'builtin:email', mockEmail, store.proactive);
    assert.equal(r0.triggered, false);
    for (const u of r0.cursorUpdates ?? []) store.proactive.recordSignalIfNew(u.key, u.source, u.next);

    // Second call -> automated invoice -> notify triggered, shouldWakeWorker false
    const directNotices = [];
    const taskTriggers = [];
    store.monitors.upsertPlan({
      id: 'plan_email_ops', slug: 'email-ops', name: 'Email Ops', platform: 'email',
      kind: 'builtin_email', target: 'builtin:email', eventType: 'email', intervalSec: 30, status: 'active',
    });
    const t0 = Date.now() + 60_000;
    const router = new EventRouter({
      subscriptions: store.subscriptions, events: store.events, onScheduleWorkstream: () => {},
    });
    const runner = new MonitorCoordinator({
      workspaceDir: tmp,
      monitors: store.monitors,
      subscriptions: store.subscriptions,
      events: store.events,
      router,
      sandbox: { name: 'noop', exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) },
      proactiveRepo: store.proactive,
      email: mockEmail,
      listWorkstreams: () => [{ slug: 'email-ops', title: 'Email', status: 'active', autonomy: 'full' }],
      onTriggerScheduled: () => false,
      onWakeMailWorker: (slug, summary) => { taskTriggers.push({ slug, summary }); return true; },
      onDirectNotify: (slug, title, body) => directNotices.push({ slug, title, body }),
    });
    await runner.tick(t0);
    assert.equal(directNotices.length, 1);
    assert.match(directNotices[0].body, /Microsoft invoice/);
    assert.equal(taskTriggers.length, 0);

    // Third call -> human email -> notifies AND wakes worker
    const woke2 = await runner.tick(t0 + 40_000);
    assert.equal(woke2, 1);
    assert.equal(directNotices.length, 2);
    assert.equal(taskTriggers.length, 1);
    assert.match(taskTriggers[0].summary, /项目合作咨询/);
    store.close();
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('Mailbox save, credential rotation and deletion are consistent across storage faults and reopen', async t => {
  await withTempWs(async ws => {
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    const route = createEmailRoutes({ bindings: new EmailAccounts(settings, secrets), email: {} });
    const call = async (body, removeId) => {
      let response;
      await route.handle({
        ownerSessionKey:'synthetic-owner', method: removeId ? 'DELETE' : 'POST', url: new URL('http://localhost/api/emails' + (removeId ? '/' + removeId : '')),
        readJson: async () => body, sendJson: (code, data) => { assert.equal(code, 200); response = data; },
      });
      return response;
    };
    const original = { account: { email: 'one@qq.com' }, password: 'old\\value"with-quotes' };
    const fail = () => { throw Error('storage unavailable'); };
    const first = t.mock.method(secrets, 'set', fail);
    await assert.rejects(call(original), /storage unavailable/);
    first.mock.restore();
    assert.deepEqual(new SettingsStore(ws).get().emails, []);
    const { account } = await call(original);
    const existing = new SettingsStore(ws).get().emails;
    const modified = { account: { ...account, label: 'new label' }, password: 'new-value' };
    const failingSettings = t.mock.method(settings, 'update', fail);
    await assert.rejects(call(modified), /storage unavailable/);
    await assert.rejects(call(null, account.id), /storage unavailable/);
    failingSettings.mock.restore();
    const failingRemoval = t.mock.method(secrets, 'remove', fail);
    await assert.rejects(call(null, account.id), /storage unavailable/);
    failingRemoval.mock.restore();
    assert.deepEqual(new SettingsStore(ws).get().emails, existing);
    assert.deepEqual(settings.get().emails, existing);
    const fresh = new SecretsStore(ws);
    assert.equal(fresh.get(account.secretKey), original.password);
    assert.equal(fresh.listMasked([]).length, 1);
    const rotated = (await call(modified)).account;
    assert.equal(new SecretsStore(ws).get(rotated.secretKey), modified.password);
    assert.equal(new SecretsStore(ws).get(account.secretKey), undefined);
    assert.equal(new SettingsStore(ws).get().emails[0].secretKey, rotated.secretKey);
    await call(null, rotated.id);
    assert.equal(new SecretsStore(ws).get(rotated.secretKey), undefined);
  });
});

test('Secret persistence failures leave memory and disk in agreement', async t => {
  await withTempWs(async ws => {
    const secrets = new SecretsStore(ws);
    secrets.set('FIXTURE', 'initial');
    const rename = t.mock.method(fs, 'renameSync', () => { throw Error('disk full'); });
    try {
      assert.throws(() => secrets.set('FIXTURE', 'replacement'), /disk full/);
      assert.equal(secrets.get('FIXTURE'), 'initial');
      assert.throws(() => secrets.remove('FIXTURE'), /disk full/);
      assert.equal(secrets.get('FIXTURE'), 'initial');
      assert.equal(new SecretsStore(ws).get('FIXTURE'), 'initial');
    } finally { rename.mock.restore(); }
  });
});

test('Restart drops only unpublished or superseded account credentials, preserving the published version and user keys', async () => {
  await withTempWs(async ws => {
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    const accounts = new EmailAccounts(settings, secrets);
    accounts.save({ email: 'me@qq.com' }, 'published');
    const current = accounts.views()[0].secretKey;
    const staged = 'EMAIL_KITH_' + 'A'.repeat(32) + '_PASSWORD';
    secrets.set('EMAIL_USER_PASSWORD', 'unrelated');
    secrets.set(staged, 'proposal');
    const reopen = () => new EmailAccounts(new SettingsStore(ws), new SecretsStore(ws));
    assert.equal(reopen().views()[0].hasPassword, true);
    const after = new SecretsStore(ws);
    assert.equal(after.get(current), 'published');
    assert.equal(after.get(staged), undefined);
    after.set(staged, 'replacement');
    settings.update({ emails: [{ ...settings.get().emails[0], secretKey: staged }] });
    assert.equal(reopen().views()[0].hasPassword, true);
    const final = new SecretsStore(ws);
    assert.equal(final.get(staged), 'replacement');
    assert.equal(final.get(current), undefined);
    assert.equal(final.get('EMAIL_USER_PASSWORD'), 'unrelated');
  });
});

test('A mailbox target change needs a new credential, and generic settings cannot replace bindings', async () => {
  const { createAuthSettingsRoutes } = await import('../dist/adapters/channels/web-routes-auth-settings.js');
  await withTempWs(async ws => {
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    const accounts = new EmailAccounts(settings, secrets);
    const { id } = accounts.save({ email: 'me@qq.com' }, 'initial');
    const original = accounts.views()[0];
    accounts.markVerified(id, original.secretKey);
    assert.equal(accounts.save({ id, label: 'mine' }).id, id);
    assert.ok(accounts.views()[0].lastVerifiedAt);
    const target = { id, imapHost: 'imap.example.org' };
    assert.equal(accounts.save(target).status, 400);
    assert.equal(accounts.views()[0].imapHost, original.imapHost);
    const route = createAuthSettingsRoutes({ settings, updateSettings: async patch => settings.update(patch) });
    const put = emails => route.handle({ method: 'PUT', ownerSessionKey:'synthetic-owner',url: new URL('http://localhost/api/settings'),
      readJson: async () => ({ emails }), sendJson: () => {} });
    await assert.rejects(put([]), e => e.statusCode === 400);
    await put(JSON.parse(JSON.stringify(settings.get().emails)));
    assert.equal(accounts.save(target, 'updated').id, id);
    const changed = accounts.views()[0];
    accounts.markVerified(id, original.secretKey);
    assert.equal(changed.imapHost, target.imapHost);
    assert.equal(accounts.views()[0].lastVerifiedAt, undefined);
    assert.equal(secrets.get(original.secretKey), undefined);
    assert.equal(secrets.get(changed.secretKey), 'updated');
  });
});
