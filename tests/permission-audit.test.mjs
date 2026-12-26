import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_APPROVALS } from '../dist/contracts/permissions.js';
import { auditApprovalPolicy } from '../dist/runtime/permissions/permission-audit.js';

test('auditApprovalPolicy returns clean report on DEFAULT_APPROVALS', () => {
  const report = auditApprovalPolicy(DEFAULT_APPROVALS, ['csdn-ops', 'x-ops']);
  assert.equal(report.allowAll, false);
  assert.equal(report.protectedAndMemoryHardLimitsApply, true);
  assert.equal(report.persistentAllowRules.length, 0);
  assert.equal(report.activeScopeWarnings.length, 0);
  assert.equal(report.warnings.length, 0);
  assert.match(report.summary, /通过/);
});

test('auditApprovalPolicy flags allowAll=true and notes hard constraints still apply', () => {
  const report = auditApprovalPolicy(
    { allowAll: true, defaults: { shellRead: 'allow', workspaceWrite: 'allow', unverifiedShell: 'redirect' }, scopes: {} },
    ['csdn-ops'],
  );
  assert.equal(report.allowAll, true);
  assert.equal(report.protectedAndMemoryHardLimitsApply, true);
  assert.equal(report.persistentAllowRules.length, 0);
  assert.ok(report.activeScopeWarnings.length > 0);
  assert.ok(report.warnings.some((w) => w.includes('allowAll=true')));
  assert.ok(report.warnings.some((w) => w.includes('protected')));
});

test('auditApprovalPolicy detects broad allow defaults that persist even if allowAll is disabled', () => {
  const report = auditApprovalPolicy(
    {
      allowAll: false,
      defaults: {
        shellRead: 'allow',
        workspaceWrite: 'allow',
        sandbox: 'allow',
        unverifiedShell: 'allow',
      },
      scopes: {
        'ws:csdn-ops': { publish: 'allow', deleteFile: 'allow' },
      },
      targets: [
        { scopeId: 'ws:x-ops', platform: 'x', account: 'main', rules: { mail: 'allow' } },
      ],
    },
    ['csdn-ops', 'x-ops'],
  );

  assert.equal(report.allowAll, false);
  assert.ok(report.persistentAllowRules.some((r) => r.scope === 'main' && r.rule === 'sandbox' && r.persistsWithoutAllowAll));
  assert.ok(report.persistentAllowRules.some((r) => r.scope === 'main' && r.rule === 'unverifiedShell' && r.persistsWithoutAllowAll));
  assert.ok(report.persistentAllowRules.some((r) => r.scope === 'ws:csdn-ops' && r.rule === 'publish' && r.persistsWithoutAllowAll));
  assert.ok(report.persistentAllowRules.some((r) => r.scope === 'ws:csdn-ops' && r.rule === 'deleteFile' && r.persistsWithoutAllowAll));
  assert.ok(report.persistentAllowRules.some((r) => r.scope === 'ws:x-ops:x:main' && r.rule === 'mail' && r.persistsWithoutAllowAll));
  assert.ok(report.warnings.length >= 2);
});
