import { escapeHtml as esc } from './markdown.js';
import { ICONS } from './icons.js';

const lanes = new Map([['chat', '对话'], ['task', '后台任务'], ['proactive', '主动巡检']]);
const number = value => Number.isFinite(+value) && +value > 0 ? +value : 0;
const count = value => number(value).toLocaleString('zh-CN');
const tokens = row => number(row.inputTokens) + number(row.outputTokens);
const total = u => number(u.totalInputTokens) + number(u.totalOutputTokens);
const label = (row, lane) => (lane && lanes.get(row.key)) || row.key || '未标明';
const sum = (rows, pick) => rows.reduce((value, row) => value + pick(row), 0);

function compact(value) {
  if (value < 1000) return count(value);
  for (const [unit, suffix] of [[1e9,'B'],[1e6,'M'],[1e3,'K']]) {
    if (value >= unit) return Number((value / unit).toFixed(value >= 100 * unit ? 0 : 2)) + suffix;
  }
}

function percentage(value) {
  return value < .1 ? '&lt;0.1%' : Number(value.toFixed(1)) + '%';
}

function duration(value) {
  const seconds = number(value) / 1000;
  if (seconds < 59.95) return Number(seconds.toFixed(1)) + ' 秒';
  const s = Math.round(seconds), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h} 小时${m ? ' ' + m + ' 分' : ''}` : `${m} 分${s % 60 ? ' ' + s % 60 + ' 秒' : ''}`;
}

function dayKey(date) {
  const pad = v => String(v).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())}`;
}

// The ledger returns up to seven active dates. Use calendar days even across a DST change.
export function calendarWeek(rows = [], today = new Date()) {
  const recorded = new Map(rows.map(r => [r.day, r]));
  return Array.from({ length: 7 }, (_, i) => {
    const key = dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6 + i));
    const row = recorded.get(key);
    return { day: key, inputTokens: number(row?.inputTokens), outputTokens: number(row?.outputTokens),
      calls: number(row?.calls), toolCalls: number(row?.toolCalls), durationMs: number(row?.durationMs) };
  });
}

function sparkline(data, id) {
  const max = Math.max(...data);
  if (!max) return '';
  const line = data.map((v,i) => `${i*12},${(26-v/max*22).toFixed(2)}`).join(' ');
  return `<svg class="growth-spark" viewBox="0 0 72 30" aria-hidden="true">
    <defs><linearGradient id="trend-${id}" x2="0" y2="1">
      <stop stop-color="currentColor" stop-opacity=".22"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/>
    </linearGradient></defs>
    <polygon fill="url(#trend-${id})" points="0,30 ${line} 72,30"/>
    <polyline fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" points="${line}"/>
  </svg>`;
}

export function stats(u, week) {
  const calls = number(u.totalCalls), tools = number(u.totalToolCalls), ms = number(u.totalDurationMs);
  const sub = number(u.subscriptionInputTokens) + number(u.subscriptionOutputTokens);
  const api = number(u.apiInputTokens) + number(u.apiOutputTokens);
  const rows = [
    ['chat', '累计调用', count(calls), `今日 ${count(week.at(-1).calls)} 次 · 共 ${count(u.totalTurns)} 轮`, r=>r.calls],
    ['cpu', 'Token 用量', count(total(u)), `订阅 ${compact(sub)} · API ${compact(api)}`, tokens],
    ['plug', '工具调用', count(tools), `平均每次调用 ${calls ? (tools/calls).toFixed(1) : '0'} 次工具`, r=>r.toolCalls],
    ['history', '累计运行时长', duration(ms), `平均每次 ${duration(calls ? ms/calls : 0)}`, r=>r.durationMs],
  ];
  return rows.map(([icon, name, value, hint, pick]) => `<div class="growth-stat">
    <span>${ICONS[icon]}${name}</span>
    <div><strong>${value}</strong>${sparkline(week.map(pick),icon)}</div>
    <small>${hint}</small>
  </div>`).join('');
}

const metrics = { tokens, calls: r => r.calls, tools: r => r.toolCalls };
export function dayDetail(d, metric) {
  const values = metric === 'tokens'
    ? [['输入', count(d.inputTokens)], ['输出', count(d.outputTokens)]]
    : [['调用', count(d.calls) + ' 次'], ['工具', count(d.toolCalls) + ' 次'], ['时长', duration(d.durationMs)]];
  return `<time datetime="${d.day}">${d.day.slice(5).replace('-','/')}</time>` +
    values.map(([name, value]) => `<span>${name} <b>${value}</b></span>`).join('');
}

export function trend(week, metric, active) {
  const pick = metrics[metric], max = Math.max(1, ...week.map(pick));
  const scale = Math.max(1, 10 ** (Math.floor(Math.log10(max)) - 1));
  const step = Math.ceil(max / (3 * scale)) * scale;
  const ceiling = 3 * step;
  const tick = [ceiling, step * 2, step, 0];
  const columns = week.map((d,i) => {
    const value = pick(d);
    const title = `${d.day}，输入 ${count(d.inputTokens)}，输出 ${count(d.outputTokens)}，调用 ${d.calls} 次，工具 ${d.toolCalls} 次，运行 ${duration(d.durationMs)}`;
    return `<button type="button" data-day="${i}" aria-pressed="${i===active}" aria-label="${title}">
      <span class="growth-column">
        <span class="growth-bar" style="height:${value/ceiling*100}%">
          <b>${compact(value)}</b>
          ${metric === 'tokens' && value ? `<i style="height:${d.outputTokens/value*100}%"></i>` : ''}
        </span>
      </span>
      <span class="growth-day">${i===6?'今天':d.day.slice(5).replace('-','/')}</span>
    </button>`;
  }).join('');
  const legend = metric === 'tokens' ? '<span class="growth-key">输入</span><span class="growth-key">输出</span>' : '';
  return `<div class="growth-legend"><span>7 天合计 <b>${count(sum(week,pick))}</b> ${metric==='tokens'?'Token':'次'}</span>${legend}</div>
    <div class="growth-plot" role="group" aria-label="按日期查看明细">
      <div class="growth-scale" aria-hidden="true">${tick.map(t=>`<span>${compact(t)}</span>`).join('')}</div>
      ${columns}
    </div>
    <div class="growth-day-detail" id="growth-day-detail" aria-live="polite">${dayDetail(week[active],metric)}</div>`;
}

export function shares(u, split) {
  const all = total(u);
  if (!all) return [];
  const lane = split === 'lane';
  const rows = (lane ? u.byLane : u.byModel) ?? [];
  const result = rows.map(row => ({ name: label(row,lane), value: tokens(row) }))
    .filter(x => x.value).sort((a,b) => b.value-a.value).slice(0, lane ? 3 : 4);
  const other = all - sum(result,r=>r.value);
  if (other > 0) result.push({name: '其他',value: other});
  return result.map(r => ({ ...r, percent: r.value/all*100 }));
}

export function breakdown(u, split) {
  const rows = shares(u,split);
  if (!rows.length) return '<div class="growth-empty">暂无 Token 用量</div>';
  if (split === 'model') {
    return `<ol class="growth-ranks">${rows.map(({name,value,percent},i) => `<li>
      <span title="${esc(name)}">${esc(name)}</span>
      <span>${compact(value)}</span><b>${percentage(percent)}</b>
      <div><i class="growth-color-${i}" style="width:${percent}%"></i></div>
    </li>`).join('')}</ol>`;
  }
  let offset = 0;
  const arcs = rows.map(({percent},i) => {
    const gap = rows.length > 1 ? Math.min(0.55, percent/4) : 0;
    const length = Math.max(0, percent-gap);
    const arc = `<circle class="growth-color-${i}" cx="60" cy="60" r="52" pathLength="100" stroke="currentColor"
      stroke-dasharray="${length} ${100-length}" stroke-dashoffset="-${offset}"/>`;
    offset += percent;
    return arc;
  });
  return `<div class="growth-donut">
      <svg aria-hidden="true" viewBox="0 0 120 120" fill="none" stroke-width="13"><g transform="rotate(-90 60 60)">${arcs.join('')}</g></svg>
      <div><strong>${compact(total(u))}</strong><small>总 Token</small></div>
    </div>
    <ul>${rows.map(({name,value,percent},i) => `<li>
      <i class="growth-color-${i}"></i><span title="${esc(name)}">${esc(name)}</span>
      <span title="${count(value)}">${compact(value)}</span><b>${percentage(percent)}</b>
    </li>`).join('')}</ul>`;
}

function table(title, rows, heading, isLane = false) {
  return `<table><caption>${title}</caption><thead><tr>
    <th scope="col">${heading}</th>
    <th scope="col">调用</th><th scope="col">输入</th><th scope="col">输出</th><th scope="col">总 Token</th><th scope="col">平均每次</th>
    </tr></thead><tbody>${rows.map(row => {
      const data = [['调用',row.calls],['输入',row.inputTokens],['输出',row.outputTokens],
        ['总 Token',tokens(row)],['平均每次',row.calls ? Math.round(tokens(row)/row.calls) : null]];
      return `<tr><th scope="row">${esc(label(row,isLane))}</th>${data.map(([name,value]) =>
        `<td data-label="${name}">${value == null ? '—' : count(value)}</td>`).join('')}</tr>`;
    }).join('') || '<tr><td colspan="6">暂无记录</td></tr>'}</tbody></table>`;
}

export function usageTables(u) {
  return table('计费方式', [
    { key: 'ACP 订阅', inputTokens:u.subscriptionInputTokens, outputTokens:u.subscriptionOutputTokens },
    { key: 'API', inputTokens:u.apiInputTokens, outputTokens:u.apiOutputTokens },
    { key: '全部', inputTokens:u.totalInputTokens, outputTokens:u.totalOutputTokens, calls:u.totalCalls },
  ],'来源') + table('按通道',u.byLane ?? [],'通道',true) + table('按模型用量排名 · 最多 8 个',u.byModel ?? [],'模型 / 引擎');
}
