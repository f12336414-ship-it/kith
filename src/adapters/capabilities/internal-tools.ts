import { z } from 'zod';
import type { InternalToolHandlers, InternalToolSpec } from '../../contracts/ports.js';
import type { CapabilityDescriptor } from '../../contracts/types.js';

export type { InternalToolSpec };

function defineTool<T extends z.ZodRawShape>(
  name: string,
  lane: InternalToolSpec['lane'],
  description: string,
  shape: T,
  handler: (parsed: z.infer<z.ZodObject<T>>) => Promise<unknown>
): InternalToolSpec {
  const schema = z.object(shape);
  return {
    name,
    lane,
    description,
    inputSchema: shape,
    execute: async (args) => handler(schema.parse(args)),
  };
}

export function toCapabilityDescriptors(specs: readonly InternalToolSpec[]): CapabilityDescriptor[] {
  return specs
    .filter((spec) => spec.lane === 'chat' || spec.lane === 'both')
    .map((spec) => ({
      id: spec.name,
      lane: 'chat',
      summary: spec.description,
    }));
}

export function createInternalToolSpecs(handlers: InternalToolHandlers): InternalToolSpec[] {
  const specs: InternalToolSpec[] = [
    defineTool(
      'kith_memory_search',
      'both',
      'Search Kith shared Markdown consensus memory (FTS5) and scoped lessons.',
      {
        query: z.string().min(1).describe('Keywords or topic to search'),
        limit: z.number().int().min(1).max(20).optional().describe('Max results per category'),
      },
      (p) => handlers.memorySearch(p.query, p.limit)
    ),
    defineTool(
      'kith_memory_save',
      'both',
      'Save consensus memory updates, project files, proactive inbox drafts, or scoped lessons.',
      {
        target: z.enum(['core', 'inbox', 'lesson', 'project']).describe('Destination memory layer'),
        content: z.string().min(1).describe('Content or lesson detail to persist'),
        scope: z.string().optional().describe('Scope tag when target is lesson (e.g. repo:kith, tool:playwright)'),
        summary: z.string().optional().describe('Short summary key when target is lesson'),
        reason: z.string().optional().describe('Why this memory update was made'),
        projectName: z.string().min(1).optional().describe('Project slug when target is project'),
      },
      (p) => handlers.memorySave(p)
    ),
    defineTool(
      'kith_dispatch_task',
      'both',
      'Delegate heavy, external, or side-effecting work to a background Task Lane.',
      {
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
      (p) => handlers.dispatchTask(p)
    ),
    defineTool(
      'kith_inspect_task',
      'both',
      'Inspect a background task status, 0-Token TaskReceipt, and artifact path.',
      { taskId: z.string().min(1).describe('Task ID returned by kith_dispatch_task') },
      async (p) => (await handlers.inspectTask(p.taskId)) ?? { found: false, taskId: p.taskId }
    ),
    defineTool(
      'kith_cancel_task',
      'both',
      'Immediately cancel an active or queued background task.',
      { taskId: z.string().min(1).describe('Task ID to cancel') },
      (p) => handlers.cancelTask(p.taskId)
    ),
  ];

  if (handlers.skillRead) {
    const skillRead = handlers.skillRead;
    specs.push(
      defineTool(
        'kith_read_skill',
        'both',
        'Load full instructions of a workspace SKILL.md on demand.',
        { skillId: z.string().min(1).describe('Skill directory ID') },
        async (p) => (await skillRead(p.skillId)) ?? { found: false, skillId: p.skillId }
      )
    );
  }
  if (handlers.sandboxExec) {
    const sandboxExec = handlers.sandboxExec;
    specs.push(
      defineTool(
        'kith_sandbox_exec',
        'task',
        'Execute an isolated command inside the L2 WSL2 Docker sandbox.',
        {
          workDir: z.string().min(1).describe('Host workspace directory mounted to /work'),
          command: z.string().min(1).describe('Shell command to run inside container'),
          timeoutMs: z.number().int().min(1000).max(120000).optional(),
          allowNetwork: z.boolean().optional(),
        },
        (p) => sandboxExec(p)
      )
    );
  }
  if (handlers.skillSave) {
    const skillSave = handlers.skillSave;
    specs.push(
      defineTool(
        'kith_save_skill',
        'both',
        'Create or update an L1 workspace SKILL.md workflow autonomously.',
        {
          name: z.string().min(1).describe('Skill name'),
          description: z.string().min(1).describe('Concise trigger & purpose description'),
          scope: z.string().min(1).describe('Skill scope tag'),
          content: z.string().min(1).describe('Markdown instructions for the workflow'),
        },
        (p) => skillSave(p)
      )
    );
  }
  if (handlers.registerL2Tool) {
    const registerL2Tool = handlers.registerL2Tool;
    specs.push(
      defineTool(
        'kith_register_l2_tool',
        'task',
        'Create and sandbox-verify an L2 deterministic tool script in workspace/tools/.',
        {
          toolName: z.string().min(1).describe('Tool directory slug'),
          scriptFilename: z.string().min(1).describe('Script filename, e.g. run.py'),
          scriptContent: z.string().min(1).describe('Script source code'),
          testCommand: z.string().min(1).describe('Verification command run inside sandbox'),
        },
        (p) => registerL2Tool(p)
      )
    );
  }
  if (handlers.scheduleWakeup) {
    const scheduleWakeup = handlers.scheduleWakeup;
    specs.push(
      defineTool(
        'kith_schedule_wakeup',
        'both',
        'Schedule a proactive wake_when follow-up reminder on a topic.',
        {
          topicKey: z.string().min(1).describe('Stable topic identifier'),
          note: z.string().min(1).describe('Follow-up prompt or objective when triggered'),
          wakeAtIso: z.string().min(1).describe('ISO-8601 UTC timestamp for next wake check'),
        },
        (p) => scheduleWakeup(p)
      )
    );
  }
  if (handlers.requestLogin) {
    const requestLogin = handlers.requestLogin;
    specs.push(
      defineTool(
        'kith_request_login',
        'both',
        'Open an interactive modal login dialog in Kith UI and pop up a dedicated persistent browser window for QR/SMS/CAPTCHA/password sign-in.',
        {
          site: z.string().min(1).describe('Site display name, e.g. CSDN, GitHub, X'),
          url: z.string().min(1).describe('Login URL (http/https)'),
          reason: z.string().min(1).describe('Brief reason why login is needed'),
          secretPrefix: z.string().optional().describe('Optional secret key prefix, e.g. CSDN'),
          waitForCompletion: z.boolean().optional().describe('Set false in Chat Lane (returns immediately); set true in Task Lane to block until user finishes login'),
          timeoutMs: z.number().int().min(1000).max(1800000).optional().describe('Wait timeout in ms when waitForCompletion is true'),
        },
        (p) => requestLogin(p)
      )
    );
  }

  return specs;
}
