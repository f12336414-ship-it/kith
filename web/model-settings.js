import { escapeHtml as esc } from './markdown.js';
import { renderConnectionForm, renderConnectionList } from './model-connection.js';
import {isGoalNative,nativeAdapterLabel,nativeAssignmentProblem,nativeCanAssign,nativeStatusMarkup} from './model-native-status.js';

const lanes = { chat: '对话', task: '后台执行' };
const defaults = { slug: '', title: '全局默认' };
const effective = (draft, slug, lane) => draft.workstreams[slug]?.[lane] || draft.defaults[lane];
const equal = (a, b) => a?.connectionId === b?.connectionId && a?.model === b?.model;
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
    : !equal(data.defaults[lane], draft.defaults[lane])));
  const uses = id => rows.flatMap(ws => Object.entries(lanes).flatMap(([lane, label]) => {
    if (effective(data, ws.slug, lane)?.connectionId !== id) return [];
    return [ws.title + ' · ' + label + (ws.slug && !data.workstreams[ws.slug]?.[lane] ? '（继承）' : '')];
  }));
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
        <button class="btn btn-sm" data-probe>测试网络</button><button class="btn btn-sm" data-network>保存代理</button></div></details>`);
    const box = content.lastElementChild;
    const read = () => ({ proxyUrl: box.querySelector('input').value.trim() });
    if(features?.networkProbe===false){box.querySelector('[data-probe]').disabled=true;box.querySelector('[data-probe]').title='新 Goal 控制面尚未接入独立网络探测';}
    box.querySelector('[data-probe]').onclick = e => withBusyButton(e.currentTarget, '测试中…', async () => {
      const result = await send('/api/network/probe', read());
      box.querySelector('span').textContent = result.detail;
    });
    box.querySelector('[data-network]').onclick = e => withBusyButton(e.currentTarget, '保存中…', async () => {
      const { settings: updated } = await send('/api/settings', { network: read() }, 'PUT');
      settings.network = updated.network;
      await onSettingsApplied?.();
      showToast('已保存代理');
    });
  }
  await refresh();
}
