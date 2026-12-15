const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const safeUrl = (u) => {
  try {
    const parsed = new URL(String(u ?? ''));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : '';
  } catch { return ''; }
};

const STATUS_LABEL = {
  candidate: '候选', researching: '研究中', ready: '已就绪',
  shared: '已精选', archived: '已归档', dismissed: '已忽略',
};
const CREATION_STATUS = {
  awaiting_review: '待审预览', script_ready: '脚本就绪（待渲染预览）', selected: '已选定版本', revision_requested: '已要求修改', rejected: '已拒绝',
};

function renderCreationDeliveries(deliveries = []) {
  const list = deliveries.filter((del) => del.destinationKind === 'workstream_creation');
  if (!list.length) return '';
  return `<div class="disc-creations">${list.map((del) => {
    const label = CREATION_STATUS[del.decisionStatus] || (del.status === 'failed' ? '失败' : '制作中');
    const previewHref = del.previewPath ? `/api/artifacts?path=${encodeURIComponent(del.previewPath)}&raw=1` : '';
    const shortSha = del.previewSha256 ? del.previewSha256.slice(0, 8) : '';
    const reasonHtml = del.decisionReason ? `<span class="disc-reason">理由：${esc(del.decisionReason)}</span>` : '';
    const errHtml = !del.decisionReason && del.error ? `<span class="disc-reason">异常：${esc(del.error)}</span>` : '';
    const reviewBtns = del.decisionStatus === 'awaiting_review'
      ? `<span class="disc-review-actions">
          <button type="button" class="btn btn-sm btn-primary" data-review="select" data-delivery-id="${esc(del.id)}" data-sha="${esc(del.previewSha256 || '')}">选定此预览</button>
          <button type="button" class="btn btn-sm" data-review="revise" data-delivery-id="${esc(del.id)}">提修改意见</button>
          <button type="button" class="btn btn-sm" data-review="reject" data-delivery-id="${esc(del.id)}">拒绝</button>
        </span>` : '';
    return `<div class="disc-creation-row">
      <span class="disc-badge">${esc(del.destinationTarget)} · ${esc(label)}</span>
      ${del.angleKey ? `<small class="muted">角度:${esc(del.angleKey)}</small>` : ''}
      ${previewHref ? `<a href="${previewHref}" target="_blank" rel="noopener noreferrer">查看本地预览 ↗</a>` : ''}
      ${shortSha ? `<code class="disc-id">#${esc(shortSha)}</code>` : ''}
      ${reasonHtml}${errHtml}${reviewBtns}
    </div>`;
  }).join('')}</div>`;
}

export function discoverySourceSummary(cursors = []) {
  if (!cursors.length) return '<span class="muted">暂无配置信息源，可在下方「探索设置」启用 GitHub / Hacker News / RSS。</span>';
  return cursors.map((c) => {
    const hasGap = Boolean(c.gapReason || (Array.isArray(c.gaps) && c.gaps.length > 0));
    const tone = c.consecutiveFailures > 0 || hasGap ? 'warn' : c.enabled ? 'ok' : 'idle';
    const tip = c.lastError
      ? ` · 异常: ${esc(c.lastError)}`
      : c.gapReason
        ? ` · 缺口: ${esc(c.gapReason)}`
        : Array.isArray(c.gaps) && c.gaps.length
          ? ` · 待补抓 ${c.gaps.length} 项`
          : c.lastCheckedAt
            ? ' · 已检'
            : '';
    return `<span class="disc-source-pill ${tone}">${esc(c.sourceKey)} (${esc(c.source)}${tip})</span>`;
  }).join('');
}

export function discoveryCardHtml(detail, index = 0) {
  const d = detail?.discovery ?? detail ?? {};
  const items = Array.isArray(detail?.items) ? detail.items : [];
  const deliveries = Array.isArray(detail?.deliveries) ? detail.deliveries : [];
  const links = items.map((i) => ({ label: i.source || 'link', url: safeUrl(i.canonicalUrl || i.url) })).filter((l) => l.url);
  const facts = Array.isArray(d.facts) ? d.facts : [];
  const questions = Array.isArray(d.openQuestions) ? d.openQuestions : [];
  const topics = Array.isArray(d.topics) ? d.topics : [];
  const st = STATUS_LABEL[d.status] || esc(d.status || '候选');

  return `<article class="growth-panel disc-card" data-disc-id="${esc(d.id)}" data-disc-index="${index}">
    <header class="disc-card-head">
      <div>
        <h4>${esc(d.title || '未命名发现')}</h4>
        <div class="disc-meta">
          <span class="disc-badge">${esc(st)}</span>
          <span>评分 ${Number(d.score ?? 0)}</span>
          <span>来源 ${Number(d.sourceCount ?? (items.length || 1))}</span>
          ${topics.slice(0, 3).map((t) => `<span class="disc-topic">${esc(t)}</span>`).join('')}
        </div>
      </div>
      <code class="disc-id">${esc(d.id)}</code>
    </header>
    <p class="disc-take">${esc(d.kithTake || d.summary || '')}</p>
    ${facts.length ? `<ul class="disc-facts">${facts.slice(0, 3).map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
    ${questions.length ? `<p class="disc-questions">待核实：${esc(questions.slice(0, 2).join('；'))}</p>` : ''}
    ${links.length ? `<div class="disc-links">${links.slice(0, 4).map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.label.toUpperCase())} 原链 ↗</a>`).join('')}</div>` : ''}
    ${renderCreationDeliveries(deliveries)}
    <div class="disc-actions">
      <button type="button" class="btn btn-sm" data-fb="dig_deeper">继续挖</button>
      <button type="button" class="btn btn-sm" data-create="make_video">做成视频</button>
      <button type="button" class="btn btn-sm" data-fb="bookmark">收藏</button>
      <button type="button" class="btn btn-sm" data-fb="more">多看这类</button>
      <button type="button" class="btn btn-sm" data-fb="less">少看这类</button>
      <button type="button" class="btn btn-sm" data-fb="block_source">屏蔽来源</button>
      <button type="button" class="btn btn-sm" data-fb="dismiss">忽略</button>
    </div>
  </article>`;
}

export function initGrowthDiscovery({ api, showToast, refreshStatus }) {
  const root = document.getElementById('growth-discovery');
  if (!root) return { refresh: async () => {} };

  let state = { items: [], details: new Map(), cursors: [], settings: {}, shareTargets: [], filter: 'all', showSettings: false };

  const render = () => {
    const s = state.settings || {};
    const filtered = state.items.filter((i) => state.filter === 'all' || i.status === state.filter);
    const badge = document.getElementById('growth-disc-count');
    if (badge) badge.textContent = String(state.items.length);
    const targets = state.shareTargets || [];
    const targetOpts = [`<option value="">仅主对话（不推送外部 IM）</option>`, ...targets.map((t) => `<option value="${esc(t.id)}"${s.privateShareTarget === t.id ? ' selected' : ''}>${esc(t.label)}</option>`)].join('');

    root.innerHTML = `
      <div class="growth-panel disc-toolbar">
        <div class="disc-toolbar-top">
          <div class="growth-filters" role="group" aria-label="筛选发现">
            ${[['all', '全部'], ['candidate', '候选'], ['researching', '研究中'], ['shared', '已精选'], ['dismissed', '已忽略']].map(([k, label]) =>
              `<button type="button" data-disc-filter="${k}" aria-pressed="${state.filter === k}">${label}</button>`).join('')}
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-sm" id="disc-collect-now">立即采集</button>
            <button type="button" class="btn btn-sm" id="disc-share-now">精选推荐</button>
            <button type="button" class="btn btn-sm" id="disc-pause-collect">${s.pauseCollect ? '恢复采集' : '暂停采集'}</button>
            <button type="button" class="btn btn-sm" id="disc-pause-share">${s.pauseShare ? '恢复私享' : '暂停私享'}</button>
            <button type="button" class="btn btn-sm" id="disc-pause-create">${s.pauseCreate ? '恢复创作' : '暂停创作'}</button>
            <button type="button" class="btn btn-sm" id="disc-toggle-settings">${state.showSettings ? '收起设置' : '探索设置'}</button>
          </div>
        </div>
        <div class="disc-sources-bar">${discoverySourceSummary(state.cursors)}</div>
        ${state.showSettings ? `<form id="disc-settings-form" class="disc-settings-form">
          <label><input type="checkbox" name="enabled"${s.enabled ? ' checked' : ''} /> 启用自主探索</label>
          <label><input type="checkbox" name="paidApisEnabled"${s.paidApisEnabled ? ' checked' : ''} /> 允许付费接口（如 X API）</label>
          <label>每日最多分享 <input type="number" name="maxSharesPerDay" min="0" max="20" value="${Number(s.maxSharesPerDay ?? 3)}" /></label>
          <label>每日最多轮次 <input type="number" name="maxRoundsPerDay" min="1" max="24" value="${Number(s.maxRoundsPerDay ?? 4)}" /></label>
          <label>安静开始 <input type="time" name="quietHoursStart" value="${esc(s.quietHoursStart || '22:00')}" /></label>
          <label>安静结束 <input type="time" name="quietHoursEnd" value="${esc(s.quietHoursEnd || '08:00')}" /></label>
          <label>默认创作工位 <input type="text" name="defaultCreationWorkstream" value="${esc(s.defaultCreationWorkstream || '')}" placeholder="请填写目标创作工位 slug" /></label>
          <label>本人私聊渠道 <select name="privateShareTarget">${targetOpts}</select></label>
          <label class="disc-sources-edit">信息源 JSON <textarea name="sources" rows="3" spellcheck="false">${esc(JSON.stringify(s.sources || [], null, 2))}</textarea></label>
          <div><button type="submit" class="btn btn-primary btn-sm">保存探索设置</button></div>
        </form>` : ''}
      </div>
      <div class="disc-list">
        ${filtered.length ? filtered.map((rec, i) => discoveryCardHtml(state.details.get(rec.id) || { discovery: rec, items: [] }, i)).join('') : '<div class="growth-empty">暂无发现内容，启用探索来源并点击「立即采集」后会显示在这里。</div>'}
      </div>`;

    root.querySelectorAll('[data-disc-filter]').forEach((b) => {
      b.onclick = () => { state.filter = b.dataset.discFilter; render(); };
    });
    const runAction = async (fn, btn) => {
      if (btn) btn.disabled = true;
      try { await fn(); }
      catch (err) { showToast(err?.message || '操作失败'); }
      finally { if (btn) btn.disabled = false; }
    };
    const collectBtn = document.getElementById('disc-collect-now');
    if (collectBtn) collectBtn.onclick = () => runAction(async () => {
      const res = await api('/api/discovery/collect', { method: 'POST', body: '{}' });
      const rows = Array.isArray(res?.results) ? res.results : [];
      if (!rows.length) { showToast('暂无启用的信息源，请先在「探索设置」中配置并启用'); }
      else {
        const added = rows.reduce((n, r) => n + (r.insertedItems || 0), 0);
        const errs = rows.filter((r) => !r.ok).length;
        showToast(errs ? `采集完成：新增 ${added} 条（${errs} 个源异常）` : `采集完成：新增 ${added} 条线索`);
      }
      await refresh();
    }, collectBtn);
    const shareBtn = document.getElementById('disc-share-now');
    if (shareBtn) shareBtn.onclick = () => runAction(async () => {
      const res = await api('/api/discovery/share', { method: 'POST', body: '{}' });
      const count = res?.result?.shared?.length ?? 0;
      showToast(count ? `已推送 ${count} 条精选发现` : '暂无满足门槛的精选（或处于安静时段）');
      await refresh();
    }, shareBtn);
    const pcBtn = document.getElementById('disc-pause-collect');
    if (pcBtn) pcBtn.onclick = () => runAction(async () => {
      await api('/api/discovery/settings', { method: 'PUT', body: JSON.stringify({ pauseCollect: !s.pauseCollect }) });
      await refresh();
    }, pcBtn);
    const psBtn = document.getElementById('disc-pause-share');
    if (psBtn) psBtn.onclick = () => runAction(async () => {
      await api('/api/discovery/settings', { method: 'PUT', body: JSON.stringify({ pauseShare: !s.pauseShare }) });
      await refresh();
    }, psBtn);
    const pcrBtn = document.getElementById('disc-pause-create');
    if (pcrBtn) pcrBtn.onclick = () => runAction(async () => {
      await api('/api/discovery/settings', { method: 'PUT', body: JSON.stringify({ pauseCreate: !s.pauseCreate }) });
      await refresh();
    }, pcrBtn);
    const cfgToggle = document.getElementById('disc-toggle-settings');
    if (cfgToggle) cfgToggle.onclick = () => { state.showSettings = !state.showSettings; render(); };

    const form = document.getElementById('disc-settings-form');
    if (form) form.onsubmit = (e) => {
      e.preventDefault();
      let sources = s.sources || [];
      try { sources = JSON.parse(form.sources.value || '[]'); }
      catch { showToast('信息源 JSON 格式有误'); return; }
      void runAction(async () => {
        await api('/api/discovery/settings', {
          method: 'PUT',
          body: JSON.stringify({
            enabled: form.enabled.checked,
            paidApisEnabled: form.paidApisEnabled.checked,
            maxSharesPerDay: Number(form.maxSharesPerDay.value),
            maxRoundsPerDay: Number(form.maxRoundsPerDay.value),
            quietHoursStart: form.quietHoursStart.value,
            quietHoursEnd: form.quietHoursEnd.value,
            defaultCreationWorkstream: form.defaultCreationWorkstream.value,
            privateShareTarget: form.privateShareTarget.value,
            sources,
          }),
        });
        showToast('已保存探索设置');
        await refresh();
      });
    };

    root.querySelectorAll('.disc-card [data-fb]').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.closest('.disc-card')?.dataset.discId;
        if (!id) return;
        void runAction(async () => {
          const res = await api(`/api/discovery/${encodeURIComponent(id)}/feedback`, {
            method: 'POST', body: JSON.stringify({ kind: btn.dataset.fb }),
          });
          showToast(res?.taskId ? `已派发研究任务 ${res.taskId}` : '已记录反馈偏好');
          await refresh();
        }, btn);
      };
    });

    root.querySelectorAll('.disc-card [data-create]').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.closest('.disc-card')?.dataset.discId;
        if (!id) return;
        void runAction(async () => {
          const res = await api(`/api/discovery/${encodeURIComponent(id)}/create`, { method: 'POST', body: '{}' });
          showToast(res?.deduplicated ? `已存在创作任务 ${res.taskId || ''}（未重复建单）` : `已转交创作工位 (${res?.taskId || 'queued'})`);
          await refresh();
        }, btn);
      };
    });

    root.querySelectorAll('.disc-card [data-review]').forEach((btn) => {
      btn.onclick = () => {
        const deliveryId = btn.dataset.deliveryId;
        const action = btn.dataset.review;
        if (!deliveryId || !action || btn.disabled) return;
        let reason;
        if (action === 'revise' || action === 'reject') {
          const entered = window.prompt(action === 'revise' ? '请输入具体修改意见：' : '请输入拒绝原因（可选）：');
          if (entered === null) return;
          reason = entered.trim();
          if (action === 'revise' && !reason) {
            showToast('请输入具体修改意见');
            return;
          }
        }
        const row = btn.closest('.disc-creation-row');
        const siblings = row ? [...row.querySelectorAll('[data-review]')] : [btn];
        const clientKey = `${deliveryId}:${action}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
        void (async () => {
          siblings.forEach((b) => { b.disabled = true; });
          try {
            const res = await api(`/api/discovery/deliveries/${encodeURIComponent(deliveryId)}/review`, {
              method: 'POST',
              body: JSON.stringify({ action, reason, expectedSha256: btn.dataset.sha || undefined, clientKey }),
            });
            showToast(res?.revision?.taskId ? `已按意见派发修订任务 ${res.revision.taskId}` : '已保存审核结果');
            await refresh();
          } catch (err) {
            showToast(err?.message || '操作失败');
            if (err?.status === 409 || /已处理|过期|冲突|刷新/.test(err?.message || '')) {
              await refresh().catch(() => {});
            }
          } finally {
            siblings.forEach((b) => { b.disabled = false; });
          }
        })();
      };
    });
  };

  async function refresh() {
    const data = await api('/api/discovery?limit=30');
    state.items = data.items || [];
    state.cursors = data.cursors || [];
    state.settings = data.settings || {};
    state.shareTargets = data.shareTargets || [];
    const topDetails = await Promise.all(state.items.slice(0, 12).map((i) => api(`/api/discovery/${encodeURIComponent(i.id)}`).catch(() => null)));
    state.details = new Map(topDetails.filter(Boolean).map((d) => [d.discovery.id, d]));
    render();
    void refreshStatus?.();
  }

  return { refresh };
}
