import fs from 'node:fs';
import path from 'node:path';
import type { EventBusPort } from '../../contracts/events.js';
import type { MemoryIndexRepo, ProjectMemoryEntry, ProjectMemoryPort } from '../../contracts/ports.js';
import type { MemoryHistoryEntry } from '../../contracts/settings-types.js';
import type { LessonFeedbackInput, LessonRecord, LessonUpsertInput, MemorySearchHit } from '../../contracts/types.js';
import { projectSlug, storageName } from '../../kernel/project-slug.js';
import { redactSecrets } from '../../kernel/dlp.js';
import {
  applyLessonFeedback,
  formatScopeLessonsMarkdown,
  MAX_ACTIVE_LESSONS_PER_SCOPE,
  normalizeNiche,
  parseScopeLessonsMarkdown,
  pickLessonToAutoRetire,
  type ParsedScopeLesson,
} from './lesson-governance.js';
import { MemoryGit, atomicWriteFile } from './memory-git.js';

const DEFAULT_CORE_MD = `# Kith Core Consensus\n\n## Current Focus\n- Establish Kith Phase 1 minimal controllable partner.\n\n## Preferences & Principles\n- Independent judgment over sycophancy.\n- Transparent, editable local memory.\n`;

export class MemoryService implements ProjectMemoryPort {
  private readonly memoryDir: string;
  private readonly projectsDir: string;
  private readonly lessonsDir: string;
  private readonly corePath: string;
  private readonly inboxPath: string;
  private readonly git: MemoryGit;

  constructor(
    private readonly workspaceDir: string,
    private readonly indexRepo: MemoryIndexRepo,
    private readonly eventBus: EventBusPort,
    enableDataGit = true
  ) {
    this.memoryDir = path.join(workspaceDir, 'memory');
    this.projectsDir = path.join(this.memoryDir, 'projects');
    this.lessonsDir = path.join(workspaceDir, 'lessons');
    this.corePath = path.join(this.memoryDir, 'core.md');
    this.inboxPath = path.join(this.memoryDir, 'inbox.md');
    this.git = new MemoryGit(workspaceDir, enableDataGit);
  }

  init(): void {
    fs.mkdirSync(this.memoryDir, { recursive: true });
    fs.mkdirSync(this.projectsDir, { recursive: true });
    fs.mkdirSync(this.lessonsDir, { recursive: true });
    if (!fs.existsSync(this.corePath)) atomicWriteFile(this.corePath, DEFAULT_CORE_MD);
    if (!fs.existsSync(this.inboxPath)) atomicWriteFile(this.inboxPath, '# Proactive Draft Inbox\n\n');
    this.git.ensureRepo();
    this.reindexAll();
  }

  readCore(): string {
    return fs.existsSync(this.corePath) ? fs.readFileSync(this.corePath, 'utf8') : '';
  }

  writeCore(content: string, reason = 'update core memory'): void {
    const clean = redactSecrets(content);
    atomicWriteFile(this.corePath, clean);
    this.indexRepo.upsertDocument('memory/core.md', 'Core Consensus', clean);
    this.git.commit(`memory(core): ${reason}`);
    this.eventBus.emit('memory.updated', { target: 'core', detail: reason });
  }

  readInbox(): string {
    return fs.existsSync(this.inboxPath) ? fs.readFileSync(this.inboxPath, 'utf8') : '';
  }

  appendInbox(note: string, reason = 'capture draft'): void {
    const clean = redactSecrets(note).trim();
    if (!clean) return;
    const prev = this.readInbox() || '# Proactive Draft Inbox\n\n';
    const next = `${prev.trimEnd()}\n- [${new Date().toISOString()}] ${clean}\n`;
    atomicWriteFile(this.inboxPath, next);
    this.indexRepo.upsertDocument('memory/inbox.md', 'Proactive Draft Inbox', next);
    this.git.commit(`memory(inbox): ${reason}`);
    this.eventBus.emit('memory.updated', { target: 'inbox', detail: reason });
  }

  listProjects(): string[] {
    if (!fs.existsSync(this.projectsDir)) return [];
    return fs
      .readdirSync(this.projectsDir)
      .filter((f) => f.endsWith('.md'))
      .sort();
  }

  projectExists(name: string): boolean {
    const safe = `${projectSlug(name)}.md`;
    return fs.existsSync(path.join(this.projectsDir, safe));
  }

  getProjectEntry(name: string): ProjectMemoryEntry | null {
    const clean = path.basename(name.endsWith('.md') ? name : `${name}.md`);
    let fullPath = path.join(this.projectsDir, clean);
    let filename = clean;
    if (!fs.existsSync(fullPath)) {
      const slugged = `${projectSlug(name.replace(/\.md$/i, ''))}.md`;
      const alt = path.join(this.projectsDir, slugged);
      if (!fs.existsSync(alt)) return null;
      fullPath = alt;
      filename = slugged;
    }
    const content = fs.readFileSync(fullPath, 'utf8');
    const updatedAt = fs.statSync(fullPath).mtime.toISOString();
    return { filename, slug: filename.replace(/\.md$/i, ''), content, updatedAt };
  }

  listProjectEntries(): ProjectMemoryEntry[] {
    return this.listProjects().map((filename) => {
      const fullPath = path.join(this.projectsDir, filename);
      const content = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '';
      const updatedAt = fs.existsSync(fullPath)
        ? fs.statSync(fullPath).mtime.toISOString()
        : new Date(0).toISOString();
      return { filename, slug: filename.replace(/\.md$/i, ''), content, updatedAt };
    });
  }

  readProject(name: string): string {
    return this.getProjectEntry(name)?.content ?? '';
  }

  writeProject(name: string, content: string): void {
    const safe = `${projectSlug(name.replace(/\.md$/i, ''))}.md`;
    const clean = redactSecrets(content);
    atomicWriteFile(path.join(this.projectsDir, safe), clean);
    this.indexRepo.upsertDocument(`memory/projects/${safe}`, safe, clean);
    this.git.commit(`memory(project): update ${safe}`);
    this.eventBus.emit('memory.updated', { target: 'project', slug: safe.slice(0, -3), detail: `project:${safe}` });
  }

  upsertLesson(input: LessonUpsertInput): LessonRecord {
    const scope = redactSecrets(input.scope.trim().replace(/\s+/g, ' ')) || 'general';
    const cleanInput: LessonUpsertInput = {
      scope,
      summary: redactSecrets(input.summary).trim().replace(/\s+/g, ' '),
      detail: redactSecrets(input.detail).trim(),
      sourceTaskId: input.sourceTaskId,
      kind: input.kind,
      status: input.status,
      niche: input.niche !== undefined ? normalizeNiche(input.niche) : undefined,
      avoidWhen: input.avoidWhen ? redactSecrets(input.avoidWhen).trim().slice(0, 200) : undefined,
      pinned: input.pinned,
    };
    let record: LessonRecord;
    if (this.indexRepo.upsertLessonWithAutoRetire && (scope.startsWith('ws:') || input.replaceLessonId)) {
      record = this.indexRepo.upsertLessonWithAutoRetire(
        { ...cleanInput, replaceLessonId: input.replaceLessonId },
        scope.startsWith('ws:') ? { maxActivePerScope: MAX_ACTIVE_LESSONS_PER_SCOPE, retireReason: 'auto-retire' } : undefined,
      ).lesson;
    } else {
      if (input.replaceLessonId) {
        const old = this.indexRepo.getLessonById(input.replaceLessonId);
        if (old && !old.supersededBy && old.scope === scope && old.status !== 'retired') {
          this.indexRepo.updateLessonGovernance(old.id, { status: 'retired', trials: old.trials, wins: old.wins, fails: old.fails, pinned: false, lastOutcomeAt: old.lastOutcomeAt });
        }
      }
      record = this.indexRepo.upsertLesson(cleanInput);
      if (record.scope.startsWith('ws:')) {
        for (const victim of pickLessonToAutoRetire(this.indexRepo.listLessons(record.scope), record.id)) {
          this.indexRepo.updateLessonGovernance(victim.id, { status: 'retired', trials: victim.trials, wins: victim.wins, fails: victim.fails, pinned: false, lastOutcomeAt: victim.lastOutcomeAt });
        }
      }
    }
    this.syncScopeLessonsMarkdown(record.scope);
    this.git.commit(`lesson(${record.scope}): ${record.summary.slice(0, 60)}`);
    this.eventBus.emit('memory.updated', { target: 'lesson', scope: record.scope, detail: record.summary });
    return record;
  }

  getLessonById(id: string): LessonRecord | null {
    return this.indexRepo.getLessonById(id);
  }

  recordLessonFeedback(input: LessonFeedbackInput): LessonRecord | null {
    const existing = this.indexRepo.getLessonById(input.lessonId);
    if (!existing || existing.supersededBy) return null;
    const patch = applyLessonFeedback(existing, input, new Date().toISOString());
    const taskKey = !input.byHuman && input.outcome ? input.sourceTaskId?.trim() : undefined;
    const res = taskKey && this.indexRepo.applyLessonFeedbackAtomic
      ? this.indexRepo.applyLessonFeedbackAtomic(existing.id, patch, { sourceTaskId: taskKey, outcome: input.outcome! })
      : { applied: true, lesson: this.indexRepo.updateLessonGovernance(existing.id, patch) };
    if (!res.applied || !res.lesson) return res.lesson;
    const updated = res.lesson;
    this.syncScopeLessonsMarkdown(updated.scope);
    const note = input.note ? ` (${redactSecrets(input.note).replace(/\s+/g, ' ').slice(0, 40)})` : '';
    this.git.commit(`lesson(feedback:${updated.scope}): ${updated.summary.slice(0, 40)} -> ${updated.status}${note}`);
    this.eventBus.emit('memory.updated', { target: 'lesson', scope: updated.scope, detail: `${updated.summary} -> ${updated.status}` });
    return updated;
  }

  listLessons(scope?: string): LessonRecord[] {
    return this.indexRepo.listLessons(scope);
  }

  deleteLesson(id: string): boolean {
    const existing = this.indexRepo.listLessons().find((l) => l.id === id);
    const removed = this.indexRepo.deleteLesson(id);
    if (removed && existing) {
      this.syncScopeLessonsMarkdown(existing.scope);
      this.git.commit(`lesson(delete): ${existing.summary.slice(0, 50)}`);
      this.eventBus.emit('memory.updated', { target: 'forget', detail: `deleted lesson ${id}` });
    }
    return removed;
  }

  search(query: string, limit = 8): { memories: MemorySearchHit[]; lessons: LessonRecord[] } {
    const q = query.trim();
    const active = (l: LessonRecord) => !l.supersededBy && l.status !== 'retired';
    if (!q) return { memories: [], lessons: this.indexRepo.listLessons().filter(active).slice(0, limit) };
    const memories = this.indexRepo.searchDocuments(q, limit);
    const lower = q.toLowerCase();
    const lessons = this.indexRepo
      .listLessons()
      .filter((l) => active(l) && (l.scope.toLowerCase().includes(lower) || l.summary.toLowerCase().includes(lower) || l.detail.toLowerCase().includes(lower)))
      .slice(0, limit);
    return { memories, lessons };
  }

  forget(topic: string): { removedCount: number } {
    const q = topic.trim().toLowerCase();
    if (!q) return { removedCount: 0 };
    let removedCount = 0;

    const touchedScopes = new Set<string>();
    for (const lesson of this.indexRepo.listLessons()) {
      if (!lesson.supersededBy && (lesson.summary.toLowerCase().includes(q) || lesson.detail.toLowerCase().includes(q))) {
        this.indexRepo.markLessonSuperseded(lesson.id, `forgotten:${new Date().toISOString()}`);
        touchedScopes.add(lesson.scope);
        removedCount += 1;
      }
    }
    for (const scope of touchedScopes) this.syncScopeLessonsMarkdown(scope);

    const coreLines = this.readCore().split(/\r?\n/);
    const filteredCore = coreLines.filter((line) => !line.toLowerCase().includes(q));
    if (filteredCore.length !== coreLines.length) {
      removedCount += coreLines.length - filteredCore.length;
      this.writeCore(filteredCore.join('\n'), `forget "${topic}"`);
    } else if (removedCount > 0) {
      this.git.commit(`memory(forget): ${topic.slice(0, 50)}`);
    }

    this.eventBus.emit('memory.updated', { target: 'forget', detail: `${topic} (${removedCount})` });
    return { removedCount };
  }

  listHistory(limit = 30): MemoryHistoryEntry[] {
    return this.git.listHistory(limit);
  }

  getDiff(hash: string): string {
    return this.git.getDiff(hash);
  }

  revertCommit(hash: string): boolean {
    const ok = this.git.revertCommit(hash);
    if (ok) {
      this.reindexAll();
      this.eventBus.emit('memory.updated', { target: 'restore', detail: `reverted ${hash.slice(0, 8)}` });
    }
    return ok;
  }

  private syncScopeLessonsMarkdown(scope: string): void {
    const items = this.indexRepo.listLessons(scope).filter((l) => !l.supersededBy);
    const filename = `${storageName(scope)}.md`;
    atomicWriteFile(path.join(this.lessonsDir, filename), formatScopeLessonsMarkdown(scope, items));
    const active = items.filter((l) => l.status !== 'retired');
    const rel = `lessons/${filename}`;
    if (active.length === 0) this.indexRepo.removeDocument(rel);
    else this.indexRepo.upsertDocument(rel, `Lessons: ${scope}`, formatScopeLessonsMarkdown(scope, active));
  }

  private reindexAll(): void {
    fs.mkdirSync(this.lessonsDir, { recursive: true });
    fs.mkdirSync(this.projectsDir, { recursive: true });
    const paths = [
      'memory/core.md', 'memory/inbox.md', ...this.listProjects().map((name) => `memory/projects/${name}`),
      ...fs.readdirSync(this.lessonsDir).filter((name) => name.endsWith('.md')).map((name) => `lessons/${name}`),
    ];
    const documents = [];
    const lessons: ParsedScopeLesson[] = [];
    for (const rel of paths) {
      const file = path.join(this.workspaceDir, rel);
      if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) continue;
      const content = redactSecrets(fs.readFileSync(file, 'utf8'));
      if (!rel.startsWith('lessons/')) { documents.push({ path: rel, title: path.basename(file), content }); continue; }
      const parsed = parseScopeLessonsMarkdown(content);
      if (!parsed) continue;
      lessons.push(...parsed.lessons);
      const active = parsed.lessons.filter((l) => (l.status ?? 'verified') !== 'retired')
        .map((l) => ({ kind: 'playbook' as const, status: 'verified' as const, niche: 'default', pinned: false, id: '', createdAt: '', updatedAt: '', ...l }));
      if (active.length > 0) documents.push({ path: rel, title: path.basename(file), content: formatScopeLessonsMarkdown(parsed.scope, active) });
    }
    this.indexRepo.rebuild(documents, lessons);
  }
}
