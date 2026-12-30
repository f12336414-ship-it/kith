export interface ParsedFrontmatter {
  meta: Record<string, string>;
  order: string[];
  body: string;
}

export interface ProjectSections {
  title: string;
  focus: string;
  progress: string[];
  nextStep: string;
}

export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!m) return { meta: {}, order: [], body: raw };
  const meta: Record<string, string> = {};
  const order: string[] = [];
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    if (!(kv[1] in meta)) order.push(kv[1]);
    meta[kv[1]] = kv[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return { meta, order, body: raw.slice(m[0].length) };
}

export function serializeFrontmatter(meta: Record<string, string>, order: string[]): string {
  const keys = [...new Set([...order, ...Object.keys(meta)])].filter(
    (k) => meta[k] !== undefined && meta[k] !== ''
  );
  if (keys.some(k => /[\r\n]/.test(meta[k]))) throw new Error('工作配置不能包含换行');
  return keys.length ? `---\n${keys.map((k) => `${k}: ${meta[k]}`).join('\n')}\n---\n\n` : '';
}

export function extractProjectSections(body: string, fallbackTitle: string): ProjectSections {
  let title = fallbackTitle;
  let headingFound = false;
  let bucket: 'focus' | 'progress' | 'next' | 'other' = 'other';
  const buckets = { focus: [] as string[], progress: [] as string[], next: [] as string[] };
  const fallback: string[] = [];

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!headingFound && /^#\s+(.+)$/.test(line)) {
      title = line.replace(/^#\s+/, '').trim() || fallbackTitle;
      headingFound = true;
      continue;
    }
    if (/^##\s+/.test(line)) {
      const h = line.replace(/^##\s+/, '').trim();
      bucket = /目标|定位|当前阶段重点|阶段重点|重点|简介|概述|背景|goal|focus|objective|overview/i.test(h)
        ? 'focus'
        : /当前进展|进展|已完成|近期产出|里程碑|progress|status|updates|done/i.test(h)
          ? 'progress'
          : /下一步|待办|计划|后续|next|todo|upcoming|action/i.test(h)
            ? 'next'
            : 'other';
      continue;
    }
    if (!line || line === '---' || line.startsWith('#')) continue;
    const cleaned = line.replace(/^[-*]\s+|\*\*|`/g, '').replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    fallback.push(cleaned);
    if (bucket !== 'other') buckets[bucket].push(cleaned);
  }

  return {
    title,
    focus: (buckets.focus[0] || fallback[0] || '').slice(0, 180),
    progress: buckets.progress.slice(0, 3).map((s) => s.slice(0, 120)),
    nextStep: (buckets.next[0] || '').slice(0, 180),
  };
}
