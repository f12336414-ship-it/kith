import { HttpError, type WebRouteModule } from './web-http.js';

interface ModelRoutes {
  list(): unknown;
  inspectQuotas?(ids?: string[], force?: boolean): Promise<unknown>;
  probe(input: unknown): Promise<unknown>;
  save(input: unknown): unknown;
  createNative?(input: unknown): unknown;
  clearCooldown?(input: unknown): unknown;
  edit(input: unknown): unknown;
  remove(input: unknown): unknown;
  assign(input: unknown): unknown;
}

export function createModelRoutes(models: ModelRoutes): WebRouteModule {
  return {
    name: 'models',
    async handle({ method, url, readJson, sendJson }) {
      const path = url.pathname;
      if (method === 'GET' && path === '/api/models') {
        sendJson(200, models.list());
        return true;
      }
      if (method === 'GET' && path === '/api/models/quotas' && models.inspectQuotas) {
        const id = url.searchParams.get('id')?.trim();
        const refresh = url.searchParams.get('refresh') === '1';
        sendJson(200, await models.inspectQuotas(id ? [id] : undefined, refresh));
        return true;
      }
      const actions = new Map<string, (body: unknown) => unknown>([
        ['POST /api/models/probe', body => models.probe(body)],
        ['POST /api/models/connections', body => models.save(body)],
        ...(models.createNative ? [['POST /api/models/native-connections', (body: unknown) => models.createNative!(body)] as const] : []),
        ...(models.clearCooldown ? [['POST /api/models/cooldowns/clear', (body: unknown) => models.clearCooldown!(body)] as const] : []),
        ['PATCH /api/models/connections', body => models.edit(body)],
        ['DELETE /api/models/connections', body => models.remove(body)],
        ['PUT /api/models/routes', body => models.assign(body)],
      ]);
      const action = actions.get(method + ' ' + path);
      if (!action) return false;
      const body = await readJson(32_768);
      try {
        sendJson(200, await action(body));
      } catch (error) {
        const message = error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : '连接操作失败，请检查输入和本地存储';
        throw new HttpError(message.includes('已更新') ? 409 : 400, message);
      }
      return true;
    },
  };
}
