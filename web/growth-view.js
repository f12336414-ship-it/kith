import { breakdown, calendarWeek, dayDetail, stats, trend, usageTables } from './growth-usage.js';
import { activityRequest, activityRow, timeline, visibleNotice } from './growth-feed.js';
import { initGrowthDiscovery } from './growth-discovery.js';

const $ = id => document.getElementById(id);
const PAGE_SIZE = 8;

function choose(attribute, select) {
  const buttons = document.querySelectorAll(`#view-ops [data-${attribute}]`);
  for (const button of buttons) button.onclick = () => {
    for (const other of buttons) other.setAttribute('aria-pressed', String(other === button));
    select(button.getAttribute(`data-${attribute}`));
  };
}

function setupUsage() {
  const chart = $('usage-daily-chart'), detail = $('growth-detail');
  let usage = {}, week = calendarWeek(), metric = 'tokens', split = 'lane', active = 6;

  function paintTrend() {
    chart.innerHTML = trend(week, metric, active);
  }
  function paintSplit() {
    $('usage-breakdown').innerHTML = breakdown(usage,split);
  }
  function inspect(event) {
    const button = event.target.closest('[data-day]');
    if (!button || Number(button.dataset.day) === active) return;
    active = Number(button.dataset.day);
    for (const tab of chart.querySelectorAll('[data-day]')) tab.setAttribute('aria-pressed', String(tab === button));
    $('growth-day-detail').innerHTML = dayDetail(week[active], metric);
  }
  for (const event of ['mouseover','focusin','click']) chart.addEventListener(event, inspect);
  chart.onkeydown = e => {
    if (!e.target.matches('[data-day]') || !['ArrowLeft','ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const next = Number(e.target.dataset.day) + (e.key === 'ArrowRight' ? 1 : -1);
    chart.querySelector(`[data-day="${(next + 7) % 7}"]`)?.focus();
  };
  choose('metric', value => { metric = value; paintTrend(); });
  choose('split', value => { split = value; paintSplit(); });
  $('growth-usage-detail').onclick = () => {
    $('growth-usage-tables').innerHTML = usageTables(usage);
    detail.showModal();
  };

  return (data = {}) => {
    const next = calendarWeek(data.daily);
    $('growth-updated').textContent = '用量更新于 ' + new Date().toLocaleTimeString('zh-CN',{hourCycle:'h23'});
    if (JSON.stringify(data) === JSON.stringify(usage) && chart.childElementCount && week.at(-1).day === next.at(-1).day) return;
    if (week.at(-1).day !== next.at(-1).day) active = 6;
    usage = data;
    week = next;
    $('usage-cards').innerHTML = stats(usage, week);
    paintTrend();
    paintSplit();
    if (detail.open) $('growth-usage-tables').innerHTML = usageTables(usage);
  };
}

function setupSkillForm(save, onSaved) {
  const dialog = $('growth-skill'), form = $('l1-form'), error = $('growth-save-error');
  const submit = form.querySelector('[type=submit]');
  $('growth-new-skill').onclick = () => {
    error.hidden = true;
    dialog.showModal();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const name = $('l1-name').value.trim();
    const scope = $('l1-scope').value.trim() || 'general';
    const content = $('l1-body').value.trim();
    error.hidden = true;
    if (!name || !content) {
      error.hidden = false;
      error.textContent = '请填写技能名称和执行要点。';
      $(name ? 'l1-body' : 'l1-name').focus();
      return;
    }
    submit.disabled = true;
    submit.textContent = '正在保存…';
    for (const field of form.querySelectorAll('input,textarea')) field.readOnly = true;
    try {
      await save({ name, description:name, scope, content });
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      return;
    } finally {
      submit.disabled = false;
      submit.textContent = '保存技能';
      for (const field of form.querySelectorAll('input,textarea')) field.readOnly = false;
    }
    form.reset();
    dialog.close();
    await onSaved(name);
  };
}

export function initGrowthView({ api, showToast, onUrgent, openDesk, refreshStatus, refreshMemory }) {
  const discoveryCtrl = initGrowthDiscovery({ api, showToast, refreshStatus });
  const overviewEls = [document.getElementById('usage-cards'), document.querySelector('.growth-charts'), document.getElementById('growth-feed')].filter(Boolean);
  const discoveryEl = document.getElementById('growth-discovery');
  const list = $('growth-feed-list'), inbox = $('growth-inbox'), more = $('growth-more');
  const pending = new Set();
  let records = [], visible = [], filter = 'all', activeTab = 'overview', pageSize = PAGE_SIZE, request = 0;
  choose('ops-tab', tab => {
    activeTab = tab === 'discovery' ? 'discovery' : 'overview';
    const showDisc = activeTab === 'discovery';
    if (discoveryEl) discoveryEl.hidden = !showDisc;
    for (const el of overviewEls) el.hidden = showDisc;
    if (inbox) inbox.hidden = showDisc || !records.some(r => r.pending);
    if (showDisc) void discoveryCtrl.refresh().catch(err => showToast(err?.message || '加载发现失败'));
  });
  const post = (url, body) => api(url,{ method:'POST', body:body && JSON.stringify(body) });

  function renderFeed() {
    const count = records.filter(r=>r.pending).length;
    $('growth-pending').textContent = count;
    inbox.hidden = activeTab === 'discovery' || !count;
    inbox.innerHTML = `<span>${count} 条动态待处理</span><span>查看动态 ↓</span>`;
    visible = records.filter(r => filter === 'all' || (filter === 'pending' ? r.pending : r.type === filter));
    const open = new Set([...list.querySelectorAll('details[open]')].map(el => el.closest('article').dataset.key));
    const empty = { all:'还没有动态，收到提醒或保存技能后会显示在这里。', pending:'待处理事项已清空。', notice:'暂无主动提醒。', growth:'还没有成长记录，试试新增一个技能。' };
    list.innerHTML = visible.slice(0,pageSize).map(activityRow).join('') || `<div class="growth-empty">${empty[filter]}</div>`;
    for (const row of list.querySelectorAll('[data-event]')) {
      const record = visible[Number(row.dataset.event)];
      row.dataset.key = record.type + ':' + record.data.id;
      const details = row.querySelector('details');
      if (details && open.has(row.dataset.key)) details.open = true;
      if (pending.has(record.data.id)) row.querySelectorAll('button').forEach(b=>b.disabled = true);
    }
    more.hidden = visible.length <= pageSize;
    more.textContent = `显示更多动态（剩余 ${Math.max(0,visible.length-pageSize)} 条）`;
  }

  async function refreshActivity() {
    const version = ++request;
    const [{ items = [] }, { runs = [] }] = await Promise.all([api('/api/proactive'), api('/api/evolution'), discoveryCtrl.refresh().catch(() => null)]);
    if (version !== request) return;
    onUrgent(items.filter(i => visibleNotice(i.status) && i.urgency === 'urgent'));
    records = timeline(items,runs);
    renderFeed();
  }

  choose('filter', value => { filter = value; pageSize = PAGE_SIZE; renderFeed(); });
  more.onclick = () => { pageSize += PAGE_SIZE; renderFeed(); };
  inbox.onclick = () => {
    $('growth-feed').querySelector('[data-filter="pending"]').click();
    $('growth-feed-title').focus({preventScroll:true});
    $('growth-feed').scrollIntoView({block:'start'});
  };
  list.onclick = async e => {
    const button = e.target.closest('button');
    if (!button) return;
    if (button.dataset.desk) return openDesk(button.dataset.desk);
    const record = visible[Number(button.closest('[data-event]').dataset.event)];
    const { id } = record.data;
    const action = button.dataset.action;
    const operation = activityRequest(record, action);
    if (!operation || pending.has(id)) return;
    if (action === 'approve' && !window.confirm('确认合并并应用这次核心升级？')) return;
    pending.add(id);
    button.closest('article').querySelectorAll('button').forEach(b=>b.disabled = true);
    try {
      await post(operation.path, operation.body);
      if (record.type === 'notice') showToast('已记录你的偏好反馈');
      await refreshActivity();
    } finally {
      pending.delete(id);
      list.querySelectorAll('[data-event]').forEach(row => {
        if (row.dataset.key === record.type + ':' + id) row.querySelectorAll('button').forEach(b=>b.disabled = false);
      });
    }
  };
  const refresh = $('btn-refresh-ops');
  refresh.onclick = async () => {
    refresh.disabled = true;
    try { await Promise.all([refreshStatus(),refreshActivity()]); }
    finally { refresh.disabled = false; }
  };
  for (const dialog of [$('growth-skill'),$('growth-detail')]) {
    dialog.querySelectorAll('[data-close]').forEach(btn => btn.onclick = () => dialog.close());
  }
  setupSkillForm(input => post('/api/evolution/l1-skill',input), async name => {
    showToast(`已保存技能「${name}」`);
    await Promise.all([refreshActivity(),refreshMemory()]);
  });
  return { refreshActivity, updateUsage: setupUsage() };
}
