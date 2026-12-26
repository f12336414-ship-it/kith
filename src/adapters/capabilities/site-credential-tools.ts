import type { DefineToolFn, InternalToolHandlers, InternalToolSpec } from '../../contracts/ports.js';

export function createSiteCredentialToolSpecs(
  handlers: InternalToolHandlers,
  defineTool: DefineToolFn,
): InternalToolSpec[] {
  if (!handlers.siteCredentialCheck) return [];
  const check = handlers.siteCredentialCheck;
  return [
    defineTool(
      'kith_site_credential_check',
      'Verify stored site API credentials (e.g. GitHub/Gitee token) server-side without exposing raw tokens; returns configured status, account login, scopes, and expiration when available.',
      {
        site: { type: 'string', optional: true, description: 'Optional site ID, name, or secret prefix, e.g. github or gitee' },
      },
      (p, ctx) => check({ site: typeof p.site === 'string' ? p.site : undefined }, ctx),
    ),
  ];
}
