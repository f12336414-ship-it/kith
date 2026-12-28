import type { LocalExecutionConstraintRepo } from '../../contracts/memory-constraints.js';
import type { PermissionJournal } from '../../contracts/permissions.js';
import { HttpError, type WebRouteModule } from './web-http.js';

export function createGoalPermissionRoutes(d: {
  localConstraints: Pick<LocalExecutionConstraintRepo,'listActive'>;
  journal: PermissionJournal;
}): WebRouteModule {
  return { name:'goal-permissions', async handle(ctx) {
    if (ctx.method !== 'GET' || ctx.url.pathname !== '/api/permissions') return false;
    if (!ctx.authenticated || !ctx.ownerSessionKey) throw new HttpError(403,'仅已配对的用户可查看授权和执行记录。');
    ctx.res.setHeader('Cache-Control','no-store');
    ctx.sendJson(200, { restrictions:d.localConstraints.listActive(), audit:d.journal.recent(100),
      capabilities:[{id:'mail.send',label:'受控邮件发送',mode:'mandate'}],
      policy:{mode:'goal',onceOnly:true} });
    return true;
  } };
}
