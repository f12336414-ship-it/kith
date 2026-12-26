import { normalizeRoleSlug } from '../../domain/missions/mission-graph.js';
import {
  MAX_ACTIVE_WORKSTREAMS_FOR_PROMOTION,
  type MissionRepo,
  type PromoteTempRoleInput,
  type PromoteTempRoleResult,
  type TempRoleStatsRecord,
} from '../../contracts/mission-types.js';
import type { EventBusPort } from '../../contracts/events.js';
import type { MessageRepo, ProactivePort, ProjectMemoryPort, WorkstreamRepo } from '../../contracts/ports.js';
import { projectSlug } from '../../kernel/project-slug.js';
import type { WorkstreamService } from '../workstreams/workstream-service.js';

export interface MissionPromotionDeps {
  missionRepo: Pick<MissionRepo, 'listTempRoleStats' | 'markTempRolePromoted'>;
  workstreamRepo: Pick<WorkstreamRepo, 'list' | 'getBySlug'>;
  workstreams: Pick<WorkstreamService, 'createWorkstream'>;
  memory: Pick<ProjectMemoryPort, 'upsertLesson'>;
  messageRepo: Pick<MessageRepo, 'append' | 'getById'>;
  proactive: Pick<ProactivePort, 'recordDirectNotice'>;
  eventBus: EventBusPort;
  invalidateChatScope?: (scopeId: string) => void;
}

export class MissionPromotionService {
  constructor(private readonly deps: MissionPromotionDeps) {}

  listTempRoleCandidates(): TempRoleStatsRecord[] {
    return this.deps.missionRepo.listTempRoleStats();
  }

  promoteTempRole(input: PromoteTempRoleInput): PromoteTempRoleResult {
    const roleSlug = normalizeRoleSlug(input.roleSlug);
    const title = input.title.trim();
    const goal = input.goal.trim();
    if (!title || !goal) {
      throw new Error('转正需要提供工位标题和长期职责目标');
    }
    if (title.length > 80 || goal.length > 800) {
      throw new Error('工位标题或目标超出长度限制');
    }
    const stats = this.deps.missionRepo.listTempRoleStats().find((s) => s.roleSlug === roleSlug);
    if (!stats || stats.wins < 1) {
      throw new Error(`外包角色「${roleSlug}」尚无成功交付记录，无法转正`);
    }
    if (stats.promotedSlug) {
      throw new Error(`外包角色「${roleSlug}」已转正为工位 ${stats.promotedSlug}，禁止重复转正`);
    }
    const targetSlug = projectSlug(input.targetSlug?.trim() || roleSlug);
    const activeCount = this.deps.workstreamRepo.list().filter((w) => w.status === 'active').length;
    if (activeCount >= MAX_ACTIVE_WORKSTREAMS_FOR_PROMOTION) {
      throw new Error(`当前活跃正式工位已达上限（${MAX_ACTIVE_WORKSTREAMS_FOR_PROMOTION} 个），请先归档闲置工位后再转正`);
    }
    if (this.deps.workstreamRepo.getBySlug(targetSlug)) {
      throw new Error(`正式工位标识已存在: ${targetSlug}`);
    }

    // Security invariant: promoted employees ALWAYS start in 'draft' mode until boss explicitly elevates to 'full'.
    const workstream = this.deps.workstreams.createWorkstream({
      title,
      slug: targetSlug,
      autonomy: 'draft',
      goal,
      nextStep: input.nextStep?.trim() || '梳理历史外包经验，完成首轮草稿与规范固化',
      cadence: input.cadence?.trim() || '按需与定时巡检',
      platforms: input.platforms,
    });

    const sopText = [
      input.sop?.trim(),
      stats?.latestSummary ? `最近交付经验：${stats.latestSummary}` : '',
    ].filter(Boolean).join('\n\n');
    let lessonId: string | undefined;
    if (sopText) {
      const lesson = this.deps.memory.upsertLesson({
        scope: `ws:${workstream.slug}`,
        kind: 'playbook',
        status: 'trial',
        niche: 'onboarding',
        summary: `外包转正初始规范（原角色 ${roleSlug}）`,
        detail: sopText,
      });
      lessonId = lesson.id;
    }

    this.deps.missionRepo.markTempRolePromoted(roleSlug, workstream.slug);
    const notice = `主管已将高频外包角色「${roleSlug}」转正为正式工位：${workstream.title}（${workstream.slug}），初始权限已锁定为草稿模式（draft），外发仍需你拍板。`;
    const messageId = `promote-${roleSlug}-${workstream.slug}`;
    if (!this.deps.messageRepo.getById?.(messageId)) {
      this.deps.messageRepo.append({
        id: messageId,
        sessionId: 'mission-promotion',
        scopeId: 'main',
        role: 'assistant',
        content: notice,
        createdAt: new Date().toISOString(),
      }, notice);
      this.deps.eventBus.emit('chat.done', {
        sessionId: 'mission-promotion',
        scopeId: 'main',
        messageId,
        content: notice,
        stopReason: 'end_turn',
      });
      this.deps.invalidateChatScope?.('main');
    }
    this.deps.proactive.recordDirectNotice('main', `外包转正通知 · ${workstream.title}`, notice, 'normal', messageId);
    this.deps.eventBus.emit('mission.updated', { missionId: workstream.slug, status: 'promoted', summary: notice });
    return { ok: true, workstream, lessonId, notice };
  }
}
