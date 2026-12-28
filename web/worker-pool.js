import { escapeHtml as esc } from './markdown.js';
import {workerPortrait} from './worker-avatar.js';

const states = {available:'可继续分配',busy:'执行槽已满',disabled:'已停用',unconfigured:'未配置连接',unknown:'状态未知'};
const modes = {general:'通用执行',read_only:'仅限可信只读任务',specialist:'指定角色的受限专项'};
const kinds = {'workstream-step':'长期任务执行','mission-step':'计划步骤','temp-worker':'临时专项任务',sandbox:'沙箱任务','agent':'普通任务','research':'调研任务'};
const taskLabels = {queued:'排队中',running:'执行中',waiting_approval:'等待确认',needs_human_check:'结果待核实',done:'已完成',failed:'失败',cancelled:'已取消',interrupted:'执行中断'};
const workerState = state => states[state] || states.unknown;
const kindLabel = kind => kinds[kind] || kind;
const dateText = at => at && Number.isFinite(Date.parse(at)) ? new Date(at).toLocaleString('zh-CN') : '未知';
const request = (api, url, method, data) => api(url,{method,body:JSON.stringify(data)});

/** Profile capacity is a scheduler resource, not evidence of a human/agent being online. */
export function workerStats(rows){
  return {total:rows.length,available:rows.filter(w=>w.state==='available').length,busy:rows.filter(w=>w.state==='busy').length,
    unavailable:rows.filter(w=>['disabled','unconfigured'].includes(w.state)).length,unknown:rows.filter(w=>!['available','busy','disabled','unconfigured'].includes(w.state)).length};
}
function modelLabel(profile,connections){
  if(!profile.model)return '跟随任务已选连接';
  const found=connections.find(c=>c.id===profile.model.connectionId);
  return found ? [found.name,profile.model.model||'客户端默认'].join(' · ') : '所绑定的连接已找不到';
}
function runRow(r){
  const assignment=r.workerAssignment,scope=typeof r.scopeId==='string'&&r.scopeId.startsWith('ws:')?r.scopeId:null;
  return `<li class="worker-run"><div><strong>${esc(r.title||'未命名任务')}</strong><span class="worker-state">${esc(taskLabels[r.status]||'状态待确认')}</span></div>
    <p>分配于 ${esc(dateText(r.assignedAt))}${r.finishedAt?' · 结束于 '+esc(dateText(r.finishedAt)):''}</p>
    ${assignment?.workerRevision!==undefined?`<small>分配时配置版本 ${esc(assignment.workerRevision)}</small>`:''}
    <div class="row-actions">${scope?`<button type="button" class="btn btn-sm" data-worker-goal="${esc(scope)}">查看对应目标</button>`:''}
       ${r.taskId?`<button type="button" class="btn btn-sm" data-worker-trace="${esc(r.taskId)}">查看任务轨迹</button>`:''}</div></li>`;
}
function workerCard(w, connections){
  const active=Array.isArray(w.runs)?w.runs:[];
  const limits=Array.isArray(w.taskKinds)&&w.taskKinds.length?w.taskKinds.map(kindLabel).join('、'):'可匹配所有任务类别';
  return `<article class="worker-card" data-worker-id="${esc(w.id)}" tabindex="-1">
    <div class="worker-card-head">
      <div class="worker-identity">${workerPortrait(w.id,'lg')}<div><div class="worker-ai-label">AI Worker</div><h3>${esc(w.name||'未命名 Worker')}</h3>${w.role?`<p>${esc(w.role)}</p>`:''}</div></div>
      <span class="worker-state" data-worker-state="${esc(w.state)}">${esc(workerState(w.state))}</span>
    </div>
    <div class="worker-capacity"><strong>${Number.isFinite(w.activeCount)?esc(w.activeCount):'未知'} / ${esc(w.maxConcurrency)}</strong><span>已占用执行槽位</span></div>
    <section class="worker-assigned"><h4>当前工作 ${active.length?`<span class="worker-count">${active.length}</span>`:''}</h4>
      ${active.length?`<ul>${active.map(runRow).join('')}</ul>`:'<p class="muted">没有已记录的当前执行。</p>'}</section>
    <dl class="worker-facts">
      <div><dt>连接</dt><dd>${esc(modelLabel(w,connections))}${w.model?`<small class="muted"> · ${w.offerModel===true?'可为未指定模型的任务提供（已有明确连接不会替换）':'仅匹配任务已选模型'}</small>`:''}</dd></div>
      <div><dt>执行限制</dt><dd>${esc(modes[w.mode]||'未确认')} · ${esc(limits)}</dd></div></dl>
    <div class="worker-card-actions row-actions"><button class="btn btn-sm" type="button" data-edit-worker>编辑配置</button>
      <button class="btn btn-sm" type="button" data-toggle-worker>${w.enabled?'停用':'启用'}</button></div>
    <details data-worker-history><summary>运行历史</summary><div data-worker-history-body>展开后读取持久运行记录。</div></details>
  </article>`;
}

export function renderWorkerPool(root,{api,showToast,openTask,openConnections,openGoal,onChanged,onCount}){
  let data=null,generation=0,timer,mutating=false;
  const add=/** @type {HTMLButtonElement|null} */ (document.getElementById('btn-add-worker')),reload=document.getElementById('btn-refresh-workers');
  const roles=/** @type {HTMLDetailsElement|null} */ (document.getElementById('worker-role-history')),roleList=document.getElementById('temp-roles-list');
  root.innerHTML='<div data-worker-summary></div><div role="status" data-worker-status>正在读取 Worker…</div><div data-worker-list></div>';
  const summary=root.querySelector('[data-worker-summary]'),status=root.querySelector('[data-worker-status]'),list=root.querySelector('[data-worker-list]');
  const note=text=>status.textContent=text;
  const dialog=document.createElement('dialog');dialog.className='modal worker-edit-dialog';
  dialog.setAttribute('aria-labelledby','worker-edit-title');document.body.append(dialog);
  function byId(id){return data?.workers?.find(w=>w.id===id);}
  async function readHistory(details,id){
    const body=details.querySelector('[data-worker-history-body]'),seq=generation;
    body.textContent='正在读取运行历史…';
    try{
      const r=await api('/api/workers/'+encodeURIComponent(id)+'/runs?limit=100');
      if(!details.isConnected||!details.open||seq!==generation)return;
      if(!Array.isArray(r.runs))throw new Error('运行记录格式无效');
      body.innerHTML=r.runs.length?`<ul class="worker-history-runs">${r.runs.map(runRow).join('')}</ul>`:'<p class="muted">暂无持久运行记录。</p>';
    }catch(err){if(details.isConnected&&seq===generation)body.textContent='无法读取运行记录：'+err.message;}
  }
  async function refresh(){
    if(mutating)return;
    const seq=++generation,opened=new Set([...list.querySelectorAll('[data-worker-history][open]')].map(d=>d.closest('[data-worker-id]').dataset.workerId));
    const focused=document.activeElement instanceof HTMLElement&&list.contains(document.activeElement)?{
      id:document.activeElement.closest('[data-worker-id]')?.getAttribute('data-worker-id'),
      action:['data-edit-worker','data-toggle-worker','data-worker-trace','data-worker-goal'].find(a=>document.activeElement.hasAttribute(a)),
      value:['data-worker-trace','data-worker-goal'].map(a=>document.activeElement.getAttribute(a)).find(Boolean),
    }:null;
    list.inert=true;if(add)add.disabled=true;
    try{
      const r=await api('/api/workers');
      if(seq!==generation)return;
      if(!Array.isArray(r.workers)||!Array.isArray(r.connections)||!Array.isArray(r.availableTaskKinds))throw new Error('Worker 数据格式无效');
      data=r;
      const stats=workerStats(r.workers);
      summary.innerHTML=`<div class="worker-summary">${[['AI 执行者',stats.total],['当前占用槽位',r.workers.some(w=>!Number.isFinite(w.activeCount))?'未知':r.workers.reduce((n,w)=>n+w.activeCount,0)],['可分配',stats.available],['执行槽已满',stats.busy],['停用或未配置',stats.unavailable],...(stats.unknown?[['状态未知',stats.unknown]]:[])].map(([title,n])=>`<span><strong>${esc(n)}</strong> ${esc(title)}</span>`).join('')}</div><p class="muted small">状态来自已配置资源及实际任务占用，不代表连接在线或未来请求必然成功。</p>`;
      list.innerHTML=r.workers.length?r.workers.map(w=>workerCard(w,r.connections)).join(''):'<div class="worker-empty"><strong>还没有 Worker</strong><p>新增可复用执行资源后，协调层才可按实际能力分配任务。</p></div>';
      for(const d of list.querySelectorAll('[data-worker-history]')){
        const id=d.closest('[data-worker-id]').dataset.workerId;
        d.ontoggle=()=>{if(d.open)void readHistory(d,id);};
        if(opened.has(id))d.open=true;
      }
      if(focused?.id){
        const row=[...list.querySelectorAll('[data-worker-id]')].find(el=>el.dataset.workerId===focused.id);
        const button=row&&focused.action&&[...row.querySelectorAll('button')].find(el=>el.hasAttribute(focused.action)&&(!focused.value||el.getAttribute(focused.action)===focused.value));
        if(button instanceof HTMLElement)queueMicrotask(()=>{if(button.isConnected&&(document.activeElement===document.body||list.contains(document.activeElement)))button.focus({preventScroll:true});});
      }
      onCount?.(stats.total);note('');if(add)add.disabled=false;
    }catch(err){if(seq===generation){data=null;summary.textContent='';list.textContent='无法读取 Worker：'+err.message;note('当前状态未知，未将历史状态显示为可用。');onCount?.(null);}}
    finally{if(seq===generation)list.inert=false;}
  }
  async function refreshRoles(){
    if(!roles?.open||!roleList)return;
    roleList.textContent='正在读取历史角色…';
    try{
      const {tempRoles=[]}=await api('/api/missions');
      if(!Array.isArray(tempRoles))throw new Error('历史角色格式无效');
      roleList.innerHTML=tempRoles.map(r=>`<article class="card temp-role-row"><div class="temp-role-main">
        <strong>${esc(r.roleSlug)}</strong><p class="muted small">${Number(r.runs||0)} 次执行 · ${Number(r.wins||0)} 次成功 · ${Number(r.fails||0)} 次失败</p>
        ${r.latestSummary?`<p>${esc(r.latestSummary)}</p>`:''}</div>
        ${r.promotedSlug?`<span class="muted small">历史关联目标：${esc(r.promotedSlug)}</span>`:''}
        ${r.promotedWorkerId?`<button type="button" class="btn btn-sm" data-role-worker="${esc(r.promotedWorkerId)}">查看已保存 Worker</button>`:
          Number(r.wins||0)>0?`<button type="button" class="btn btn-sm" data-promote-role="${esc(r.roleSlug)}" data-role-title="${esc(r.latestTitle||r.roleSlug)}">保存为专业执行者</button>`:''}</article>`).join('')||'<p class="muted">暂无历史角色记录。</p>';
    }catch(err){roleList.textContent='无法读取历史角色：'+err.message;}
  }
  roles?.addEventListener('toggle',()=>{if(roles.open)void refreshRoles();});
  roleList?.addEventListener('click',async e=>{
    const b=e.target instanceof Element?e.target.closest('button'):null;
    if(!(b instanceof HTMLButtonElement)||!data)return;
    if(b.dataset.roleWorker){await focusWorker(b.dataset.roleWorker);return;}
    if(!b.dataset.promoteRole||!confirm('把这个有记录的专项执行角色保存为可复用 Worker？这不会创建目标、计划或额外权限。'))return;
    b.disabled=true;
    try{await request(api,'/api/missions/temp-roles/'+encodeURIComponent(b.dataset.promoteRole)+'/promote','POST',{title:b.dataset.roleTitle});showToast('已保存为专业执行者');await changed();await refreshRoles();}
    catch(err){showToast(err.message);}finally{b.disabled=false;}
  });
  async function saveMutation(fn){
    if(mutating)return false;
    mutating=true;list.inert=true;
    try{await fn();return true;}
    catch(err){showToast(err.message);note('未能保存：'+err.message);return false;}
    finally{mutating=false;list.inert=false;}
  }
  async function changed(){await refresh();await onChanged?.();}
  function openEditor(w=null,role=''){
    if(!data)return;
    const start=w??{name:'',role,enabled:true,maxConcurrency:1,mode:'general',taskKinds:[]};
    const connections=data.connections,selected=start.model?.connectionId||'';
    const available=[...new Set([...data.availableTaskKinds,...(start.taskKinds||[])])];
    // Keep current invalid references visible; owner must explicitly choose an existing
    // connection or inheritance, never silently change a missing model into a new one.
    const hasSelected=connections.some(c=>c.id===selected);
    dialog.innerHTML=`<div class="modal-head"><h2 id="worker-edit-title">${w?'编辑 Worker':'新增 Worker'}</h2><button type="button" class="btn btn-sm" data-close-worker aria-label="关闭">关闭</button></div>
      <form class="worker-edit-form">
        <p class="muted">这里设置可复用的执行资源，不创建任务、计划或触发条件，也不会授予外部操作权限。</p>
        <label class="field">名称<input name="name" required maxlength="80" value="${esc(start.name)}"></label>
        <label class="field">角色 / 专长<input name="role" maxlength="80" required value="${esc(start.role||'')}" placeholder="例如：内容整理、资料调研"></label>
        <label class="field">可同时执行的任务数<input name="maxConcurrency" type="number" min="1" max="7" step="1" required value="${esc(start.maxConcurrency)}"></label>
        <label class="field">连接<select name="connection"><option value="">继承任务已选连接</option>
          ${connections.map(c=>`<option value="${esc(c.id)}">${esc(c.name)} · ${esc(c.kind)}</option>`).join('')}
          ${selected&&!hasSelected?`<option value="${esc(selected)}">已绑定连接不存在，请重新选择</option>`:''}</select></label>
        <label class="field" data-worker-model>模型<select name="model"></select></label>
        <label class="check-row"><input type="checkbox" name="offerModel"${start.offerModel===true&&start.model?' checked':''}><span>允许为没有指定模型的任务提供此模型</span></label>
        <p class="muted small" data-worker-model-help>默认仅匹配任务已经选定的模型。显式启用后可为尚未指定模型的任务提供；已有明确连接及已分配任务的模型不会替换。实际并发还受连接和系统上限约束。</p>
        <button type="button" class="btn btn-sm" data-worker-connections>管理模型连接</button>
        <label class="field">执行限制<select name="mode">${Object.entries(modes).map(([v,t])=>`<option value="${v}">${esc(t)}</option>`).join('')}</select></label>
        <fieldset class="worker-eligibility"><legend>可分配的任务类别</legend><p class="muted small">不筛选表示可接受所有兼容类别。不改变权限边界；专项模式只匹配协调层分配的同名受限角色。</p>
          ${available.map(k=>`<label class="check-row"><input type="checkbox" name="taskKind" value="${esc(k)}" ${start.taskKinds?.includes(k)?'checked':''}><span>${esc(kindLabel(k))}</span></label>`).join('')}</fieldset>
        <label class="check-row"><input type="checkbox" name="enabled"${start.enabled?' checked':''}><span>启用 Worker（参与新任务分配）</span></label>
        <p class="muted small">停用只阻止新分配，已开始的任务与运行历史不会被改写。</p>
        <p role="status" data-worker-form-status class="goal-error"></p>
        <div class="row-actions worker-form-actions"><button type="button" class="btn" data-close-worker>取消</button><button type="submit" class="btn btn-primary">保存 Worker</button></div>
      </form>`;
    const form=dialog.querySelector('form'),connection=/** @type {HTMLSelectElement} */ (form.elements.namedItem('connection')),model=/** @type {HTMLSelectElement} */ (form.elements.namedItem('model'));
    const mode=/** @type {HTMLSelectElement} */ (form.elements.namedItem('mode')),offer=/** @type {HTMLInputElement} */ (form.elements.namedItem('offerModel'));connection.value=selected;mode.value=start.mode;
    const formStatus=form.querySelector('[data-worker-form-status]'),save=/** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]'));
    function modelOptions(){
      const choice=connections.find(c=>c.id===connection.value);
      model.parentElement.hidden=!connection.value;
      const ids=choice?[...(choice.kind==='acp'?['']:[]),...choice.models]:[];
      model.innerHTML=ids.map(m=>`<option value="${esc(m)}">${esc(m||'客户端默认')}</option>`).join('');
      const missingModel=Boolean(choice&&connection.value===selected&&start.model&&!ids.includes(start.model.model));
      if(missingModel){model.innerHTML='<option value="__missing__" disabled selected>原模型不可用，请明确选择新模型</option>'+model.innerHTML;}
      else if(connection.value===selected&&ids.includes(start.model?.model))model.value=start.model.model;
      formStatus.textContent=connection.value&&!choice?'请选择仍然存在的连接，或继承任务连接。':missingModel?'原模型不可用，需明确重新选择。':'';
      save.disabled=Boolean(connection.value&&(!choice||!ids.length||model.value==='__missing__'));
      const syncOffer=()=>{offer.disabled=!connection.value||!choice||!ids.length||model.value==='__missing__';if(offer.disabled)offer.checked=false;};
      syncOffer();
      model.onchange=()=>{offer.checked=false;syncOffer();if(model.value!=='__missing__'){save.disabled=false;formStatus.textContent='';}};
    }
    connection.onchange=()=>{offer.checked=false;modelOptions();};modelOptions();
    dialog.querySelectorAll('[data-close-worker]').forEach(b=>b.addEventListener('click',()=>dialog.close()));
    form.querySelector('[data-worker-connections]').addEventListener('click',()=>{dialog.close();openConnections?.();});
    form.onsubmit=async e=>{
      e.preventDefault();if(save.disabled)return;
      const f=new FormData(form),name=String(f.get('name')||'').trim(),roleText=String(f.get('role')||'').trim();
      const patch={name,role:roleText,enabled:f.has('enabled'),maxConcurrency:Number(f.get('maxConcurrency')),
        mode:String(f.get('mode')),taskKinds:f.getAll('taskKind').map(String),
        model:connection.value?{connectionId:connection.value,model:model.value}:null,
        offerModel:Boolean(connection.value&&!offer.disabled&&f.has('offerModel'))};
      if(!name||!roleText){formStatus.textContent='请输入 Worker 名称和角色。';return;}
      save.disabled=true;formStatus.textContent='';
      const success=await saveMutation(async()=>{await request(api,w?'/api/workers/'+encodeURIComponent(w.id):'/api/workers',w?'PATCH':'POST',
        w?{...patch,expectedRevision:w.revision}:{...patch,...(!patch.model?{model:undefined}:{})});});
      if(success){dialog.close();showToast('Worker 已保存');await changed();}
      else{save.disabled=false;formStatus.textContent='未保存。若配置已被其他操作更新，请关闭刷新后再编辑。';}
    };
    dialog.showModal();
  }
  add?.addEventListener('click',()=>openEditor());reload?.addEventListener('click',()=>void refresh());
  list.addEventListener('click',async e=>{
    const b=e.target instanceof Element?e.target.closest('button'):null;
    if(!(b instanceof HTMLButtonElement))return;
    const row=b.closest('[data-worker-id]'),w=row instanceof HTMLElement?byId(row.dataset.workerId):null;
    if(!w)return;
    if(b.hasAttribute('data-edit-worker'))openEditor(w);
    else if(b.hasAttribute('data-toggle-worker')){
      if(!confirm(w.enabled?'停用此 Worker？不再分配新的任务，正在执行的任务不会被取消。':'启用此 Worker 参与任务分配？这不会授予额外业务操作权限。'))return;
      b.disabled=true;
      const ok=await saveMutation(()=>request(api,'/api/workers/'+encodeURIComponent(w.id),'PATCH',{enabled:!w.enabled,expectedRevision:w.revision}));
      b.disabled=false;if(ok){showToast(w.enabled?'已停用 Worker':'已启用 Worker');await changed();}else await refresh();
    }else if(b.dataset.workerGoal)openGoal?.(b.dataset.workerGoal);
    else if(b.dataset.workerTrace)openTask?.(b.dataset.workerTrace,b);
  });
  async function focusWorker(id){
    await refresh();const row=[...list.querySelectorAll('[data-worker-id]')].find(el=>el.dataset.workerId===id);
    if(!row){showToast('这个 Worker 暂时无法读取。');return;}
    row.focus();row.scrollIntoView({block:'start'});
  }
  return {refresh,scheduleRefresh(delay=150){clearTimeout(timer);timer=setTimeout(()=>void refresh(),delay);},focusWorker};
}
