import type { TaskTimelineView } from '../../contracts/task-timeline.js';
import { HttpError,decodePathParam,type WebRouteModule } from './web-http.js';

/** Private owner-facing read projection. No task/model inputs can select a scope or join arbitrary entries. */
export function createTaskTimelineRoutes(read:(taskId:string)=>TaskTimelineView|null):WebRouteModule {
  return {name:'task-timeline',async handle(ctx){
    const match=/^\/api\/tasks\/([^/]+)\/timeline$/.exec(ctx.url.pathname);
    if(!match||ctx.method!=='GET')return false;
    if(!ctx.authenticated||!ctx.ownerSessionKey)throw new HttpError(403,'任务追踪明细仅对已配对的用户开放');
    ctx.res.setHeader('Cache-Control','no-store');
    const id=decodePathParam(match[1]);
    if(id.length>160)throw new HttpError(404,'任务不存在或已不在保留记录中');
    const timeline=read(id);
    if(!timeline)throw new HttpError(404,'任务不存在或已不在保留记录中');
    ctx.sendJson(200,timeline);return true;
  }};
}
