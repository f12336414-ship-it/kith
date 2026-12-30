import { deriveWorkstreamViewModel } from './work-view-model.js';

/**
 * Lightweight EventTarget-based shared store synchronizing the Office desk list,
 * inspector detail pane, platform selection highlight, and SSE refreshes.
 *
 * @typedef {import('../src/contracts/workstream-types.js').WorkstreamRecord} WorkstreamRecord
 * @typedef {import('../src/contracts/workstream-types.js').WorkstreamDetailRecord} WorkstreamDetailRecord
 * @typedef {import('../src/contracts/workstream-types.js').WorkstreamActivityItem} WorkstreamActivityItem
 * @typedef {import('../src/contracts/types.js').TaskRecord} TaskRecord
 */

/**
 * @param {WorkstreamRecord[]} visible
 * @returns {WorkstreamRecord[]}
 */
function orderByMood(visible) {
  /** @type {Record<string, WorkstreamRecord[]>} */
  const grouped = { sick: [], attention: [], working: [], slacking: [] };
  for (const ws of visible) {
    const mood = deriveWorkstreamViewModel(ws).mood;
    (grouped[mood] || grouped.slacking).push(ws);
  }
  return [...grouped.sick, ...grouped.attention, ...grouped.working, ...grouped.slacking];
}

/**
 * Create the shared Work view state store.
 * @param {{ api: (url: string, opts?: any) => Promise<any>; onRefreshExtra?: () => Promise<any> }} deps
 */
export function createWorkStore({ api, onRefreshExtra = undefined }) {
  const target = new EventTarget();
  /** @type {(() => Promise<any>) | undefined} */
  let refreshExtra = onRefreshExtra;
  /** @type {Map<string, WorkstreamRecord>} */
  const workstreamsBySlug = new Map();
  /** @type {string[]} */
  let workstreamOrder = [];
  /** @type {Map<string, WorkstreamDetailRecord>} */
  const detailsBySlug = new Map();
  /** @type {TaskRecord[]} */
  let tasks = [];
  let taskReadWarning = '';
  /** @type {string | null} */
  let selectedSlug = null;
  /** @type {string | null} */
  let selectedPlatform = null;
  let moodFilter = 'all';
  let showArchived = false;
  let refreshVersion = 0;
  let detailVersion = 0;
  let platformVersion = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let refreshTimer = null;
  /** @type {Map<string, Promise<WorkstreamDetailRecord | null>>} */
  const inFlightDetails = new Map();

  /** @param {string | null} next */
  function assignPlatform(next) {
    selectedPlatform = next;
    platformVersion += 1;
  }

  /** @param {string} reason @param {string | null} [slug] */
  function emit(reason, slug = null) {
    target.dispatchEvent(new CustomEvent('change', { detail: { reason, slug } }));
  }

  /** @returns {WorkstreamRecord[]} */
  function getWorkstreams() {
    const out = [];
    for (const slug of workstreamOrder) {
      const ws = workstreamsBySlug.get(slug);
      if (ws) out.push(ws);
    }
    return out;
  }

  /** @returns {WorkstreamRecord[]} */
  function getVisibleWorkstreams() {
    const all = getWorkstreams();
    return showArchived ? all : all.filter((w) => w.status !== 'done' && w.status !== 'archived');
  }

  /**
   * Load detail for one workstream and atomically sync `detail.workstream` back into `workstreamsBySlug`.
   * @param {string} slug
   * @param {{ isSlugSwitch?: boolean; forcedPlatform?: string | null; force?: boolean }} [opts]
   */
  async function loadDetail(slug, opts = {}) {
    if (!slug) return null;
    const { isSlugSwitch = false, forcedPlatform = null, force = false } = opts;
    if (!force && !forcedPlatform && !isSlugSwitch && inFlightDetails.has(slug)) {
      return inFlightDetails.get(slug);
    }
    const version = ++detailVersion;
    const platVer = platformVersion;
    const job = (async () => {
      const { detail } = await api(`/api/workstreams/${encodeURIComponent(slug)}/detail`);
      if (detailVersion !== version) return null;
      if (detail) {
        detailsBySlug.set(slug, detail);
        if (detail.workstream) {
          workstreamsBySlug.set(slug, detail.workstream);
          if (!workstreamOrder.includes(slug)) workstreamOrder.push(slug);
        }
        if (selectedSlug === slug) {
          const health = detail.workstream?.platformHealth || [];
          const vm = deriveWorkstreamViewModel(detail.workstream, detail);
          if (platVer === platformVersion) {
            if (forcedPlatform) {
              selectedPlatform = health.some((p) => p.platform === forcedPlatform) ? forcedPlatform : null;
            } else if (isSlugSwitch || (selectedPlatform && !health.some((p) => p.platform === selectedPlatform))) {
              const bad = !vm.isRunning ? health.find((p) => p.status === 'error' || p.status === 'warn') : null;
              selectedPlatform = bad ? bad.platform : null;
            }
          } else if (selectedPlatform && !health.some((p) => p.platform === selectedPlatform)) {
            selectedPlatform = null;
          }
        }
        emit('detail', slug);
      }
      return detail || null;
    })().finally(() => {
      if (inFlightDetails.get(slug) === job) inFlightDetails.delete(slug);
    });
    inFlightDetails.set(slug, job);
    return job;
  }

  /**
   * Select a workstream desk and optionally focus a platform.
   * @param {string | null} slug
   * @param {{ platform?: string | null; forceReload?: boolean }} [opts]
   */
  async function selectDesk(slug, opts = {}) {
    const changed = selectedSlug !== slug;
    const platform = opts.platform ?? null;
    selectedSlug = slug;
    if (platform) assignPlatform(platform);
    else if (changed) assignPlatform(null);
    emit('selection', slug);
    if (!slug) return null;
    return loadDetail(slug, { isSlugSwitch: changed, forcedPlatform: platform, force: Boolean(opts.forceReload) });
  }

  /** @param {string | null} platform */
  function setSelectedPlatform(platform) {
    const next = selectedPlatform === platform ? null : platform;
    if (next === selectedPlatform) return;
    assignPlatform(next);
    emit('platform', selectedSlug);
  }

  /** @param {string} nextFilter */
  function setMoodFilter(nextFilter) {
    moodFilter = nextFilter || 'all';
    emit('filter', selectedSlug);
  }

  /** @param {boolean} flag */
  function setShowArchived(flag) {
    showArchived = Boolean(flag);
    const visible = getVisibleWorkstreams();
    let switched = false;
    if (selectedSlug && !visible.some((w) => w.slug === selectedSlug)) {
      selectedSlug = orderByMood(visible)[0]?.slug ?? null;
      assignPlatform(null);
      switched = true;
    }
    emit('filter', selectedSlug);
    if (switched && selectedSlug) void loadDetail(selectedSlug, { isSlugSwitch: true });
  }

  /** @param {{ includeDetail?: boolean }} [opts] */
  async function refreshAll(opts = {}) {
    const { includeDetail = true } = opts;
    const version = ++refreshVersion;
    // Recent receipts alone are insufficient: a long-running / human-review
    // task can be older than the last 50 updates and must not disappear.
    const readTasks=async url=>{try{const r=await api(url);if(!Array.isArray(r.tasks))throw new Error('无效任务记录');return {ok:true,rows:r.tasks};}catch{return {ok:false,rows:[]};}};
    const [wsRes, recentRes, activeRes] = await Promise.all([
      api('/api/workstreams'),readTasks('/api/tasks'),readTasks('/api/tasks?progress=1'),
      refreshExtra?.().catch(() => undefined),
    ]);
    if (version !== refreshVersion) return;

    const list = wsRes.workstreams || [];
    const present = new Set();
    workstreamsBySlug.clear();
    workstreamOrder = [];
    for (const ws of list) {
      present.add(ws.slug);
      workstreamsBySlug.set(ws.slug, ws);
      workstreamOrder.push(ws.slug);
      const cached = detailsBySlug.get(ws.slug);
      if (cached) cached.workstream = ws;
    }
    for (const slug of [...detailsBySlug.keys()]) {
      if (!present.has(slug)) detailsBySlug.delete(slug);
    }
    const byTask=new Map();
    for(const row of [...recentRes.rows,...activeRes.rows]){
      const prior=byTask.get(row.id);
      if(!prior||String(row.updatedAt||'')>=String(prior.updatedAt||''))byTask.set(row.id,row);
    }
    tasks=[...byTask.values()].sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')));
    taskReadWarning=recentRes.ok&&activeRes.ok?'':'执行记录暂不完整：'+(!activeRes.ok?'未能读取全部待处理与未结束执行。':'未能读取近期记录。')+' 请刷新后核对。';

    const prevSlug = selectedSlug;
    const visible = getVisibleWorkstreams();
    const ordered = orderByMood(visible);
    if (ordered.length === 0) {
      selectedSlug = null;
      assignPlatform(null);
    } else if (!selectedSlug || !visible.some((w) => w.slug === selectedSlug)) {
      selectedSlug = ordered[0].slug;
      assignPlatform(null);
    }

    emit('refresh', selectedSlug);
    if (includeDetail && selectedSlug) {
      void loadDetail(selectedSlug, { isSlugSwitch: prevSlug !== selectedSlug });
    }
  }

  /** @param {number} [delayMs] */
  function scheduleRefresh(delayMs = 150) {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refreshAll();
    }, delayMs);
  }

  /** @param {string} [slug] */
  function refreshDetailIfSelected(slug) {
    if (selectedSlug && (!slug || slug === selectedSlug)) {
      return loadDetail(selectedSlug, { isSlugSwitch: false });
    }
    return Promise.resolve(null);
  }

  /** @param {{ slug?: string; item?: WorkstreamActivityItem }} ev */
  function applyLiveActivity(ev) {
    if (!ev?.slug || !ev.item) return;
    const ws = workstreamsBySlug.get(ev.slug);
    if (ws) {
      ws.latestActivity = ev.item;
      if (ev.item.kind === 'chat') ws.chatMessageCount = (ws.chatMessageCount || 0) + 1;
    }
    const detail = detailsBySlug.get(ev.slug);
    if (detail) {
      detail.activity = [ev.item, ...(detail.activity || [])].slice(0, 60);
      if (ev.item.kind === 'monitor') detail.lastMonitor = ev.item;
      if (detail.workstream) detail.workstream.latestActivity = ev.item;
    }
    emit('activity', ev.slug);
  }

  /** @param {(detail: { reason: string; slug: string | null }) => void} listener */
  function subscribe(listener) {
    /** @param {Event} e */
    const handler = (e) => listener(/** @type {CustomEvent} */ (e).detail);
    target.addEventListener('change', handler);
    return () => target.removeEventListener('change', handler);
  }

  return {
    workstreamsBySlug,
    detailsBySlug,
    getWorkstreams,
    getVisibleWorkstreams,
    getWorkstream: (/** @type {string | null} */ slug) => (slug ? workstreamsBySlug.get(slug) || null : null),
    getDetail: (/** @type {string | null} */ slug) => (slug ? detailsBySlug.get(slug) || null : null),
    getTasks: () => tasks,
    getTaskReadWarning: () => taskReadWarning,
    getSelectedSlug: () => selectedSlug,
    getSelectedPlatform: () => selectedPlatform,
    getMoodFilter: () => moodFilter,
    getShowArchived: () => showArchived,
    setSelectedSlug: (/** @type {string | null} */ slug) => { selectedSlug = slug; },
    setRefreshHook: (/** @type {(() => Promise<any>) | undefined} */ fn) => { refreshExtra = fn; },
    setSelectedPlatform,
    setMoodFilter,
    setShowArchived,
    selectDesk,
    clearSelection: () => { selectedSlug = null; assignPlatform(null); emit('selection', null); },
    loadDetail,
    refreshAll,
    scheduleRefresh,
    refreshDetailIfSelected,
    applyLiveActivity,
    subscribe,
  };
}
