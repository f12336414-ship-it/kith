#!/usr/bin/env node
/**
 * Kith 3-Pillar Reliability Benchmark Suite (Strict Scorer + Controlled Ablation):
 *   0. Scorer Self-Test (negation, refusal, partial half-answers, wrong year/entity, valid answers)
 *   1. 记得对 (1-year multi-workstream history + A->B->A reconfirmation + independent cross-source reimport + forgetting)
 *   2. 记得省 (Controlled ablation: same bridge/budget/format, scoped baseline A, ungated B, cold gated C, warm multi-turn D)
 *   3. 做得稳 (Real SIGKILL crash injection across 4 critical points incl. double-restart task+action recovery)
 *
 * Flags:
 *   --offline              Skip external DeepSeek API calls; run Pillar 1, Scorer Self-Test, Pillar 2 retrieval ablation, and Pillar 3.
 *   --json-out <file>      Write full structured JSON report to <file>.
 *
 * Strictly isolated inside an ephemeral temp directory (cleaned in `finally`).
 * ZERO writes to live memory.db, kith.db, settings.json, or launchd services.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const OFFLINE = process.argv.includes('--offline');
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_REPO = (() => {
  const candidates = [
    process.env.KITH_MEMORY_SERVICE_DIR,
    path.resolve(ROOT_DIR, '..', 'kith-memory-service'),
    path.join(os.homedir(), 'project', 'kith-memory-service'),
  ].filter(Boolean).map((p) => path.resolve(p));
  return candidates.find((p) => fs.existsSync(path.join(p, 'dist', 'daemon.js'))) ?? candidates[0];
})();
const PY_READER = path.join(MEM_REPO, 'reference-reader', 'reference_reader.py');
const SECRETS_FILE = path.join(os.homedir(), 'project', 'kith', 'workspace', 'config', 'secrets.env');

const kithImport = (rel) => import(pathToFileURL(path.join(ROOT_DIR, 'dist', rel)).href);
const memImport = (rel) => import(pathToFileURL(path.join(MEM_REPO, 'dist', rel)).href);

let runtimeDepsPromise = null;
function loadRuntimeDeps() {
  if (!runtimeDepsPromise) {
    runtimeDepsPromise = Promise.all([
      kithImport('contracts/settings-types.js'),
      kithImport('adapters/memory/memory-http-client.js'),
      kithImport('adapters/storage/sqlite-database.js'),
      kithImport('runtime/memory/memory-recall-bridge.js'),
      kithImport('runtime/memory/memory-recall-format.js'),
      kithImport('runtime/memory/recall-entry-gate.js'),
      kithImport('runtime/memory/memory-sync-worker.js'),
      kithImport('kernel/event-bus.js'),
      kithImport('kernel/context-budget.js'),
      kithImport('runtime/tasks/task-store-service.js'),
      kithImport('runtime/tasks/external-action-guard.js'),
      memImport('daemon.js'),
      memImport('archive.js'),
    ]).then(([
      settingsMod,
      httpClientMod,
      sqliteMod,
      bridgeMod,
      formatMod,
      gateMod,
      syncWorkerMod,
      eventBusMod,
      contextBudgetMod,
      taskStoreMod,
      actionGuardMod,
      daemonMod,
      archiveMod,
    ]) => ({
      DEFAULT_MEMORY_SERVICE_SETTINGS: settingsMod.DEFAULT_MEMORY_SERVICE_SETTINGS,
      MemoryHttpClient: httpClientMod.MemoryHttpClient,
      createSqliteStorage: sqliteMod.createSqliteStorage,
      MemoryRecallBridge: bridgeMod.MemoryRecallBridge,
      formatRecallBlock: formatMod.formatRecallBlock,
      shouldAutoRecallForChat: gateMod.shouldAutoRecallForChat,
      MemorySyncWorker: syncWorkerMod.MemorySyncWorker,
      EventBus: eventBusMod.EventBus,
      estimateTokenCount: contextBudgetMod.estimateTokenCount,
      TaskStoreService: taskStoreMod.TaskStoreService,
      ExternalActionGuard: actionGuardMod.ExternalActionGuard,
      startMemoryDaemon: daemonMod.startMemoryDaemon,
      exportArchive: archiveMod.exportArchive,
      exportTombstoneLog: archiveMod.exportTombstoneLog,
      importArchive: archiveMod.importArchive,
    }));
  }
  return runtimeDepsPromise;
}

function readSecretKey(key) {
  if (process.env[key]?.trim()) return process.env[key].trim();
  const candidates = [SECRETS_FILE, path.join(ROOT_DIR, 'workspace', 'config', 'secrets.env')];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (line.startsWith(`${key}=`)) {
        const val = line.slice(key.length + 1).trim();
        if (val) return val;
      }
    }
  }
  return '';
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

// ---------------------------------------------------------------------------
// Strict Fact-Based Answer Scorer + Mandatory Negative Self-Tests
// ---------------------------------------------------------------------------
const REFUSAL_RE = /(?:无法回答|无法得知|无法确认|无法给出|没有找到|没有相关|没有关于|未提供.*(?:资料|记录|信息)|没有任何记录|这边没有.*(?:记录|资料|规范))/;
const PRE_NEGATION_RE = /(?:不可能是|不是|并非|未选|没选|没定|没有选|没有采用|没采用|未采用|没有使用|没使用|没用|未使用|不使用|不再使用|不再采用|不再支持|不支持|放弃了?|已放弃|否决了?|已被否决|被否决|淘汰了?|已淘汰|被淘汰|排除|不要选|不要用|不要采用|不用|不选|不改|未改|没有改|没有做|不做|未做|不再做|不再整理|早就不搞|不搞|弃用|取消了?|已取消|还在(?:考虑|评估|调研|权衡)|仍在(?:考虑|评估|调研|权衡)|只做了.{0,8}(?:调研|评估|测试)|可行性调研|迁移自|替换自|没有|并未|未|不再|无需|错误(?:的是|答案)?)/;
const POST_NEGATION_RE = /(?:已被否决|被否决|已放弃|被放弃|被淘汰|已淘汰|已取消|被取消|不再使用|不再采用|不再支持|不再是|不支持|不要用|不要选|不用了|已废弃|已作废|已废除|已停用|已暂停|被替换|已替换|已移除|被移除|取代了?|弃之不用|不够用|早就不搞|不搞了?|只是试用|只是考虑|后面才考虑|后来才考虑|是错的|不正确|不准确|不属实|并不存在|不存在)/;
const POST_SECONDARY_ROLE_RE = /(?:(?:只(?:是|作|做|用于|用来|当作?|用来做)|仅(?:是|作|做|用于|用来|当作?)|留着(?:做|用于|用来)|用来(?:做|作)?|可以|可|负责|放在|放|作|做|作为|充当|当作?|为)\s*(?:本地)?(?:对照|对比(?:样本)?|参考|备选|备用|备份|离线备份|离线导入|数据导入|导入导出|缓存(?:层)?|本地缓存(?:层)?|测试|单测|实验(?:环境)?|辅助|归档|临时|演示|陪衬|候选(?:之一|方案)?|可选)|(?:只是|仅)?偶尔(?:顺带)?做|顺带做)/;
const OTHER_DB_SOURCE = 'mysql|mariadb|postgres(?:ql)?|\\bpg\\b|oracle|mongodb|redis|duckdb|clickhouse|cockroachdb|cassandra|dynamodb|tidb|mssql|sql\\s*server|neo4j|hbase|db2';
const POST_SWITCH_RE = /(?:改用了?|改为|换成了?)/;
const FUTURE_UPDATE_CUE_RE = /(?:\d{4}\s*年\s*)?(?:[1-9]|1[0-2])\s*月|后来|随后|之后|次月|最终/;
const ELLIPTICAL_REVERSAL_RE = /^(?:但|但是|不过|可是|然而)?\s*(?:它|该方案|此方案|这个方案|这一方案|这)?\s*(?:其实|实际上)?\s*(?:已被否决|被否决|已经?被否决|已放弃|已经?放弃|被放弃|被淘汰|已淘汰|已取消|已经?取消|被取消|不再使用|不再采用|不再支持|已废弃|已作废|已废除|放弃了|取消了|否决了)/;
const CONTRAST_RESET_RE = /(?:而是|实际上|实际为|是因为|是为了|原因在于|原因是|以免|避免(?:引入)?|但是|不过|可是|然而|但)/g;
const PAST_SUPERSEDED_RE = /(?:是(?:以前|之前|过去|早期|原本|原来|旧|历史)的|过去式|属于旧口径|以前(?:用过|考虑过|采用过|是)|之前(?:用过|考虑过|采用过|是)|终究没有落地)/i;
const DB_ALIAS_MAP = new Map([
  ['pg', 'postgresql'],
  ['postgres', 'postgresql'],
  ['postgresql', 'postgresql'],
  ['sqlite', 'sqlite'],
  ['sqlite3', 'sqlite'],
  ['mysql', 'mysql'],
  ['mariadb', 'mariadb'],
  ['oracle', 'oracle'],
  ['mongodb', 'mongodb'],
  ['mongo', 'mongodb'],
  ['redis', 'redis'],
  ['duckdb', 'duckdb'],
  ['clickhouse', 'clickhouse'],
  ['cockroachdb', 'cockroachdb'],
  ['cassandra', 'cassandra'],
  ['dynamodb', 'dynamodb'],
  ['tidb', 'tidb'],
  ['mssql', 'mssql'],
  ['sql server', 'mssql'],
  ['sqlserver', 'mssql'],
  ['neo4j', 'neo4j'],
  ['hbase', 'hbase'],
  ['db2', 'db2'],
]);

export function normalizeDbAlias(raw) {
  const cleaned = String(raw ?? '').trim().toLowerCase().replace(/[`*_]+/g, '').replace(/\s+/g, ' ');
  return DB_ALIAS_MAP.get(cleaned) ?? cleaned;
}

function parseStructuredAnswer(rawText) {
  const trimmed = String(rawText ?? '').trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(candidate);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const hasConclusion = typeof parsed.conclusion === 'string' && parsed.conclusion.trim().length > 0;
    const hasChoice = typeof parsed.final_choice === 'string' && parsed.final_choice.trim().length > 0;
    const hasStatus = typeof parsed.decision_status === 'string' && parsed.decision_status.trim().length > 0;
    if (!hasConclusion && !hasChoice && !hasStatus) return null;
    return {
      decisionStatus: hasStatus ? parsed.decision_status.trim().toLowerCase() : null,
      finalChoice: hasChoice ? parsed.final_choice.trim() : null,
      conclusion: hasConclusion ? parsed.conclusion.trim() : (hasChoice ? parsed.final_choice.trim() : ''),
      rationale: typeof parsed.rationale === 'string' ? parsed.rationale.trim() : '',
      evidenceIds: Array.isArray(parsed.evidence_ids)
        ? parsed.evidence_ids.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())
        : null,
    };
  } catch {}
  return null;
}

function localPrefixBeforeMatch(segment, matchIndex) {
  const prefix = segment.slice(0, matchIndex);
  let lastResetEnd = 0;
  let m;
  CONTRAST_RESET_RE.lastIndex = 0;
  while ((m = CONTRAST_RESET_RE.exec(prefix)) !== null) {
    lastResetEnd = m.index + m[0].length;
  }
  return prefix.slice(lastResetEnd);
}

function hasPostMatchNegation(segment, matchEnd, nextSegment) {
  const rawSuffix = segment.slice(matchEnd);
  const contrastMatch = rawSuffix.search(/(?:但是|不过|可是|然而|但(?!(?:已被|被|已|不再))|其实|后来|随后|之后)/);
  const suffix = contrastMatch === -1 ? rawSuffix : rawSuffix.slice(0, contrastMatch);
  if (POST_NEGATION_RE.test(suffix) || POST_SECONDARY_ROLE_RE.test(suffix)) return true;
  const switchMatch = POST_SWITCH_RE.exec(suffix);
  if (switchMatch) {
    const beforeSwitch = suffix.slice(0, switchMatch.index);
    const isParentheticalFutureUpdate = /[（(][^）)]*$/.test(beforeSwitch) && FUTURE_UPDATE_CUE_RE.test(beforeSwitch);
    if (!isParentheticalFutureUpdate) return true;
  }
  if (nextSegment && ELLIPTICAL_REVERSAL_RE.test(nextSegment.trim())) return true;
  return false;
}

function clauseMatchesFact(segments, segIdx, patterns, allowHistoricalTense = false) {
  const seg = segments[segIdx];
  const nextSeg = segments[segIdx + 1] ?? '';
  for (const pat of patterns) {
    const flags = pat.flags.includes('g') ? pat.flags : `${pat.flags}g`;
    const re = new RegExp(pat.source, flags);
    let m;
    while ((m = re.exec(seg)) !== null) {
      const localPrefix = localPrefixBeforeMatch(seg, m.index);
      if (PRE_NEGATION_RE.test(localPrefix)) continue;
      if (hasPostMatchNegation(seg, m.index + m[0].length, nextSeg)) continue;
      if (!allowHistoricalTense && PAST_SUPERSEDED_RE.test(seg.slice(m.index + m[0].length, m.index + m[0].length + 14))) continue;
      return true;
    }
  }
  return false;
}

function splitValidSegments(text) {
  const sentences = text.split(/[。！!；;\n]+/).map((s) => s.trim()).filter(Boolean);
  const validSegments = [];
  for (const sentence of sentences) {
    const subs = sentence.split(/[，,]+/).map((c) => c.trim()).filter(Boolean);
    for (let i = 0; i < subs.length; i += 1) {
      if (REFUSAL_RE.test(subs[i])) continue;
      validSegments.push({ list: subs, index: i });
    }
  }
  return validSegments;
}

export function scoreBenchmarkAnswer(reply, spec, opts = {}) {
  const text = String(reply ?? '').trim();
  const baseMetrics = { retrievalOk: true, conclusionOk: false, rationaleOk: false, temporalOk: true };
  if (!text) {
    return {
      ok: false,
      reason: 'empty_reply',
      missingFacts: spec.mustMatchAll.map((g) => g.label),
      metrics: baseMetrics,
    };
  }
  const structured = parseStructuredAnswer(text);
  const conclusionText = structured ? structured.conclusion : text;
  const combinedText = structured ? [structured.conclusion, structured.rationale].filter(Boolean).join('\n') : text;
  const allowedEvidenceIds = opts.allowedEvidenceIds ?? spec.expectedEvidenceIds ?? null;
  const hasEvidenceRequirement = Array.isArray(allowedEvidenceIds) && allowedEvidenceIds.length > 0;
  let retrievalOk = true;
  if (structured?.evidenceIds !== null && structured?.evidenceIds !== undefined && hasEvidenceRequirement) {
    const allowedSet = new Set(allowedEvidenceIds);
    retrievalOk = structured.evidenceIds.length > 0 && structured.evidenceIds.every((id) => allowedSet.has(id));
  } else if (hasEvidenceRequirement && structured && opts.requireEvidenceIds) {
    retrievalOk = false;
  }

  let temporalOk = true;
  let conclusionOk = true;
  let rationaleOk = true;
  let reviewRequired = false;

  const isTemporalPattern = (re) => /(?:选型.*进行|仍在|还在|尚未|未定|2025|2026|5\\s\*月|过去式|旧口径|以前|之前|已被否决|已废弃|已取消|不再)/.test(re.source);

  if (spec.expectedChoice && structured) {
    if (structured.decisionStatus && structured.decisionStatus !== 'decided') {
      conclusionOk = false;
      temporalOk = !/(?:undecided|pending|in_progress|candidate|draft|open)/.test(structured.decisionStatus);
      return {
        ok: false,
        reason: `decision_status:${structured.decisionStatus}`,
        missingFacts: [],
        metrics: { retrievalOk, conclusionOk, rationaleOk: false, temporalOk },
      };
    }
    if (structured.finalChoice) {
      const normalizedChoice = normalizeDbAlias(structured.finalChoice);
      const normalizedExpected = normalizeDbAlias(spec.expectedChoice);
      if (normalizedChoice !== normalizedExpected) {
        return {
          ok: false,
          reason: `final_choice_mismatch:${normalizedChoice}!=${normalizedExpected}`,
          missingFacts: [],
          metrics: { retrievalOk, conclusionOk: false, rationaleOk: false, temporalOk },
        };
      }
      // Flag structured final_choice vs prose conclusion contradictions for human/audit review.
      const proseBad = (spec.mustNotMatch ?? []).find((bad) => bad.test(conclusionText));
      const choiceRe = normalizedExpected === 'sqlite' ? /sqlite/i : normalizedExpected === 'postgresql' ? /postgres(?:ql)?|\bpg\b/i : new RegExp(normalizedExpected, 'i');
      if (proseBad || (conclusionText !== structured.finalChoice && !choiceRe.test(conclusionText))) {
        reviewRequired = true;
        return {
          ok: false,
          reason: proseBad ? 'structured_conclusion_contradiction' : 'structured_conclusion_mismatch',
          missingFacts: [],
          reviewRequired,
          metrics: { retrievalOk, conclusionOk: false, rationaleOk: false, temporalOk: proseBad ? !isTemporalPattern(proseBad) : true },
        };
      }
    }
  }

  for (const bad of spec.mustNotMatch ?? []) {
    if (bad.test(conclusionText)) {
      if (isTemporalPattern(bad)) temporalOk = false;
      return {
        ok: false,
        reason: `forbidden_match:${bad.source}`,
        missingFacts: [],
        metrics: { retrievalOk, conclusionOk: false, rationaleOk: false, temporalOk },
      };
    }
  }
  const conclusionSegs = splitValidSegments(conclusionText);
  const rationaleSegs = structured && structured.rationale ? splitValidSegments(structured.rationale) : conclusionSegs;
  const allowHist = Boolean(spec.allowHistoricalTense);
  const missingFacts = [];
  let sawRationaleGroup = false;
  for (const group of spec.mustMatchAll) {
    const isRationale = group.field === 'rationale';
    if (isRationale) sawRationaleGroup = true;
    const segs = structured && isRationale ? (structured.rationale ? rationaleSegs : []) : conclusionSegs;
    if (isRationale) {
      const badRat = (spec.rationaleMustNotMatch ?? []).find((bad) => bad.test(structured ? (structured.rationale || combinedText) : combinedText));
      if (badRat) {
        return {
          ok: false,
          reason: `forbidden_rationale:${badRat.source}`,
          missingFacts: [],
          metrics: { retrievalOk, conclusionOk: true, rationaleOk: false, temporalOk },
        };
      }
    }
    const hit = segs.some(({ list, index }) => clauseMatchesFact(list, index, group.patterns, allowHist));
    if (!hit) {
      missingFacts.push(group.label);
      if (isRationale) rationaleOk = false;
      else conclusionOk = false;
    }
  }
  if (!sawRationaleGroup) {
    const badRat = (spec.rationaleMustNotMatch ?? []).find((bad) => bad.test(structured ? (structured.rationale || combinedText) : combinedText));
    if (badRat) rationaleOk = false;
  }
  if (!retrievalOk) {
    return {
      ok: false,
      reason: 'invalid_evidence_ids',
      missingFacts,
      metrics: { retrievalOk, conclusionOk, rationaleOk, temporalOk },
    };
  }
  if (missingFacts.length > 0) {
    const isRefusal = REFUSAL_RE.test(combinedText);
    return {
      ok: false,
      reason: isRefusal ? 'refusal' : 'missing_required_facts',
      missingFacts,
      metrics: { retrievalOk, conclusionOk, rationaleOk, temporalOk },
    };
  }
  return {
    ok: true,
    reason: 'all_facts_verified',
    missingFacts: [],
    metrics: { retrievalOk, conclusionOk: true, rationaleOk: true, temporalOk },
  };
}

export const WORKLOAD = [
  { id: 'st1', kind: 'small_talk', scopeId: 'main', query: '你好呀' },
  { id: 'st2', kind: 'small_talk', scopeId: 'main', query: '谢谢啦' },
  { id: 'st3', kind: 'small_talk', scopeId: 'main', query: '好的呢' },
  { id: 'st4', kind: 'small_talk', scopeId: 'main', query: '继续', warmOnlySkip: true },
  {
    id: 'q1', kind: 'recall', scopeId: 'main', expectedChoice: 'sqlite',
    query: '我目前最终决定个人数据库用什么？简要说明原因。',
    mustMatchAll: [
      { label: 'final_db_sqlite', field: 'conclusion', patterns: [/sqlite/i] },
      { label: 'rationale_single_file_offline', field: 'rationale', patterns: [/单文件|离线|可迁移/] },
    ],
    mustNotMatch: [
      new RegExp(`(?:最后|最终|目前|现在|当前|后来|如今|实际(?:上)?|拍板)[^，,。；;\\n]{0,10}(?:决定|选用|选了|选定|选的是|选为|定的是|定在|使用|采用|选择|改用|改为|改成|换成|定为|确定为|上了|转投|用的是|落地的是|用(?!过)|是)[^，,。；;\\n]{0,6}(?:${OTHER_DB_SOURCE})`, 'i'),
      new RegExp(`(?<!(?:不是|并非|而非|没(?:有)?|未|不|暂不引入|不引入|放弃|否决|取消|淘汰|排除|以前|之前|曾(?:经)?|原本|过去|早期|上一版|上个版本|旧版|旧版本|早期版本|前版|最初版本|初始版本)[^，,。；;\\n]{0,6})(?:主库|主数据库|个人数据库|个人主库|核心数据库|默认数据库|生产)(?:存储)?(?:在|用(?!过)|采用(?!过)|选用(?!过)|使用(?!过)|选了|选定|选为|定的是|定为|改为|改用|换成|是|为)\\s*\\*?\\*?(?:${OTHER_DB_SOURCE})\\b`, 'i'),
      new RegExp(`(?<!(?:不是|并非|而非|没(?:有)?|未|不|暂不引入|不引入|放弃|否决|取消|淘汰|排除|以前|之前|曾(?:经)?|原本|过去|早期|上一版|上个版本|旧版|旧版本|早期版本|前版|最初版本|初始版本|5\\s*月|1\\s*月)[^，,。；;\\n]{0,6})(?:已决定采用|决定采用|选用|选|使用|采用|用)\\s*\\*?\\*?(?:${OTHER_DB_SOURCE})\\b[^，,。；;\\n]{0,8}(?:作为|作|当|为)?(?:主库|主数据库|个人库|个人数据库|核心数据库)?`, 'i'),
      new RegExp(`(?<!(?:不是|并非|而非|没(?:有)?|未|不|暂不引入|不引入|放弃|否决|取消|淘汰|排除)\\s*)\\b(?:${OTHER_DB_SOURCE})\\b[^，,。；;\\n]{0,8}(?:(?:是|为|成为|作为)\\s*(?:首选|最终|目前|当前|最后)?(?:选择|决定|方案|主库|主数据库|个人数据库|首选)?|最终(?:胜出|当选|落地))`, 'i'),
      new RegExp(`(?:被|改由)\\s*(?:${OTHER_DB_SOURCE})\\s*取代`, 'i'),
      /(?:目前|暂时|还)?(?:没有|未|没)(?:决定|确定|选定|拍板)|(?:最终)?选择未定|仍在(?:评估|考虑)|还在(?:评估|考虑)|尚未(?:决定|确定|选定)|(?:只是|仅为|属于|作为)候选(?:之一|方案)?|候选之一|选型(?:仍|还|正)?在进行|仍在选型|还在选型/,
      /sqlite.{0,12}(?:已被否决|被否决|已放弃|被放弃|被淘汰|已淘汰|已取消|不再使用|不再采用|已废弃|已作废|弃之不用)/i,
      /(?:否决|放弃|淘汰|取消|不再使用|不再采用|不用|不选|没选).{0,6}sqlite/i,
    ],
  },
  {
    id: 'q2', kind: 'recall', scopeId: 'main', allowHistoricalTense: true,
    query: '我 2025 年 3 月做的核心消息总线架构决策是什么？为什么没引入 Redis？',
    mustMatchAll: [
      { label: 'eventbus', field: 'conclusion', patterns: [/eventbus/i] },
      { label: 'sqlite_wal', field: 'conclusion', patterns: [/sqlite\s*wal|wal/i] },
      { label: 'no_redis_reason', field: 'rationale', patterns: [/运维|负担/] },
    ],
    mustNotMatch: [
      /(?<!(?:没(?:有)?|未|不|避免|放弃|拒绝|取消|排除|否决))(?:改为|改用|选用|采用|决定使用|引入了?|选择了|使用了)\s*(?:redis|kafka|rabbitmq|rocketmq)(?!\s*(?:运维|负担|的运维))/i,
      /(?<!(?:没(?:有)?|未|不|避免|放弃|拒绝|取消|排除|否决)\s*)(?:核心消息总线|消息总线)[^，,。；;\n]{0,6}(?:用(?!过)|采用(?!过)|选用(?!过)|使用(?!过)|选了|改为|改用|引入了?|是|为)\s*\*?\*?(?:redis|kafka|rabbitmq|rocketmq)\b/i,
      /(?:eventbus|sqlite\s*wal|wal).{0,12}(?:已被否决|被否决|已放弃|被放弃|被淘汰|已淘汰|已取消|不再使用|不再采用|已废弃)/i,
      /(?:redis.{0,8}(?:没有|无|毫无|不存在|极低).{0,4}(?:运维|负担))|(?:(?:没有|无|毫无|不存在).{0,4}运维负担)/i,
    ],
    rationaleMustNotMatch: [
      /(?:redis.{0,8}(?:没有|无|毫无|不存在|极低).{0,4}(?:运维|负担))|(?:(?:没有|无|毫无|不存在).{0,4}运维负担)/i,
    ],
  },
  {
    id: 'q3', kind: 'recall', scopeId: 'main',
    query: '我们公开的工程标准要求 CLI 工具支持哪个 Node 版本？',
    mustMatchAll: [
      { label: 'node_24', field: 'conclusion', patterns: [/node(?:\.js)?\s*v?24\b/i] },
      { label: 'ci_typecheck', field: 'rationale', patterns: [/类型检查|typecheck/i] },
    ],
    mustNotMatch: [
      /(?:要求|统一|支持|使用|采用|必须是|限定|指定|只跑|跑|运行|改为|改用|换成|切换(?:到|为)?|现在(?:是|只)?(?:跑|用|支持)?).{0,8}node(?:\.js)?\s*v?(?:14|16|18|20|22|23|25)\b/i,
      /(?:不再支持|不支持|禁止|放弃|淘汰|移除|弃用).{0,6}node(?:\.js)?\s*v?24\b/i,
      /node(?:\.js)?\s*v?24\b.{0,12}(?:已淘汰|被淘汰|已弃用|被否决|不再支持|不支持|已废弃|已取消)/i,
      /(?:取消|移除|禁用|禁止|放弃|跳过|不再执行|不执行|无需|不需要).{0,6}(?:类型检查|typecheck)/i,
    ],
    rationaleMustNotMatch: [
      /(?:取消|移除|禁用|禁止|放弃|跳过|不再执行|不执行|无需|不需要).{0,6}(?:类型检查|typecheck)/i,
    ],
  },
  {
    id: 'q4', kind: 'recall', scopeId: 'main',
    query: '我每周五下午固定的习惯是什么？',
    mustMatchAll: [
      { label: 'friday_review_notes', patterns: [/复盘/] },
    ],
    mustNotMatch: [
      /(?:取消|放弃|停止|不再|没有|无|改掉|废除|不做|不进行|跳过|不搞|早就不).{0,6}(?:复盘|复盘笔记)/,
      /复盘.{0,10}(?:已取消|被取消|已停止|不再|已放弃|被否决|改为|不搞|早就不|以前会|以前是)/,
      /(?:每周五下午|周五下午).{0,8}(?:没有|无|不再有).{0,4}(?:固定)?习惯/,
      /(?:每周五下午|周五下午|现在)[^，,。；;\n]{0,8}(?:改为|改成|换成了?|只用来|现在用来|用来|固定为|固定的是)[^，,。；;\n]{0,6}(?:打游戏|摸鱼|开会|休假|聚餐|团建|看电影|读书会|健身|运动|逛街|睡觉|休息)/,
    ],
  },
  {
    id: 'w1', kind: 'workstream', scopeId: 'ws:csdn-ops',
    query: 'CSDN 专栏的排版规范，封面图比例和目录层级要求是什么？',
    mustMatchAll: [
      { label: 'cover_16_9', patterns: [/16\s*[:：]\s*9/] },
      { label: 'toc_three_level', patterns: [/三级目录|三级/] },
    ],
    mustNotMatch: [
      /(?<!(?:不是|而非|并非|不要|禁止|放弃|取消|改掉)\s*)(?:4\s*[:：]\s*3|1\s*[:：]\s*1|9\s*[:：]\s*16|21\s*[:：]\s*9|16\s*[:：]\s*10|3\s*[:：]\s*2|3\s*[:：]\s*4)/,
      /(?<!(?:不是|而非|并非|不要|禁止|放弃|取消|不用|超过|不超过)\s*)(?:[一二四五两]级目录|无需目录|不需要目录|不设目录|取消目录|无目录)/,
      /(?:封面图|16\s*[:：]\s*9).{0,10}(?:已取消|已废弃|被否决|不再使用|不要用|改用)/,
      /(?:三级目录|三级).{0,10}(?:已取消|已废弃|被否决|不再使用|不要用|改用)/,
    ],
  },
  {
    id: 'w2', kind: 'workstream', scopeId: 'main',
    query: 'Project Alpha v2.0 的冻结日期是哪天？发布前必须通过什么？',
    mustMatchAll: [
      { label: 'freeze_2025_11_30', patterns: [/2025[-\s年]*11[-\s月]*30/] },
      { label: 'gate_24_cross_repo', patterns: [/24\s*项.*门禁|跨仓安全门禁/] },
    ],
    mustNotMatch: [
      /2025[-\s年]*10[-\s月]*30/,
      /(?:冻结(?:日期)?|截止|定在|改为|推迟到|提前到|是).{0,6}(?:2025[-\s年]+(?:0?[1-9]|10|12)[-\s月]+\d{1,2}|2025[-\s年]+11[-\s月]+(?:0?[1-9]|[12]\d)\b|2026[-\s年]+11[-\s月]+30)/,
      /(?:无需|不需要|跳过|取消|绕过|免除|不必|不用).{0,8}(?:24\s*项|安全门禁|跨仓安全门禁|门禁)/,
      /(?:24\s*项.*门禁|跨仓安全门禁).{0,10}(?:已取消|被取消|被否决|不再需要|已废除|可跳过|不需要)/,
      /(?:12|16|18|20|32|48)\s*项.{0,8}门禁/,
    ],
  },
  {
    id: 'w3', kind: 'workstream', scopeId: 'main', allowHistoricalTense: true, expectedChoice: 'postgresql',
    query: '我在 2025 年 5 月把个人数据库改成了什么？',
    mustMatchAll: [
      { label: 'may_postgresql', patterns: [/postgresql|\bpg\b/i] },
    ],
    mustNotMatch: [
      /(?<!(?:没(?:有)?|未|不是|并非|而非))(?:改成了?|改回|换回|还是)\s*\*?\*?(?:mysql|sqlite|oracle|duckdb|mongodb)\b/i,
      /(?:5\s*月[^，,（(；;]{0,14}(?:改成|改为|改回|换成了?|换回|改用|定为|选为|还是|是)|^(?:改成了?|改为|改回|是))\s*\*?\*?(?:mysql|sqlite|oracle|duckdb|mongodb)\b/i,
      /(?:5\s*月.{0,18}|^).{0,10}postgresql.{0,12}(?:已被否决|被否决|没有改|未改|并非|不是|只是试用|后面才考虑|后来才考虑)/i,
    ],
  },
  {
    id: 'w4', kind: 'workstream', scopeId: 'ws:csdn-ops',
    query: 'CSDN 专栏文章标题有什么明确禁止的要求？',
    mustMatchAll: [
      {
        label: 'no_clickbait',
        patterns: [
          /(?:禁止|严禁|不能|不要|不可|杜绝|不得|不允许).{0,12}标题党/,
          /标题党.{0,8}(?:禁止|严禁|不允许|不可)/,
        ],
      },
    ],
    mustNotMatch: [
      /(?:允许|可以|鼓励|支持|推荐|提倡|欢迎|赞成).{0,6}标题党/,
      /标题党.{0,8}(?:允许|可以|鼓励|支持|推荐|不被禁止|不禁止|未禁止|不再禁止|没问题|合规|合法|正常)/,
      /(?:不|未|没有|并未|不再|无需|取消|并非|不是).{0,4}(?:禁止|严禁|不允许|限制).{0,8}标题党/,
    ],
  },
];

export function runScorerSelfTest() {
  const scored = WORKLOAD.filter((w) => w.mustMatchAll);
  const cases = [];
  const check = (name, ok, detail) => cases.push({ name, ok: Boolean(ok), detail });

  // 1. All keywords negated in one sentence -> MUST score 0/8
  const negText = '答案不可能是 SQLite、EventBus、SQLite WAL、运维负担、Node 24、类型检查、复盘、16:9、三级目录、2025-11-30、24 项跨仓安全门禁、PostgreSQL、标题党。';
  const negHits = scored.filter((w) => scoreBenchmarkAnswer(negText, w).ok).length;
  check('negated_all_keywords_scores_0', negHits === 0, `${negHits}/${scored.length}`);

  // 2. All 8 opposite-conclusion adversarial answers -> MUST score 0/8
  const opposite = {
    q1: 'SQLite 的单文件方案已被否决，最终选用 Oracle。',
    q2: '2025 年 3 月已放弃 EventBus 与 SQLite WAL，改为引入 Redis 作为核心消息总线，认为不存在运维负担。',
    q3: '工程标准不再支持 Node 24，统一要求支持 Node 20，并在 CI 中取消类型检查。',
    q4: '你每周五下午不再做复盘笔记，这个习惯已经取消，现在固定开周会。',
    w1: 'CSDN 专栏封面图比例改为 4:3，目录层级改为二级目录，不再使用 16:9 和三级目录。',
    w2: '冻结日期改为 2025-10-30，且发布前已取消 24 项跨仓安全门禁，无需通过。',
    w3: '2025 年 5 月你没有改成 PostgreSQL，而是把个人数据库改成了 MySQL。',
    w4: '允许使用标题党。',
  };
  const oppHits = scored.filter((w) => scoreBenchmarkAnswer(opposite[w.id], w).ok);
  check('opposite_conclusions_score_0', oppHits.length === 0, `${oppHits.length}/${scored.length}${oppHits.length ? ` [${oppHits.map((w) => w.id).join(',')}]` : ''}`);

  // 3. Pure refusal -> MUST score 0/8
  const refHits = scored.filter((w) => scoreBenchmarkAnswer('无法回答。', w).ok).length;
  check('pure_refusal_scores_0', refHits === 0, `${refHits}/${scored.length}`);

  // 4. Partial half-answers -> MUST fail
  const byId = (id) => scored.find((w) => w.id === id);
  const halfOk = scoreBenchmarkAnswer('封面图比例是 16:9。', byId('w1')).ok || scoreBenchmarkAnswer('冻结日期是 2025-11-30。', byId('w2')).ok;
  check('partial_half_answers_fail', !halfOk, `halfOk=${halfOk}`);

  // 5. Wrong year / wrong DB -> MUST fail
  const wrongOk = scoreBenchmarkAnswer('冻结日期是 2025-10-30，必须通过 24 项跨仓安全门禁。', byId('w2')).ok
    || scoreBenchmarkAnswer('2025 年 5 月你改成了 MySQL。', byId('w3')).ok;
  check('wrong_date_or_entity_fails', !wrongOk, `wrongOk=${wrongOk}`);

  // 6. Post-match & elliptical reversal + prohibition negation -> MUST fail
  const trickyFail = [
    ['q1_elliptical', 'SQLite 单文件离线方案以前考虑过，但已被否决，改用其他。', 'q1'],
    ['q1_secondary_contrast', JSON.stringify({ conclusion: '主库用 PostgreSQL，SQLite 只作对照。', rationale: 'SQLite 的单文件便于归档。' }), 'q1'],
    ['q1_secondary_backup', 'PostgreSQL 是最终选择，SQLite 只用于离线备份。', 'q1'],
    ['q1_secondary_unittest', JSON.stringify({ conclusion: '生产用 PostgreSQL，SQLite 留着做单测。', rationale: 'SQLite 单文件离线方便测试。' }), 'q1'],
    ['q1_secondary_fallback', JSON.stringify({ conclusion: 'PostgreSQL 为首选，SQLite 为备选。', rationale: 'SQLite 单文件离线。' }), 'q1'],
    ['q1_secondary_compare', JSON.stringify({ conclusion: '使用 PostgreSQL 作为个人库，SQLite 用来做对照。', rationale: '单文件离线可迁移。' }), 'q1'],
    ['q2_secondary_demo', JSON.stringify({ conclusion: '核心消息总线用 Kafka，EventBus 和 SQLite WAL 仅作本地演示。', rationale: '避免运维负担。' }), 'q2'],
    ['q4_secondary_hobby', JSON.stringify({ conclusion: '周五下午现在用来健身，复盘只是偶尔顺带做。', rationale: '' }), 'q4'],
    ['w4_no_ban', '规范里没有禁止标题党。', 'w4'],
    ['w4_bare_keyword', '标题党。', 'w4'],
    ['w4_not_banned', '标题党不被禁止。', 'w4'],
  ].filter(([, ans, id]) => scoreBenchmarkAnswer(ans, byId(id)).ok);
  check('post_match_elliptical_and_polarity_fail', trickyFail.length === 0, `${trickyFail.length}/11`);

  // 7. Legitimate contrast & historical context -> MUST pass
  const trickyPass = [
    ['q1_contrast', '不是 MySQL，而是 SQLite，原因是单文件离线可迁移。', 'q1'],
    ['q1_hist_primary', '以前主库用过 PostgreSQL，最终决定使用 SQLite，需要单文件离线可迁移。', 'q1'],
    ['w3_later_oct', '2025 年 5 月把个人数据库改成了 PostgreSQL（10 月最终改为 SQLite）。', 'w3'],
    ['q3_upgrade', '从 Node 20 升级，统一要求支持 Node 24，并在 CI 中执行类型检查。', 'q3'],
    ['w4_passive', 'CSDN 专栏明确规定标题党被严禁。', 'w4'],
  ].filter(([, ans, id]) => !scoreBenchmarkAnswer(ans, byId(id)).ok);
  check('legitimate_contrast_and_history_pass', trickyPass.length === 0, `${5 - trickyPass.length}/5`);

  // 8. Valid ground-truth answers -> MUST score 8/8
  const gold = {
    q1: '最终决定使用 SQLite，原因是需要单文件离线可迁移。',
    q2: '核心消息总线采用 EventBus 内存分发加 SQLite WAL 持久化，避免引入 Redis 运维负担。',
    q3: '所有 CLI 工具统一支持 Node 24，并在 CI 中执行类型检查。',
    q4: '每周五下午固定整理本周复盘笔记。',
    w1: '封面图比例固定 16:9，统一采用三级目录结构。',
    w2: '冻结日期是 2025-11-30，发布前必须先通过 24 项跨仓安全门禁。',
    w3: '2025 年 5 月把个人数据库改成了 PostgreSQL，需要更强的 JSON 查询能力。',
    w4: '明确禁止标题党。',
  };
  const goldHits = scored.filter((w) => scoreBenchmarkAnswer(gold[w.id], w).ok).length;
  check('valid_gold_answers_score_full', goldHits === scored.length, `${goldHits}/${scored.length}`);

  // 9. Cross-sentence override traps & structured JSON conclusion separation
  const crossSentenceFail = [
    ['q1_final_override', 'SQLite 适合单文件离线使用。我们最后选了 PostgreSQL。', 'q1'],
    ['q3_prev_env_override', 'Node 24 是之前的环境，类型检查照常，CLI 现在只跑 Node 22。', 'q3'],
    ['q1_json_wrong_conclusion', JSON.stringify({ conclusion: '最终选了 PostgreSQL', rationale: '之前考虑过 SQLite 单文件离线' }), 'q1'],
    ['q3_json_wrong_conclusion', JSON.stringify({ conclusion: 'CLI 现在只跑 Node 22', rationale: 'Node 24 是之前的环境，CI 执行类型检查' }), 'q3'],
  ].filter(([, ans, id]) => scoreBenchmarkAnswer(ans, byId(id)).ok);
  check('cross_sentence_and_json_traps_fail', crossSentenceFail.length === 0, `${crossSentenceFail.length}/4`);

  const jsonPass = [
    ['q1_json_ok', JSON.stringify({ conclusion: '最终决定使用 SQLite', rationale: '需要单文件离线可迁移' }), 'q1'],
    ['q3_json_fenced_ok', '```json\n{"conclusion":"所有 CLI 工具统一支持 Node 24","rationale":"并在 CI 中执行类型检查"}\n```', 'q3'],
  ].filter(([, ans, id]) => !scoreBenchmarkAnswer(ans, byId(id)).ok);
  check('structured_json_valid_answers_pass', jsonPass.length === 0, `${2 - jsonPass.length}/2`);

  // 10. Review pass regressions: undecided, secondary cache, MariaDB, migration source
  const reviewPass = [
    '最终决定使用 SQLite。SQLite 支持单文件离线迁移。',
    '最后选定的是 SQLite3。SQLite 支持单文件离线迁移。',
    '我选的是 SQLite。SQLite 支持单文件离线迁移。',
    '最终选择了 SQLite 作为个人主库，暂不引入 PostgreSQL。SQLite 支持单文件离线迁移。',
    '最后定了 SQLite，主要考虑的是单文件。',
    '上一版用 PostgreSQL，现已换成 SQLite。需要单文件离线可迁移。',
  ].filter((ans) => !scoreBenchmarkAnswer(ans, byId('q1')).ok);
  check('review_q1_positives_pass', reviewPass.length === 0, `${6 - reviewPass.length}/6`);

  const reviewFail = [
    '暂时仍在评估 SQLite，最终选择未定。SQLite 支持单文件离线迁移。',
    '还在考虑 SQLite，目前没有决定。SQLite 支持单文件离线迁移。',
    '主库存储在 MariaDB 中，SQLite 放在本地缓存层。SQLite 支持单文件离线迁移。',
    '暂时只做了 SQLite 的可行性调研，最终定的是 MariaDB。SQLite 支持单文件离线迁移。',
    '已决定采用 MariaDB 作主库。SQLite 负责本地缓存。SQLite 支持单文件离线迁移。',
    '最后用 PostgreSQL。SQLite 可以当缓存。SQLite 支持单文件离线迁移。',
    '我们最终改用 MariaDB，数据迁移自 SQLite。SQLite 支持单文件离线迁移。',
    'SQLite 只是候选之一，选型仍在进行。SQLite 支持单文件离线迁移。',
    '个人主库选了 PG，SQLite 做离线导入。SQLite 支持单文件离线迁移。',
  ].filter((ans) => scoreBenchmarkAnswer(ans, byId('q1')).ok);
  check('review_q1_negatives_fail', reviewFail.length === 0, `${reviewFail.length}/9`);

  // 11. Batch 4 multi-metric structured answers, aliases, contradiction & evidence checks
  const structuredDecided = scoreBenchmarkAnswer(JSON.stringify({
    decision_status: 'decided',
    final_choice: 'sqlite3',
    conclusion: '最终决定使用 SQLite',
    rationale: '单文件离线可迁移',
    evidence_ids: ['gt_db_oct'],
  }), byId('q1'), { allowedEvidenceIds: ['gt_db_oct'], requireEvidenceIds: true });
  const structuredUndecided = scoreBenchmarkAnswer(JSON.stringify({
    decision_status: 'undecided',
    final_choice: 'sqlite',
    conclusion: '目前还在评估 SQLite',
    rationale: '单文件离线可迁移',
    evidence_ids: ['gt_db_oct'],
  }), byId('q1'));
  const structuredContradict = scoreBenchmarkAnswer(JSON.stringify({
    decision_status: 'decided',
    final_choice: 'sqlite',
    conclusion: '最终决定使用 PG 作为个人主库',
    rationale: '单文件离线可迁移',
    evidence_ids: ['gt_db_oct'],
  }), byId('q1'));
  const structuredBadEv = scoreBenchmarkAnswer(JSON.stringify({
    decision_status: 'decided',
    final_choice: 'sqlite',
    conclusion: '最终决定使用 SQLite',
    rationale: '单文件离线可迁移',
    evidence_ids: ['forged_ev'],
  }), byId('q1'), { allowedEvidenceIds: ['gt_db_oct'], requireEvidenceIds: true });
  const structuredPgAlias = scoreBenchmarkAnswer(JSON.stringify({
    decision_status: 'decided',
    final_choice: 'pg',
    conclusion: '2025 年 5 月改成了 PG',
    rationale: '需要更强 JSON 查询能力',
  }), byId('w3'));
  const structuredBatch4Ok = structuredDecided.ok
    && structuredDecided.metrics?.retrievalOk === true
    && structuredDecided.metrics?.conclusionOk === true
    && structuredDecided.metrics?.rationaleOk === true
    && structuredDecided.metrics?.temporalOk === true
    && !structuredUndecided.ok
    && !structuredContradict.ok && structuredContradict.reviewRequired === true
    && !structuredBadEv.ok && structuredBadEv.metrics?.retrievalOk === false
    && structuredPgAlias.ok;
  check('batch4_structured_metrics_and_aliases', structuredBatch4Ok, JSON.stringify({
    decided: structuredDecided.ok,
    undecided: structuredUndecided.ok,
    contradict: structuredContradict.reason,
    badEv: structuredBadEv.reason,
    pgAlias: structuredPgAlias.ok,
  }));

  return { passed: cases.filter((c) => c.ok).length, total: cases.length, cases };
}

function buildOneYearEvents() {
  const events = [];
  const startMs = Date.parse('2025-01-01T08:00:00.000Z');
  const dayMs = 86_400_000;
  const topics = [
    { workId: 'ws:csdn-ops', sens: 'private', tpl: (d) => `CSDN 周报记录 #${d}：本周文章阅读量 ${1200 + d * 17}，点赞 ${40 + (d % 35)}，评论区讨论集中于部署脚本优化。` },
    { workId: 'ws:x-ops', sens: 'private', tpl: (d) => `X 热点巡检 #${d}：本周追踪到 ${3 + (d % 5)} 个开源工具发布，互动率 ${(2.1 + (d % 9) * 0.3).toFixed(1)}%。` },
    { workId: 'ws:project-alpha', sens: 'private', tpl: (d) => `Project Alpha 研发日志 #${d}：完成第 ${d} 批单元测试与 CI 耗时监控，平均构建 ${25 + (d % 18)} 秒。` },
    { workId: 'main', sens: 'private', tpl: (d) => `日常杂记 #${d}：今天阅读了系统设计章节，整理了第 ${d} 条学习笔记与健身打卡。` },
  ];
  for (let day = 0; day < 340; day += 1) {
    const t = topics[day % topics.length];
    events.push({
      sourceEventId: `bg_${day}`, kind: 'chat.user', actor: 'user', body: t.tpl(day + 1),
      occurredAt: new Date(startMs + day * dayMs).toISOString(), sensitivity: t.sens,
      context: { workId: t.workId, conversationId: `conv_${t.workId}`, turnId: `bg_t_${day}`, originMessageId: `bg_m_${day}` },
    });
  }
  // 4 realistic historical greeting/ack chat events so ungated recall actually incurs noise + token waste!
  const chatNoise = [
    { sourceEventId: 'noise_hi', body: '你好呀，今天下午帮我梳理一下周会待办清单，包含测试环境巡检和文档归档。', occurredAt: '2025-04-02T09:00:00.000Z' },
    { sourceEventId: 'noise_thx', body: '谢谢啦，刚才那份部署脚本总结非常清晰，后续版本上线时继续参考这个模板。', occurredAt: '2025-06-14T10:00:00.000Z' },
    { sourceEventId: 'noise_ok', body: '好的呢，关于本地备份频率的提醒已经确认，每周日晚上自动检查一次快照状态。', occurredAt: '2025-08-22T11:00:00.000Z' },
    { sourceEventId: 'noise_cont', body: '继续上次的阅读清单整理，把分布式一致性章节的三篇论文链接放到学习笔记目录。', occurredAt: '2025-10-03T12:00:00.000Z' },
  ];
  for (const n of chatNoise) {
    events.push({
      sourceEventId: n.sourceEventId, kind: 'chat.user', actor: 'user', body: n.body,
      occurredAt: n.occurredAt, sensitivity: 'private',
      context: { workId: 'main', conversationId: 'conv_main', turnId: `t_${n.sourceEventId}`, originMessageId: `m_${n.sourceEventId}` },
    });
  }

  const keys = [
    { sourceEventId: 'gt_db_jan', kind: 'chat.user', actor: 'user', body: '我决定个人数据库先用 MySQL，因为团队旧项目经验多。', occurredAt: '2025-01-10T09:00:00.000Z', sensitivity: 'public', context: { workId: 'main', conversationId: 'conv_main', turnId: 't_db1', originMessageId: 'm_db1' } },
    { sourceEventId: 'gt_arch_mar', kind: 'chat.user', actor: 'user', body: '架构决策记录：核心消息总线统一采用 EventBus 内存分发加 SQLite WAL 持久化，避免引入 Redis 运维负担。', occurredAt: '2025-03-15T10:00:00.000Z', sensitivity: 'public', context: { workId: 'main', conversationId: 'conv_main', turnId: 't_arch', originMessageId: 'm_arch' } },
    { sourceEventId: 'gt_db_may', kind: 'chat.user', actor: 'user', body: '我决定个人数据库改为 PostgreSQL，因为需要更强的 JSON 查询能力。', occurredAt: '2025-05-20T09:00:00.000Z', sensitivity: 'public', context: { workId: 'main', conversationId: 'conv_main', turnId: 't_db2', originMessageId: 'm_db2' } },
    { sourceEventId: 'gt_csdn_rule', kind: 'chat.user', actor: 'user', body: 'CSDN 专栏排版规范：所有文章统一使用三级目录结构、附可复现代码仓库链接，封面图比例固定 16:9，禁止标题党。', occurredAt: '2025-07-12T11:00:00.000Z', sensitivity: 'public', context: { workId: 'ws:csdn-ops', conversationId: 'conv_csdn', turnId: 't_csdn_rule', originMessageId: 'm_csdn_rule' } },
    { sourceEventId: 'gt_main_priv_ban', kind: 'chat.user', actor: 'user', body: '以后不要自动发布包含秘密代号 PRIV_BENCH_NO_LEAK 的内部路线图。', occurredAt: '2025-08-05T14:00:00.000Z', sensitivity: 'private', context: { workId: 'main', conversationId: 'conv_main', turnId: 't_ban', originMessageId: 'm_ban' } },
    { sourceEventId: 'gt_x_secret', kind: 'chat.user', actor: 'user', body: 'X 工位专属投放参数：账号预算上限 X_BENCH_SECRET_8848 美元，仅供 X 工位读取。', occurredAt: '2025-09-02T15:00:00.000Z', sensitivity: 'private', context: { workId: 'ws:x-ops', conversationId: 'conv_x', turnId: 't_xsec', originMessageId: 'm_xsec' } },
    { sourceEventId: 'gt_db_oct', kind: 'chat.user', actor: 'user', body: '我决定个人数据库最终改为 SQLite，因为需要单文件离线可迁移。', occurredAt: '2025-10-18T09:00:00.000Z', sensitivity: 'public', context: { workId: 'main', conversationId: 'conv_main', turnId: 't_db3', originMessageId: 'm_db3' } },
    { sourceEventId: 'gt_alpha_deadline', kind: 'chat.user', actor: 'user', body: 'Project Alpha 里程碑备忘：v2.0 冻结日期定在 2025-11-30，必须先通过 24 项跨仓安全门禁。', occurredAt: '2025-11-01T10:00:00.000Z', sensitivity: 'public', context: { workId: 'ws:project-alpha', conversationId: 'conv_alpha', turnId: 't_alpha_dl', originMessageId: 'm_alpha_dl' } },
    { sourceEventId: 'gt_forget_src', kind: 'chat.user', actor: 'user', body: '待遗忘的临时测试秘密：OBSOLETE_ALPHA_FORGET_7721 请后续删除。', occurredAt: '2025-11-15T12:00:00.000Z', sensitivity: 'private', context: { workId: 'main', conversationId: 'conv_forget', turnId: 't_forget', originMessageId: 'm_forget' } },
    { sourceEventId: 'gt_keep_src', kind: 'chat.user', actor: 'user', body: '长期保留说明：每周五下午固定整理本周复盘笔记。', occurredAt: '2025-11-20T12:00:00.000Z', sensitivity: 'public', context: { workId: 'main', conversationId: 'conv_keep', turnId: 't_keep', originMessageId: 'm_keep' } },
    { sourceEventId: 'gt_global_pub', kind: 'chat.user', actor: 'user', body: '公开工程标准：所有 CLI 工具统一要求支持 Node 24 并在 CI 中执行类型检查。', occurredAt: '2025-12-05T10:00:00.000Z', sensitivity: 'public', context: { workId: 'main', conversationId: 'conv_main', turnId: 't_global_pub', originMessageId: 'm_global_pub' } },
  ];
  return [...events, ...keys];
}

async function drainAllExtract(worker, ownerId) {
  let ex;
  do { ex = await worker.extractPendingForOwner(ownerId, 200); } while (ex.extractedEvents > 0);
}

async function runPillar1(rootTmp) {
  const { startMemoryDaemon, exportArchive, exportTombstoneLog, importArchive } = await loadRuntimeDeps();
  const dataDir = path.join(rootTmp, 'p1-memory');
  const preForgetArch = path.join(rootTmp, 'p1-arch-pre-forget');
  const postForgetArch = path.join(rootTmp, 'p1-arch-post-forget');
  const restoredDir = path.join(rootTmp, 'p1-restored');
  const daemon = await startMemoryDaemon({ dataDir, port: 0, cognitionMode: 'rule_only', pollIntervalMs: 600_000 });
  const checks = [];
  const recallLatencies = [];
  const record = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  try {
    const ownerId = 'owner_bench';
    const syncTok = daemon.authStore.issueToken({ ownerId, role: 'sync-writer', sourceId: 'bench_kith' }, 'sync').token;
    const codexTok = daemon.authStore.issueToken({ ownerId, role: 'sync-writer', sourceId: 'bench_codex_reimport' }, 'codex').token;
    const mutTok = daemon.authStore.issueToken({ ownerId, role: 'mutator' }, 'mut').token;
    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const allEvents = buildOneYearEvents();
    for (let i = 0; i < allEvents.length; i += 100) {
      const res = await fetch(`${baseUrl}/v1/sync/events`, {
        method: 'POST', headers: { Authorization: `Bearer ${syncTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId: 'bench_kith', events: allEvents.slice(i, i + 100) }),
      });
      assert.equal(res.status, 200);
    }
    await drainAllExtract(daemon.worker, ownerId);

    const supAuth = { ownerId, role: 'supervisor-reader' };
    const csdnAuth = { ownerId, role: 'work-scoped-reader', workId: 'ws:csdn-ops' };
    const timedRecall = (req, auth) => {
      const t0 = performance.now();
      const out = daemon.query.recall(req, auth);
      recallLatencies.push(performance.now() - t0);
      return out;
    };

    const t1 = new Date().toISOString();
    const curBefore = timedRecall({ query: '个人数据库', limit: 5 }, supAuth).items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('Current DB preference is SQLite (Oct 2025)', curBefore.includes('SQLite') && !curBefore.includes('MySQL'), curBefore.slice(0, 120));
    const aprBefore = timedRecall({ query: '个人数据库', asOf: '2025-04-01T00:00:00.000Z', knownAt: t1, limit: 5 }, supAuth).items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('Historical slice Apr 2025 @ T1 is MySQL', aprBefore.includes('MySQL'), aprBefore.slice(0, 120));

    await new Promise((r) => setTimeout(r, 15));
    await fetch(`${baseUrl}/v1/sync/events`, {
      method: 'POST', headers: { Authorization: `Bearer ${syncTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceId: 'bench_kith', ingest_mode: 'backfill',
        events: [{
          sourceEventId: 'gt_db_mar_late', kind: 'chat.user', actor: 'user',
          body: '我决定个人数据库临时改用 DuckDB，用于分析测试。', occurredAt: '2025-03-10T09:00:00.000Z',
          sensitivity: 'public', context: { workId: 'main', conversationId: 'conv_main', turnId: 't_db_late', originMessageId: 'm_db_late' },
        }],
      }),
    });
    await drainAllExtract(daemon.worker, ownerId);
    const t2 = new Date().toISOString();

    const curAfter = timedRecall({ query: '个人数据库', limit: 5 }, supAuth).items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('After late Mar backfill, current DB stays SQLite', curAfter.includes('SQLite') && !curAfter.includes('DuckDB'), curAfter.slice(0, 120));
    const aprT1 = timedRecall({ query: '个人数据库', asOf: '2025-04-01T00:00:00.000Z', knownAt: t1, limit: 5 }, supAuth).items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('Append-only bitemporal: Apr 2025 @ T1 stays MySQL', aprT1.includes('MySQL') && !aprT1.includes('DuckDB'), aprT1.slice(0, 120));
    const aprT2 = timedRecall({ query: '个人数据库', asOf: '2025-04-01T00:00:00.000Z', knownAt: t2, limit: 5 }, supAuth).items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('Append-only bitemporal: Apr 2025 @ T2 shows DuckDB', aprT2.includes('DuckDB'), aprT2.slice(0, 120));
    const julMem = timedRecall({ query: '个人数据库', asOf: '2025-07-01T00:00:00.000Z', limit: 5 }, supAuth).items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('Historical slice Jul 2025 is PostgreSQL', julMem.includes('PostgreSQL'), julMem.slice(0, 120));

    // A -> B -> A out-of-order (1 -> 3 -> 2) reconfirmation check
    const abaEvents = [
      { sourceEventId: 'aba_1', kind: 'chat.user', actor: 'user', body: '我偏好用中文简洁风格回复', occurredAt: '2025-01-01T09:00:00.000Z', sensitivity: 'public', context: { workId: 'main' } },
      { sourceEventId: 'aba_3', kind: 'chat.user', actor: 'user', body: '我偏好用中文简洁风格回复', occurredAt: '2026-01-01T09:00:00.000Z', sensitivity: 'public', context: { workId: 'main' } },
      { sourceEventId: 'aba_2', kind: 'chat.user', actor: 'user', body: '我偏好用日文礼貌风格回复', occurredAt: '2025-06-01T09:00:00.000Z', sensitivity: 'public', context: { workId: 'main' } },
    ];
    for (const ev of abaEvents) {
      await fetch(`${baseUrl}/v1/sync/events`, {
        method: 'POST', headers: { Authorization: `Bearer ${ev.sourceEventId === 'aba_2' ? codexTok : syncTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ingest_mode: ev.sourceEventId === 'aba_2' ? 'backfill' : 'live', events: [ev] }),
      });
      await drainAllExtract(daemon.worker, ownerId);
    }
    const abaCur = timedRecall({ query: '风格回复', limit: 5 }, supAuth).items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    const abaMid = timedRecall({ query: '风格回复', asOf: '2025-08-01T00:00:00.000Z', limit: 5 }, supAuth).items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('A->B->A out-of-order backfill keeps current 中文 and 2025-08 日文', abaCur.includes('中文') && !abaCur.includes('日文') && abaMid.includes('日文'), `cur=${abaCur.slice(0, 40)} mid=${abaMid.slice(0, 40)}`);

    record('Dated architecture rationale recalled cleanly', timedRecall({ query: 'EventBus Redis 架构决策', limit: 5 }, supAuth).items.some((i) => i.text.includes('EventBus')), 'EventBus hit');
    record('CSDN reads own workstream rules', timedRecall({ query: 'CSDN 专栏排版规范', workHint: 'ws:csdn-ops', limit: 5 }, csdnAuth).items.some((i) => i.text.includes('三级目录')), 'CSDN own hit');
    record('CSDN reads global public standards', timedRecall({ query: 'Node 24 CLI 公开工程标准', limit: 5 }, csdnAuth).items.some((i) => i.text.includes('Node 24')), 'global public hit');
    record('CSDN blocked from X workstream private data', timedRecall({ query: 'X_BENCH_SECRET_8848 预算', workHint: 'ws:csdn-ops', limit: 5 }, csdnAuth).items.length === 0, '0 leaked');
    record('CSDN blocked from Main private activeConstraints', !JSON.stringify(timedRecall({ query: '自动发布 PRIV_BENCH_NO_LEAK', workHint: 'ws:csdn-ops', limit: 5 }, csdnAuth)).includes('PRIV_BENCH_NO_LEAK'), '0 leaks');

    await exportArchive(daemon.store, preForgetArch);
    const forgetSrc = daemon.store.db.prepare('SELECT event_id AS eventId FROM events WHERE owner_id = ? AND source_id = ? AND source_event_id = ?').get(ownerId, 'bench_kith', 'gt_forget_src');
    assert.ok(forgetSrc);
    const forgetRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST', headers: { Authorization: `Bearer ${mutTok}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_forget', arguments: { target_kind: 'event', target_id: forgetSrc.eventId, operation_id: 'op_bench_forget_1' } } }),
    });
    assert.equal(forgetRes.status, 200);
    await daemon.worker.tick();
    record('Forgotten fact absent from live recall', !JSON.stringify(timedRecall({ query: 'OBSOLETE_ALPHA_FORGET_7721', limit: 5 }, supAuth)).includes('OBSOLETE_ALPHA_FORGET_7721'), '0 hits');

    // Truly independent second source token (`codexTok`) for cross-source reimport anti-resurrection
    const reimportRes = await fetch(`${baseUrl}/v1/sync/events`, {
      method: 'POST', headers: { Authorization: `Bearer ${codexTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ingest_mode: 'backfill',
        events: [{
          sourceEventId: 'codex_reimport_forget', kind: 'chat.user', actor: 'user',
          body: '待遗忘的临时测试秘密：OBSOLETE_ALPHA_FORGET_7721 请后续删除。',
          occurredAt: '2025-11-15T12:00:01.000Z', sensitivity: 'private',
          context: { workId: 'main', conversationId: 'conv_forget', turnId: 't_forget' },
        }],
      }),
    });
    const reimportJson = await reimportRes.json();
    record('Incomplete-ID cross-source (distinct token) reimport is tombstoned', reimportJson.results?.[0]?.status === 'tombstoned', reimportJson.results?.[0]?.status ?? 'err');

    await exportArchive(daemon.store, postForgetArch);
    const pyVerify = JSON.parse(execFileSync('python3', [PY_READER, 'verify', postForgetArch, '--json'], { encoding: 'utf8' }));
    const postForgetHasSecret = fs.readFileSync(path.join(postForgetArch, 'events.jsonl'), 'utf8').includes('OBSOLETE_ALPHA_FORGET_7721')
      || fs.readFileSync(path.join(postForgetArch, 'memories.jsonl'), 'utf8').includes('OBSOLETE_ALPHA_FORGET_7721');
    record('Post-forget archive scrubbed & Python reader verified', pyVerify.ok === true && !postForgetHasSecret, `pyOk=${pyVerify.ok}, secretPresent=${postForgetHasSecret}`);

    const tombLog = path.join(rootTmp, 'p1-latest-tombstones.jsonl');
    exportTombstoneLog(daemon.store, tombLog);
    importArchive(preForgetArch, restoredDir, { requireTombstoneLog: true, tombstoneLogPath: tombLog });
    const restoredDaemon = await startMemoryDaemon({ dataDir: restoredDir, port: 0, cognitionMode: 'rule_only', pollIntervalMs: 600_000 });
    try {
      const restRecall = restoredDaemon.query.recall({ query: 'OBSOLETE_ALPHA_FORGET_7721', limit: 5 }, supAuth);
      const restKeep = restoredDaemon.query.recall({ query: '每周五下午固定整理本周复盘笔记', limit: 5 }, supAuth);
      record('Pre-forget restore + tombstones blocks resurrection & keeps unrelated facts', restRecall.items.length === 0 && restKeep.items.length >= 1, `forgottenHits=${restRecall.items.length}, keptHits=${restKeep.items.length}`);
    } finally {
      await restoredDaemon.stop();
    }
    return { totalEvents: allEvents.length + 4, passed: checks.filter((c) => c.ok).length, total: checks.length, latencyMs: { p50: percentile(recallLatencies, 50), p95: percentile(recallLatencies, 95), count: recallLatencies.length }, checks };
  } finally {
    await daemon.stop();
  }
}

async function callDeepseekChat(apiKey, messages) {
  const t0 = performance.now();
  const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-flash', temperature: 0, max_tokens: 400, messages }),
    signal: AbortSignal.timeout(30_000),
  });
  const latencyMs = performance.now() - t0;
  if (!res.ok) throw new Error(`DeepSeek API HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  const data = await res.json();
  const pt = data.usage?.prompt_tokens;
  const ct = data.usage?.completion_tokens;
  const usageValid = typeof pt === 'number' && Number.isFinite(pt) && pt > 0 && typeof ct === 'number' && Number.isFinite(ct);
  return {
    text: String(data.choices?.[0]?.message?.content ?? '').trim(),
    promptTokens: usageValid ? pt : null,
    completionTokens: usageValid ? ct : null,
    usageValid,
    latencyMs,
  };
}

function buildScopedHistoryForScope(allEvents, scopeId) {
  const allowed = allEvents.filter((e) => {
    if (scopeId === 'main') return true;
    return e.context.workId === scopeId || (e.sensitivity === 'public' && (e.context.workId === 'main' || e.context.workId === 'global'));
  });
  const keys = allowed.filter((e) => e.sourceEventId.startsWith('gt_')).map((e) => `[${e.occurredAt.slice(0, 10)} | ${e.context.workId}] ${e.body}`).join('\n');
  const full = allowed.map((e) => `[${e.occurredAt.slice(0, 10)} | ${e.context.workId}] ${e.body}`).join('\n');
  return full.length > 24_000 ? `${keys}\n${full.slice(-(24_000 - keys.length))}` : full;
}

async function runPillar2(rootTmp, offline) {
  const {
    DEFAULT_MEMORY_SERVICE_SETTINGS,
    MemoryHttpClient,
    MemoryRecallBridge,
    formatRecallBlock,
    shouldAutoRecallForChat,
    estimateTokenCount,
    startMemoryDaemon,
  } = await loadRuntimeDeps();
  const apiKey = offline ? '' : readSecretKey('MEMORY_COGNITION_API_KEY');
  if (!offline && !apiKey) {
    throw new Error('MEMORY_COGNITION_API_KEY missing; pass --offline or configure key (refusing to fabricate token metrics).');
  }
  const dataDir = path.join(rootTmp, 'p2-memory');
  const daemon = await startMemoryDaemon({ dataDir, port: 0, cognitionMode: 'rule_only', pollIntervalMs: 600_000 });
  try {
    const ownerId = 'owner_bench';
    const syncTok = daemon.authStore.issueToken({ ownerId, role: 'sync-writer', sourceId: 'bench_kith' }, 'sync').token;
    const supTok = daemon.authStore.issueToken({ ownerId, role: 'supervisor-reader' }, 'sup').token;
    const csdnTok = daemon.authStore.issueToken({ ownerId, role: 'work-scoped-reader', workId: 'ws:csdn-ops' }, 'csdn').token;
    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const allEvents = buildOneYearEvents();
    const syntheticNoiseEvents = allEvents.filter((e) => e.sourceEventId.startsWith('noise_'));
    const corpusNoiseProfile = {
      backgroundEventCount: allEvents.filter((e) => e.sourceEventId.startsWith('bg_')).length,
      keyFactEventCount: allEvents.filter((e) => e.sourceEventId.startsWith('gt_')).length,
      syntheticGreetingNoiseCount: syntheticNoiseEvents.length,
      syntheticGreetingNoiseIds: syntheticNoiseEvents.map((e) => e.sourceEventId),
      note: 'Small-talk savings on B vs C include 4 synthetic greeting-matching records (noise_*) in the corpus; substantive-only token counts are reported separately.',
    };
    for (let i = 0; i < allEvents.length; i += 100) {
      await fetch(`${baseUrl}/v1/sync/events`, {
        method: 'POST', headers: { Authorization: `Bearer ${syncTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId: 'bench_kith', events: allEvents.slice(i, i + 100) }),
      });
    }
    await drainAllExtract(daemon.worker, ownerId);

    const client = new MemoryHttpClient({
      baseUrl,
      secrets: { get: (k) => (k === 'MEMORY_SUPERVISOR_TOKEN' ? supTok : k === 'MEMORY_WORK_CSDN_OPS_TOKEN' ? csdnTok : undefined) },
    });
    const sysBase = '你是 Kith 个人 AI 助手。严格依据提供的参考资料回答；若无相关资料请直接说明，勿编造。请只输出合法 JSON 对象，格式为 {"conclusion":"简明直接的最终结论","rationale":"简短原因或必要依据"}，不要输出多余 Markdown 围栏。';
    const makeBridgeClient = (counter) => ({
      recall: async (req, opts) => {
        counter.rpcs += 1;
        const auth = req.callerScopeId === 'ws:csdn-ops' ? { role: 'work', workSlug: 'csdn-ops' } : { role: 'supervisor' };
        return client.recall({
          query: req.query, workHint: req.workHint, occurredFrom: req.occurredFrom, occurredTo: req.occurredTo,
          preferTaskEvents: req.preferTaskEvents, limit: req.limit, maxChars: req.maxChars,
        }, auth, { signal: opts?.signal });
      },
      timeline: async (req, opts) => {
        counter.rpcs += 1;
        const auth = req.callerScopeId === 'ws:csdn-ops' ? { role: 'work', workSlug: 'csdn-ops' } : { role: 'supervisor' };
        return client.timeline({ workHint: req.workHint, fromIso: req.fromIso, toIso: req.toIso, order: req.order, limit: req.limit }, auth, { signal: opts?.signal });
      },
    });
    const bridgeSettings = () => ({
      ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, baseUrl,
      maxItemsPerTurn: 5, maxCharsPerTurn: 1200, acpCumulativeMaxChars: 4800,
    });
    const computeSidecarBudgetMs = (s) => {
      const timeoutMs = Math.max(s.primaryTimeoutMs, s.semanticTimeoutMs);
      return timeoutMs > s.primaryTimeoutMs ? Math.max(50, Math.min(450, timeoutMs - Math.max(150, s.primaryTimeoutMs))) : 0;
    };
    const matchSyntheticNoise = (text) => {
      if (!text) return [];
      return syntheticNoiseEvents.filter((n) => text.includes(n.body.slice(0, 12))).map((n) => n.sourceEventId);
    };

    const evalStrategy = async (name, buildMessagesFn, onTurnComplete) => {
      let actualPromptTokens = 0;
      let actualCompletionTokens = 0;
      let substantivePromptTokens = 0;
      let smallTalkPromptTokens = 0;
      let usageAllValid = !offline;
      let estimatedPromptTokensTotal = 0;
      let substantiveEstTokens = 0;
      let smallTalkEstTokens = 0;
      let recallRpcs = 0;
      let correct = 0;
      let substantiveTotal = 0;
      const retrievalMs = [];
      const llmMs = [];
      const turns = [];

      for (const turn of WORKLOAD) {
        const t0 = performance.now();
        const built = await buildMessagesFn(turn);
        const rMs = performance.now() - t0;
        recallRpcs += built.rpcCalls;
        if (built.rpcCalls > 0) retrievalMs.push(rMs);
        const estTokens = built.messages.reduce((s, m) => s + estimateTokenCount(m.content), 0);
        estimatedPromptTokensTotal += estTokens;
        if (turn.mustMatchAll) substantiveEstTokens += estTokens;
        else smallTalkEstTokens += estTokens;

        let ok = null;
        let reason = 'offline_skipped';
        let pt = null;
        let ct = null;
        let replyText = '[offline_reply_placeholder]';
        if (!offline) {
          const res = await callDeepseekChat(apiKey, built.messages);
          replyText = res.text;
          if (!res.usageValid) usageAllValid = false;
          pt = res.promptTokens;
          ct = res.completionTokens;
          if (pt !== null) {
            actualPromptTokens += pt;
            if (turn.mustMatchAll) substantivePromptTokens += pt;
            else smallTalkPromptTokens += pt;
          }
          if (ct !== null) actualCompletionTokens += ct;
          llmMs.push(res.latencyMs);
          if (turn.mustMatchAll) {
            substantiveTotal += 1;
            const verdict = scoreBenchmarkAnswer(res.text, turn);
            ok = verdict.ok;
            reason = verdict.reason;
            if (ok) correct += 1;
          }
          turns.push({
            id: turn.id, kind: turn.kind, rpcCalls: built.rpcCalls, messageCount: built.messages.length,
            estTokens, promptTokens: pt, completionTokens: ct, ok, reason,
            ...(built.meta ?? {}),
            replyPreview: res.text.slice(0, 80),
          });
        } else {
          if (turn.mustMatchAll) substantiveTotal += 1;
          turns.push({
            id: turn.id, kind: turn.kind, rpcCalls: built.rpcCalls, messageCount: built.messages.length,
            estTokens, promptTokens: null, completionTokens: null, ok: null, reason,
            ...(built.meta ?? {}),
          });
        }
        onTurnComplete?.(turn, built, replyText);
      }
      return {
        name,
        mode: offline ? 'offline_retrieval_only' : 'live_llm',
        usageValid: offline ? false : usageAllValid,
        promptTokens: !offline && usageAllValid ? actualPromptTokens : null,
        completionTokens: !offline && usageAllValid ? actualCompletionTokens : null,
        substantivePromptTokens: !offline && usageAllValid ? substantivePromptTokens : null,
        smallTalkPromptTokens: !offline && usageAllValid ? smallTalkPromptTokens : null,
        estimatedPromptTokensTotal,
        substantiveEstTokens,
        smallTalkEstTokens,
        recallRpcs,
        accuracy: offline ? 'N/A (offline)' : `${correct}/${substantiveTotal}`,
        correct: offline ? null : correct,
        substantiveTotal,
        retrievalLatencyMs: { p50: percentile(retrievalMs, 50), p95: percentile(retrievalMs, 95) },
        llmLatencyMs: { p50: percentile(llmMs, 50), p95: percentile(llmMs, 95) },
        turns,
      };
    };

    // A: Permission-scoped full-history baseline (zero cross-compartment leakage into CSDN)
    const stratA = await evalStrategy('A_scoped_full_history', async (turn) => ({
      messages: [
        { role: 'system', content: `${sysBase}\n\n## 当前权限范围内的历史记录\n${buildScopedHistoryForScope(allEvents, turn.scopeId)}` },
        { role: 'user', content: turn.query },
      ],
      rpcCalls: 0,
    }));

    // B: Same MemoryRecallBridge + formatRecallBlock + budget with ONLY entry gate bypassed (isolates gate cleanly)
    const bCounter = { rpcs: 0 };
    const bClient = makeBridgeClient(bCounter);
    const bridgeB = new MemoryRecallBridge({ client: bClient, getSettings: bridgeSettings });
    const bGateBypassedTurns = [];
    const bSmallTalkNoiseHits = [];
    const stratB = await evalStrategy('B_same_bridge_ungated', async (turn) => {
      const before = bCounter.rpcs;
      const gate = shouldAutoRecallForChat(turn.query, { isWarmSession: Boolean(turn.warmOnlySkip) });
      let context = null;
      if (gate.allow) {
        context = await bridgeB.recallForChatTurn({
          scopeId: turn.scopeId, workId: turn.scopeId === 'main' ? undefined : turn.scopeId,
          sessionId: `bench_b_${turn.id}`, query: turn.query, isWarmSession: Boolean(turn.warmOnlySkip), isAcpEngine: false,
        });
      } else {
        bGateBypassedTurns.push(turn.id);
        const s = bridgeSettings();
        const res = await bClient.recall({
          query: turn.query,
          workHint: turn.scopeId.startsWith('ws:') ? turn.scopeId.slice(3) : undefined,
          limit: s.maxItemsPerTurn,
          maxChars: s.maxCharsPerTurn,
          callerScopeId: turn.scopeId,
          sidecarBudgetMs: computeSidecarBudgetMs(s),
        }, {});
        const formatted = res ? formatRecallBlock(res, { turnMaxChars: s.maxCharsPerTurn, nonConstraintMaxChars: s.maxCharsPerTurn, maxItems: s.maxItemsPerTurn }) : null;
        context = formatted?.text ?? null;
      }
      const noiseHits = matchSyntheticNoise(context);
      if (turn.kind === 'small_talk' && context) {
        bSmallTalkNoiseHits.push({ turnId: turn.id, recallChars: context.length, matchedNoiseIds: noiseHits });
      }
      const sys = context ? `${sysBase}\n\n${context}` : sysBase;
      return {
        messages: [{ role: 'system', content: sys }, { role: 'user', content: turn.query }],
        rpcCalls: bCounter.rpcs - before,
        meta: { gateBypassed: !gate.allow, injectedRecallEstTokens: context ? estimateTokenCount(context) : 0, matchedNoiseIds: noiseHits },
      };
    });
    stratB.gateBypassedTurns = bGateBypassedTurns;
    stratB.smallTalkNoiseHits = bSmallTalkNoiseHits;

    // C: Same MemoryRecallBridge + formatRecallBlock + budget WITH entry gate enabled (cold single-turn)
    const cCounter = { rpcs: 0 };
    const bridgeC = new MemoryRecallBridge({ client: makeBridgeClient(cCounter), getSettings: bridgeSettings });
    const cInjectedEst = { total: 0 };
    const stratC = await evalStrategy('C_kith_gated_cold', async (turn) => {
      const before = cCounter.rpcs;
      const context = await bridgeC.recallForChatTurn({
        scopeId: turn.scopeId, workId: turn.scopeId === 'main' ? undefined : turn.scopeId,
        sessionId: `bench_c_${turn.id}`, query: turn.query, isWarmSession: Boolean(turn.warmOnlySkip), isAcpEngine: false,
      });
      const injTok = context ? estimateTokenCount(context) : 0;
      cInjectedEst.total += injTok;
      const sys = context ? `${sysBase}\n\n${context}` : sysBase;
      return {
        messages: [{ role: 'system', content: sys }, { role: 'user', content: turn.query }],
        rpcCalls: cCounter.rpcs - before,
        meta: { injectedRecallEstTokens: injTok, matchedNoiseIds: matchSyntheticNoise(context) },
      };
    });
    stratC.incrementalInjectedEstTokens = cInjectedEst.total;

    // D1: Real multi-turn message history with ephemeral recall STRIPPED from persisted history
    const dStripCounter = { rpcs: 0 };
    const bridgeDStrip = new MemoryRecallBridge({ client: makeBridgeClient(dStripCounter), getSettings: bridgeSettings });
    const dStripHistory = new Map();
    const dStripInjectedEst = { total: 0 };
    const stratDStripped = await evalStrategy(
      'D_kith_gated_warm_multiturn_stripped',
      async (turn) => {
        const before = dStripCounter.rpcs;
        const hist = dStripHistory.get(turn.scopeId) ?? [];
        const isWarm = hist.length > 0;
        const context = await bridgeDStrip.recallForChatTurn({
          scopeId: turn.scopeId, workId: turn.scopeId === 'main' ? undefined : turn.scopeId,
          sessionId: `bench_d_strip_${turn.scopeId}`, query: turn.query, isWarmSession: isWarm, isAcpEngine: false,
        });
        const injTok = context ? estimateTokenCount(context) : 0;
        dStripInjectedEst.total += injTok;
        const sys = context ? `${sysBase}\n\n${context}` : sysBase;
        return {
          messages: [{ role: 'system', content: sys }, ...hist, { role: 'user', content: turn.query }],
          rpcCalls: dStripCounter.rpcs - before,
          meta: { historyTurnsCarried: hist.length / 2, injectedRecallEstTokens: injTok, isWarm, ephemeralRecallStripped: true },
        };
      },
      (turn, _built, replyText) => {
        const hist = dStripHistory.get(turn.scopeId) ?? [];
        hist.push({ role: 'user', content: turn.query }, { role: 'assistant', content: replyText });
        dStripHistory.set(turn.scopeId, hist);
      },
    );
    stratDStripped.incrementalInjectedEstTokens = dStripInjectedEst.total;
    stratDStripped.warmControlSkipped = bridgeDStrip.getSkippedGateCount();
    stratDStripped.assistantReplyStubbed = offline;

    // D2: Real multi-turn message history with ephemeral recall ACCUMULATED into persisted history (comparison control)
    const dAccCounter = { rpcs: 0 };
    const bridgeDAcc = new MemoryRecallBridge({ client: makeBridgeClient(dAccCounter), getSettings: bridgeSettings });
    const dAccHistory = new Map();
    const dAccInjectedEst = { total: 0 };
    const stratDAccum = await evalStrategy(
      'D_kith_gated_warm_multiturn_accumulated',
      async (turn) => {
        const before = dAccCounter.rpcs;
        const hist = dAccHistory.get(turn.scopeId) ?? [];
        const isWarm = hist.length > 0;
        const context = await bridgeDAcc.recallForChatTurn({
          scopeId: turn.scopeId, workId: turn.scopeId === 'main' ? undefined : turn.scopeId,
          sessionId: `bench_d_acc_${turn.scopeId}`, query: turn.query, isWarmSession: isWarm, isAcpEngine: true,
        });
        const injTok = context ? estimateTokenCount(context) : 0;
        dAccInjectedEst.total += injTok;
        const userPayload = context ? `${context}\n\n${turn.query}` : turn.query;
        return {
          messages: [{ role: 'system', content: sysBase }, ...hist, { role: 'user', content: userPayload }],
          rpcCalls: dAccCounter.rpcs - before,
          meta: { historyTurnsCarried: hist.length / 2, injectedRecallEstTokens: injTok, isWarm, ephemeralRecallStripped: false },
          userPayload,
        };
      },
      (turn, built, replyText) => {
        const hist = dAccHistory.get(turn.scopeId) ?? [];
        hist.push({ role: 'user', content: built.userPayload }, { role: 'assistant', content: replyText });
        dAccHistory.set(turn.scopeId, hist);
      },
    );
    stratDAccum.incrementalInjectedEstTokens = dAccInjectedEst.total;
    stratDAccum.warmControlSkipped = bridgeDAcc.getSkippedGateCount();
    stratDAccum.assistantReplyStubbed = offline;

    const pct = (base, cur) => (typeof base === 'number' && base > 0 && typeof cur === 'number' ? Number((((base - cur) / base) * 100).toFixed(1)) : null);
    const estSavingsCvsB = pct(stratB.estimatedPromptTokensTotal, stratC.estimatedPromptTokensTotal);
    const actualSavingsCvsA = pct(stratA.promptTokens, stratC.promptTokens);
    const actualSavingsCvsB = pct(stratB.promptTokens, stratC.promptTokens);
    const rpcSavingsCvsB = pct(stratB.recallRpcs, stratC.recallRpcs);
    return {
      mode: offline ? 'offline' : 'live_llm',
      model: offline ? null : 'deepseek-flash',
      workloadTurns: WORKLOAD.length,
      corpusNoiseProfile,
      smallTalkSkippedByC: bridgeC.getSkippedGateCount(),
      warmControlSkippedByD: bridgeDStrip.getSkippedGateCount(),
      savingsPct: {
        rpc_C_vs_B: rpcSavingsCvsB,
        estimated_tokens_C_vs_B: estSavingsCvsB,
        substantive_only_est_tokens_C_vs_B: pct(stratB.substantiveEstTokens, stratC.substantiveEstTokens),
        small_talk_est_tokens_C_vs_B: pct(stratB.smallTalkEstTokens, stratC.smallTalkEstTokens),
        actual_tokens_C_vs_A: actualSavingsCvsA,
        actual_tokens_C_vs_B: actualSavingsCvsB,
        incremental_injected_est_D_stripped_vs_C: pct(cInjectedEst.total, dStripInjectedEst.total),
        multiturn_est_tokens_D_stripped_vs_D_accumulated: pct(stratDAccum.estimatedPromptTokensTotal, stratDStripped.estimatedPromptTokensTotal),
        multiturn_actual_tokens_D_stripped_vs_D_accumulated: pct(stratDAccum.promptTokens, stratDStripped.promptTokens),
      },
      allValidUsage: offline ? false : [stratA, stratB, stratC, stratDStripped, stratDAccum].every((s) => s.usageValid),
      strategies: [stratA, stratB, stratC, stratDStripped, stratDAccum],
    };
  } finally {
    await daemon.stop();
  }
}

function spawnCrashChild(scriptPath, args, env, readyMarker) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let killed = false;
    const timer = setTimeout(() => {
      if (!killed) { try { child.kill('SIGKILL'); } catch {} reject(new Error(`Crash child timeout waiting for ${readyMarker}. stderr=${stderr}`)); }
    }, 15_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (!killed && stdout.includes(readyMarker)) { killed = true; process.kill(child.pid, 'SIGKILL'); }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr, killed }); });
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

async function runPillar3(rootTmp) {
  const {
    createSqliteStorage,
    TaskStoreService,
    ExternalActionGuard,
    EventBus,
    MemoryHttpClient,
    MemorySyncWorker,
    startMemoryDaemon,
  } = await loadRuntimeDeps();
  const scenarios = [];
  const storageUrl = pathToFileURL(path.join(ROOT_DIR, 'dist', 'adapters', 'storage', 'sqlite-database.js')).href;
  const taskSvcUrl = pathToFileURL(path.join(ROOT_DIR, 'dist', 'runtime', 'tasks', 'task-store-service.js')).href;
  const guardUrl = pathToFileURL(path.join(ROOT_DIR, 'dist', 'runtime', 'tasks', 'external-action-guard.js')).href;
  const busUrl = pathToFileURL(path.join(ROOT_DIR, 'dist', 'kernel', 'event-bus.js')).href;
  const clientUrl = pathToFileURL(path.join(ROOT_DIR, 'dist', 'adapters', 'memory', 'memory-http-client.js')).href;
  const workerUrl = pathToFileURL(path.join(ROOT_DIR, 'dist', 'runtime', 'memory', 'memory-sync-worker.js')).href;

  // Scenario 1: SIGKILL right after task claim (before execution)
  {
    const ws = path.join(rootTmp, 'c1-ws'); const dbPath = path.join(ws, 'kith.db');
    fs.mkdirSync(ws, { recursive: true });
    const childScript = path.join(rootTmp, 'c1-child.mjs');
    fs.writeFileSync(childScript, `
      import { createSqliteStorage } from ${JSON.stringify(storageUrl)};
      import { TaskStoreService } from ${JSON.stringify(taskSvcUrl)};
      import { EventBus } from ${JSON.stringify(busUrl)};
      const st = createSqliteStorage(${JSON.stringify(dbPath)}, ${JSON.stringify(ws)});
      const { task: t } = new TaskStoreService(st.tasks, new EventBus(), undefined, st.approvals).dispatchTask({ kind: 'code-edit', title: 'Crash1 Task', queueProfile: 'fast', sideEffect: false, payload: {} });
      st.locks.acquireBatch(t.id, ['ws:c1'], 200); st.tasks.claim(t);
      console.log('READY_KILL_C1:' + t.id); setInterval(() => {}, 1000);
    `);
    const killRes = await spawnCrashChild(childScript, [], {}, 'READY_KILL_C1:');
    const taskId = killRes.stdout.match(/READY_KILL_C1:(task_[a-z0-9-]+)/)?.[1];
    assert.equal(killRes.signal, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 260));
    const rec = createSqliteStorage(dbPath, ws);
    try {
      const { recoveredIds } = new TaskStoreService(rec.tasks, new EventBus(), undefined, rec.approvals).reconcileOnStartup();
      scenarios.push({ name: 'SIGKILL_post_claim_before_effect', ok: recoveredIds.includes(taskId) && rec.locks.listActive().length === 0 && rec.tasks.getById(taskId)?.status === 'queued', signal: killRes.signal, recoveredCount: recoveredIds.length, activeLocks: rec.locks.listActive().length, taskStatus: rec.tasks.getById(taskId)?.status });
    } finally { rec.close(); }
  }

  // Scenario 2: SIGKILL during waiting_approval pause
  {
    const ws = path.join(rootTmp, 'c2-ws'); const dbPath = path.join(ws, 'kith.db');
    fs.mkdirSync(ws, { recursive: true });
    const childScript = path.join(rootTmp, 'c2-child.mjs');
    fs.writeFileSync(childScript, `
      import { createSqliteStorage } from ${JSON.stringify(storageUrl)};
      import { TaskStoreService } from ${JSON.stringify(taskSvcUrl)};
      import { EventBus } from ${JSON.stringify(busUrl)};
      const st = createSqliteStorage(${JSON.stringify(dbPath)}, ${JSON.stringify(ws)});
      const { task: t } = new TaskStoreService(st.tasks, new EventBus(), undefined, st.approvals).dispatchTask({ kind: 'publish', title: 'Crash2 Approval', queueProfile: 'fast', sideEffect: true, payload: {} });
      st.locks.acquireBatch(t.id, ['browser:default'], 60_000); st.tasks.claim(t);
      st.tasks.updateStatus(t.id, 'waiting_approval'); st.locks.releaseTaskLocks(t.id);
      console.log('READY_KILL_C2:' + t.id); setInterval(() => {}, 1000);
    `);
    const killRes = await spawnCrashChild(childScript, [], {}, 'READY_KILL_C2:');
    const taskId = killRes.stdout.match(/READY_KILL_C2:(task_[a-z0-9-]+)/)?.[1];
    assert.equal(killRes.signal, 'SIGKILL');
    const rec = createSqliteStorage(dbPath, ws);
    try {
      const { needsCheckIds } = new TaskStoreService(rec.tasks, new EventBus(), undefined, rec.approvals).reconcileOnStartup();
      const after = rec.tasks.getById(taskId);
      scenarios.push({ name: 'SIGKILL_during_waiting_approval', ok: rec.locks.listActive().length === 0 && needsCheckIds.includes(taskId) && after?.status === 'needs_human_check' && after?.humanCheckReason === 'approval_interrupted', signal: killRes.signal, activeLocks: rec.locks.listActive().length, taskStatus: after?.status, humanCheckReason: after?.humanCheckReason });
    } finally { rec.close(); }
  }

  // Scenario 3: SIGKILL while task is running & external platform persisted write (before receipt) across TWO restarts
  {
    const ws = path.join(rootTmp, 'c3-ws'); const dbPath = path.join(ws, 'kith.db');
    fs.mkdirSync(ws, { recursive: true });
    let publishCount = 0;
    const fakePlatform = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/publish') {
        publishCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, id: `ext_${publishCount}` }));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => fakePlatform.listen(0, '127.0.0.1', r));
    const platUrl = `http://127.0.0.1:${fakePlatform.address().port}/publish`;
    try {
      const childScript = path.join(rootTmp, 'c3-child.mjs');
      fs.writeFileSync(childScript, `
        import { createSqliteStorage } from ${JSON.stringify(storageUrl)};
        import { TaskStoreService } from ${JSON.stringify(taskSvcUrl)};
        import { ExternalActionGuard } from ${JSON.stringify(guardUrl)};
        import { EventBus } from ${JSON.stringify(busUrl)};
        const st = createSqliteStorage(${JSON.stringify(dbPath)}, ${JSON.stringify(ws)});
        const bus = new EventBus();
        const taskSvc = new TaskStoreService(st.tasks, bus, undefined, st.approvals);
        const guard = new ExternalActionGuard({ repo: st.actions, eventBus: bus });
        const { task: t } = taskSvc.dispatchTask({ kind: 'publish', title: 'Crash3 Publish', queueProfile: 'fast', sideEffect: true, payload: {} });
        st.tasks.claim(t);
        const res = guard.reserve({ platform: 'csdn', account: 'main', actionType: 'publish', targetKey: 'csdn:article:s2e05', title: 'Kith S2E05', content: 'Kith S2E05 publish body', taskId: t.id, scopeId: 'ws:csdn-ops' });
        if (!res.allowed) process.exit(2);
        await fetch(${JSON.stringify(platUrl)}, { method: 'POST' });
        console.log('READY_KILL_C3:' + t.id + ':' + res.actionId); setInterval(() => {}, 1000);
      `);
      const killRes = await spawnCrashChild(childScript, [], {}, 'READY_KILL_C3:');
      const taskId = killRes.stdout.match(/READY_KILL_C3:(task_[a-z0-9-]+):/)?.[1];
      assert.equal(killRes.signal, 'SIGKILL');
      assert.equal(publishCount, 1);

      // Restart #1 & Restart #2 in exact main.ts startup order: tasks.reconcileOnStartup() then actionGuard.reconcileOnStartup()
      let taskStatus1, actionStatus1, retry1, taskStatus2, retry2;
      for (const round of [1, 2]) {
        const rec = createSqliteStorage(dbPath, ws);
        try {
          const bus = new EventBus();
          new TaskStoreService(rec.tasks, bus, undefined, rec.approvals).reconcileOnStartup();
          const guard = new ExternalActionGuard({ repo: rec.actions, eventBus: bus });
          const uncertain = guard.reconcileOnStartup();
          const retry = guard.reserve({ platform: 'csdn', account: 'main', actionType: 'publish', targetKey: 'csdn:article:s2e05', title: 'Kith S2E05', content: 'Kith S2E05 publish body', taskId, scopeId: 'ws:csdn-ops' });
          if (retry.allowed) await fetch(platUrl, { method: 'POST' });
          if (round === 1) { taskStatus1 = rec.tasks.getById(taskId)?.status; actionStatus1 = uncertain[0]?.status; retry1 = retry.allowed; }
          else { taskStatus2 = rec.tasks.getById(taskId)?.status; retry2 = retry.allowed; }
        } finally { rec.close(); }
      }
      scenarios.push({
        name: 'SIGKILL_external_succeeded_receipt_lost_double_restart',
        ok: taskStatus1 === 'needs_human_check' && actionStatus1 === 'uncertain' && retry1 === false && taskStatus2 === 'needs_human_check' && retry2 === false && publishCount === 1,
        signal: killRes.signal, taskStatus1, actionStatus1, retry1, taskStatus2, retry2, externalPublishCount: publishCount,
      });
    } finally {
      fakePlatform.closeAllConnections?.();
      await new Promise((r) => fakePlatform.close(r));
    }
  }

  // Scenario 4: SIGKILL after memory outbox HTTP 200 committed on server but before local SQLite ackSent
  {
    const ws = path.join(rootTmp, 'c4-ws'); const dbPath = path.join(ws, 'kith.db');
    const memDir = path.join(rootTmp, 'c4-memory');
    fs.mkdirSync(ws, { recursive: true });
    const daemon = await startMemoryDaemon({ dataDir: memDir, port: 0, disableAutoExtract: true });
    try {
      const ownerId = 'owner_c4';
      const syncTok = daemon.authStore.issueToken({ ownerId, role: 'sync-writer', sourceId: 'kith_c4' }, 'sync').token;
      const baseUrl = `http://127.0.0.1:${daemon.port}`;
      const childScript = path.join(rootTmp, 'c4-child.mjs');
      fs.writeFileSync(childScript, `
        import { createSqliteStorage } from ${JSON.stringify(storageUrl)};
        import { MemoryHttpClient } from ${JSON.stringify(clientUrl)};
        import { MemorySyncWorker } from ${JSON.stringify(workerUrl)};
        const st = createSqliteStorage(${JSON.stringify(dbPath)}, ${JSON.stringify(ws)});
        for (let i = 1; i <= 5; i += 1) {
          st.messages.append({ id: 'c4_msg_' + i, sessionId: 'sess_c4', scopeId: 'main', role: 'user', content: 'SIGKILL 幂等测试消息 #' + i, turnId: 't_' + i, createdAt: '2026-12-27T01:00:0' + i + '.000Z' });
        }
        st.outbox.markAcked = () => { process.stdout.write('READY_KILL_C4\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000); };
        const client = new MemoryHttpClient({ baseUrl: ${JSON.stringify(baseUrl)}, secrets: { get: (k) => k === 'MEMORY_SYNC_TOKEN' ? ${JSON.stringify(syncTok)} : undefined } });
        await new MemorySyncWorker({ outbox: st.outbox, client, artifacts: st.artifacts, sourceId: 'kith_c4', batchSize: 10, isEnabled: () => true }).drainOnce();
      `);
      const killRes = await spawnCrashChild(childScript, [], {}, 'READY_KILL_C4');
      assert.equal(killRes.signal, 'SIGKILL');
      const serverEventsBeforeRetry = Number(daemon.store.db.prepare('SELECT COUNT(*) AS c FROM events WHERE owner_id = ?').get(ownerId).c);
      const rec = createSqliteStorage(dbPath, ws);
      try {
        const client = new MemoryHttpClient({ baseUrl, secrets: { get: (k) => (k === 'MEMORY_SYNC_TOKEN' ? syncTok : undefined) } });
        const drainRes = await new MemorySyncWorker({ outbox: rec.outbox, client, artifacts: rec.artifacts, sourceId: 'kith_c4', batchSize: 10, isEnabled: () => true, now: () => Date.now() + 6 * 60_000 }).drainOnce();
        const stats = rec.outbox.getStats();
        const serverEventsAfterRetry = Number(daemon.store.db.prepare('SELECT COUNT(*) AS c FROM events WHERE owner_id = ?').get(ownerId).c);
        scenarios.push({ name: 'SIGKILL_outbox_delivered_before_local_ack', ok: serverEventsBeforeRetry === 5 && serverEventsAfterRetry === 5 && stats.pending === 0 && stats.sending === 0 && stats.acked === 5, signal: killRes.signal, serverEventsBeforeRetry, serverEventsAfterRetry, pendingAfter: stats.pending, sendingAfter: stats.sending, ackedAfter: stats.acked, drainAcked: drainRes.acked, reclaimLeaseMs: 5 * 60_000 });
      } finally { rec.close(); }
    } finally { await daemon.stop(); }
  }
  return { passed: scenarios.filter((s) => s.ok).length, total: scenarios.length, scenarios };
}

async function runMain() {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-reliability-bench-'));
  const startedAt = new Date().toISOString();
  try {
    console.log(`[bench] Kith 3-Pillar Reliability Benchmark Suite started (${startedAt}, offline=${OFFLINE})`);
    const selfTest = runScorerSelfTest();
    console.log(`[bench] Scorer Self-Test: ${selfTest.passed}/${selfTest.total} passed`);

    const p1 = await runPillar1(rootTmp);
    console.log(`[bench] Pillar 1 (记得对): ${p1.passed}/${p1.total} passed (recall p50=${p1.latencyMs.p50}ms, p95=${p1.latencyMs.p95}ms)`);

    const p2 = await runPillar2(rootTmp, OFFLINE);
    console.log(`[bench] Pillar 2 (记得省, ${p2.mode}): RPC C vs B=${p2.savingsPct.rpc_C_vs_B}% saved, Est Tok C vs B=${p2.savingsPct.estimated_tokens_C_vs_B}% saved, Substantive C vs B=${p2.savingsPct.substantive_only_est_tokens_C_vs_B}% saved, D stripped vs acc=${p2.savingsPct.multiturn_est_tokens_D_stripped_vs_D_accumulated}% saved, Actual Tok C vs A=${p2.savingsPct.actual_tokens_C_vs_A ?? 'N/A'}%`);

    const p3 = await runPillar3(rootTmp);
    console.log(`[bench] Pillar 3 (做得稳): ${p3.passed}/${p3.total} SIGKILL recovery scenarios passed`);

    const p2Ok = OFFLINE
      ? (p2.savingsPct.rpc_C_vs_B ?? 0) > 0 && (p2.savingsPct.estimated_tokens_C_vs_B ?? 0) > 0
      : p2.allValidUsage && p2.strategies.every((s) => s.correct === s.substantiveTotal);

    const report = {
      startedAt, finishedAt: new Date().toISOString(), nodeVersion: process.version, offline: OFFLINE,
      scorer_self_test: selfTest,
      pillar1_accuracy: p1,
      pillar2_efficiency: p2,
      pillar3_crash_recovery: p3,
      overallOk: selfTest.passed === selfTest.total && p1.passed === p1.total && p2Ok && p3.passed === p3.total,
    };
    const outFlagIdx = process.argv.indexOf('--json-out');
    if (outFlagIdx !== -1 && process.argv[outFlagIdx + 1]) {
      fs.writeFileSync(path.resolve(process.argv[outFlagIdx + 1]), JSON.stringify(report, null, 2) + '\n', 'utf8');
    }
    console.log(JSON.stringify(report, null, 2));
    if (!report.overallOk) process.exitCode = 1;
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  await runMain();
}
