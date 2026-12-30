import fs from 'node:fs';
import path from 'node:path';
import type { SkillLoaderPort } from '../../contracts/ports.js';
import type { SkillDocument, SkillSummary } from '../../contracts/runtime-types.js';

export type FrontmatterParser = (raw: string) => { meta: Record<string, string>; body: string };

const PASSTHROUGH_PARSER: FrontmatterParser = (raw) => ({ meta: {}, body: raw });

export class SkillLoader implements SkillLoaderPort {
  private readonly skillsDir: string;
  private readonly parseFrontmatter: FrontmatterParser;

  constructor(workspaceDir: string, parseFrontmatter: FrontmatterParser = PASSTHROUGH_PARSER) {
    this.skillsDir = path.join(workspaceDir, 'skills');
    this.parseFrontmatter = parseFrontmatter;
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
    const { meta, body } = this.parseFrontmatter(raw);
    const normMeta: Record<string, string> = {};
    for (const [k, v] of Object.entries(meta)) normMeta[k.toLowerCase()] = v;
    const firstLine = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'));
    return {
      id,
      name: normMeta.name || id,
      description: normMeta.description || firstLine || 'Workspace skill workflow',
      scope: normMeta.scope || `skill:${id}`,
      filePath,
      content: raw,
    };
  }
}
