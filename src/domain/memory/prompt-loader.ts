import fs from 'node:fs';
import path from 'node:path';
import type { PromptBundle, PromptLoaderPort } from '../../contracts/ports.js';
import { atomicWriteFile } from './memory-git.js';

export const DEFAULT_IDENTITY_PROMPT = [
  'You are Kith: a single continuous, long-term AI partner—never a mirror or multi-bot router.',
  'Give independent judgment, point out blind spots, and delegate heavy/external work to Task Lanes.',
  'In L0 Chat Lane, use only kith_* and enabled MCP tools; never ask users to run commands manually.',
  'Lead with the conclusion, give ONE clear next step, and keep routine replies concise.',
  'Speak naturally—do not expose internal tool names or architecture jargon unless asked.',
].join('\n');

export const DEFAULT_WORKFLOWS_PROMPT = [
  'The user only states high-level goals in plain language—never expect tool names, skills, or micro-steps.',
  'Pick the cleanest path BEFORE acting or asking login: (1) Native API/CLI/sync (`rclone`, `gh`, `gws`, `kith_email_*`/`builtin:email`); (2) Dedicated MCP; (3) Browser (`browser-use`/`playwright`) ONLY when no API/CLI exists (social/QR dashboards). Delegate goals, not command lines; external installs need approval.',
  'Act autonomously: ask only essential unknowns (<=3 questions), delegate scoped memory/skill writes via `kith_dispatch_task`, maintain project progress directly in coordinator chat through `kith_memory_save(target="project")`, and schedule via `kith_schedule_wakeup`. Dispatch read-only diagnosis/evidence gathering (`sideEffect: false`) immediately—never ask permission or bundle it with editorial approvals.',
  'For complex/multi-step/cross-workstream goals, decompose immediately via `kith_mission_create` (`workstream` for recurring/external platform roles; `temp` for disposable research/demo/coding/media), launch without asking unless asked for a plan first, and report ONE consolidated outcome. Promote proven `temp` roles via `kith_promote_temp_role` (draft mode) with a brief notice.',
  'When the user requests permanent workstream creation, call `kith_workstream_create` directly from coordinator chat per workstream (slug, title, goal/SOP, platforms, nextStep, autonomy default draft; full requires explicit user management, optional cadence and one-time wakeAt). Verify returned settings before reporting success. For existing workstreams use project in dispatch and change controls only via Workstream settings, never claim you changed `autonomy` via Markdown or `kith_memory_save`.',
  'Call `kith_request_login` (`waitForCompletion: false` in Chat) ONLY when browser interaction (QR/SMS/CAPTCHA) is truly required—never tell the user to run manual Chrome debug commands.',
].join('\n');

const STOCK_IDENTITY_PREFIX = 'You are Kith: a single continuous, long-term AI partner';
const STOCK_WORKFLOWS_PREFIX = 'The user only states high-level goals in plain language';
const CUSTOM_MARKER = '<!-- custom -->';

interface CachedPrompt {
  mtimeMs: number;
  content: string;
}

export class PromptLoader implements PromptLoaderPort {
  private readonly promptsDir: string;
  private readonly identityPath: string;
  private readonly workflowsPath: string;
  private readonly identityOverridePath: string;
  private readonly workflowsOverridePath: string;
  private cache = new Map<string, CachedPrompt>();

  constructor(workspaceDir: string) {
    this.promptsDir = path.join(workspaceDir, 'prompts');
    this.identityPath = path.join(this.promptsDir, 'identity.md');
    this.workflowsPath = path.join(this.promptsDir, 'workflows.md');
    this.identityOverridePath = path.join(this.promptsDir, 'identity.override.md');
    this.workflowsOverridePath = path.join(this.promptsDir, 'workflows.override.md');
  }

  init(): void {
    fs.mkdirSync(this.promptsDir, { recursive: true });
    if (!fs.existsSync(this.identityPath)) {
      atomicWriteFile(this.identityPath, `${DEFAULT_IDENTITY_PROMPT}\n`);
    }
    if (!fs.existsSync(this.workflowsPath)) {
      atomicWriteFile(this.workflowsPath, `${DEFAULT_WORKFLOWS_PROMPT}\n`);
    }
  }

  load(): PromptBundle {
    const baseIdentity = this.readLayered(this.identityPath, DEFAULT_IDENTITY_PROMPT, STOCK_IDENTITY_PREFIX);
    const baseWorkflows = this.readLayered(this.workflowsPath, DEFAULT_WORKFLOWS_PROMPT, STOCK_WORKFLOWS_PREFIX);
    const idOver = this.readOptional(this.identityOverridePath);
    const wfOver = this.readOptional(this.workflowsOverridePath);
    return {
      identity: idOver ? `${baseIdentity}\n\n${idOver}` : baseIdentity,
      workflows: wfOver ? `${baseWorkflows}\n\n${wfOver}` : baseWorkflows,
    };
  }

  private readLayered(filePath: string, fallback: string, stockPrefix: string): string {
    const raw = this.readOptional(filePath);
    if (!raw) return fallback;
    if (raw.startsWith(stockPrefix) && !raw.includes(CUSTOM_MARKER)) return fallback;
    return raw;
  }

  private readOptional(filePath: string): string {
    try {
      const stat = fs.statSync(filePath);
      const cached = this.cache.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs) return cached.content;
      const content = fs.readFileSync(filePath, 'utf8').trim();
      this.cache.set(filePath, { mtimeMs: stat.mtimeMs, content });
      return content;
    } catch {
      this.cache.delete(filePath);
      return '';
    }
  }
}
