import { normalizeRoleSlug } from '../../domain/missions/mission-graph.js';
import type { MissionRepo, PromoteTempRoleInput, PromoteTempRoleResult, TempRoleStatsRecord } from '../../contracts/mission-types.js';
import type { WorkerRepo, WorkerProfile } from '../../contracts/worker-types.js';
import type { EventBusPort } from '../../contracts/events.js';
import type { MessageRepo, ProactivePort } from '../../contracts/ports.js';

export interface MissionPromotionDeps {
  missionRepo: Pick<MissionRepo, 'listTempRoleStats'>;
  workers: Pick<WorkerRepo,'list'|'create'>;
  messageRepo: Pick<MessageRepo, 'append' | 'getById'>;
  proactive: Pick<ProactivePort, 'recordDirectNotice'>;
  eventBus: EventBusPort;
  invalidateChatScope?: (scopeId: string) => void;
}

const matchingWorker = (rows: readonly WorkerProfile[], roleSlug: string) =>
  rows.find(w=>w.mode==='specialist' && normalizeRoleSlug(w.role)===roleSlug &&
    (!w.taskKinds?.length || w.taskKinds.includes('temp-worker')));

export class MissionPromotionService {
  constructor(private readonly deps: MissionPromotionDeps) {}

  listTempRoleCandidates(): TempRoleStatsRecord[] {
    const workers=this.deps.workers.list();
    return this.deps.missionRepo.listTempRoleStats().map(stats=>{
      const worker=matchingWorker(workers,stats.roleSlug);
      return {...stats,promotedWorkerId:worker?.id,suggestedPromotion:stats.wins>=3&&!worker};
    });
  }

  /** Invoked only from the paired-owner management route; history supplies a role, never authority. */
  promoteTempRole(input: PromoteTempRoleInput): PromoteTempRoleResult {
    const roleSlug=normalizeRoleSlug(input.roleSlug);
    const title=input.title.trim();
    if(!title||title.length>80) throw new Error('保存专业执行者需要提供有效名称（最多80字）');
    const stats=this.deps.missionRepo.listTempRoleStats().find(s=>s.roleSlug===roleSlug);
    if(!stats||stats.wins<1) throw new Error(`外包角色「${roleSlug}」尚无成功交付记录，无法保存专业执行者`);
    const previous=matchingWorker(this.deps.workers.list(),roleSlug);
    if(previous) throw new Error(`专业执行者「${roleSlug}」已存在，禁止重复转正`);
    // A WorkerProfile is capacity and a role constraint. No goal, lesson, model credentials,
    // external authority, or prior business data is copied from temporary execution.
    const worker=this.deps.workers.create({name:title,role:roleSlug,mode:'specialist',enabled:true,maxConcurrency:1,taskKinds:['temp-worker']});
    const notice=`已保存专业执行者「${worker.name}」（${roleSlug}）；仅匹配同角色隔离临时任务，不会创建目标或授予业务权限。`;
    const messageId=`promote-${roleSlug}-${worker.id}`;
    if(!this.deps.messageRepo.getById?.(messageId)){
      this.deps.messageRepo.append({id:messageId,sessionId:'mission-promotion',scopeId:'main',role:'assistant',content:notice,createdAt:new Date().toISOString()},notice);
      this.deps.eventBus.emit('chat.done',{sessionId:'mission-promotion',scopeId:'main',messageId,content:notice,stopReason:'end_turn'});
      this.deps.invalidateChatScope?.('main');
    }
    this.deps.proactive.recordDirectNotice('main',`保存专业执行者 · ${worker.name}`,notice,'normal',messageId);
    return {ok:true,worker,notice};
  }
}
