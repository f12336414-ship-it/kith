import type { DefineToolFn, InternalToolHandlers, InternalToolSpec } from '../../contracts/ports.js';
import { SANDBOX_RUNTIME_PROFILES } from '../../contracts/sandbox-settings.js';

export function createSandboxToolSpecs(
  defineTool: DefineToolFn,
  handlers: Pick<InternalToolHandlers, 'sandboxExec' | 'sandboxProvision'>,
): InternalToolSpec[] {
  const specs: InternalToolSpec[] = [];
  if (handlers.sandboxExec) {
    const sandboxExec = handlers.sandboxExec;
    specs.push(
      defineTool(
        'kith_sandbox_exec',
        'Execute an isolated command inside the L2 Docker sandbox (--read-only, --cap-drop=ALL, writable /tmp cache envs, default --network=none).',
        {
          workDir: { type: 'string', min: 1, description: 'Workspace subdirectory mounted to /work' },
          command: { type: 'string', min: 1, description: 'Shell command to run inside container' },
          timeoutMs: { type: 'number', integer: true, min: 1000, max: 120000, optional: true },
          allowNetwork: { type: 'boolean', optional: true },
          runtime: {
            type: 'enum',
            values: [...SANDBOX_RUNTIME_PROFILES],
            optional: true,
            description: 'Curated sandbox runtime profile (omit to use current default)',
          },
        },
        (p, ctx) => sandboxExec(p as unknown as Parameters<NonNullable<InternalToolHandlers['sandboxExec']>>[0], ctx)
      )
    );
  }
  if (handlers.sandboxProvision) {
    const sandboxProvision = handlers.sandboxProvision;
    specs.push(
      defineTool(
        'kith_sandbox_provision',
        'Build, smoke-test offline, and activate a curated local sandbox runtime image (no arbitrary image names or Dockerfiles).',
        {
          profile: {
            type: 'enum',
            values: [...SANDBOX_RUNTIME_PROFILES],
            description: 'Curated sandbox runtime profile to build/verify locally',
          },
          setAsDefault: {
            type: 'boolean',
            optional: true,
            description: 'Activate as default sandbox image after verification (default true)',
          },
        },
        (p, ctx) => sandboxProvision(p as unknown as Parameters<NonNullable<InternalToolHandlers['sandboxProvision']>>[0], ctx)
      )
    );
  }
  return specs;
}
