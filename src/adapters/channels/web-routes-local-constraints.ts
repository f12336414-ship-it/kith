import type { LocalExecutionConstraint } from '../../contracts/memory-constraints.js';
import type { PermissionJournal } from '../../contracts/permissions.js';
import { decodePathParam, type WebRouteModule } from './web-http.js';

export interface LocalConstraintManagementPort {
  listActive(): LocalExecutionConstraint[];
  listAll(includeRevoked?: boolean): LocalExecutionConstraint[];
  revokeConstraint(id: string, revokedAt?: string): boolean;
}

export interface LocalConstraintRoutesDeps {
  localConstraints: LocalConstraintManagementPort;
  journal?: PermissionJournal;
  clearPermissionGrants?: () => void;
}

const LIST_PATH = '/api/memory/local-constraints';
const REVOKE_RE = /^\/api\/memory\/local-constraints\/([^/]+)\/revoke$/;

function parseIncludeRevoked(raw: string | null): boolean {
  return raw === '1' || raw === 'true';
}

export function createLocalConstraintRoutes(deps: LocalConstraintRoutesDeps): WebRouteModule {
  return {
    name: 'local-constraints',
    async handle({ method, url, readJson, sendJson, ownerSessionKey }) {
      const p = url.pathname;
      if (method === 'GET' && p === LIST_PATH) {
        const includeRevoked = parseIncludeRevoked(url.searchParams.get('includeRevoked'));
        const constraints = includeRevoked
          ? deps.localConstraints.listAll(true)
          : deps.localConstraints.listActive();
        sendJson(200, { constraints });
        return true;
      }

      const revokeMatch = method === 'POST' ? REVOKE_RE.exec(p) : null;
      if (!revokeMatch) return false;
      // Lifting a ban widens possible effects: a program token cannot claim human approval.
      if (!ownerSessionKey) {
        sendJson(403, { ok: false, error: '仅已配对的本机浏览器可撤销执行禁令。' });
        return true;
      }

      const id = decodePathParam(revokeMatch[1]).trim();
      if (!id) {
        sendJson(400, { ok: false, error: 'Constraint id is required.' });
        return true;
      }
      const body = await readJson();
      const reason = typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim().slice(0, 240)
        : undefined;

      const existing = deps.localConstraints.listAll(true).find((item) => item.id === id);
      if (!existing) {
        sendJson(404, { ok: false, error: 'Local execution constraint not found.' });
        return true;
      }
      if (existing.revokedAt) {
        sendJson(409, {
          ok: false,
          error: 'Local execution constraint is already revoked.',
          constraint: existing,
        });
        return true;
      }

      const revokedAt = new Date().toISOString();
      const revoked = deps.localConstraints.revokeConstraint(id, revokedAt);
      if (!revoked) {
        sendJson(409, { ok: false, error: 'Local execution constraint could not be revoked.' });
        return true;
      }

      const updated = deps.localConstraints.listAll(true).find((item) => item.id === id)
        ?? { ...existing, revokedAt };

      deps.journal?.append({
        taskId: 'local-constraint-revoke',
        scopeId: updated.scopeKey,
        rules: ['action'],
        rule: 'action',
        decision: 'allow',
        source: '本地执行策略撤销',
        notification: 'inbox',
        notificationSource: 'human_web',
        time: updated.revokedAt ?? revokedAt,
        outcome: 'local_constraint_revoked',
        actor: 'human_web',
        constraintId: updated.id,
        scopeKey: updated.scopeKey,
        actionKey: updated.actionKey,
        sourceText: updated.sourceText,
        reason: reason ?? `人工撤销本地执行约束（${updated.scopeKey} / ${updated.actionKey} / ${updated.effect}）`,
      });
      deps.clearPermissionGrants?.();

      sendJson(200, { ok: true, constraint: updated });
      return true;
    },
  };
}
