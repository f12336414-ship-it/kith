import { escapeHtml } from './markdown.js';

const MISSION_STATUS_MAP = {
  active: { label: '进行中', cls: 'badge-working' },
  paused: { label: '已暂停', cls: 'badge-warn' },
  done: { label: '已完成', cls: 'badge-ok' },
  failed: { label: '异常', cls: 'badge-danger' },
  cancelled: { label: '已取消', cls: '' },
};

const NODE_STATUS_MAP = {
  pending: { label: '待命', cls: '' },
  running: { label: '执行中', cls: 'badge-working' },
  done: { label: '已完成', cls: 'badge-ok' },
  failed: { label: '异常', cls: 'badge-danger' },
  cancelled: { label: '已取消', cls: '' },
  skipped: { label: '已跳过', cls: '' },
};

/** @type {(id: string) => HTMLElement | null} */
const $ = (id) => document.getElementById(id);

/**
 * @param {{
 *   api: (path: string, init?: RequestInit) => Promise<any>,
 *   showToast: (msg: string) => void,
 *   openPreview: (title: string, content: string, mode?: string) => void,
 *   onPromoted?: () => Promise<void> | void,
 * }} opts
 */
export function initMissionsUi({ api, showToast, openPreview, onPromoted }) {
  /** @type {Array<{ mission: any, nodes: any[] }>} */
  let latestMissions = [];
  /** @type {Array<any>} */
  let latestTempRoles = [];

  function renderNodeRow(missionId, node) {
    const st = NODE_STATUS_MAP[node.status] || { label: node.status, cls: '' };
    const isPerm = node.workerType === 'workstream';
    const workerTag = isPerm
      ? `<span class="worker-chip worker-chip-perm">正式员工 · ${escapeHtml(node.targetSlug || '-')}</span>`
      : `<span class="worker-chip worker-chip-temp">外包·用完即走 · ${escapeHtml(node.tempRole || 'specialist')}</span>`;
    const deps = Array.isArray(node.dependsOn) && node.dependsOn.length > 0
      ? `<span class="field-hint">依赖: ${escapeHtml(node.dependsOn.join(', '))}</span>`
      : '<span class="field-hint">根节点</span>';
    const attemptHint = node.attempt > 0 ? `<span class="field-hint">第 ${node.attempt}/${1 + Number(node.maxRetries ?? 2)} 次</span>` : '';
    const detail = node.errorMessage
      ? `<div class="mon-err-text">${escapeHtml(node.errorMessage)}</div>`
      : node.outputSummary
        ? `<div class="muted small">${escapeHtml(node.outputSummary.slice(0, 260))}</div>`
        : '';
    const artButtons = Array.isArray(node.outputArtifacts)
      ? node.outputArtifacts.map((p) => `<button type="button" class="btn btn-sm" data-m-art="${escapeHtml(p)}">查看产物</button>`).join('')
      : '';
    const retryBtn = (node.status === 'failed' || node.status === 'cancelled')
      ? `<button type="button" class="btn btn-sm btn-primary" data-m-retry-mid="${escapeHtml(missionId)}" data-m-retry-nid="${escapeHtml(node.id)}">重跑此节点</button>`
      : '';

    return `
      <div class="mission-node-row">
        <div class="mission-node-main">
          <div class="mission-node-head">
            <code>${escapeHtml(node.nodeKey)}</code>
            <strong>${escapeHtml(node.title)}</strong>
            ${workerTag}
            <span class="badge-pill ${st.cls}">${st.label}</span>
          </div>
          <div class="mission-node-meta">${deps}${attemptHint}</div>
          ${detail}
        </div>
        <div class="row-actions">${artButtons}${retryBtn}</div>
      </div>`;
  }

  function renderMissions() {
    const activeCount = latestMissions.filter((m) => m.mission.status === 'active' || m.mission.status === 'paused').length;
    const countEl = $('count-work-missions');
    if (countEl) countEl.textContent = String(activeCount);

    const box = $('missions-list');
    if (!box) return;
    if (latestMissions.length === 0) {
      box.innerHTML = '<div class="card"><p class="muted">暂无协作单。对话中直接交代复杂目标，Kith（主管）会自动拆解并协调正式员工与临时外包并行交付。</p></div>';
    } else {
      box.innerHTML = latestMissions.map(({ mission, nodes }) => {
        const st = MISSION_STATUS_MAP[mission.status] || { label: mission.status, cls: '' };
        const canCancel = mission.status === 'active' || mission.status === 'paused';
        const progress = `${mission.doneCount ?? nodes.filter((n) => n.status === 'done').length}/${mission.nodeCount ?? nodes.length} 步完成`;
        return `
          <article class="card mission-card">
            <div class="mission-card-head">
              <div>
                <div class="work-run-head">
                  <strong>${escapeHtml(mission.title)}</strong>
                  <span class="badge-pill ${st.cls}">${st.label}</span>
                  <span class="field-hint">${escapeHtml(progress)}</span>
                </div>
                <p class="muted small mission-goal">${escapeHtml(mission.goal)}</p>
                ${mission.failureReason ? `<div class="mon-err-text">${escapeHtml(mission.failureReason)}</div>` : ''}
              </div>
              <div class="row-actions">
                ${canCancel ? `<button type="button" class="btn btn-sm btn-danger" data-m-cancel="${escapeHtml(mission.id)}">取消协作单</button>` : ''}
              </div>
            </div>
            <div class="mission-node-list">${nodes.map((n) => renderNodeRow(mission.id, n)).join('')}</div>
          </article>`;
      }).join('');
    }

    const tempBox = $('temp-roles-list');
    if (!tempBox) return;
    if (latestTempRoles.length === 0) {
      tempBox.innerHTML = '<div class="card"><p class="muted">暂无外包调用记录。高频胜任的外包角色（3 次成功以上）会在此提示转正。</p></div>';
    } else {
      tempBox.innerHTML = latestTempRoles.map((r) => `
        <div class="card temp-role-row">
          <div class="temp-role-main">
            <div class="work-run-head">
              <strong>${escapeHtml(r.roleSlug)}</strong>
              <span class="field-hint">${r.runs} 次执行 · ${r.wins} 胜 / ${r.fails} 败</span>
              ${r.suggestedPromotion ? '<span class="badge-pill badge-warn">建议转正</span>' : ''}
              ${r.promotedSlug ? `<span class="badge-pill badge-ok">已转正 → ${escapeHtml(r.promotedSlug)}</span>` : ''}
            </div>
            ${r.latestSummary ? `<div class="muted small">${escapeHtml(r.latestSummary.slice(0, 180))}</div>` : ''}
          </div>
          <div class="row-actions">
            ${!r.promotedSlug ? `<button type="button" class="btn btn-sm btn-primary" data-promote-role="${escapeHtml(r.roleSlug)}" data-promote-title="${escapeHtml(r.latestTitle || r.roleSlug)}">转正为草稿工位</button>` : ''}
          </div>
        </div>`).join('');
    }

    bindEvents();
  }

  function bindEvents() {
    const root = $('work-panel-missions');
    if (!root) return;
    root.querySelectorAll('[data-m-cancel]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = /** @type {HTMLElement} */ (btn).dataset.mCancel;
      if (!id) return;
      await api(`/api/missions/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' });
      showToast('已取消协作单');
      await refresh();
    }));
    root.querySelectorAll('[data-m-retry-mid]').forEach((btn) => btn.addEventListener('click', async () => {
      const el = /** @type {HTMLElement} */ (btn);
      const mid = el.dataset.mRetryMid;
      const nid = el.dataset.mRetryNid;
      if (!mid || !nid) return;
      try {
        await api(`/api/missions/${encodeURIComponent(mid)}/nodes/${encodeURIComponent(nid)}/retry`, { method: 'POST', body: '{}' });
        showToast('已重新派发该节点');
        await refresh();
      } catch (err) {
        showToast(err instanceof Error ? err.message : '重跑失败');
      }
    }));
    root.querySelectorAll('[data-m-art]').forEach((btn) => btn.addEventListener('click', async () => {
      const path = /** @type {HTMLElement} */ (btn).dataset.mArt;
      if (!path) return;
      const d = await api(`/api/artifacts?path=${encodeURIComponent(path)}`);
      openPreview(d.path, d.content, d.path.endsWith('.md') ? 'markdown' : 'text');
    }));
    root.querySelectorAll('[data-promote-role]').forEach((btn) => btn.addEventListener('click', async () => {
      const el = /** @type {HTMLElement} */ (btn);
      const roleSlug = el.dataset.promoteRole;
      const title = el.dataset.promoteTitle || roleSlug;
      if (!roleSlug) return;
      try {
        await api(`/api/missions/temp-roles/${encodeURIComponent(roleSlug)}/promote`, {
          method: 'POST',
          body: JSON.stringify({ title }),
        });
        showToast(`已将外包角色「${roleSlug}」转正为草稿工位`);
        await refresh();
        await onPromoted?.();
      } catch (err) {
        showToast(err instanceof Error ? err.message : '转正失败');
      }
    }));
  }

  async function refresh() {
    const res = await api('/api/missions');
    latestMissions = res.missions || [];
    latestTempRoles = res.tempRoles || [];
    renderMissions();
  }

  return {
    refresh,
    countActive: () => latestMissions.filter((m) => m.mission.status === 'active' || m.mission.status === 'paused').length,
  };
}
