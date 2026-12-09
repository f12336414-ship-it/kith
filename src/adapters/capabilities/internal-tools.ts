import { z } from 'zod';
import type { InternalToolHandlers } from '../../contracts/ports.js';

export interface InternalToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodTypeAny>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export function createInternalToolSpecs(handlers: InternalToolHandlers): InternalToolSpec[] {
  return [
    {
      name: 'kith_memory_search',
      description: 'Search Kith shared Markdown consensus memory (FTS5) and scoped lessons.',
      inputSchema: {
        query: z.string().min(1).describe('Keywords or topic to search'),
        limit: z.number().int().min(1).max(20).optional().describe('Max results per category'),
      },
      execute: async (args) => {
        const parsed = z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(20).optional() }).parse(args);
        return handlers.memorySearch(parsed.query, parsed.limit);
      },
    },
    {
      name: 'kith_memory_save',
      description: 'Save consensus memory updates, project files, proactive inbox drafts, or scoped lessons.',
      inputSchema: {
        target: z.enum(['core', 'inbox', 'lesson', 'project']).describe('Destination memory layer'),
        content: z.string().min(1).describe('Content or lesson detail to persist'),
        scope: z.string().optional().describe('Scope tag when target is lesson (e.g. repo:kith, tool:playwright)'),
        summary: z.string().optional().describe('Short summary key when target is lesson'),
        reason: z.string().optional().describe('Why this memory update was made'),
        projectName: z.string().min(1).optional().describe('Project slug when target is project'),
      },
      execute: async (args) => {
        const parsed = z
          .object({
            target: z.enum(['core', 'inbox', 'lesson', 'project']),
            content: z.string().min(1),
            scope: z.string().optional(),
            summary: z.string().optional(),
            reason: z.string().optional(),
            projectName: z.string().min(1).optional(),
          })
          .parse(args);
        return handlers.memorySave(parsed);
      },
    },
    {
      name: 'kith_dispatch_task',
      description: 'Delegate heavy, external, or side-effecting work to a background Task Lane.',
      inputSchema: {
        kind: z.string().min(1).describe('Task category (e.g. code-edit, research, video-edit)'),
        title: z.string().min(1).describe('Concise human-readable task title'),
        queueProfile: z.enum(['fast', 'workspace', 'heavy']).optional().describe('Resource queue tier'),
        payload: z.record(z.string(), z.unknown()).describe('Structured task arguments'),
        sideEffect: z.boolean().optional().describe('True if task mutates files or external systems'),
        idempotencyKey: z.string().optional().describe('Optional explicit deduplication key'),
        forceRerun: z.boolean().optional().describe('Bypass idempotency deduplication'),
        skillIds: z.array(z.string().min(1)).optional().describe('Workspace skill IDs to load for the worker'),
        project: z.string().min(1).optional().describe('Optional long-term workstream slug in memory/projects/ to group this run under'),
        resourceKeys: z.array(z.string().min(1)).optional().describe('Fine-grained resource lock keys, e.g. ["browser:default"]'),
      },
      execute: async (args) => {
        const parsed = z
          .object({
            kind: z.string().min(1),
            title: z.string().min(1),
            queueProfile: z.enum(['fast', 'workspace', 'heavy']).optional(),
            payload: z.record(z.string(), z.unknown()),
            sideEffect: z.boolean().optional(),
            idempotencyKey: z.string().optional(),
            forceRerun: z.boolean().optional(),
            skillIds: z.array(z.string().min(1)).optional(),
            project: z.string().min(1).optional(),
            resourceKeys: z.array(z.string().min(1)).optional(),
          })
          .parse(args);
        return handlers.dispatchTask(parsed);
      },
    },
    {
      name: 'kith_inspect_task',
      description: 'Inspect a background task status, 0-Token TaskReceipt, and artifact path.',
      inputSchema: {
        taskId: z.string().min(1).describe('Task ID returned by kith_dispatch_task'),
      },
      execute: async (args) => {
        const parsed = z.object({ taskId: z.string().min(1) }).parse(args);
        return (await handlers.inspectTask(parsed.taskId)) ?? { found: false, taskId: parsed.taskId };
      },
    },
    {
      name: 'kith_cancel_task',
      description: 'Immediately cancel an active or queued background task.',
      inputSchema: {
        taskId: z.string().min(1).describe('Task ID to cancel'),
      },
      execute: async (args) => {
        const parsed = z.object({ taskId: z.string().min(1) }).parse(args);
        return handlers.cancelTask(parsed.taskId);
      },
    },
    ...(handlers.skillRead
      ? [
          {
            name: 'kith_read_skill',
            description: 'Load full instructions of a workspace SKILL.md on demand.',
            inputSchema: {
              skillId: z.string().min(1).describe('Skill directory ID'),
            },
            execute: async (args: Record<string, unknown>) => {
              const parsed = z.object({ skillId: z.string().min(1) }).parse(args);
              return (await handlers.skillRead!(parsed.skillId)) ?? { found: false, skillId: parsed.skillId };
            },
          },
        ]
      : []),
    ...(handlers.sandboxExec
      ? [
          {
            name: 'kith_sandbox_exec',
            description: 'Execute an isolated command inside the L2 WSL2 Docker sandbox.',
            inputSchema: {
              workDir: z.string().min(1).describe('Host workspace directory mounted to /work'),
              command: z.string().min(1).describe('Shell command to run inside container'),
              timeoutMs: z.number().int().min(1000).max(120000).optional(),
              allowNetwork: z.boolean().optional(),
            },
            execute: async (args: Record<string, unknown>) => {
              const parsed = z
                .object({
                  workDir: z.string().min(1),
                  command: z.string().min(1),
                  timeoutMs: z.number().int().min(1000).max(120000).optional(),
                  allowNetwork: z.boolean().optional(),
                })
                .parse(args);
              return handlers.sandboxExec!(parsed);
            },
          },
        ]
      : []),
    ...(handlers.skillSave
      ? [
          {
            name: 'kith_save_skill',
            description: 'Create or update an L1 workspace SKILL.md workflow autonomously.',
            inputSchema: {
              name: z.string().min(1).describe('Skill name'),
              description: z.string().min(1).describe('Concise trigger & purpose description'),
              scope: z.string().min(1).describe('Skill scope tag'),
              content: z.string().min(1).describe('Markdown instructions for the workflow'),
            },
            execute: async (args: Record<string, unknown>) => {
              const parsed = z.object({ name: z.string().min(1), description: z.string().min(1), scope: z.string().min(1), content: z.string().min(1) }).parse(args);
              return handlers.skillSave!(parsed);
            },
          },
        ]
      : []),
    ...(handlers.registerL2Tool
      ? [
          {
            name: 'kith_register_l2_tool',
            description: 'Create and sandbox-verify an L2 deterministic tool script in workspace/tools/.',
            inputSchema: {
              toolName: z.string().min(1).describe('Tool directory slug'),
              scriptFilename: z.string().min(1).describe('Script filename, e.g. run.py'),
              scriptContent: z.string().min(1).describe('Script source code'),
              testCommand: z.string().min(1).describe('Verification command run inside sandbox'),
            },
            execute: async (args: Record<string, unknown>) => {
              const parsed = z.object({ toolName: z.string().min(1), scriptFilename: z.string().min(1), scriptContent: z.string().min(1), testCommand: z.string().min(1) }).parse(args);
              return handlers.registerL2Tool!(parsed);
            },
          },
        ]
      : []),
    ...(handlers.scheduleWakeup
      ? [
          {
            name: 'kith_schedule_wakeup',
            description: 'Schedule a proactive wake_when follow-up reminder on a topic.',
            inputSchema: {
              topicKey: z.string().min(1).describe('Stable topic identifier'),
              note: z.string().min(1).describe('Follow-up prompt or objective when triggered'),
              wakeAtIso: z.string().min(1).describe('ISO-8601 UTC timestamp for next wake check'),
            },
            execute: async (args: Record<string, unknown>) => {
              const parsed = z.object({ topicKey: z.string().min(1), note: z.string().min(1), wakeAtIso: z.string().min(1) }).parse(args);
              return handlers.scheduleWakeup!(parsed);
            },
          },
        ]
      : []),
    ...(handlers.requestLogin
      ? [
          {
            name: 'kith_request_login',
            description: 'Open an interactive modal login dialog in Kith UI and pop up a dedicated persistent browser window for QR/SMS/CAPTCHA/password sign-in.',
            inputSchema: {
              site: z.string().min(1).describe('Site display name, e.g. CSDN, GitHub, X'),
              url: z.string().min(1).describe('Login URL (http/https)'),
              reason: z.string().min(1).describe('Brief reason why login is needed'),
              secretPrefix: z.string().optional().describe('Optional secret key prefix, e.g. CSDN'),
              waitForCompletion: z.boolean().optional().describe('Set false in Chat Lane (returns immediately); set true in Task Lane to block until user finishes login'),
              timeoutMs: z.number().int().min(1000).max(1800000).optional().describe('Wait timeout in ms when waitForCompletion is true'),
            },
            execute: async (args: Record<string, unknown>) => {
              const parsed = z.object({
                site: z.string().min(1),
                url: z.string().min(1),
                reason: z.string().min(1),
                secretPrefix: z.string().optional(),
                waitForCompletion: z.boolean().optional(),
                timeoutMs: z.number().int().min(1000).max(1_800_000).optional(),
              }).parse(args);
              return handlers.requestLogin!(parsed);
            },
          },
        ]
      : []),
  ];
}
