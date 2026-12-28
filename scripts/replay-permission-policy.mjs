#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { DEFAULT_APPROVALS, RULES } from '../dist/contracts/permissions.js';
import { matchPermissions } from '../dist/runtime/permissions/permission-match.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const KITH_ROOT = path.resolve(process.env.KITH_ROOT || path.join(SCRIPT_DIR, '..'));
const WORKSPACE_DIR = path.resolve(process.env.KITH_WORKSPACE_DIR || path.join(KITH_ROOT, 'workspace'));
const JSON_MODE = process.argv.includes('--json');

const HIGH_RISK_RULES = [
  'unverifiedShell', 'externalTool', 'desktopControl', 'skill', 'deleteFile',
  'memoryMutate', 'unlock', 'publish', 'draft', 'reply',
  'budget', 'sandbox', 'install', 'outside', 'restricted',
];

function loadSettings(filePath) {
  if (!fs.existsSync(filePath)) throw new Error(`settings.json not found: ${filePath}`);
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function emptyCounts() {
  return { allow: 0, ask: 0, redirect: 0, deny: 0 };
}

function bump(bucket, decision) {
  if (decision in bucket) bucket[decision] += 1;
  else bucket[decision] = 1;
}

function buildScenarios(current) {
  const noAllowAll = structuredClone(current);
  noAllowAll.allowAll = false;

  const noAllowAllReset = structuredClone(noAllowAll);
  noAllowAllReset.defaults = { ...(noAllowAllReset.defaults ?? {}) };
  for (const r of HIGH_RISK_RULES) {
    if (r in RULES) {
      noAllowAllReset.defaults[r] = DEFAULT_APPROVALS.defaults[r] ?? RULES[r].initial;
    }
  }

  return {
    current,
    allowAll_false_only: noAllowAll,
    allowAll_false_reset_high_risk: noAllowAllReset,
    repo_default: DEFAULT_APPROVALS,
  };
}

function main() {
  const settingsPath = path.join(WORKSPACE_DIR, 'config', 'settings.json');
  const dbPath = path.join(WORKSPACE_DIR, 'kith.db.permissions');
  const settings = loadSettings(settingsPath);
  const current = settings.approvals ?? structuredClone(DEFAULT_APPROVALS);
  const scenarios = buildScenarios(current);
  const scenarioNames = Object.keys(scenarios);

  if (!fs.existsSync(dbPath)) throw new Error(`permissions DB not found: ${dbPath}`);
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  let rawRows = [];
  try {
    rawRows = db.prepare('SELECT id, time, entry FROM decisions ORDER BY id ASC').all();
  } finally {
    db.close();
  }

  const totals = Object.fromEntries(scenarioNames.map((n) => [n, emptyCounts()]));
  const allowAllSubsetTotals = Object.fromEntries(scenarioNames.map((n) => [n, emptyCounts()]));
  const byRule = new Map();
  const byScope = new Map();
  const persistentDefaultHits = new Map();
  let allowAllSourceCount = 0, mailObserved = 0;

  for (const row of rawRows) {
    const entry = JSON.parse(String(row.entry));
    if (entry.rule === 'mail' || entry.rules?.includes('mail')) { mailObserved++; continue; }
    const isAllowAllSource = entry.source === '全部放行';
    if (isAllowAllSource) allowAllSourceCount += 1;

    const ruleKey = String(entry.rule ?? 'unknown');
    const scopeKey = String(entry.scopeId ?? 'unknown');
    if (!byRule.has(ruleKey)) {
      byRule.set(ruleKey, {
        rule: ruleKey,
        label: RULES[ruleKey]?.label ?? ruleKey,
        count: 0,
        scenarios: Object.fromEntries(scenarioNames.map((n) => [n, emptyCounts()])),
      });
    }
    if (!byScope.has(scopeKey)) {
      byScope.set(scopeKey, {
        scopeId: scopeKey,
        count: 0,
        scenarios: Object.fromEntries(scenarioNames.map((n) => [n, emptyCounts()])),
      });
    }
    const rStat = byRule.get(ruleKey);
    const sStat = byScope.get(scopeKey);
    rStat.count += 1;
    sStat.count += 1;

    const facts = {
      scopeId: entry.scopeId,
      platform: entry.platform,
      account: entry.account,
      rules: Array.isArray(entry.rules) ? entry.rules : [entry.rule],
      full: Boolean(entry.full),
      limited: Boolean(entry.limited),
      readOnly: Boolean(entry.readOnly),
      denyPlatformWrites: Boolean(entry.denyPlatformWrites),
      ephemeralWorker: Boolean(entry.ephemeralWorker),
    };

    for (const name of scenarioNames) {
      const m = matchPermissions(facts, scenarios[name]);
      bump(totals[name], m.decision);
      if (isAllowAllSource) bump(allowAllSubsetTotals[name], m.decision);
      bump(rStat.scenarios[name], m.decision);
      bump(sStat.scenarios[name], m.decision);
      if (name === 'allowAll_false_only' && m.source === '全局设置' && m.decision === 'allow') {
        persistentDefaultHits.set(m.rule, (persistentDefaultHits.get(m.rule) ?? 0) + 1);
      }
    }
  }

  const persistentAllowDefaults = Object.entries(current.defaults ?? {})
    .filter(([rule, val]) => rule !== 'mail' && val === 'allow')
    .map(([rule]) => ({
      rule,
      label: RULES[rule]?.label ?? rule,
      highRisk: HIGH_RISK_RULES.includes(rule),
      repoInitial: DEFAULT_APPROVALS.defaults[rule] ?? RULES[rule]?.initial ?? 'ask',
      hitsUnderAllowAllFalse: persistentDefaultHits.get(rule) ?? 0,
    }))
    .sort((a, b) => b.hitsUnderAllowAllFalse - a.hitsUnderAllowAllFalse || a.rule.localeCompare(b.rule));

  const payload = {
    readOnly: true,
    workspaceDir: WORKSPACE_DIR,
    currentAllowAll: Boolean(current.allowAll),
    totalRecords: rawRows.length,
    mailObservedOnly: mailObserved,
    allowAllSourceRecords: allowAllSourceCount,
    totals,
    allowAllSubsetTotals,
    persistentAllowDefaults,
    byRule: [...byRule.values()].sort((a, b) => b.count - a.count),
    byScope: [...byScope.values()].sort((a, b) => b.count - a.count),
  };

  if (JSON_MODE) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const fmt = (c) => `allow=${c.allow} ask=${c.ask} redirect=${c.redirect} deny=${c.deny}`;
  console.log(`Permission Policy Replay (read-only) — ${payload.totalRecords} records (${payload.allowAllSourceRecords} originally decided by '全部放行')`);
  console.log(`Current settings.approvals.allowAll = ${payload.currentAllowAll}`);
  console.log('\n[Replayable Records] — ' + mailObserved + ' actual mail decisions excluded from simulations');
  for (const name of scenarioNames) console.log(`  ${name.padEnd(32)} ${fmt(totals[name])}`);
  console.log("\n[Subset Originally '全部放行']");
  for (const name of scenarioNames) console.log(`  ${name.padEnd(32)} ${fmt(allowAllSubsetTotals[name])}`);
  console.log('\n[Persistent defaults=allow surviving allowAll:false]');
  for (const d of persistentAllowDefaults) {
    const tag = d.highRisk ? 'HIGH' : 'low ';
    console.log(`  [${tag}] ${d.rule.padEnd(18)} (${d.label}) repo=${d.repoInitial} hits=${d.hitsUnderAllowAllFalse}`);
  }
  console.log('\n[By Rule]');
  for (const r of payload.byRule) {
    console.log(`  ${r.rule.padEnd(18)} n=${String(r.count).padEnd(4)} cur(${r.scenarios.current.allow}/${r.scenarios.current.ask}/${r.scenarios.current.redirect}/${r.scenarios.current.deny}) | noAll(${r.scenarios.allowAll_false_only.allow}/${r.scenarios.allowAll_false_only.ask}/${r.scenarios.allowAll_false_only.redirect}/${r.scenarios.allowAll_false_only.deny}) | resetHR(${r.scenarios.allowAll_false_reset_high_risk.allow}/${r.scenarios.allowAll_false_reset_high_risk.ask}/${r.scenarios.allowAll_false_reset_high_risk.redirect}/${r.scenarios.allowAll_false_reset_high_risk.deny}) | def(${r.scenarios.repo_default.allow}/${r.scenarios.repo_default.ask}/${r.scenarios.repo_default.redirect}/${r.scenarios.repo_default.deny})`);
  }
  console.log('\n[By Scope]');
  for (const s of payload.byScope) {
    console.log(`  ${s.scopeId.padEnd(24)} n=${String(s.count).padEnd(4)} cur(${fmt(s.scenarios.current)}) | noAll(${fmt(s.scenarios.allowAll_false_only)}) | resetHR(${fmt(s.scenarios.allowAll_false_reset_high_risk)}) | def(${fmt(s.scenarios.repo_default)})`);
  }
}

main();
