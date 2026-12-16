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

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v)$/i;
const MARKDOWN_EXT_RE = /\.(?:md|markdown)$/i;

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
  let loadError = '';
  let refreshVersion = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let debounceTimer = null;

  function canRetryNode(mission, node, statusByKey) {
    if (!mission || mission.status === 'cancelled') return false;
    const retryableStatus = node.status === 'failed'
      || node.status === 'cancelled'
      || (mission.status === 'paused' && node.status === 'running');
    if (!retryableStatus) return false;
    const deps = Array.isArray(node.dependsOn) ? node.dependsOn : [];
    return deps.every((dep) => statusByKey.get(dep) === 'done');
  }

  function renderNodeRow(mission, node, statusByKey) {
    const st = NODE_STATUS_MAP[node.status] || { label: String(node.status || ''), cls: '' };
    const isPerm = node.workerType === 'workstream';
    const workerTag = isPerm
      ? `<span class="worker-chip worker-chip-perm">正式员工 · ${escapeHtml(node.targetSlug || '-')}</span>`
      : `<span class="worker-chip worker-chip-temp">外包·用完即走 · ${escapeHtml(node.tempRole || 'specialist')}</span>`;
    const deps = Array.isArray(node.dependsOn) && node.dependsOn.length > 0
      ? `<span class="field-hint">依赖: ${escapeHtml(node.dependsOn.join(', '))}</span>`
      : '<span class="field-hint">根节点</span>';
    const attempt = Number(node.attempt || 0);
    const maxAttempts = 1 + Number(node.maxRetries ?? 2);
    const attemptHint = attempt > 0 ? `<span class="field-hint">第 ${attempt}/${maxAttempts} 次</span>` : '';
    const detail = node.errorMessage
      ? `<div class="mon-err-text">${escapeHtml(node.errorMessage)}</div>`
      : node.outputSummary
        ? `<div class="muted small">${escapeHtml(String(node.outputSummary).slice(0, 260))}</div>`
        : '';
    const artButtons = Array.isArray(node.outputArtifacts)
      ? node.outputArtifacts.map((p) => `<button type="button" class="btn btn-sm" data-m-art="${escapeHtml(p)}">查看产物</button>`).join('')
      : '';
    const retryBtn = canRetryNode(mission, node, statusByKey)
      ? `<button type="button" class="btn btn-sm btn-primary" data-m-retry-mid="${escapeHtml(mission.id)}" data-m-retry-nid="${escapeHtml(node.id)}">重跑此节点</button>`
      : '';

    return `
      <div class="mission-node-row">
        <div class="mission-node-main">
          <div class="mission-node-head">
            <code>${escapeHtml(node.nodeKey)}</code>
            <strong>${escapeHtml(node.title)}</strong>
            ${workerTag}
            <span class="badge-pill ${st.cls}">${escapeHtml(st.label)}</span>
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
    if (box) {
      if (loadError) {
        box.innerHTML = `<div class="card"><p class="mon-err-text">加载协作单失败：${escapeHtml(loadError)}</p></div>`;
      } else if (latestMissions.length === 0) {
        box.innerHTML = '<div class="card"><p class="muted">暂无协作单。对话中直接交代复杂目标，Kith（主管）会自动拆解并协调正式员工与临时外包并行交付。</p></div>';
      } else {
        box.innerHTML = latestMissions.map(({ mission, nodes }) => {
          const safeNodes = Array.isArray(nodes) ? nodes : [];
          const statusByKey = new Map(safeNodes.map((n) => [n.nodeKey, n.status]));
          const st = MISSION_STATUS_MAP[mission.status] || { label: String(mission.status || ''), cls: '' };
          const canCancel = mission.status === 'active' || mission.status === 'paused';
          const doneCount = Number(mission.doneCount ?? safeNodes.filter((n) => n.status === 'done').length);
          const totalCount = Number(mission.nodeCount ?? safeNodes.length);
          const progress = `${doneCount}/${totalCount} 步完成`;
          return `
            <article class="card mission-card">
              <div class="mission-card-head">
                <div>
                  <div class="work-run-head">
                    <strong>${escapeHtml(mission.title)}</strong>
                    <span class="badge-pill ${st.cls}">${escapeHtml(st.label)}</span>
                    <span class="field-hint">${escapeHtml(progress)}</span>
                  </div>
                  <p class="muted small mission-goal">${escapeHtml(mission.goal)}</p>
                  ${mission.failureReason ? `<div class="mon-err-text">${escapeHtml(mission.failureReason)}</div>` : ''}
                </div>
                <div class="row-actions">
                  ${canCancel ? `<button type="button" class="btn btn-sm btn-danger" data-m-cancel="${escapeHtml(mission.id)}">取消协作单</button>` : ''}
                </div>
              </div>
              <div class="mission-node-list">${safeNodes.map((n) => renderNodeRow(mission, n, statusByKey)).join('')}</div>
            </article>`;
        }).join('');
      }
    }

    const tempBox = $('temp-roles-list');
    if (tempBox) {
      if (loadError) {
        tempBox.innerHTML = '';
      } else if (latestTempRoles.length === 0) {
        tempBox.innerHTML = '<div class="card"><p class="muted">暂无外包调用记录。高频胜任的外包角色（3 次成功以上）会在此提示转正。</p></div>';
      } else {
        tempBox.innerHTML = latestTempRoles.map((r) => {
          const runs = Number(r.runs || 0);
          const wins = Number(r.wins || 0);
          const fails = Number(r.fails || 0);
          const canPromote = !r.promotedSlug && wins >= 1;
          return `
            <div class="card temp-role-row">
              <div class="temp-role-main">
                <div class="work-run-head">
                  <strong>${escapeHtml(r.roleSlug)}</strong>
                  <span class="field-hint">${runs} 次执行 · ${wins} 胜 / ${fails} 败</span>
                  ${r.suggestedPromotion ? '<span class="badge-pill badge-warn">建议转正</span>' : ''}
                  ${r.promotedSlug ? `<span class="badge-pill badge-ok">已转正 → ${escapeHtml(r.promotedSlug)}</span>` : ''}
                </div>
                ${r.latestSummary ? `<div class="muted small">${escapeHtml(String(r.latestSummary).slice(0, 180))}</div>` : ''}
              </div>
              <div class="row-actions">
                ${canPromote ? `<button type="button" class="btn btn-sm btn-primary" data-promote-role="${escapeHtml(r.roleSlug)}" data-promote-title="${escapeHtml(r.latestTitle || r.roleSlug)}">转正为草稿工位</button>` : ''}
              </div>
            </div>`;
        }).join('');
      }
    }
  }

  async function withButtonLock(btn, fn) {
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await fn();
    } finally {
      btn.disabled = false;
    }
  }

  const root = $('work-panel-missions');
  if (root) {
    root.addEventListener('click', (e) => {
      const target = /** @type {HTMLElement | null} */ (e.target instanceof HTMLElement ? e.target.closest('button') : null);
      if (!target || !root.contains(target)) return;

      if (target.dataset.mCancel) {
        const id = target.dataset.mCancel;
        if (!window.confirm('确认取消该协作单并中止进行中的子任务？')) return;
        void withButtonLock(target, async () => {
          try {
            await api(`/api/missions/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' });
            showToast('已取消协作单');
            await refresh();
          } catch (err) {
            showToast(err instanceof Error ? err.message : '取消协作单失败');
          }
        });
        return;
      }

      if (target.dataset.mRetryMid && target.dataset.mRetryNid) {
        const mid = target.dataset.mRetryMid;
        const nid = target.dataset.mRetryNid;
        void withButtonLock(target, async () => {
          try {
            await api(`/api/missions/${encodeURIComponent(mid)}/nodes/${encodeURIComponent(nid)}/retry`, { method: 'POST', body: '{}' });
            showToast('已重新派发该节点');
            await refresh();
          } catch (err) {
            showToast(err instanceof Error ? err.message : '重跑失败');
          }
        });
        return;
      }

      if (target.dataset.mArt) {
        const artPath = target.dataset.mArt;
        void withButtonLock(target, async () => {
          try {
            const rawUrl = `/api/artifacts?path=${encodeURIComponent(artPath)}&raw=1`;
            if (IMAGE_EXT_RE.test(artPath)) {
              openPreview(artPath, rawUrl, 'image');
              return;
            }
            if (VIDEO_EXT_RE.test(artPath)) {
              openPreview(artPath, rawUrl, 'video');
              return;
            }
            const d = await api(`/api/artifacts?path=${encodeURIComponent(artPath)}`);
            const displayPath = typeof d?.path === 'string' && d.path ? d.path : artPath;
            openPreview(displayPath, String(d?.content ?? ''), MARKDOWN_EXT_RE.test(displayPath) ? 'markdown' : 'text');
          } catch (err) {
            showToast(err instanceof Error ? err.message : '读取产物失败');
          }
        });
        return;
      }

      if (target.dataset.promoteRole) {
        const roleSlug = target.dataset.promoteRole;
        const title = target.dataset.promoteTitle || roleSlug;
        void withButtonLock(target, async () => {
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
        });
      }
    });
  }

  async function refresh() {
    const version = ++refreshVersion;
    try {
      const res = await api('/api/missions');
      if (version !== refreshVersion) return;
      loadError = '';
      latestMissions = res.missions || [];
      latestTempRoles = res.tempRoles || [];
      renderMissions();
    } catch (err) {
      if (version !== refreshVersion) return;
      loadError = err instanceof Error ? err.message : '请求失败';
      renderMissions();
    }
  }

  function scheduleRefresh(delayMs = 150) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void refresh();
    }, delayMs);
  }

  return {
    refresh,
    scheduleRefresh,
    countActive: () => latestMissions.filter((m) => m.mission.status === 'active' || m.mission.status === 'paused').length,
  };
}
