import { escapeHtml } from './markdown.js';

const LANE_LABELS = { chat: '对话', task: '后台任务', proactive: '主动巡检' };
const LANE_TONES = { chat: 'var(--accent)', task: 'var(--ok)', proactive: 'var(--warn)' };
const NOTICE_STATUS = {
  queued: '待送达',
  local: '仅本地',
  uncertain: '送达待确认',
  delivered: '通道已受理',
  drafted: '草稿',
  acked: '已确认',
  ignored: '已忽略',
};
const EVO_STATUS = {
  pending: { text: '准备中', cls: '' },
  verified: { text: '已验证', cls: 'badge-accent' },
  waiting_approval: { text: '待批准', cls: 'badge-warn' },
  applied: { text: '已生效', cls: 'badge-ok' },
  rejected: { text: '已拒绝', cls: 'badge-danger' },
  failed: { text: '失败', cls: 'badge-danger' },
};
const TIER_LABELS = { L1: 'L1 技能', L2: 'L2 工具', L3: 'L3 核心' };

const $ = (id) => document.getElementById(id);
const visibleNotice = (status) => ['queued', 'local', 'uncertain', 'delivered'].includes(status);

function formatCompact(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2).replace(/\.00$/, '')}M`;
  if (num >= 10_000) return `${(num / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return num.toLocaleString();
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (totalSec < 60) return `${((Number(ms) || 0) / 1000).toFixed(1)}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (v) => String(v).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function localTodayStr() {
  const d = new Date();
  const p = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function cleanEvoSummary(tier, summary) {
  const raw = String(summary || '').trim();
  if (tier === 'L1') return raw.replace(/^L1\s*skill:\s*/i, '').trim() || raw;
  return raw;
}

export function renderUsageDashboard(usage = {}) {
  const cardsEl = $('usage-cards');
  if (cardsEl) renderStatCards(cardsEl, usage);
  const chartEl = $('usage-daily-chart');
  if (chartEl) renderDailyChart(chartEl, usage.daily || []);
  const breakdownEl = $('usage-breakdown');
  if (breakdownEl) renderBreakdown(breakdownEl, usage.byLane || [], usage.byModel || []);
}

function renderStatCards(container, usage) {
  const calls = Number(usage.totalCalls) || 0;
  const tools = Number(usage.totalToolCalls) || 0;
  const inTok = Number(usage.totalInputTokens) || 0;
  const outTok = Number(usage.totalOutputTokens) || 0;
  const totalTok = inTok + outTok;
  const subTok = (Number(usage.subscriptionInputTokens) || 0) + (Number(usage.subscriptionOutputTokens) || 0);
  const apiTok = (Number(usage.apiInputTokens) || 0) + (Number(usage.apiOutputTokens) || 0);
  const durMs = Number(usage.totalDurationMs) || 0;

  const lanes = new Map((usage.byLane || []).map((x) => [x.key, x.calls]));
  const chatCalls = lanes.get('chat') || 0;
  const taskCalls = lanes.get('task') || 0;
  const todayPoint = (usage.daily || []).find((d) => d.day === localTodayStr());
  const avgTools = calls > 0 ? (tools / calls).toFixed(1) : '0.0';
  const avgDurMs = calls > 0 ? durMs / calls : 0;
  const subPct = totalTok > 0 ? Math.round((subTok / totalTok) * 100) : 0;
  const apiPct = totalTok > 0 ? Math.max(0, 100 - subPct) : 0;

  const cards = [
    {
      label: '累计对话与任务',
      badge: todayPoint ? `今日 +${todayPoint.calls}` : '',
      val: calls.toLocaleString(),
      sub: `对话 ${chatCalls} · 任务 ${taskCalls}`,
      title: `累计执行 ${calls.toLocaleString()} 次，总轮次 ${(usage.totalTurns || 0).toLocaleString()}`,
    },
    {
      label: '工具调用次数',
      val: tools.toLocaleString(),
      sub: `均 ${avgTools} 次 / 轮`,
      title: `平均每次对话或任务调用 ${avgTools} 次工具`,
    },
    {
      label: 'Token 消耗',
      val: totalTok.toLocaleString(),
      sub: `订阅 ${formatCompact(subTok)} · API ${formatCompact(apiTok)}`,
      bar: totalTok > 0 ? { left: subPct, right: apiPct } : null,
      title: `输入 ${inTok.toLocaleString()} / 输出 ${outTok.toLocaleString()}（订阅 ${subTok.toLocaleString()} · API ${apiTok.toLocaleString()}）`,
    },
    {
      label: '累计运行耗时',
      val: formatDuration(durMs),
      sub: `均耗 ${formatDuration(avgDurMs)} / 次`,
      title: `累计 ${(durMs / 1000).toFixed(1)}s`,
    },
  ];

  container.innerHTML = cards.map((c) => `
    <article class="stat-card"${c.title ? ` title="${escapeHtml(c.title)}"` : ''}>
      <header class="stat-head">
        <span>${escapeHtml(c.label)}</span>
        ${c.badge ? `<span class="badge-pill badge-accent stat-badge">${escapeHtml(c.badge)}</span>` : ''}
      </header>
      <strong class="stat-val">${escapeHtml(String(c.val))}</strong>
      ${c.bar ? `<div class="stat-bar" aria-hidden="true"><i style="width:${c.bar.left}%"></i><em style="width:${c.bar.right}%"></em></div>` : ''}
      ${c.sub ? `<small class="stat-sub">${escapeHtml(c.sub)}</small>` : ''}
    </article>
  `).join('');
}

function renderDailyChart(container, daily) {
  if (!daily.length) {
    container.innerHTML = '<div class="growth-empty">暂无近 7 天调用记录。</div>';
    return;
  }
  const maxTotal = Math.max(1, ...daily.map((d) => (d.inputTokens || 0) + (d.outputTokens || 0)));
  const cols = daily.map((d) => {
    const inTok = Number(d.inputTokens) || 0;
    const outTok = Number(d.outputTokens) || 0;
    const total = inTok + outTok;
    const totalPct = Math.max(total > 0 ? 6 : 0, Math.round((total / maxTotal) * 100));
    const inShare = total > 0 ? (inTok / total) * totalPct : 0;
    const outShare = Math.max(0, totalPct - inShare);
    const shortDay = d.day.slice(5);
    const tip = `${d.day}：总 ${total.toLocaleString()} tokens（输入 ${inTok.toLocaleString()} / 输出 ${outTok.toLocaleString()}），${d.calls} 次，工具 ${d.toolCalls} 次`;
    return `
      <div class="daily-col" title="${escapeHtml(tip)}">
        <span class="daily-top">${escapeHtml(formatCompact(total))}</span>
        <div class="daily-track">
          <div class="daily-stack" style="height:${totalPct}%">
            <span class="daily-seg-out" style="height:${totalPct ? (outShare / totalPct) * 100 : 0}%"></span>
            <span class="daily-seg-in" style="height:${totalPct ? (inShare / totalPct) * 100 : 0}%"></span>
          </div>
        </div>
        <span class="daily-label">${escapeHtml(shortDay)}</span>
        <span class="daily-calls">${d.calls}次</span>
      </div>
    `;
  }).join('');

  container.innerHTML = `
    <div class="daily-chart" role="img" aria-label="近 7 天 Token 消耗柱状图">${cols}</div>
    <div class="chart-legend">
      <span><i class="legend-dot in"></i>输入 Token</span>
      <span><i class="legend-dot out"></i>输出 Token</span>
      <span class="legend-note">悬停柱体查看当日明细</span>
    </div>
  `;
}

function renderBreakdown(container, byLane, byModel) {
  const totalTok = byLane.reduce((sum, x) => sum + (x.inputTokens || 0) + (x.outputTokens || 0), 0);
  const laneSegs = totalTok > 0 ? byLane.map((x) => {
    const tok = (x.inputTokens || 0) + (x.outputTokens || 0);
    const pct = Math.max(2, Math.round((tok / totalTok) * 100));
    const color = LANE_TONES[x.key] || 'var(--text-muted)';
    return `<span class="lane-seg" style="width:${pct}%;background:${color}" title="${escapeHtml(`${LANE_LABELS[x.key] || x.key}：${tok.toLocaleString()} tokens（${pct}%）`)}"></span>`;
  }).join('') : '';

  const laneLegend = byLane.map((x) => {
    const tok = (x.inputTokens || 0) + (x.outputTokens || 0);
    const pct = totalTok > 0 ? Math.round((tok / totalTok) * 100) : 0;
    const color = LANE_TONES[x.key] || 'var(--text-muted)';
    return `
      <span class="lane-chip">
        <i class="legend-dot" style="background:${color}"></i>
        <span>${escapeHtml(LANE_LABELS[x.key] || x.key)}</span>
        <strong>${pct}%</strong>
        <small>${escapeHtml(formatCompact(tok))}</small>
      </span>
    `;
  }).join('');

  const rowsHtml = byModel.length ? byModel.map((m) => {
    const tok = (m.inputTokens || 0) + (m.outputTokens || 0);
    const avg = m.calls > 0 ? Math.round(tok / m.calls) : 0;
    return `
      <tr>
        <th scope="row" title="${escapeHtml(m.key)}">${escapeHtml(m.key)}</th>
        <td>${m.calls}</td>
        <td title="${escapeHtml(`输入 ${m.inputTokens.toLocaleString()} / 输出 ${m.outputTokens.toLocaleString()}`)}">${escapeHtml(formatCompact(tok))}</td>
        <td>${escapeHtml(formatCompact(avg))}</td>
      </tr>
    `;
  }).join('') : '<tr><td colspan="4" class="muted">暂无模型调用记录</td></tr>';

  container.innerHTML = `
    <div class="lane-summary">
      ${laneSegs ? `<div class="lane-bar" aria-hidden="true">${laneSegs}</div>` : ''}
      <div class="lane-legend">${laneLegend || '<span class="muted small">暂无通道记录</span>'}</div>
    </div>
    <div tabindex="0" role="region" aria-labelledby="usage-model-caption" class="table-wrapper">
      <table class="usage-table" style="--label-2:'次数';--label-3:'Token';--label-4:'均耗/次'">
        <caption id="usage-model-caption" class="visually-hidden">模型与引擎消耗明细</caption>
        <thead>
          <tr>
            <th scope="col">模型 / 引擎</th>
            <th scope="col">次数</th>
            <th scope="col">Token</th>
            <th scope="col">均耗/次</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
}

export function renderProactivePanel(items, { onFeedback }) {
  const listEl = $('proactive-list');
  const countEl = $('proactive-count');
  const pending = items.filter((p) => visibleNotice(p.status)).length;
  if (countEl) {
    countEl.textContent = pending > 0 ? `待处理 ${pending}` : (items.length ? `共 ${items.length} 条` : '安静待命');
    countEl.className = `badge-pill ${pending > 0 ? 'badge-warn' : ''}`.trim();
  }
  if (!listEl) return;
  if (!items.length) {
    listEl.innerHTML = '<div class="growth-empty">目前安静待命中（仅在真正发现风险、灵感或到期事项时提醒）。</div>';
    return;
  }
  listEl.innerHTML = items.slice(0, 10).map((p) => {
    const canAct = visibleNotice(p.status);
    const time = formatDateTime(p.createdAt);
    return `
      <article class="growth-item">
        <header class="card-head">
          <strong>${escapeHtml(p.title)}</strong>
          <div class="growth-meta">
            ${time ? `<time class="muted small">${escapeHtml(time)}</time>` : ''}
            <span class="badge-pill ${canAct ? 'badge-warn' : ''}">${escapeHtml(NOTICE_STATUS[p.status] ?? p.status)}</span>
          </div>
        </header>
        <p class="muted growth-body">${escapeHtml(p.body)}</p>
        ${canAct ? `<footer class="row-actions"><button type="button" class="btn btn-sm" data-ack="${escapeHtml(p.topicKey)}">有帮助</button><button type="button" class="btn btn-sm" data-ign="${escapeHtml(p.topicKey)}">减少提醒</button></footer>` : ''}
      </article>
    `;
  }).join('');
  listEl.querySelectorAll('[data-ack],[data-ign]').forEach((b) => {
    b.addEventListener('click', () => onFeedback(b.dataset.ack || b.dataset.ign, b.dataset.ack ? 'acked' : 'ignored'));
  });
}

export function renderEvolutionPanel(runs, { onApprove, onReject }) {
  const listEl = $('evolution-list');
  const countEl = $('evolution-count');
  if (countEl) countEl.textContent = runs.length ? `共 ${runs.length} 条` : '暂无记录';
  if (!listEl) return;
  if (!runs.length) {
    listEl.innerHTML = '<div class="growth-empty">暂无自我升级记录。</div>';
    return;
  }
  listEl.innerHTML = runs.slice(0, 8).map((r) => {
    const st = EVO_STATUS[r.status] || { text: r.status, cls: '' };
    const title = cleanEvoSummary(r.tier, r.summary);
    const time = formatDateTime(r.createdAt);
    return `
      <article class="growth-item">
        <header class="card-head">
          <div class="growth-title-wrap">
            <span class="badge-pill badge-accent">${escapeHtml(TIER_LABELS[r.tier] || r.tier)}</span>
            <strong>${escapeHtml(title)}</strong>
          </div>
          <div class="growth-meta">
            ${time ? `<time class="muted small">${escapeHtml(time)}</time>` : ''}
            <span class="badge-pill ${st.cls}">${escapeHtml(st.text)}</span>
          </div>
        </header>
        ${r.status === 'waiting_approval' ? `<footer class="row-actions"><button type="button" class="btn btn-sm btn-primary" data-evo-ok="${escapeHtml(r.id)}">批准合并升级</button><button type="button" class="btn btn-sm btn-danger" data-evo-no="${escapeHtml(r.id)}">拒绝</button></footer>` : ''}
      </article>
    `;
  }).join('');
  listEl.querySelectorAll('[data-evo-ok]').forEach((b) => b.addEventListener('click', () => onApprove(b.dataset.evoOk)));
  listEl.querySelectorAll('[data-evo-no]').forEach((b) => b.addEventListener('click', () => onReject(b.dataset.evoNo)));
}
