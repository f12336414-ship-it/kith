import { escapeHtml } from './markdown.js';

const HEALTH_META = {
  ok: { dot: '🟢', label: '正常', cls: 'mon-pill-ok' },
  processing: { dot: '🟡', label: '处理中', cls: 'mon-pill-warn' },
  error: { dot: '🔴', label: '巡检异常', cls: 'mon-pill-err' },
  unconfigured: { dot: '⚪', label: '未配置监听', cls: 'mon-pill-idle' },
  paused: { dot: '⏸', label: '已暂停', cls: 'mon-pill-idle' },
};

const EVENT_STATUS = {
  discovered: { label: '已发现', cls: '' },
  queued: { label: '待调度', cls: 'mon-pill-warn' },
  dispatched: { label: '执行中', cls: 'mon-pill-warn' },
  verified: { label: '已核验', cls: 'mon-pill-ok' },
  deduplicated: { label: '已去重', cls: '' },
  failed: { label: '失败', cls: 'mon-pill-err' },
  needs_check: { label: '待核实', cls: 'mon-pill-err' },
};

const ACTION_STATUS_LABELS = {
  reserved: '待确认（未收口）',
  uncertain: '结果待核实',
  confirmed: '模型自报已发出（未核验）',
  failed_safe: '模型自报未发出（未核验）',
};

function safeHttpUrl(raw) {
  const url = typeof raw === 'string' ? raw.trim() : '';
  return /^https?:\/\//i.test(url) ? url : '';
}

function escapeAttrSelector(val) {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(String(val))
    : String(val).replace(/["\\]/g, '\\$&');
}

function extractEventUrl(payloadJson) {
  if (typeof payloadJson !== 'string' || !payloadJson) return '';
  try {
    const parsed = JSON.parse(payloadJson);
    const url = typeof parsed?.url === 'string' ? parsed.url.trim() : '';
    return /^https?:\/\//i.test(url) ? url : '';
  } catch {
    return '';
  }
}

function fmtAgo(iso) {
  if (!iso) return '—';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  if (ms < 0) {
    const sec = Math.round(-ms / 1000);
    if (sec < 60) return `${sec} 秒后`;
    if (sec < 3600) return `${Math.round(sec / 60)} 分钟后`;
    return `${Math.round(sec / 3600)} 小时后`;
  }
  if (ms < 45_000) return '刚刚';
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs} 小时前`;
  return `${Math.round(hrs / 24)} 天前`;
}

function fmtWait(iso) {
  if (!iso) return '—';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const mins = Math.max(1, Math.round(ms / 60_000));
  return mins < 60 ? `${mins} 分钟` : `${Math.round(mins / 60)} 小时`;
}

function fmtInterval(sec) {
  const s = Number(sec || 300);
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟`;
  return `${(s / 3600).toFixed(1).replace(/\.0$/, '')} 小时`;
}

export function renderMonitoringPanel(detail) {
  const ws = detail.workstream || {};
  const health = ws.businessHealth || [];
  const plans = detail.monitorPlans || [];
  const subs = detail.subscriptions || [];
  const events = detail.pendingEvents || [];
  const unverifiedActions = detail.unverifiedActions || [];

  const unverifiedSection = unverifiedActions.length
    ? `<section class="mon-section" data-unverified-actions>
        <div class="mon-sec-title">待人工核验外发记录 (${unverifiedActions.length})</div>
        <div class="stack-list">${unverifiedActions.map((a) => {
          const stLabel = ACTION_STATUS_LABELS[a.status] || a.status || '待核验';
          const extUrl = safeHttpUrl(a.externalUrl);
          const isEmailSend = a.platform === 'email' && a.actionType === 'send';
          const actionControls = isEmailSend
            ? '<div class="field-hint">受控邮件请前往设置 → 目标与授权（邮件委托）核验。</div>'
            : `<div class="row-actions" style="margin-top:6px">
                <button type="button" class="btn btn-sm btn-primary" data-action-verify="${escapeHtml(a.id)}" data-outcome="confirmed" data-task-id="${escapeHtml(a.taskId || '')}" data-external-url="${escapeHtml(extUrl)}">确认已生效</button>
                <button type="button" class="btn btn-sm" data-action-verify="${escapeHtml(a.id)}" data-outcome="failed_safe" data-task-id="${escapeHtml(a.taskId || '')}">确认未发出（解除防重）</button>
                ${extUrl ? `<a class="btn btn-sm" href="${escapeHtml(extUrl)}" target="_blank" rel="noopener noreferrer">查看链接 ↗</a>` : ''}
              </div>`;
          return `
            <div class="mon-event-row" data-unverified-action="${escapeHtml(a.id)}">
              <div class="mon-event-head">
                <span><span class="badge-pill mon-pill-err">${escapeHtml(stLabel)}</span> <span class="badge-pill">${escapeHtml(a.platform)}</span> <span class="badge-pill">${escapeHtml(a.actionType)}</span> <strong>${escapeHtml(a.title || a.targetHint || a.id)}</strong></span>
                <span class="field-hint">${escapeHtml(fmtAgo(a.updatedAt || a.createdAt))}</span>
              </div>
              <div class="field-hint">ID: ${escapeHtml(a.id)} · 账号: ${escapeHtml(a.account)} · 证据来源: ${escapeHtml(a.evidenceSource || 'unverified')}${a.taskId ? ` · 任务: ${escapeHtml(a.taskId)}` : ''}</div>
              ${a.note ? `<div class="muted small">${escapeHtml(a.note)}</div>` : ''}
              ${isEmailSend && extUrl ? `<div class="row-actions" style="margin-top:4px"><a class="btn btn-sm" href="${escapeHtml(extUrl)}" target="_blank" rel="noopener noreferrer">查看链接 ↗</a></div>` : ''}
              ${actionControls}
            </div>`;
        }).join('')}</div>
      </section>`
    : '';

  const healthRows = health.length
    ? health.map((h) => {
        const meta = HEALTH_META[h.status] || HEALTH_META.unconfigured;
        return `
          <tr>
            <th scope="row">${escapeHtml(h.platform)}</th>
            <td>${escapeHtml(fmtAgo(h.lastCheckAt))}</td>
            <td>${h.monitorConfigured ? h.pendingEvents : '未知'}</td>
            <td>${h.monitorConfigured ? escapeHtml(fmtWait(h.oldestPendingAt)) : '—'}</td>
            <td title="${escapeHtml(h.detail || '')}">
              <span class="badge-pill ${meta.cls}">${meta.dot} ${escapeHtml(meta.label)}</span>
            </td>
          </tr>`;
      }).join('')
    : '<tr><td colspan="5" class="muted small">暂无平台业务配置</td></tr>';

  const planCards = plans.length
    ? plans.map((p) => {
        const isPaused = p.status === 'paused' || p.status === 'disabled';
        const isErr = p.status === 'error' || (Number(p.consecutiveFailures || 0) > 0 && Boolean(p.lastError));
        const stCls = isErr ? 'mon-pill-err' : isPaused ? 'mon-pill-idle' : 'mon-pill-ok';
        const stTxt = isErr ? `异常(${p.consecutiveFailures || 1})` : isPaused ? '已暂停' : '已启用';
        return `
          <div class="mon-plan-card">
            <div class="mon-plan-head">
              <div>
                <strong>${escapeHtml(p.name)}</strong>
                <span class="badge-pill">${escapeHtml(p.platform)}</span>
                <span class="badge-pill">P${p.priority} · ${p.scheduleLocalTime&&p.scheduleTimeZone?escapeHtml('每天 '+p.scheduleLocalTime+' · '+p.scheduleTimeZone):'每 '+escapeHtml(fmtInterval(p.intervalSec))}</span>
                <span class="badge-pill ${stCls}">${escapeHtml(stTxt)}</span>
              </div>
              ${['scheduled_task','builtin_email'].includes(p.kind)?'<small class="muted">在目标的触发条件中管理</small>':`<div class="row-actions">
                <button type="button" class="btn btn-sm" data-plan-run="${escapeHtml(p.id)}">立即巡检</button>
                <button type="button" class="btn btn-sm" data-plan-toggle="${escapeHtml(p.id)}" data-plan-status="${escapeHtml(p.status)}">${isPaused ? '启用' : '暂停'}</button>
              </div>`}
            </div>
            <div class="field-hint">ID: ${escapeHtml(p.id)} · 最近巡检 ${escapeHtml(fmtAgo(p.lastCheckAt))} · 下次 ${escapeHtml(fmtAgo(p.nextRunAt))}</div>
            ${p.lastError ? `<div class="mon-err-text">${escapeHtml(p.lastError)}</div>` : ''}
          </div>`;
      }).join('')
    : '<p class="muted small">尚未注册结构化巡检计划。</p>';

  const subChips = subs.length
    ? `<div class="mon-sub-list">${subs.map((s) => `<span class="badge-pill">${escapeHtml(s.source)}:${escapeHtml(s.eventType)}${s.platform ? ` (${escapeHtml(s.platform)})` : ''} · P${s.priority}</span>`).join('')}</div>`
    : '<p class="muted small">暂无跨工位事件订阅。</p>';

  const eventRows = events.length
    ? events.slice(0, 15).map((e) => {
        const st = EVENT_STATUS[e.status] || { label: e.status, cls: '' };
        const needsCheck = e.status === 'needs_check';
        const link = extractEventUrl(e.payloadJson);
        const actionsHtml = needsCheck
          ? `<div class="row-actions" style="margin-top:6px">
               <button type="button" class="btn btn-sm btn-primary" data-event-resolve="${escapeHtml(e.id)}" data-decision="verified">确认已处理</button>
               <button type="button" class="btn btn-sm" data-event-resolve="${escapeHtml(e.id)}" data-decision="queued">重新派发</button>
               <button type="button" class="btn btn-sm" data-event-resolve="${escapeHtml(e.id)}" data-decision="dismissed">忽略关闭</button>
               ${link ? `<a class="btn btn-sm" href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer">打开原页面 ↗</a>` : ''}
             </div>`
          : (link ? `<div class="row-actions" style="margin-top:4px"><a class="btn btn-sm" href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer">打开原页面 ↗</a></div>` : '');
        return `
          <div class="mon-event-row" ${needsCheck ? 'data-event-needs-check="true"' : ''}>
            <div class="mon-event-head">
              <span><span class="badge-pill ${st.cls}">${escapeHtml(st.label)}</span> <span class="badge-pill">P${e.priority}</span> <strong>${escapeHtml(e.title)}</strong></span>
              <span class="field-hint">${escapeHtml(fmtAgo(e.discoveredAt))}</span>
            </div>
            ${needsCheck && e.summary ? `<div class="muted small">${escapeHtml(e.summary)}</div>` : ''}
            <div class="field-hint">${escapeHtml(e.source)} · ${escapeHtml(e.platform || e.eventType)}${e.businessKey ? ` · ${escapeHtml(e.businessKey)}` : ''}${e.taskId ? ` · ${escapeHtml(e.taskId)}` : ''}</div>
            ${e.lastError ? `<div class="mon-err-text">${escapeHtml(e.lastError)}</div>` : ''}
            ${actionsHtml}
          </div>`;
      }).join('')
    : '<p class="muted small">近期无事件入库记录。</p>';

  return `
    <div class="mon-panel">
      ${unverifiedSection}
      <section class="mon-section">
        <div class="mon-sec-title">平台业务健康状态</div>
        <div tabindex="0" role="region" aria-label="平台业务健康表" class="table-wrapper">
          <table class="usage-table mon-health-table">
            <thead>
              <tr>
                <th scope="col">平台</th>
                <th scope="col">最近巡检</th>
                <th scope="col">待处理</th>
                <th scope="col">最长等待</th>
                <th scope="col">健康状态</th>
              </tr>
            </thead>
            <tbody>${healthRows}</tbody>
          </table>
        </div>
      </section>
      <section class="mon-section">
        <div class="mon-sec-title">监控计划 (${plans.length})</div>
        <div class="stack-list">${planCards}</div>
      </section>
      <section class="mon-section">
        <div class="mon-sec-title">事件订阅 (${subs.length})</div>
        ${subChips}
      </section>
      <section class="mon-section">
        <div class="mon-sec-title">近期事件流 (${events.length})</div>
        <div class="stack-list">${eventRows}</div>
      </section>
    </div>`;
}

export function bindMonitoringPanel(container, { slug, api, showToast, onRefresh }) {
  container.querySelectorAll('[data-plan-run]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.planRun;
      btn.disabled = true;
      btn.textContent = '巡检中...';
      try {
        const res = await api(`/api/workstreams/${encodeURIComponent(slug)}/plans/${encodeURIComponent(id)}/run`, { method: 'POST' });
        if (res.error) showToast?.(`巡检异常：${res.error}`);
        else showToast?.(`巡检完成：新增事件 ${res.inserted} 条，去重 ${res.deduplicated} 条`);
        await onRefresh?.();
      } finally {
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll('[data-plan-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.planToggle;
      const cur = btn.dataset.planStatus;
      const next = cur === 'paused' || cur === 'disabled' ? 'active' : 'paused';
      btn.disabled = true;
      try {
        await api(`/api/workstreams/${encodeURIComponent(slug)}/plans/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: next }),
        });
        showToast?.(next === 'paused' ? '已暂停监控计划' : '已启用监控计划');
        await onRefresh?.();
      } finally {
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll('[data-action-verify]').forEach((el) => {
    const btn = /** @type {HTMLButtonElement} */ (el);
    btn.addEventListener('click', async () => {
      const actionId = btn.dataset.actionVerify;
      const outcome = btn.dataset.outcome;
      const taskId = btn.dataset.taskId || undefined;
      if (!actionId || (outcome !== 'confirmed' && outcome !== 'failed_safe')) return;
      const promptMsg = outcome === 'confirmed'
        ? '请填写人工核验依据（必填，例如：已打开线上页面确认已发布）：'
        : '请填写确认未发出的核验依据（必填，解除防重后将允许重新发布）：';
      const rawNote = window.prompt(promptMsg, '');
      if (rawNote === null) return;
      const note = rawNote.trim();
      if (!note) {
        showToast?.('核验依据不能为空');
        return;
      }
      let externalUrl;
      if (outcome === 'confirmed') {
        const rawUrl = window.prompt('可选：填写线上可核验链接（http/https，留空则保持原值）：', btn.dataset.externalUrl || '');
        if (rawUrl === null) return;
        const cleanUrl = rawUrl.trim();
        if (cleanUrl) {
          if (!/^https?:\/\//i.test(cleanUrl)) {
            showToast?.('链接必须以 http:// 或 https:// 开头');
            return;
          }
          externalUrl = cleanUrl;
        }
      }
      const siblingBtns = [...container.querySelectorAll(`[data-action-verify="${escapeAttrSelector(actionId)}"]`)];
      siblingBtns.forEach((b) => { /** @type {HTMLButtonElement} */ (b).disabled = true; });
      try {
        const res = await api(`/api/workstreams/${encodeURIComponent(slug)}/verifications/confirm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            actionId,
            ...(taskId ? { taskId } : {}),
            outcome,
            note,
            ...(externalUrl ? { externalUrl } : {}),
          }),
        });
        const label = outcome === 'confirmed' ? '已人工确认外发已生效' : '已人工确认未发出并解除防重';
        const rem = Math.max(Number(res?.remainingHumanChecks || 0), Number(res?.remainingPendingActions || 0));
        const toastMsg = res?.workstreamSettled
          ? `${label}，工位核验已收口`
          : res?.taskSettled
            ? `${label}（当前任务已核销，工位仍有 ${rem || 1} 项待核验）`
            : label;
        showToast?.(toastMsg);
        await onRefresh?.();
      } catch (err) {
        showToast?.(err instanceof Error ? err.message : '人工核验提交失败');
        siblingBtns.forEach((b) => { /** @type {HTMLButtonElement} */ (b).disabled = false; });
      }
    });
  });

  container.querySelectorAll('[data-event-resolve]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const eventId = btn.dataset.eventResolve;
      const decision = btn.dataset.decision;
      if (!eventId || !decision) return;
      const siblingBtns = [...container.querySelectorAll(`[data-event-resolve="${CSS.escape(eventId)}"]`)];
      siblingBtns.forEach((b) => { /** @type {HTMLButtonElement} */ (b).disabled = true; });
      try {
        await api(`/api/workstreams/${encodeURIComponent(slug)}/events/${encodeURIComponent(eventId)}/resolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision }),
        });
        const label = decision === 'verified' ? '已确认事件处理完成' : decision === 'queued' ? '已重新派发处理' : '已忽略并关闭该事件';
        showToast?.(label);
        await onRefresh?.();
      } catch (err) {
        showToast?.(err instanceof Error ? err.message : '操作失败');
        siblingBtns.forEach((b) => { /** @type {HTMLButtonElement} */ (b).disabled = false; });
      }
    });
  });
}
