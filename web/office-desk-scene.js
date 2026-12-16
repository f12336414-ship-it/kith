const HAIR_COLORS = ['#1e293b', '#3f2a1d', '#111827', '#4a3728', '#2d3748'];
const SKIN_TONE = '#ffd7ba';
const SKIN_SHADOW = '#f3bfa0';

const SICK_RUN_STATUS = new Set(['failed', 'needs_human_check', 'waiting_approval']);

export const MOOD_PALETTE = {
  sick: { body: '#ef4444', shade: '#b91c1c', glow: 'rgba(239,68,68,0.22)', screen: '#2a1215', label: '生病' },
  attention: { body: '#eab308', shade: '#a16207', glow: 'rgba(234,179,8,0.22)', screen: '#26210f', label: '待确认' },
  working: { body: '#f97316', shade: '#c2410c', glow: 'rgba(249,115,22,0.22)', screen: '#1f1712', label: '干活中' },
  slacking: { body: '#22c55e', shade: '#15803d', glow: 'rgba(34,197,94,0.20)', screen: '#112218', label: '摸鱼中' },
};

/**
 * @typedef {import('../src/contracts/workstream-types.js').WorkstreamRecord} WorkstreamRecord
 * @typedef {import('../src/contracts/workstream-types.js').WorkstreamMood} WorkstreamMood
 */

/**
 * Resolve authoritative UI mood from backend workstream record.
 * @param {Partial<WorkstreamRecord> | null | undefined} ws
 * @returns {WorkstreamMood}
 */
export function classifyWorkerMood(ws) {
  if (ws?.mood && Object.hasOwn(MOOD_PALETTE, ws.mood)) return ws.mood;
  if (ws?.phase === 'circuit_open' || ws?.waitFor?.toLowerCase?.().startsWith('login:') || ws?.recentRuns?.[0]?.status === 'failed') return 'sick';
  if (ws?.phase === 'waiting_user' || ['waiting_approval', 'needs_human_check'].includes(ws?.recentRuns?.[0]?.status)) return 'attention';
  if (ws?.status === 'active' && ws?.phase === 'running') return 'working';
  return 'slacking';
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function renderHair(styleIdx, color) {
  if (styleIdx === 0) {
    return `<path d="M137 58c0-17 10-27 23-27s23 10 23 27c-3-8-10-12-23-12s-20 4-23 12z" fill="${color}"/><path d="M139 52c6 3 15 3 22-4 5 5 12 6 20 3-4-9-11-15-21-15-10 0-17 6-21 16z" fill="${color}"/>`;
  }
  if (styleIdx === 1) {
    return `<path d="M134 63c-2-20 9-33 26-33s28 13 26 33c-3 6-6 9-8 9 1-14-6-23-18-23s-19 9-18 23c-3 0-6-3-8-9z" fill="${color}"/>`;
  }
  if (styleIdx === 2) {
    return `<circle cx="160" cy="30" r="9" fill="${color}"/><path d="M137 60c0-18 10-27 23-27s23 9 23 27c-5-7-12-10-23-10s-18 3-23 10z" fill="${color}"/>`;
  }
  if (styleIdx === 3) {
    return `<path d="M138 58c-1-16 8-26 22-26s23 10 22 26c-4-7-10-10-18-9l-8-5-7 6c-5-1-8 2-11 8z" fill="${color}"/>`;
  }
  return `<path d="M138 59c0-16 10-26 22-26s22 10 22 26c-3-9-11-14-22-14s-19 5-22 14z" fill="${color}"/><path d="M137 58l-4 16 8-2zm46 0l4 16-8-2z" fill="${color}"/>`;
}

function renderScreenContent(mood, pal) {
  if (mood === 'sick') {
    return `
      <rect x="34" y="34" width="68" height="42" rx="4" fill="${pal.screen}"/>
      <path d="M41 58h11l5-10 6 17 6-12 5 5h20" fill="none" stroke="${pal.body}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="92" cy="43" r="5" fill="${pal.body}"/>
      <text x="92" y="46.5" text-anchor="middle" font-size="8.5" font-weight="700" fill="#fff">!</text>`;
  }
  if (mood === 'attention') {
    return `
      <rect x="34" y="34" width="68" height="42" rx="4" fill="${pal.screen}"/>
      <rect x="41" y="43" width="34" height="4.5" rx="2" fill="${pal.body}" opacity="0.85"/>
      <rect x="41" y="53" width="44" height="4" rx="2" fill="#fde047" opacity="0.55"/>
      <rect x="41" y="63" width="26" height="4" rx="2" fill="#64748b"/>
      <circle cx="92" cy="43" r="5.5" fill="${pal.body}"/>
      <text x="92" y="46.5" text-anchor="middle" font-size="8.5" font-weight="700" fill="#0f172a">?</text>`;
  }
  if (mood === 'working') {
    return `
      <rect x="34" y="34" width="68" height="42" rx="4" fill="${pal.screen}"/>
      <rect x="40" y="41" width="30" height="4" rx="2" fill="${pal.body}"/>
      <rect x="40" y="49" width="48" height="4" rx="2" fill="#fb923c" opacity="0.75"/>
      <rect x="40" y="57" width="38" height="4" rx="2" fill="#fdba74" opacity="0.6"/>
      <rect x="40" y="65" width="54" height="4" rx="2" fill="#475569"/>
      <circle class="desk-radar-line" cx="93" cy="43" r="3" fill="${pal.body}"/>`;
  }
  return `
    <rect x="34" y="34" width="68" height="42" rx="4" fill="${pal.screen}"/>
    <ellipse cx="64" cy="55" rx="12" ry="7" fill="${pal.body}" opacity="0.82"/>
    <polygon points="75,55 84,49 84,61" fill="${pal.shade}"/>
    <circle cx="58" cy="53" r="1.6" fill="#0f172a"/>
    <circle cx="88" cy="44" r="2" fill="#86efac" opacity="0.7"/>
    <circle cx="93" cy="39" r="1.3" fill="#86efac" opacity="0.6"/>`;
}

function renderHumanArms(mood, pal) {
  if (mood === 'sick') {
    return `
      <path d="M137 89q-13 10-7 22" fill="none" stroke="${pal.body}" stroke-width="11" stroke-linecap="round"/>
      <circle cx="131" cy="112" r="4.8" fill="${SKIN_TONE}"/>
      <g class="desk-hand-wave">
        <path d="M182 89q15-13 13-32" fill="none" stroke="${pal.body}" stroke-width="11" stroke-linecap="round"/>
        <circle cx="195" cy="55" r="5.2" fill="${SKIN_TONE}"/>
        <circle cx="205" cy="45" r="6.5" fill="${pal.body}"/>
        <text x="205" y="48.5" text-anchor="middle" font-size="9.5" font-weight="700" fill="#fff">!</text>
      </g>`;
  }
  if (mood === 'attention') {
    return `
      <path d="M137 89q-11 12-4 23" fill="none" stroke="${pal.body}" stroke-width="11" stroke-linecap="round"/>
      <circle cx="135" cy="113" r="4.8" fill="${SKIN_TONE}"/>
      <g class="desk-hand-wave">
        <path d="M182 89q14-12 12-28" fill="none" stroke="${pal.body}" stroke-width="11" stroke-linecap="round"/>
        <circle cx="194" cy="59" r="5.2" fill="${SKIN_TONE}"/>
        <circle cx="205" cy="47" r="6.5" fill="${pal.body}"/>
        <text x="205" y="50.5" text-anchor="middle" font-size="9.5" font-weight="700" fill="#0f172a">?</text>
      </g>`;
  }
  if (mood === 'working') {
    return `
      <g class="desk-hand-l">
        <path d="M138 89q-11 15-3 24" fill="none" stroke="${pal.body}" stroke-width="11" stroke-linecap="round"/>
        <circle cx="138" cy="114" r="4.8" fill="${SKIN_TONE}"/>
      </g>
      <g class="desk-hand-r">
        <path d="M182 89q11 15 3 24" fill="none" stroke="${pal.body}" stroke-width="11" stroke-linecap="round"/>
        <circle cx="182" cy="114" r="4.8" fill="${SKIN_TONE}"/>
      </g>`;
  }
  return `
    <path d="M137 90q-9 11 4 20" fill="none" stroke="${pal.body}" stroke-width="11" stroke-linecap="round"/>
    <path d="M182 90q9 11-4 20" fill="none" stroke="${pal.body}" stroke-width="11" stroke-linecap="round"/>
    <circle cx="143" cy="109" r="4.6" fill="${SKIN_TONE}"/>
    <circle cx="177" cy="109" r="4.6" fill="${SKIN_TONE}"/>
    <rect x="153" y="96" width="13" height="18" rx="2.5" fill="#1e293b" stroke="${pal.body}" stroke-width="1.3"/>
    <rect x="156" y="100" width="7" height="10" rx="1.2" fill="${pal.body}" opacity="0.45"/>`;
}

export function renderHumanDeskScene(ws, opts = {}) {
  const hideMonitor = Boolean(opts.hideMonitor);
  const seed = hashStr(ws.slug || 'work');
  const hairColor = HAIR_COLORS[(seed >> 2) % HAIR_COLORS.length];
  const hairStyle = (seed >> 4) % 5;
  const hasGlasses = (seed >> 3) % 2 === 0;
  const mood = classifyWorkerMood(ws);
  const pal = MOOD_PALETTE[mood];

  const eyes = mood === 'sick'
    ? '<path d="M147 59l7 4M154 59l-7 4M166 59l7 4M173 59l-7 4" fill="none" stroke="#1e293b" stroke-width="1.6" stroke-linecap="round"/>'
    : mood === 'slacking'
      ? '<path d="M147 62q3-3 6 0M166 62q3-3 6 0" fill="none" stroke="#1e293b" stroke-width="1.8" stroke-linecap="round"/>'
      : '<circle cx="151" cy="61" r="2.2" fill="#1e293b"/><circle cx="169" cy="61" r="2.2" fill="#1e293b"/>';
  const mouth = mood === 'sick'
    ? '<path d="M154 71q6-4 12 0" fill="none" stroke="#b91c1c" stroke-width="1.8" stroke-linecap="round"/>'
    : mood === 'attention'
      ? '<path d="M155 70q5 2 10 0" fill="none" stroke="#a16207" stroke-width="1.7" stroke-linecap="round"/>'
      : mood === 'working'
        ? '<path d="M156 70h8" fill="none" stroke="#b45309" stroke-width="1.7" stroke-linecap="round"/>'
        : '<path d="M154 69q6 5 12 0" fill="none" stroke="#15803d" stroke-width="1.8" stroke-linecap="round"/>';
  const glasses = hasGlasses && mood !== 'sick'
    ? '<rect x="145" y="56" width="12" height="9" rx="3" fill="none" stroke="#334155" stroke-width="1.4"/><rect x="163" y="56" width="12" height="9" rx="3" fill="none" stroke="#334155" stroke-width="1.4"/><path d="M157 60h6" stroke="#334155" stroke-width="1.3"/>'
    : '';
  const feverPatch = mood === 'sick'
    ? '<rect x="148" y="45" width="24" height="7" rx="2.5" fill="#e0f2fe" stroke="#7dd3fc" stroke-width="1"/>'
    : '';
  const mugSteam = mood === 'slacking'
    ? '<path class="desk-steam" d="M236 98q-3-4 0-8M242 98q3-4 0-8" fill="none" stroke="var(--text-muted)" stroke-width="1.4" stroke-linecap="round" opacity="0.65"/>'
    : '';

  return `
    <svg class="desk-svg" viewBox="0 0 280 144" aria-hidden="true">
      <rect x="6" y="6" width="268" height="128" rx="14" fill="var(--bg-canvas)" stroke="${pal.body}" stroke-opacity="0.35" stroke-width="1.2"/>
      <ellipse cx="176" cy="76" rx="44" ry="42" fill="${pal.glow}"/>

      <g transform="translate(${hideMonitor ? 24 : 16}, 0)">
        <rect x="132" y="36" width="56" height="60" rx="14" fill="var(--bg-muted)" stroke="${pal.body}" stroke-opacity="0.4" stroke-width="1.3"/>
        <path d="M132 115c0-20 11-31 28-31s28 11 28 31z" fill="${pal.body}"/>
        <path d="M148 85c3 5 21 5 24 0l4 29h-32z" fill="${pal.shade}" opacity="0.35"/>
        <rect x="154" y="77" width="12" height="10" rx="4" fill="${SKIN_SHADOW}"/>
        <circle cx="160" cy="60" r="20" fill="${SKIN_TONE}"/>
        <circle cx="145" cy="66" r="3" fill="#fda4af" opacity="${mood === 'sick' ? '0.9' : '0.5'}"/>
        <circle cx="175" cy="66" r="3" fill="#fda4af" opacity="${mood === 'sick' ? '0.9' : '0.5'}"/>
        ${eyes}${glasses}${mouth}${renderHair(hairStyle, hairColor)}${feverPatch}
        ${renderHumanArms(mood, pal)}
      </g>

      <rect x="16" y="112" width="248" height="11" rx="5" fill="var(--bg-surface)" stroke="var(--border)" stroke-width="1.4"/>
      ${hideMonitor ? '' : `
      <rect x="28" y="29" width="80" height="52" rx="7" fill="#334155" stroke="${pal.body}" stroke-opacity="0.45" stroke-width="1.4"/>
      ${renderScreenContent(mood, pal)}
      <rect x="63" y="81" width="10" height="22" fill="#64748b"/>
      <rect x="52" y="102" width="32" height="5" rx="2.5" fill="#64748b"/>`}

      <rect x="148" y="106" width="52" height="6" rx="2.5" fill="var(--bg-muted)" stroke="var(--border)"/>
      <rect x="230" y="100" width="15" height="11" rx="3" fill="var(--bg-surface)" stroke="var(--border)" stroke-width="1.3"/>
      <path d="M245 103c4 0 4 5 0 5" fill="none" stroke="var(--border)" stroke-width="1.4"/>
      ${mugSteam}
    </svg>`;
}

export function renderEmptyDeskSvg() {
  return `
    <svg class="desk-svg desk-svg-empty" viewBox="0 0 280 112" aria-hidden="true">
      <rect x="20" y="10" width="240" height="88" rx="12" fill="none" stroke="var(--border)" stroke-width="1.5" stroke-dasharray="6 5"/>
      <circle cx="140" cy="46" r="14" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.5"/>
      <path d="M140 40v12M134 46h12" stroke="var(--accent)" stroke-width="2" stroke-linecap="round"/>
    </svg>`;
}
