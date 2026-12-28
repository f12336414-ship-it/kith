import type { ArtifactStorePort, SkillLoaderPort } from '../../contracts/ports.js';
import type { CreateWorkstreamInput, UpdateWorkstreamInput, WorkstreamAutonomy, WorkstreamDetailRecord, WorkstreamRecord } from '../../contracts/workstream-types.js';
import type { MemoryHistoryEntry } from '../../contracts/settings-types.js';
import type { LessonFeedbackInput, LessonRecord, LessonStatus, MemorySearchHit, TaskRecord } from '../../contracts/types.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface MemoryRouteService {
  readCore(): string;
  writeCore(content: string, reason?: string): void;
  isCoreMemoryRetired?(): boolean;
  readInbox(): string;
  listProjects(): string[];
  search(query: string, limit?: number): { memories: MemorySearchHit[]; lessons: LessonRecord[] } | Promise<{ memories: MemorySearchHit[]; lessons: LessonRecord[] }>;
  listLessons(scope?: string): LessonRecord[];
  recordLessonFeedback?(input: LessonFeedbackInput): LessonRecord | null;
  deleteLesson(id: string): boolean;
  forget(topic: string): { removedCount: number } | Promise<{ removedCount: number }>;
  listHistory(limit?: number): MemoryHistoryEntry[];
  getDiff(hash: string): string;
  revertCommit(hash: string): boolean;
}

export interface WorkstreamRouteService {
  listWorkstreams(): WorkstreamRecord[];
  getWorkstreamDetail?(slug: string): WorkstreamDetailRecord | null;
  createWorkstream(input: CreateWorkstreamInput): WorkstreamRecord;
  updateWorkstream(slug: string, patch: UpdateWorkstreamInput): WorkstreamRecord | null;
  triggerWorkstream?(slug: string, note?: string, autonomyLimit?: WorkstreamAutonomy): { accepted: boolean; reason?: string; task?: TaskRecord };
  ingestWorkstreamEvent?(
    slug: string,
    input: { eventId?: string; summary: string; payload?: unknown }
  ): { accepted: boolean; deduplicated?: boolean; queued?:boolean; reason?: string; task?: TaskRecord };
}

export interface KnowledgeRoutesDeps {
  memory: MemoryRouteService;
  skills: SkillLoaderPort;
  artifacts: Pick<ArtifactStorePort, 'readArtifact' | 'readArtifactBinary'>;
  workstreams?: WorkstreamRouteService;
  isMemoryServiceEnabled?: () => boolean;
}

const CORE_RETIRED_ERROR = {
  error: 'CORE_MD_RETIRED',
  message: 'Personal long-term memory is managed by kith-memory-service; local core.md writes are disabled.',
} as const;

export function createKnowledgeRoutes(deps: KnowledgeRoutesDeps): WebRouteModule {
  const isCoreRetired = () => Boolean(deps.isMemoryServiceEnabled?.() || deps.memory.isCoreMemoryRetired?.());
  return {
    name: 'knowledge',
    async handle({ method, url, req, res, readJson, sendJson, ownerSessionKey }) {
      const p = url.pathname;
      // External event ingestion is separate: it submits data, never owner plan edits or user-triggered retries.
      if ((method === 'POST' && (p === '/api/workstreams' || p === '/api/memory/revert' || /^\/api\/workstreams\/[^/]+\/trigger$/.test(p))) ||
          (method === 'PATCH' && /^\/api\/workstreams\/[^/]+$/.test(p))) {
        if (!ownerSessionKey) throw new HttpError(403, '修改或手动推进目标需要已配对的用户会话。');
      }
      if (method === 'GET' && p === '/api/memory') {
        const retired = isCoreRetired();
        sendJson(200, {
          core: retired ? '' : deps.memory.readCore(),
          ...(retired ? { coreRetired: true, managedBy: 'kith-memory-service' } : {}),
          inbox: deps.memory.readInbox(),
          projects: deps.memory.listProjects(),
          lessons: deps.memory.listLessons(),
          skills: deps.skills.listSkills(),
        });
        return true;
      }
      if (method === 'GET' && p === '/api/memory/core') {
        if (isCoreRetired()) sendJson(200, { content: '', retired: true, managedBy: 'kith-memory-service' });
        else sendJson(200, { content: deps.memory.readCore(), retired: false });
        return true;
      }
      if (method === 'PUT' && p === '/api/memory/core') {
        if (isCoreRetired()) {
          sendJson(409, CORE_RETIRED_ERROR);
          return true;
        }
        const body = await readJson();
        try {
          deps.memory.writeCore(String(body.content ?? ''), typeof body.reason === 'string' ? body.reason : 'web edit');
        } catch (err) {
          if ((err as { code?: string })?.code === 'CORE_MD_RETIRED') {
            sendJson(409, CORE_RETIRED_ERROR);
            return true;
          }
          throw err;
        }
        sendJson(200, { ok: true });
        return true;
      }
      if (method === 'GET' && p === '/api/memory/search') {
        sendJson(200, await deps.memory.search(url.searchParams.get('q') ?? '', 10));
        return true;
      }
      if (method === 'POST' && p === '/api/memory/forget') {
        const body = await readJson();
        sendJson(200, await deps.memory.forget(String(body.topic ?? '')));
        return true;
      }
      if (method === 'GET' && p === '/api/memory/inbox') {
        sendJson(200, { content: deps.memory.readInbox() });
        return true;
      }
      if (method === 'GET' && p === '/api/memory/projects') {
        sendJson(200, { projects: deps.memory.listProjects() });
        return true;
      }
      if (method === 'PATCH' && /^\/api\/lessons\/[^/]+$/.test(p)) {
        if (!deps.memory.recordLessonFeedback) {
          sendJson(501, { error: 'Lesson feedback unavailable' });
          return true;
        }
        const body = await readJson();
        const outcome = body.outcome === 'win' || body.outcome === 'fail' || body.outcome === 'neutral' ? body.outcome : undefined;
        const status = body.status === 'trial' || body.status === 'verified' || body.status === 'retired'
          ? (body.status as LessonStatus) : undefined;
        const pinned = typeof body.pinned === 'boolean' ? body.pinned : undefined;
        const note = typeof body.note === 'string' ? body.note.slice(0, 240) : undefined;
        const lesson = deps.memory.recordLessonFeedback({
          lessonId: decodePathParam(p.split('/')[3]), outcome, status, pinned, note, byHuman: true,
        });
        if (lesson) sendJson(200, { lesson });
        else sendJson(404, { error: 'Lesson not found' });
        return true;
      }
      if (method === 'DELETE' && /^\/api\/lessons\/[^/]+$/.test(p)) {
        sendJson(200, { deleted: deps.memory.deleteLesson(decodePathParam(p.split('/')[3])) });
        return true;
      }
      if (method === 'GET' && p === '/api/memory/history') {
        sendJson(200, { history: deps.memory.listHistory(30) });
        return true;
      }
      if (method === 'GET' && p === '/api/memory/diff') {
        const hash = url.searchParams.get('hash') ?? '';
        sendJson(200, { hash, diff: deps.memory.getDiff(hash) });
        return true;
      }
      if (method === 'POST' && p === '/api/memory/revert') {
        const body = await readJson();
        sendJson(200, { ok: deps.memory.revertCommit(String(body.hash ?? '')) });
        return true;
      }
      if (method === 'GET' && p === '/api/skills') {
        const id = url.searchParams.get('id');
        if (id) {
          const skill = deps.skills.readSkill(id);
          if (skill) sendJson(200, { skill });
          else sendJson(404, { error: 'Skill not found' });
          return true;
        }
        sendJson(200, { skills: deps.skills.listSkills() });
        return true;
      }
      if (method === 'GET' && p === '/api/artifacts') {
        const rel = url.searchParams.get('path') ?? '';
        // This flag is derived only from the authenticated paired session, not a query parameter.
        const access = { includeDiagnostics: Boolean(ownerSessionKey) };
        res.setHeader('Cache-Control', 'no-store');
        if (url.searchParams.get('raw') === '1') {
          const bin = deps.artifacts.readArtifactBinary(rel, access);
          if (!bin) {
            sendJson(404, { error: 'Artifact not found' });
            return true;
          }
          const total = bin.data.length;
          const rangeHeader = req?.headers?.range;
          res.setHeader('Content-Type', bin.contentType);
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'no-store');
          if (typeof rangeHeader === 'string' && rangeHeader.trim()) {
            const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
            const start = match?.[1] ? Number(match[1]) : 0;
            const end = match?.[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
            if (!match || (!match[1] && !match[2]) || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= total) {
              res.statusCode = 416;
              res.setHeader('Content-Range', `bytes */${total}`);
              res.end();
              return true;
            }
            const chunk = bin.data.subarray(start, end + 1);
            res.statusCode = 206;
            res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
            res.setHeader('Content-Length', chunk.length);
            res.end(chunk);
            return true;
          }
          res.statusCode = 200;
          res.setHeader('Content-Length', total);
          res.end(bin.data);
          return true;
        }
        const content = deps.artifacts.readArtifact(rel, access);
        if (content === null) sendJson(404, { error: 'Artifact not found' });
        else sendJson(200, { path: rel, content });
        return true;
      }
      if (method === 'GET' && p === '/api/workstreams') {
        sendJson(200, { workstreams: deps.workstreams?.listWorkstreams() ?? [] });
        return true;
      }
      if (method === 'POST' && p === '/api/workstreams') {
        if (!deps.workstreams) {
          sendJson(501, { error: 'Workstream handler unavailable' });
          return true;
        }
        const body = await readJson();
        try {
          const workstream = deps.workstreams.createWorkstream({
            title: String(body.title ?? ''),
            slug: typeof body.slug === 'string' ? body.slug : undefined,
            wakeAt: typeof body.wakeAt === 'string' ? body.wakeAt : undefined,
            browserProfile: typeof body.browserProfile === 'string' ? body.browserProfile : undefined,
            platforms: Array.isArray(body.platforms) ? body.platforms.map(String) : undefined,
            cadence: typeof body.cadence === 'string' ? body.cadence : undefined,
            goal: typeof body.goal === 'string' ? body.goal : undefined,
            nextStep: typeof body.nextStep === 'string' ? body.nextStep : undefined,
            artifactDir: typeof body.artifactDir === 'string' ? body.artifactDir : undefined,
            autonomy:
              body.autonomy === 'full' || body.autonomy === 'draft' || body.autonomy === 'manual'
                ? (body.autonomy as WorkstreamAutonomy)
                : undefined,
            monitor: typeof body.monitor === 'string' ? body.monitor : undefined,
            monitorIntervalSec: typeof body.monitorIntervalSec === 'number' ? body.monitorIntervalSec : undefined,
            monitorNetwork: typeof body.monitorNetwork === 'boolean' ? body.monitorNetwork : undefined,
            maxTurnsPerBurst: typeof body.maxTurnsPerBurst === 'number' ? body.maxTurnsPerBurst : undefined,
          });
          sendJson(200, { workstream });
        } catch (err) {
          sendJson(400, { error: err instanceof Error ? err.message : String(err) });
        }
        return true;
      }
      if (method === 'GET' && /^\/api\/workstreams\/[^/]+\/detail$/.test(p)) {
        if (!deps.workstreams?.getWorkstreamDetail) {
          sendJson(501, { error: 'Workstream detail handler unavailable' });
          return true;
        }
        const slug = decodePathParam(p.split('/')[3]);
        const detail = deps.workstreams.getWorkstreamDetail(slug);
        if (detail) sendJson(200, { detail });
        else sendJson(404, { error: 'Workstream not found' });
        return true;
      }
      if (method === 'PATCH' && /^\/api\/workstreams\/[^/]+$/.test(p)) {
        if (!deps.workstreams) {
          sendJson(501, { error: 'Workstream handler unavailable' });
          return true;
        }
        const slug = decodePathParam(p.split('/')[3]);
        const patch = await readJson() as UpdateWorkstreamInput;
        if (!patch?.revision || typeof patch.revision !== 'string') throw new HttpError(409, '请刷新工位后再保存');
        let workstream;
        try { workstream = deps.workstreams.updateWorkstream(slug, patch); }
        catch (err) {
          if ((err as {code?:string}).code === 'STALE_WORKSTREAM') throw new HttpError(409, '工位已有新进度，请刷新后再保存');
          throw err;
        }
        if (workstream) sendJson(200, { workstream });
        else sendJson(404, { error: 'Workstream not found' });
        return true;
      }
      if (method === 'POST' && /^\/api\/workstreams\/[^/]+\/trigger$/.test(p)) {
        if (!deps.workstreams?.triggerWorkstream) {
          sendJson(501, { error: 'Workstream runtime unavailable' });
          return true;
        }
        const slug = decodePathParam(p.split('/')[3]);
        const body = await readJson();
        const limit = body.autonomyLimit;
        if (limit !== undefined && limit !== 'manual' && limit !== 'draft' && limit !== 'full') {
          sendJson(400, { error: 'Invalid autonomy limit' });
          return true;
        }
        const result = deps.workstreams.triggerWorkstream(slug, typeof body.note === 'string' ? body.note : undefined, limit);
        if (result.reason === 'not_found') sendJson(404, { error: 'Workstream not found' });
        else sendJson(200, result);
        return true;
      }
      if (method === 'POST' && /^\/api\/workstreams\/[^/]+\/events$/.test(p)) {
        if (!deps.workstreams?.ingestWorkstreamEvent) {
          sendJson(501, { error: 'Workstream runtime unavailable' });
          return true;
        }
        const slug = decodePathParam(p.split('/')[3]);
        const body = await readJson();
        const result = deps.workstreams.ingestWorkstreamEvent(slug, {
          eventId: typeof body.eventId === 'string' ? body.eventId : undefined,
          summary: typeof body.summary === 'string' ? body.summary : '收到外部事件',
          payload: body.payload,
        });
        if (result.reason === 'not_found') sendJson(404, { error: 'Workstream not found' });
        else sendJson(200, result);
        return true;
      }
      return false;
    },
  };
}
