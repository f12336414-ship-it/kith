import { escapeHtml as esc } from './markdown.js';
import { ICONS } from './icons.js';

const notices = new Map([
  ['queued','待送达'], ['local','仅本地'], ['uncertain','送达待确认'], ['delivered','通道已受理'],
  ['drafted','草稿'], ['acked','已确认'], ['ignored','已忽略'],
]);
const stages = new Map([
  ['pending','准备中'], ['verified','已验证'], ['waiting_approval','待批准'],
  ['applied','已生效'], ['rejected','已拒绝'], ['failed','失败'],
]);
const tiers = new Map([['L1','技能'],['L2','工具'],['L3','核心升级']]);
export const visibleNotice = status => ['queued','local','uncertain','delivered'].includes(status);

export function timeline(items, runs) {
  const reminders = items.map(data => ({ data, type:'notice', pending:visibleNotice(data.status) }));
  const updates = runs.map(data => ({ data, type:'growth', pending:data.status==='waiting_approval' }));
  return [...reminders,...updates].sort((a,b) =>
    Number(b.pending)-Number(a.pending) || Date.parse(b.data.createdAt)-Date.parse(a.data.createdAt));
}

function timeLabel(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(+date)) return '';
  const now = new Date();
  const year = date.getFullYear() === now.getFullYear() ? undefined : 'numeric';
  const label = date.toDateString() === now.toDateString() ? '今天'
    : date.toLocaleDateString('zh-CN', { year, month:'2-digit', day:'2-digit' });
  const time = date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  return `<time datetime="${esc(iso)}">${label} ${time}</time>`;
}

export function activityRequest({data, type, pending}, action) {
  const id = data.id?.trim();
  if (!id || !pending) return;
  if (type === 'notice' && ['acked','ignored'].includes(action)) {
    return { path:'/api/proactive/ack', body:{ topicKey:data.topicKey, itemId:id, outcome:action } };
  }
  if (type === 'growth' && ['approve','reject'].includes(action)) {
    return { path:`/api/evolution/${encodeURIComponent(id)}/${action}` };
  }
}

function actions(notice) {
  return notice
    ? '<button type="button" class="btn btn-sm" data-action="acked">有帮助</button><button type="button" class="btn btn-sm" data-action="ignored">减少提醒</button>'
    : '<button type="button" class="btn btn-sm btn-primary" data-action="approve">批准合并升级</button><button type="button" class="btn btn-sm btn-danger" data-action="reject">拒绝</button>';
}

export function activityRow({data,type,pending}, index) {
  const notice = type === 'notice';
  const {tier, status, createdAt} = data;
  const summary = String(data.summary || '');
  const title = notice ? data.title : tier === 'L1' ? summary.replace(/^L1\s*skill:\s*/i, '') : summary;
  const urgent = notice && data.urgency === 'urgent';
  const kind = notice ? (urgent ? '紧急提醒' : '主动提醒') : tiers.get(tier) || tier;
  const badge = (notice ? notices : stages).get(status) ?? status;
  const body = notice ? data.body : data.diffSummary;
  const icon = notice ? (urgent ? 'alert' : 'activity') : tier === 'L1' ? 'memory' : tier === 'L2' ? 'plug' : 'cpu';
  const tone = status === 'failed' || urgent && pending ? 'danger'
    : pending ? 'warn' : status === 'applied' || status === 'verified' ? 'ok' : 'muted';
  const preview = notice && body && (body.length > 110 || body.split('\n').length > 2);
  const detail = !notice && [data.branchName, data.verifiedCommit].filter(Boolean).join(' · ');
  const slug = notice && /^ws:([a-z0-9_-]+)$/i.exec(data.topicKey)?.[1];
  return `<article class="growth-event" data-event="${index}">
    <span class="growth-marker growth-${type}">${ICONS[icon]}</span>
    <div class="growth-event-main">
      <div class="growth-event-head"><span class="growth-event-kind">${esc(kind)}${notice ? '' : ' · ' + esc(tier)}</span>
        <strong>${esc(title || '未命名')}</strong></div>
      ${detail ? `<p>${esc(detail)}</p>` : ''}
      ${body ? preview || !notice
        ? `<details><summary>${notice ? '查看提醒内容' : '查看变更明细'}</summary><p>${esc(body)}</p></details>`
        : `<p>${esc(body)}</p>` : ''}
      ${pending || slug ? `<div class="growth-event-actions">
        ${pending ? actions(notice) : ''}
        ${slug ? `<button type="button" class="growth-link" data-desk="${esc(slug)}">查看工位 →</button>` : ''}
      </div>` : ''}
    </div>
    <span class="growth-state growth-${tone}">${esc(badge)}</span>
    ${timeLabel(createdAt)}
  </article>`;
}
