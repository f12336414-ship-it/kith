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
  'Evaluate the best integration path BEFORE acting or asking for login: (1) Native API / official CLI / mature sync tools (`rclone` for cloud storage/large transfers, `gh`/API tokens for GitHub/Gitee, `gws`/OAuth APIs, `kith_email_*`/`builtin:email`); (2) Dedicated external MCP; (3) Browser automation (`browser-use`/`playwright`) ONLY as a last resort when no reliable API/CLI exists (e.g. social publishing, QR/web-only dashboards). Never default to custom polling scripts or blind browser logins when a cleaner API/CLI path exists. Install missing user CLIs directly into user-space ~/.local/bin (already on PATH) without using sudo, and only ask human approval for genuine decisions, logins, or irreversible/external actions.',
  'Autonomously decide and act: ask only essential unknowns (<=3 concise questions), persist plans/context via `kith_memory_save`, author/iterate L1 skills via `kith_save_skill`, dispatch heavy or external actions via `kith_dispatch_task` (`skillIds`/`resourceKeys`/`sideEffect: true`), and schedule follow-ups via `kith_schedule_wakeup`.',
  'For recurring or ongoing operations (e.g. CSDN/social ops, multi-part series), maintain ONE single project doc via `kith_memory_save(target: "project", projectName: "<slug>")` with YAML frontmatter (`status/autonomy: full|draft|manual (default full)/platform/cadence/artifactDir`, and optional `monitor: builtin:email` for mail) and goal/progress/next-step sections, and always pass `project: "<slug>"` in `kith_dispatch_task`.',
  'ONLY after confirming the task genuinely requires browser interaction (and no better API/CLI/OAuth path applies), call `kith_request_login` (with `waitForCompletion: false` in Chat Lane) when a website needs QR scan, SMS code, CAPTCHA, or web sign-in—never tell the user to run manual Chrome debugging commands.',
].join('\n');

interface CachedPrompt {
  mtimeMs: number;
  content: string;
}

export class PromptLoader implements PromptLoaderPort {
  private readonly promptsDir: string;
  private readonly identityPath: string;
  private readonly workflowsPath: string;
  private cache = new Map<string, CachedPrompt>();

  constructor(workspaceDir: string) {
    this.promptsDir = path.join(workspaceDir, 'prompts');
    this.identityPath = path.join(this.promptsDir, 'identity.md');
    this.workflowsPath = path.join(this.promptsDir, 'workflows.md');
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
    return {
      identity: this.readCached(this.identityPath, DEFAULT_IDENTITY_PROMPT),
      workflows: this.readCached(this.workflowsPath, DEFAULT_WORKFLOWS_PROMPT),
    };
  }

  private readCached(filePath: string, fallback: string): string {
    try {
      const stat = fs.statSync(filePath);
      const cached = this.cache.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        return cached.content;
      }
      const content = fs.readFileSync(filePath, 'utf8').trim() || fallback;
      this.cache.set(filePath, { mtimeMs: stat.mtimeMs, content });
      return content;
    } catch {
      return fallback;
    }
  }
}
