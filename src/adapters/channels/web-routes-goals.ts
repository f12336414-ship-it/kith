import type { GoalOverview } from '../../contracts/goal-overview.js';
import { HttpError, type WebRouteModule } from './web-http.js';

export function createGoalRoutes(listGoals: () => GoalOverview[]): WebRouteModule {
  return {name:'goals',async handle(ctx) {
    if (ctx.method!=='GET' || ctx.url.pathname!=='/api/goals') return false;
    if (!ctx.ownerSessionKey) throw new HttpError(403,'仅已配对的用户可查看目标及进展。');
    ctx.res.setHeader('Cache-Control','no-store');
    ctx.sendJson(200,{goals:listGoals()});
    return true;
  }};
}
