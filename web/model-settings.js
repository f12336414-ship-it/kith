import { escapeHtml as esc } from './markdown.js';
import { renderConnectionForm, renderConnectionList } from './model-connection.js';
import {isGoalNative,nativeAdapterLabel,nativeAssignmentProblem,nativeCanAssign,nativeStatusMarkup} from './model-native-status.js';

const lanes = { chat: '对话', task: '后台执行' };
const defaults = { slug: '', title: '全局默认' };
const effective = (draft, slug, lane) => draft.workstreams[slug]?.[lane] || draft.defaults[lane];
const equal = (a, b) => a?.connectionId === b?.connectionId && a?.model === b?.model;
const equalList = (a, b) => {
  const la = a || [], lb = b || [];
  return la.length === lb.length && la.every((item, idx) => equal(item, lb[idx]));
};
const inactive = ws => ['archived', 'done'].includes(ws.status);
const needsBrowser = (ws, lane) => lane === 'task' && ws.requiresBrowser && !inactive(ws);

export async function renderModelSettings(root, ctx, focus) {
  const { api, withBusyButton, showToast, onSettingsApplied, settings, features } = ctx;
  let data, draft, rows, tab = 'routes', picker, showAll = false, addedId, refreshVersion=0;
  const send = (url, body, method = 'POST') => api(url, { method, body: JSON.stringify(body) });
  const find = value => data.connections.find(c => c.id === value?.connectionId);
  const describe = v => find(v) ? find(v).name + ' · ' + (v.model || '自动') : '未分配';
  const isDirty = () => rows.some(({ slug }) => Object.keys(lanes).some(lane => slug
    ? !equal(data.workstreams[slug]?.[lane], draft.workstreams[slug]?.[lane])
    : !equal(data.defaults[lane], draft.defaults[lane])))
    || Boolean(data.defaults.autoFallbackOnQuota) !== Boolean(draft.defaults.autoFallbackOnQuota)
    || !equalList(data.defaults.chatFallbacks, draft.defaults.chatFallbacks)
    || !equalList(data.defaults.taskFallbacks, draft.defaults.taskFallbacks);
  const uses = id => [
    ...rows.flatMap(ws => Object.entries(lanes).flatMap(([lane, label]) => {
      if (effective(data, ws.slug, lane)?.connectionId !== id) return [];
      return [ws.title + ' · ' + label + (ws.slug && !data.workstreams[ws.slug]?.[lane] ? '（继承）' : '')];
    })),
    ...(['chat', 'task']).flatMap(lane => (data.defaults[lane === 'chat' ? 'chatFallbacks' : 'taskFallbacks'] || [])
      .map((fb, i) => fb.connectionId === id ? `全局默认 · ${lanes[lane]}备用 #${i + 1}` : null).filter(Boolean)),
  ];
  const reset = () => {
    draft = structuredClone({ revision: data.revision, defaults: data.defaults, workstreams: data.workstreams });
    for (const slug of Object.keys(draft.workstreams)) {
      if (features?.legacyAssignments !== false && !rows.some(ws => ws.slug === slug)) delete draft.workstreams[slug];
    }
  };
  async function refresh(next, savedId) {
    const seq=++refreshVersion;
    if(!root.isConnected){if(next)await onSettingsApplied?.();return;}
    root.innerHTML = '<div class="field-hint" role="status">正在读取模型分配…</div>';
    try {
      const loaded=await api('/api/models');
      if(!root.isConnected||seq!==refreshVersion){if(next)await onSettingsApplied?.();return;}
      data=loaded;
      rows = [defaults, ...(features?.legacyAssignments === false ? [] : data.scopes)];
      reset();
      tab = next || (data.connections.length ? 'routes' : 'connections');
      addedId = savedId;
      picker = focus && rows.some(w => w.slug === focus.slug) && data.connections.length ? focus : undefined;
      focus = undefined;
      paint();
      if (next) await onSettingsApplied?.();
    } catch (error) {
      if(!root.isConnected||seq!==refreshVersion)return;
      root.innerHTML = `<p role="alert">${esc(error.message)}</p><button class="btn">重新加载</button>`;
      root.querySelector('button').onclick = () => refresh();
    }
  }

  function openForm(connection) {
    if (isDirty()) return showToast('请先保存或撤销本次分配');
    root.closest('.settings-pane').scrollTop = 0;
    renderConnectionForm(root, { ...ctx, data, send, refresh, back: paint }, connection);
  }

  function paint() {
    if(!root.isConnected)return;
    root.innerHTML = `<div class="model-bar">
      <nav aria-label="模型设置">
        <button aria-pressed="${tab === 'routes'}" data-tab="routes">工位分配</button>
        <button aria-pressed="${tab === 'connections'}" data-tab="connections">我的连接 <small>${data.connections.length}</small></button>
      </nav>
      <button class="btn btn-sm ${tab === 'connections' ? 'btn-primary' : ''}" data-add>＋ 添加连接</button>
    </div><div class="model-content"></div>`;
    const content = root.querySelector('.model-content');
    if(features?.legacyAssignments===false){const tip=document.createElement('p');tip.className='candidate-feature-note';tip.textContent='当前主对话和后台任务使用全局分配，历史工位配置保留。';root.insertBefore(tip,content);}
    root.querySelectorAll('[data-tab]').forEach(btn => btn.onclick = () => {
      if (btn.dataset.tab !== tab && isDirty()) return showToast('请先保存或撤销本次分配');
      tab = btn.dataset.tab;
      picker = undefined;
      paint();
    });
    root.querySelector('[data-add]').onclick = () => openForm();
    if (tab === 'connections') {
      renderConnectionList(content, { ...ctx, data, send, uses, refresh, openForm, addedId,
        assign: () => { tab = 'routes'; addedId = undefined; paint(); } });
      network(content);
    } else if (picker) {
      renderPicker(content);
    } else {
      matrix(content);
    }
  }

  function matrix(content) {
    const changes = [], invalid = [];
    function cell(ws, lane) {
      const slug = ws.slug;
      const selected = effective(draft, slug, lane);
      const target = find(selected);
      const inherited = slug && !draft.workstreams[slug]?.[lane];
      const before = effective(data, slug, lane);
      const changed = !equal(selected, before) || (slug && !!inherited !== !data.workstreams[slug]?.[lane]);
      const native=isGoalNative(target,features);
      const missingHistorical = features?.legacyAssignments===false && !!selected && !target;
      const problem = !target ? (missingHistorical?'历史连接已不可用 · 原分配保留':'尚未分配') : native ? nativeAssignmentProblem(target,selected?.model) : target.requiredTransport==='acp-api'&&lane==='chat'?'仅用于后台 ACP 执行':target.goalSupported===false ? (target.status||'执行配置待核实') : needsBrowser(ws, lane) && !target.browser ? '缺少浏览器工具' : '';
      const title = ws.title + ' · ' + lanes[lane];
      if (changed) changes.push(title + '　' + describe(before) + ' → ' + describe(selected) + (inherited ? '（继承）' : '（指定）'));
      // Goal keeps unresolved historical lanes unchanged while an independent lane is assigned.
      if (problem && (features?.legacyAssignments===false ? changed : native ? changed : target?.goalSupported!==false || changed)) invalid.push(title + '　' + problem);
      return `<button type="button" aria-label="${esc(title + ' ' + describe(selected))}" data-slug="${esc(slug)}" data-lane="${lane}"
        class="model-cell ${inherited ? 'inherited' : ''} ${changed ? 'changed' : ''} ${problem ? 'invalid' : ''}">
        <span class="model-cell-heading"><b>${esc(target?.name || (missingHistorical?'原连接记录':'选择连接'))}</b><span>⌄</span></span>
        ${native?nativeStatusMarkup(target,{choice:selected,compact:true}):`<span class="model-caption">${esc(missingHistorical?problem+' · '+(selected.model||'未固定模型'):problem || selected?.model || '自动')}${target?.requiredTransport==='acp-api'?' · 受控 ACP API 中继':''}${inherited ? ' · 跟随全局' : slug ? ' · 已指定' : ''}</span>`}
        ${native&&problem?`<span class="model-caption">${esc(problem)} · 原分配保留</span>`:''}
      </button>`;
    }
    const hidden = rows.filter(inactive).length;
    const autoBefore = Boolean(data.defaults.autoFallbackOnQuota), autoDraft = Boolean(draft.defaults.autoFallbackOnQuota);
    if (autoBefore !== autoDraft) changes.push('配额耗尽自动切备用账号　' + (autoBefore ? '开启' : '关闭') + ' → ' + (autoDraft ? '开启' : '关闭'));
    for (const lane of ['chat', 'task']) {
      const fbKey = lane === 'chat' ? 'chatFallbacks' : 'taskFallbacks';
      if (!equalList(data.defaults[fbKey], draft.defaults[fbKey])) {
        const beforeNames = (data.defaults[fbKey] || []).map(describe).join(' → ') || '无';
        const afterNames = (draft.defaults[fbKey] || []).map(describe).join(' → ') || '无';
        changes.push(`全局默认 · ${lanes[lane]}备用　${beforeNames} → ${afterNames}`);
      }
    }
    const eligibleForFallback = lane => data.connections.filter(c => {
      if (c.goalSupported === false) return false;
      if (c.requiredTransport === 'acp-api' && lane === 'chat') return false;
      if (isGoalNative(c, features)) return c.native?.adapter === 'configured' && Array.isArray(c.models) && c.models.length > 0;
      return Array.isArray(c.models) && c.models.length > 0;
    });
    const renderFallbackLane = lane => {
      const fbKey = lane === 'chat' ? 'chatFallbacks' : 'taskFallbacks';
      const list = draft.defaults[fbKey] || [];
      const eligible = eligibleForFallback(lane);
      return `<div class="model-fb-lane" data-fb-lane="${lane}">
        <div class="model-fb-head"><strong>${lanes[lane]}备用顺位</strong><span class="model-caption">${list.length ? `共 ${list.length} 个备用` : '暂未配置备用账号'}</span></div>
        ${list.length ? `<div class="model-fb-list">${list.map((fb, idx) => {
          const target = find(fb);
          const cd = target?.cooldownUntil && Date.parse(target.cooldownUntil) > Date.now()
            ? ` · 冷却至 ${new Date(target.cooldownUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
          return `<div class="model-fb-item">
            <span class="model-fb-rank">#${idx + 1}</span>
            <span class="model-fb-label"><b>${esc(target?.name || '原连接记录')}</b> <span class="model-caption">${esc((fb.model || '自动') + cd)}</span></span>
            <span class="model-fb-ops">
              <button type="button" class="btn btn-sm" data-fb-up="${lane}:${idx}" ${idx === 0 ? 'disabled' : ''} title="上移">↑</button>
              <button type="button" class="btn btn-sm" data-fb-down="${lane}:${idx}" ${idx === list.length - 1 ? 'disabled' : ''} title="下移">↓</button>
              <button type="button" class="btn btn-sm" data-fb-del="${lane}:${idx}">移除</button>
            </span>
          </div>`;
        }).join('')}</div>` : ''}
        ${eligible.length && list.length < 5 ? `<div class="model-fb-add">
          <select data-fb-conn="${lane}">${eligible.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select>
          <select data-fb-model="${lane}"></select>
          <button type="button" class="btn btn-sm" data-fb-add="${lane}">＋ 添加备用</button>
        </div>` : `<div class="model-caption">${list.length >= 5 ? '最多支持 5 个备用账号' : '先在「＋ 添加连接」新增可用账号后即可加入备用列表'}</div>`}
      </div>`;
    };
    content.innerHTML = `<div class="model-grid">
      <div class="model-columns"><span>适用范围</span><span>对话</span><span>后台执行</span></div>
      ${rows.filter(ws => !inactive(ws) || showAll || draft.workstreams[ws.slug]).map(ws => `
        <div class="model-row ${!ws.slug ? 'global' : ''}">
          <div class="model-name"><b>${esc(ws.title)}</b>
            <span class="model-caption">${!ws.slug ? '主对话与普通任务' : inactive(ws) ? '已结束或归档' : needsBrowser(ws, 'task') ? '需要浏览器' : esc(ws.slug)}</span>
          </div>
          ${cell(ws, 'chat')}${cell(ws, 'task')}
        </div>`).join('')}
    </div>
    <section class="model-panel model-failover-panel">
      <label class="model-switch">
        <input type="checkbox" data-auto-fallback ${autoDraft ? 'checked' : ''}>
        <span><strong>配额耗尽时自动切换备用账号</strong>
          <span class="model-caption">开启后，主账号触发配额/限流上限时自动按顺位切至可用备用账号（保持同等级隔离要求，不降低安全边界）；关闭时保持手动切换。</span>
        </span>
      </label>
      <div class="model-fb-grid">${renderFallbackLane('chat')}${renderFallbackLane('task')}</div>
    </section>
    ${hidden ? `<label class="model-caption"><input type="checkbox" data-archived ${showAll ? 'checked' : ''}> 显示全部归档与已完成工位（${hidden}）</label>` : ''}
    ${changes.length ? `<details class="model-notice" open><summary>将影响 ${changes.length} 项分配</summary>${changes.map(t => `<div>${esc(t)}</div>`).join('')}</details>` : ''}
    ${invalid.length ? `<div role="alert" class="model-alert">${esc(invalid.join('，'))}</div>` : ''}
    <div class="model-actions model-save">
      <span class="model-caption">下一轮对话或新任务生效，已入队任务保持原分配。</span>
      <button class="btn btn-sm" data-reset ${changes.length ? '' : 'disabled'}>撤销</button>
      <button class="btn btn-primary" data-save ${changes.length && !invalid.length ? '' : 'disabled'}>保存分配</button>
    </div>`;
    content.querySelectorAll('[data-lane]').forEach(btn => btn.onclick = () => {
      picker = { slug: btn.dataset.slug, lane: btn.dataset.lane };
      paint();
    });
    content.querySelector('[data-auto-fallback]')?.addEventListener('change', e => {
      draft.defaults.autoFallbackOnQuota = e.target.checked;
      paint();
    });
    for (const lane of ['chat', 'task']) {
      const fbKey = lane === 'chat' ? 'chatFallbacks' : 'taskFallbacks';
      const connSel = content.querySelector(`[data-fb-conn="${lane}"]`);
      const modelSel = content.querySelector(`[data-fb-model="${lane}"]`);
      const addBtn = content.querySelector(`[data-fb-add="${lane}"]`);
      const syncFbModels = () => {
        if (!connSel || !modelSel) return;
        const item = find({ connectionId: connSel.value });
        const ids = item?.models || [];
        modelSel.innerHTML = ids.map(m => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
        if (addBtn) addBtn.disabled = !ids.length;
      };
      if (connSel) {
        const primaryId = draft.defaults[lane]?.connectionId;
        const alt = Array.from(connSel.options).find(o => o.value !== primaryId);
        if (alt) connSel.value = alt.value;
        connSel.onchange = syncFbModels;
        syncFbModels();
      }
      addBtn?.addEventListener('click', () => {
        if (!connSel?.value || !modelSel?.value) return;
        const entry = { connectionId: connSel.value, model: modelSel.value };
        if (equal(entry, draft.defaults[lane])) return showToast('该账号与模型已是当前主分配');
        const list = [...(draft.defaults[fbKey] || [])];
        if (list.some(x => equal(x, entry))) return showToast('已在备用列表中');
        list.push(entry);
        draft.defaults[fbKey] = list;
        paint();
      });
    }
    content.querySelectorAll('[data-fb-up]').forEach(btn => btn.onclick = () => {
      const [lane, idxStr] = btn.dataset.fbUp.split(':'), idx = Number(idxStr), fbKey = lane === 'chat' ? 'chatFallbacks' : 'taskFallbacks';
      const list = [...(draft.defaults[fbKey] || [])];
      if (idx > 0) { [list[idx - 1], list[idx]] = [list[idx], list[idx - 1]]; draft.defaults[fbKey] = list; paint(); }
    });
    content.querySelectorAll('[data-fb-down]').forEach(btn => btn.onclick = () => {
      const [lane, idxStr] = btn.dataset.fbDown.split(':'), idx = Number(idxStr), fbKey = lane === 'chat' ? 'chatFallbacks' : 'taskFallbacks';
      const list = [...(draft.defaults[fbKey] || [])];
      if (idx < list.length - 1) { [list[idx], list[idx + 1]] = [list[idx + 1], list[idx]]; draft.defaults[fbKey] = list; paint(); }
    });
    content.querySelectorAll('[data-fb-del]').forEach(btn => btn.onclick = () => {
      const [lane, idxStr] = btn.dataset.fbDel.split(':'), idx = Number(idxStr), fbKey = lane === 'chat' ? 'chatFallbacks' : 'taskFallbacks';
      const list = [...(draft.defaults[fbKey] || [])];
      list.splice(idx, 1);
      if (list.length) draft.defaults[fbKey] = list; else delete draft.defaults[fbKey];
      paint();
    });
    content.querySelector('[data-archived]')?.addEventListener('change', e => { showAll = e.target.checked; paint(); });
    content.querySelector('[data-reset]').onclick = () => { reset(); paint(); };
    content.querySelector('[data-save]').onclick = e => withBusyButton(e.currentTarget, '保存中…', async () => {
      await send('/api/models/routes', draft, 'PUT');
      showToast('已保存模型分配');
      await refresh('routes');
    });
  }

  function renderPicker(content) {
    const { slug, lane } = picker;
    const ws = rows.find(w => w.slug === slug);
    const selected = slug ? draft.workstreams[slug]?.[lane] : draft.defaults[lane];
    const global = draft.defaults[lane];
    const required = needsBrowser(ws, lane);
    content.innerHTML = `<div class="model-panel">
      <div class="model-actions"><b>${esc(ws.title)} · ${lanes[lane]}</b><button class="btn btn-sm" data-back>返回</button></div>
      <label class="field">使用连接
        <select id="model-target">
          ${slug ? `<option value="">跟随全局 · ${esc(describe(global))}</option>` : '<option value="" disabled>请选择连接</option>'}
          ${data.connections.map(c => `<option value="${esc(c.id)}" ${required && !c.browser || c.requiredTransport==='acp-api'&&lane==='chat' ? 'disabled' : ''}>${esc(c.name)} · ${c.requiredTransport==='acp-api'?'受控 ACP API 中继':c.kind.toUpperCase()}${isGoalNative(c,features)?' · '+esc(nativeAdapterLabel(c)):required && !c.browser ? '（缺少浏览器）' : ''}</option>`).join('')}
        </select>
      </label>
      <label class="field">模型<select id="model-id"></select></label>
      <div class="model-caption" role="status"></div>
      <div data-native-picker></div>
      <div class="model-actions"><span class="model-caption">${slug ? '仅调整这个工位的' + lanes[lane] : '影响所有跟随全局的工位'}</span>
        <button class="btn btn-primary" data-apply>应用到分配表</button></div>
    </div>`;
    const target = content.querySelector('#model-target');
    const model = content.querySelector('#model-id');
    const apply = content.querySelector('[data-apply]');
    const back = () => { picker = undefined; paint(); };
    const current=()=>find(target.value ? {connectionId:target.value}:global);
    const updateAvailability=()=>{
      const item=current(),native=isGoalNative(item,features);
      const chatBridge=item?.requiredTransport==='acp-api'&&lane==='chat';
      const unavailable=!item||chatBridge||item.goalSupported===false||(required&&!item.browser)||(native&&!nativeCanAssign(item,model.value));
      const message=!item?'请先添加或选择连接':chatBridge?'受控 ACP API 连接仅用于后台执行':native?(nativeAssignmentProblem(item,model.value)||'所选固定模型来自已保存配置；隔离、登录和实际模型仍待执行核实'):item.goalSupported===false?(item.status||'执行配置待核实，不能作为新分配'):unavailable?'该操作需要浏览器 MCP，请选择支持的连接':[item.status,item.browser?'支持浏览器 MCP':'内置工具','后台并发 '+item.maxTasks].join(' · ');
      content.querySelector('[role=status]').textContent=message;
      content.querySelector('[data-native-picker]').innerHTML=native?nativeStatusMarkup(item,{choice:{model:model.value}}):'';
      apply.disabled=unavailable||(!target.value&&!slug);
    };
    const sync = () => {
      const item = find(target.value ? { connectionId: target.value } : global);
      const native=isGoalNative(item,features);
      model.parentElement.hidden = !target.value;
      const ids = item ? [...(item.kind === 'acp' ? [''] : []), ...item.models] : [];
      model.innerHTML = ids.map(id => `<option value="${esc(id)}" ${native&&!id?'disabled':''}>${esc(id || (native?'请选择固定模型（原自动配置不能执行）':'自动 · 客户端默认'))}</option>`).join('');
      if(native)model.value=target.value===selected?.connectionId&&ids.includes(selected.model)?selected.model:'';
      else if (target.value === selected?.connectionId && ids.includes(selected.model)) model.value = selected.model;
      updateAvailability();
    };
    target.value = selected?.connectionId || '';
    target.onchange = sync;
    model.onchange=updateAvailability;
    sync();
    content.querySelector('[data-back]').onclick = back;
    apply.onclick = () => {
      if(apply.disabled)return;
      const pair = slug ? (draft.workstreams[slug] ??= {}) : draft.defaults;
      if (target.value) pair[lane] = { connectionId: target.value, model: model.value };
      else delete pair[lane];
      if (slug && !pair.chat && !pair.task) delete draft.workstreams[slug];
      back();
    };
    root.closest('.settings-pane').scrollTop = 0;
    target.focus();
  }

  function network(content) {
    content.insertAdjacentHTML('beforeend', `<details class="model-panel"><summary>网络代理</summary>
      <label class="field">HTTP / HTTPS / SOCKS5 / SOCKS5H 代理<input placeholder="留空使用默认网络" value="${esc(settings.network?.proxyUrl || '')}"></label>
      <div class="model-actions"><span class="model-caption">原生 ACP 和远程 API 使用 SOCKS 时由代理解析域名；暂不支持 SOCKS 的 IPv6 字面地址。</span>
        <button class="btn btn-sm" data-network>保存代理</button></div></details>`);
    const box = content.lastElementChild;
    const read = () => ({ proxyUrl: box.querySelector('input').value.trim() });
    box.querySelector('[data-network]').onclick = e => withBusyButton(e.currentTarget, '保存中…', async () => {
      const { settings: updated } = await send('/api/settings', { network: read() }, 'PUT');
      settings.network = updated.network;
      await onSettingsApplied?.();
      showToast('已保存代理');
    });
  }
  await refresh();
}
