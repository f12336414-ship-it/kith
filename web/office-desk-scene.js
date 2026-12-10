import { escapeHtml } from './markdown.js';

const SHIRT_PALETTES = [
  ['#6d5ce7', '#5543c9'],
  ['#0ea5e9', '#0284c7'],
  ['#10b981', '#059669'],
  ['#f59e0b', '#d97706'],
  ['#ec4899', '#db2777'],
  ['#8b5cf6', '#7c3aed'],
];
const HAIR_COLORS = ['#1e293b', '#3f2a1d', '#111827', '#4a3728', '#2d3748'];
const SKIN_TONE = '#ffd7ba';
const SKIN_SHADOW = '#f3bfa0';

const SICK_RUN_STATUS = new Set(['failed', 'needs_human_check', 'waiting_approval']);

export function classifyWorkerMood(ws) {
  if (
    ws.phase === 'circuit_open' ||
    ws.phase === 'waiting_user' ||
    ws.latestActivity?.status === 'error' ||
    SICK_RUN_STATUS.has(ws.recentRuns?.[0]?.status)
  ) {
    return 'sick';
  }
  if (ws.status === 'active' && (ws.phase === 'running' || ws.phase === 'waiting_event')) {
    return 'working';
  }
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
    return `<path d="M137 64c0-17 10-27 23-27s23 10 23 27c-3-8-10-12-23-12s-20 4-23 12z" fill="${color}"/><path d="M139 58c6 3 15 3 22-4 5 5 12 6 20 3-4-9-11-15-21-15-10 0-17 6-21 16z" fill="${color}"/>`;
  }
  if (styleIdx === 1) {
    return `<path d="M134 69c-2-20 9-33 26-33s28 13 26 33c-3 6-6 9-8 9 1-14-6-23-18-23s-19 9-18 23c-3 0-6-3-8-9z" fill="${color}"/>`;
  }
  if (styleIdx === 2) {
    return `<circle cx="160" cy="36" r="9" fill="${color}"/><path d="M137 66c0-18 10-27 23-27s23 9 23 27c-5-7-12-10-23-10s-18 3-23 10z" fill="${color}"/>`;
  }
  if (styleIdx === 3) {
    return `<path d="M138 64c-1-16 8-26 22-26s23 10 22 26c-4-7-10-10-18-9l-8-5-7 6c-5-1-8 2-11 8z" fill="${color}"/>`;
  }
  return `<path d="M138 65c0-16 10-26 22-26s22 10 22 26c-3-9-11-14-22-14s-19 5-22 14z" fill="${color}"/><path d="M137 64l-4 17 8-2zm46 0l4 17-8-2z" fill="${color}"/>`;
}

function renderScreenContent(ws, mood) {
  const hint = `${ws.slug} ${(ws.platforms || []).join(' ')}`.toLowerCase();
  if (mood === 'sick') {
    return `
      <rect x="82" y="45" width="76" height="46" rx="4" fill="#2a1215"/>
      <path d="M90 71h13l6-12 7 21 7-15 6 6h19" fill="none" stroke="#f87171" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="145" cy="54" r="6" fill="#ef4444"/>
      <text x="145" y="57.5" text-anchor="middle" font-size="9.5" font-weight="700" fill="#fff">!</text>`;
  }
  if (mood === 'slacking') {
    return `
      <rect x="82" y="45" width="76" height="46" rx="4" fill="#132238"/>
      <ellipse cx="116" cy="68" rx="14" ry="8" fill="#38bdf8" opacity="0.85"/>
      <polygon points="129,68 139,61 139,75" fill="#0ea5e9"/>
      <circle cx="109" cy="66" r="1.8" fill="#0f172a"/>
      <circle cx="144" cy="56" r="2.2" fill="#bae6fd" opacity="0.7"/>
      <circle cx="149" cy="50" r="1.4" fill="#bae6fd" opacity="0.6"/>`;
  }
  if (hint.includes('email') || hint.includes('qq') || hint.includes('163')) {
    const lineColor = ws.phase === 'running' ? '#38bdf8' : '#4ade80';
    return `
      <rect x="82" y="45" width="76" height="46" rx="4" fill="#111827"/>
      <rect x="88" y="51" width="32" height="22" rx="2.5" fill="none" stroke="${lineColor}" stroke-width="1.6"/>
      <path d="M88 53l16 11 16-11" fill="none" stroke="${lineColor}" stroke-width="1.5"/>
      <rect x="126" y="52" width="26" height="4" rx="2" fill="#334155"/>
      <rect x="126" y="60" width="21" height="4" rx="2" fill="#475569"/>
      <rect x="88" y="79" width="64" height="5" rx="2.5" fill="#1f2937"/>
      <circle class="desk-radar-line" cx="147" cy="54" r="3" fill="${lineColor}"/>`;
  }
  if (hint.includes('csdn') || hint.includes('x')) {
    return `
      <rect x="82" y="45" width="76" height="46" rx="4" fill="#111827"/>
      <rect x="88" y="50" width="26" height="34" rx="2.5" fill="#1e293b"/>
      <rect x="92" y="55" width="18" height="9" rx="1.5" fill="#8b7cf6"/>
      <rect x="92" y="68" width="18" height="3" rx="1.5" fill="#64748b"/>
      <rect x="92" y="74" width="13" height="3" rx="1.5" fill="#475569"/>
      <rect x="119" y="52" width="33" height="4" rx="2" fill="#38bdf8"/>
      <rect x="119" y="60" width="28" height="4" rx="2" fill="#64748b"/>
      <rect x="119" y="68" width="31" height="4" rx="2" fill="#475569"/>
      <rect x="119" y="76" width="22" height="4" rx="2" fill="#22c55e"/>`;
  }
  return `
    <rect x="82" y="45" width="76" height="46" rx="4" fill="#111827"/>
    <rect x="88" y="51" width="34" height="4" rx="2" fill="#8b7cf6"/>
    <rect x="88" y="59" width="54" height="4" rx="2" fill="#38bdf8"/>
    <rect x="88" y="67" width="44" height="4" rx="2" fill="#4ade80"/>
    <rect x="88" y="75" width="60" height="4" rx="2" fill="#475569"/>`;
}

function renderHumanArms(mood, phase, [shirtA]) {
  if (mood === 'sick') {
    return `
      <path d="M137 95q-14 10-8 23" fill="none" stroke="${shirtA}" stroke-width="11" stroke-linecap="round"/>
      <circle cx="131" cy="119" r="5" fill="${SKIN_TONE}"/>
      <g class="desk-hand-wave">
        <path d="M182 95q16-14 14-34" fill="none" stroke="${shirtA}" stroke-width="11" stroke-linecap="round"/>
        <circle cx="196" cy="59" r="5.5" fill="${SKIN_TONE}"/>
        <circle cx="206" cy="48" r="7" fill="#ef4444"/>
        <text x="206" y="52" text-anchor="middle" font-size="10" font-weight="700" fill="#fff">!</text>
      </g>`;
  }
  if (mood === 'slacking') {
    return `
      <path d="M137 96q-10 12 4 21" fill="none" stroke="${shirtA}" stroke-width="11" stroke-linecap="round"/>
      <path d="M182 96q10 12 -4 21" fill="none" stroke="${shirtA}" stroke-width="11" stroke-linecap="round"/>
      <circle cx="143" cy="116" r="4.8" fill="${SKIN_TONE}"/>
      <circle cx="177" cy="116" r="4.8" fill="${SKIN_TONE}"/>
      <rect x="152" y="102" width="14" height="20" rx="3" fill="#1e293b" stroke="#38bdf8" stroke-width="1.3"/>
      <rect x="155" y="106" width="8" height="11" rx="1.5" fill="#38bdf8" opacity="0.45"/>`;
  }
  const clsL = phase === 'running' ? 'desk-hand-l' : '';
  const clsR = phase === 'running' ? 'desk-hand-r' : '';
  return `
    <g class="${clsL}">
      <path d="M138 95q-12 16-3 25" fill="none" stroke="${shirtA}" stroke-width="11" stroke-linecap="round"/>
      <circle cx="138" cy="121" r="5" fill="${SKIN_TONE}"/>
    </g>
    <g class="${clsR}">
      <path d="M182 95q12 16 3 25" fill="none" stroke="${shirtA}" stroke-width="11" stroke-linecap="round"/>
      <circle cx="182" cy="121" r="5" fill="${SKIN_TONE}"/>
    </g>`;
}

export function renderHumanDeskScene(ws, seatNumber = 1) {
  const seed = hashStr(ws.slug || 'work');
  const shirt = SHIRT_PALETTES[seed % SHIRT_PALETTES.length];
  const hairColor = HAIR_COLORS[(seed >> 2) % HAIR_COLORS.length];
  const hairStyle = (seed >> 4) % 5;
  const hasGlasses = (seed >> 3) % 2 === 0;
  const mood = classifyWorkerMood(ws);
  const phase = ws.phase || 'ready';
  const ledColor = mood === 'sick' ? '#ef4444' : mood === 'working' ? '#22c55e' : '#f59e0b';
  const ledCls = mood === 'sick' || mood === 'working' ? 'desk-led-live' : '';
  const seatLabel = `工位 #${String(seatNumber).padStart(2, '0')}`;

  const eyes = mood === 'sick'
    ? '<path d="M147 65l7 4M154 65l-7 4M166 65l7 4M173 65l-7 4" fill="none" stroke="#1e293b" stroke-width="1.6" stroke-linecap="round"/>'
    : mood === 'slacking'
      ? '<path d="M147 68q3-3 6 0M166 68q3-3 6 0" fill="none" stroke="#1e293b" stroke-width="1.8" stroke-linecap="round"/>'
      : '<circle cx="151" cy="67" r="2.2" fill="#1e293b"/><circle cx="169" cy="67" r="2.2" fill="#1e293b"/>';
  const mouth = mood === 'sick'
    ? '<path d="M154 77q6-4 12 0" fill="none" stroke="#b91c1c" stroke-width="1.8" stroke-linecap="round"/><rect x="163" y="75" width="14" height="3.2" rx="1.6" transform="rotate(14 163 75)" fill="#f8fafc" stroke="#94a3b8" stroke-width="0.8"/>'
    : phase === 'running'
      ? '<path d="M156 76h8" fill="none" stroke="#b45309" stroke-width="1.7" stroke-linecap="round"/>'
      : '<path d="M154 75q6 5 12 0" fill="none" stroke="#b45309" stroke-width="1.8" stroke-linecap="round"/>';
  const glasses = hasGlasses && mood !== 'sick'
    ? '<rect x="145" y="62" width="12" height="9" rx="3" fill="none" stroke="#334155" stroke-width="1.5"/><rect x="163" y="62" width="12" height="9" rx="3" fill="none" stroke="#334155" stroke-width="1.5"/><path d="M157 66h6" stroke="#334155" stroke-width="1.4"/>'
    : '';
  const feverPatch = mood === 'sick'
    ? '<rect x="148" y="51" width="24" height="7.5" rx="2.5" fill="#e0f2fe" stroke="#7dd3fc" stroke-width="1"/>'
    : '';
  const headset = mood === 'working' && phase === 'waiting_event'
    ? '<path d="M137 64c0-15 10-25 23-25s23 10 23 25" fill="none" stroke="#38bdf8" stroke-width="2.6"/><rect x="133" y="61" width="5" height="12" rx="2.5" fill="#0284c7"/><rect x="182" y="61" width="5" height="12" rx="2.5" fill="#0284c7"/>'
    : '';
  const mugSteam = mood === 'slacking' || (mood === 'working' && phase === 'waiting_event')
    ? '<path class="desk-steam" d="M226 105q-3-4 0-8M232 105q3-4 0-8" fill="none" stroke="var(--text-muted)" stroke-width="1.4" stroke-linecap="round" opacity="0.6"/>'
    : '';
  const deskProp = mood === 'sick'
    ? '<g><rect x="244" y="102" width="38" height="17" rx="4" fill="var(--bg-surface)" stroke="#ef4444" stroke-width="1.3"/><text x="263" y="114" text-anchor="middle" font-size="9.5" fill="#ef4444" font-weight="700">求支援</text></g>'
    : mood === 'slacking'
      ? '<g><rect x="244" y="102" width="38" height="17" rx="4" fill="var(--bg-surface)" stroke="#f59e0b" stroke-width="1.3"/><text x="263" y="114" text-anchor="middle" font-size="9.5" fill="#f59e0b" font-weight="600">摸鱼中</text></g>'
      : '<g><rect x="252" y="106" width="18" height="13" rx="3" fill="#d97706"/><circle cx="257" cy="100" r="6" fill="#22c55e"/><circle cx="264" cy="99" r="5" fill="#16a34a"/><circle cx="261" cy="94" r="4.5" fill="#4ade80"/></g>';

  return `
    <svg class="desk-svg" viewBox="0 0 320 172" aria-hidden="true">
      <rect x="10" y="10" width="300" height="126" rx="14" fill="var(--bg-canvas)" stroke="var(--border)" stroke-width="1.2"/>
      <rect x="22" y="16" width="68" height="20" rx="7" fill="var(--bg-surface)" stroke="var(--border)"/>
      <circle class="${ledCls}" cx="33" cy="26" r="3.8" fill="${ledColor}"/>
      <text x="41" y="29.5" font-size="10.5" font-weight="600" fill="var(--text-main)">${escapeHtml(seatLabel)}</text>

      <g transform="translate(22, 0)">
        <rect x="132" y="42" width="56" height="62" rx="14" fill="var(--bg-muted)" stroke="var(--border)" stroke-width="1.4"/>
        <path d="M132 122c0-20 11-31 28-31s28 11 28 31z" fill="${shirt[0]}"/>
        <path d="M148 92c3 5 21 5 24 0l4 29h-32z" fill="${shirt[1]}" opacity="0.35"/>
        <rect x="154" y="83" width="12" height="11" rx="4" fill="${SKIN_SHADOW}"/>
        <circle cx="160" cy="66" r="21" fill="${SKIN_TONE}"/>
        <circle cx="145" cy="72" r="3.2" fill="#fda4af" opacity="${mood === 'sick' ? '0.9' : '0.55'}"/>
        <circle cx="175" cy="72" r="3.2" fill="#fda4af" opacity="${mood === 'sick' ? '0.9' : '0.55'}"/>
        ${eyes}${glasses}${mouth}${renderHair(hairStyle, hairColor)}${feverPatch}${headset}
        ${renderHumanArms(mood, phase, shirt)}
      </g>

      <rect x="18" y="119" width="284" height="12" rx="5" fill="var(--bg-surface)" stroke="var(--border)" stroke-width="1.5"/>
      <rect x="28" y="131" width="12" height="30" rx="4" fill="var(--bg-muted)" stroke="var(--border)"/>
      <rect x="280" y="131" width="12" height="30" rx="4" fill="var(--bg-muted)" stroke="var(--border)"/>

      <g transform="translate(-34, 4)">
        <rect x="76" y="39" width="88" height="58" rx="7" fill="#334155" stroke="var(--border)" stroke-width="1.5"/>
        ${renderScreenContent(ws, mood)}
        <rect x="115" y="97" width="10" height="14" fill="#64748b"/>
        <rect x="104" y="109" width="32" height="6" rx="3" fill="#64748b"/>
      </g>

      <g transform="translate(22, 0)">
        <rect x="132" y="113" width="56" height="6" rx="2.5" fill="var(--bg-muted)" stroke="var(--border)"/>
        <ellipse cx="201" cy="116" rx="7" ry="3.5" fill="var(--bg-muted)" stroke="var(--border)"/>
      </g>
      <g transform="translate(14, 0)">
        <rect x="220" y="107" width="16" height="12" rx="3" fill="var(--bg-surface)" stroke="var(--border)" stroke-width="1.4"/>
        <path d="M236 110c4 0 4 6 0 6" fill="none" stroke="var(--border)" stroke-width="1.5"/>
        ${mugSteam}${deskProp}
      </g>
    </svg>`;
}

export function renderEmptyDeskSvg() {
  return `
    <svg class="desk-svg desk-svg-empty" viewBox="0 0 320 120" aria-hidden="true">
      <rect x="24" y="10" width="272" height="92" rx="12" fill="none" stroke="var(--border)" stroke-width="1.6" stroke-dasharray="6 5"/>
      <rect x="52" y="76" width="216" height="9" rx="4.5" fill="var(--bg-muted)" stroke="var(--border)" stroke-width="1.2"/>
      <circle cx="160" cy="46" r="15" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.5"/>
      <path d="M160 39v14M153 46h14" stroke="var(--accent)" stroke-width="2.2" stroke-linecap="round"/>
    </svg>`;
}
