import fs from 'node:fs';
import path from 'node:path';
import type { SkillLoaderPort } from '../../contracts/ports.js';
import type { SkillDocument, SkillSummary } from '../../contracts/runtime-types.js';

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw };
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      meta[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
  }
  return { meta, body: match[2] };
}

export class SkillLoader implements SkillLoaderPort {
  private readonly skillsDir: string;

  constructor(workspaceDir: string) {
    this.skillsDir = path.join(workspaceDir, 'skills');
    fs.mkdirSync(this.skillsDir, { recursive: true });
  }

  listSkills(): SkillSummary[] {
    if (!fs.existsSync(this.skillsDir)) return [];
    const results: SkillSummary[] = [];
    for (const entry of fs.readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const filePath = path.join(this.skillsDir, entry.name, 'SKILL.md');
      if (!fs.existsSync(filePath)) continue;
      const doc = this.loadSkillFile(entry.name, filePath);
      results.push({
        id: doc.id,
        name: doc.name,
        description: doc.description,
        scope: doc.scope,
        filePath: doc.filePath,
      });
    }
    return results.sort((a, b) => a.id.localeCompare(b.id));
  }

  readSkill(id: string): SkillDocument | null {
    const safeId = path.basename(id.trim());
    if (!safeId) return null;
    const filePath = path.join(this.skillsDir, safeId, 'SKILL.md');
    if (!fs.existsSync(filePath)) return null;
    return this.loadSkillFile(safeId, filePath);
  }

  private loadSkillFile(id: string, filePath: string): SkillDocument {
    const raw = fs.readFileSync(filePath, 'utf8');
    const { meta, body } = parseFrontmatter(raw);
    const firstLine = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'));
    return {
      id,
      name: meta.name || id,
      description: meta.description || firstLine || 'Workspace skill workflow',
      scope: meta.scope || `skill:${id}`,
      filePath,
      content: raw,
    };
  }
}
