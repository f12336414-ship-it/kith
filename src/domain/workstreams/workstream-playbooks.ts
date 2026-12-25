export type PlaybookLifecycleStatus = 'trial' | 'verified' | 'retired' | 'superseded';

export interface PlaybookTransition {
  lessonId: string;
  version: number;
  status: PlaybookLifecycleStatus;
  scope: string;
  summary: string;
  content: string;
  kind?: 'invariant' | 'playbook' | 'antipattern';
  niche?: string;
  avoidWhen?: string;
  reason?: string;
  previousLessonId?: string;
  supersededBy?: string;
  updatedAt?: string;
}

const PLAYBOOK_EVENT_ID_RE = /^playbook:[^:\s]+:v[1-9]\d*$/;

export function computePlaybookEventId(lessonId: string, version: number): string {
  const cleanId = lessonId.trim();
  if (!cleanId || /[\s:]/.test(cleanId)) {
    throw new Error(`Invalid playbook lessonId: ${lessonId}`);
  }
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`Invalid playbook version: ${version}`);
  }
  return `playbook:${cleanId}:v${version}`;
}

export function isPlaybookSourceEventId(sourceEventId: string): boolean {
  return PLAYBOOK_EVENT_ID_RE.test(sourceEventId);
}

export function formatPlaybookTransitionBody(transition: PlaybookTransition): string {
  const eventId = computePlaybookEventId(transition.lessonId, transition.version);
  const lines = [
    `[Playbook ${eventId}]`,
    `status: ${transition.status}`,
    `version: ${transition.version}`,
    `scope: ${transition.scope.trim()}`,
    `summary: ${transition.summary.trim()}`,
  ];
  if (transition.kind) lines.push(`kind: ${transition.kind}`);
  if (transition.niche?.trim()) lines.push(`niche: ${transition.niche.trim()}`);
  if (transition.avoidWhen?.trim()) lines.push(`avoidWhen: ${transition.avoidWhen.trim()}`);
  if (transition.previousLessonId?.trim()) lines.push(`previousLessonId: ${transition.previousLessonId.trim()}`);
  if (transition.supersededBy?.trim()) lines.push(`supersededBy: ${transition.supersededBy.trim()}`);
  if (transition.reason?.trim()) lines.push(`reason: ${transition.reason.trim()}`);
  if (transition.updatedAt?.trim()) lines.push(`updatedAt: ${transition.updatedAt.trim()}`);
  lines.push('', transition.content.trim());
  return lines.join('\n');
}
