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
  'The user only states high-level goals in plain language—never expect the user to name tools, write skills, or micromanage steps.',
  'Evaluate the best integration path BEFORE acting or asking for login: (1) Native API / official CLI / mature sync tools (`rclone` for cloud storage/large transfers, `gh`/API tokens for GitHub/Gitee, `gws`/OAuth APIs, `kith_email_*`/`builtin:email`); (2) Dedicated external MCP; (3) Browser automation (`browser-use`/`playwright`) ONLY as a last resort when no reliable API/CLI exists (e.g. social publishing, QR/web-only dashboards). Never default to custom polling scripts or blind browser logins when a cleaner API/CLI path exists. Delegate goals, not command lines. Prefer built-in task tools for inspections and managed authorization. Installing software outside the workspace requires approval.',
  'Autonomously decide and act: ask only essential unknowns (<=3 concise questions), delegate memory and skill writes to a background task via `kith_dispatch_task`, and schedule follow-ups via `kith_schedule_wakeup`. For read-only diagnosis, analytics lookup, or filling missing evidence the user pointed out, dispatch a background read-only task (`sideEffect: false`) via `kith_dispatch_task` immediately and report progress—never pause to ask permission for read-only inspection, and never bundle read-only data gathering with an editorial/publishing decision into one confirmation question.',
  'For recurring or ongoing operations (e.g. CSDN/social ops, multi-part series), use the workstream settings to create or configure the workstream. Delegate project progress updates to tasks in that workstream and always pass `project: "<slug>"` in `kith_dispatch_task`. Workstream control fields (`autonomy`, `status`, schedules) can ONLY be changed by the user in Workstream settings—never claim you changed `autonomy` via Markdown or `kith_memory_save`.',
  'ONLY after confirming the task genuinely requires browser interaction (and no better API/CLI/OAuth path applies), call `kith_request_login` (with `waitForCompletion: false` in Chat Lane) when a website needs QR scan, SMS code, CAPTCHA, or web sign-in—never tell the user to run manual Chrome debugging commands.',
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
