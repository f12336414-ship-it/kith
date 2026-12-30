import { escapeHtml as esc } from './markdown.js';
import {workerPortrait} from './worker-avatar.js';
import {officeStation,officeFurnishings,officeState,modes,kindLabel,taskLabels,dateText,modelLabel,pinLabel,capacityLabel} from './worker-office.js';

const request = (api, url, method, data) => api(url,{method,body:JSON.stringify(data)});

/** Profile capacity is a scheduler resource, not evidence of a human/agent being online. */
export function workerStats(rows){
  return {total:rows.length,available:rows.filter(w=>w.state==='available').length,busy:rows.filter(w=>w.state==='busy').length,
    unavailable:rows.filter(w=>['disabled','unconfigured'].includes(w.state)).length,unknown:rows.filter(w=>!['available','busy','disabled','unconfigured'].includes(w.state)).length};
}
function runRow(r,live=false){
  const assignment=r.workerAssignment,scope=typeof r.scopeId==='string'&&r.scopeId.startsWith('ws:')?r.scopeId:null;
  const state=live||r.finishedAt?taskLabels[r.status]||'状态待确认':'未见活跃执行 · 占用待核实';
  return `<li class="worker-run"><div><strong>${esc(r.title||'未命名任务')}</strong><span class="worker-state">${esc(state)}</span></div>
    <p>分配于 ${esc(dateText(r.assignedAt))}${r.finishedAt?' · 结束于 '+esc(dateText(r.finishedAt)):''}</p>
    <dl class="worker-run-facts"><div><dt>任务归属</dt><dd>${esc(r.scopeId==='main'?'主对话':r.scopeId||'未记录')}</dd></div>
      <div><dt>实际模型</dt><dd>${esc(pinLabel(assignment?.model))}</dd></div>
      <div><dt>执行槽 / 版本</dt><dd>${Number.isInteger(assignment?.slot)?esc(assignment.slot+1):'未知'} / ${esc(assignment?.workerRevision??'未知')}</dd></div></dl>
    <div class="row-actions">${scope?`<button type="button" class="btn btn-sm" data-worker-goal="${esc(scope)}">查看对应目标</button>`:''}
       ${r.taskId?`<button type="button" class="btn btn-sm" data-worker-trace="${esc(r.taskId)}">查看任务轨迹</button>`:''}</div></li>`;
}
function workerDetail(w,connections,schedulerState){
  const active=Array.isArray(w.runs)?w.runs:[],unreconciled=Array.isArray(w.unreconciledRuns)?w.unreconciledRuns:[];
  const conn=connections.find(c=>c.id===w.model?.connectionId);
  const limits=Array.isArray(w.taskKinds)&&w.taskKinds.length?w.taskKinds.map(kindLabel).join('、'):'兼容任务类别不限';
  return `<article class="worker-detail" data-worker-detail="${esc(w.id)}">
    <header class="office-inspector-head"><span>工位详情</span><button type="button" class="btn btn-sm" data-clear-worker aria-label="关闭工位详情">关闭</button></header>
    <div class="worker-card-head">
      <div class="worker-identity">${workerPortrait(w.id,'lg')}<div><div class="worker-ai-label">AI Worker</div><h3>${esc(w.name||'未命名 Worker')}</h3>${w.role?`<p>${esc(w.role)}</p>`:''}</div></div>
      <span class="worker-state" data-detail-state="${esc(w.state)}">${esc(capacityLabel(w,schedulerState))}</span>
    </div>
    <div class="worker-capacity"><strong>${Number.isFinite(w.occupiedCount)?esc(w.occupiedCount):'未知'} / ${esc(w.maxConcurrency)}</strong><span>已占用执行槽 · 活跃 ${esc(w.activeCount??'未知')}</span></div>
    <section class="worker-assigned"><h4>当前工作 ${active.length?`<span class="worker-count">${active.length}</span>`:''}</h4>
      ${active.length?`<ul>${active.map(r=>runRow(r,true)).join('')}</ul>`:'<p class="muted">没有观察到活跃执行。</p>'}</section>
    ${unreconciled.length?`<section class="worker-assigned worker-unreconciled"><h4>占用待核实 <span class="worker-count">${esc(unreconciled.length)}</span></h4><p class="muted">有持久分配记录但未观察到活跃运行。仍占用执行槽，不会显示为已完成。</p><ul>${unreconciled.map(r=>runRow(r,false)).join('')}</ul></section>`:''}
    <section class="worker-config"><h4>工位配置</h4><dl class="worker-facts">
      <div><dt>固定 ID</dt><dd class="worker-id">${esc(w.id)}</dd></div>
      <div><dt>配置版本</dt><dd>${esc(w.revision??'未知')} · 更新于 ${esc(dateText(w.updatedAt))}</dd></div>
      <div><dt>模型配置</dt><dd>${esc(modelLabel(w,connections))}${w.model?`<small class="muted"> · ${w.offerModel===true?'可为未指定模型的任务提供（已有明确连接不会替换）':'仅匹配任务已选模型'}</small>`:''}${conn?`<small class="muted"> · 连接并发上限 ${esc(conn.maxTasks)}</small>`:''}</dd></div>
      <div><dt>执行限制</dt><dd>${esc(modes[w.mode]||'未确认')} · ${esc(limits)}</dd></div>
      <div><dt>Skill / MCP</dt><dd>当前按任务范围与授权装配；工位没有独立绑定记录。</dd></div>
      <div><dt>调度状态</dt><dd>${schedulerState==='running'?'调度运行中':schedulerState==='stopped'?'调度已暂停，不接受新分配':'调度状态待核实'}。连接配置不代表在线或健康。</dd></div>
    </dl></section>
    <div class="worker-card-actions row-actions"><button class="btn btn-sm" type="button" data-edit-worker>编辑配置</button>
      <button class="btn btn-sm" type="button" data-toggle-worker>${w.enabled?'停用':'启用'}</button></div>
    <details data-worker-history><summary>运行历史</summary><div data-worker-history-body>展开后读取持久运行记录。</div></details>
  </article>`;
}

export function renderWorkerPool(root,{api,showToast,openTask,openConnections,openGoal,onChanged,onCount}){
  let data=null,generation=0,timer,mutating=false,selectedId=null,autoSelect=true,lastSignature='',lastDetailSignature='';
  const historyReads=new WeakMap();
  const add=/** @type {HTMLButtonElement|null} */ (document.getElementById('btn-add-worker')),reload=document.getElementById('btn-refresh-workers');
  const roles=/** @type {HTMLDetailsElement|null} */ (document.getElementById('worker-role-history')),roleList=document.getElementById('temp-roles-list');
  root.innerHTML='<div data-worker-summary></div><div role="status" data-worker-status>正在读取办公室…</div><div class="worker-office-layout"><section class="worker-office-room" aria-label="办公室实景"><header class="office-room-head"><div><span class="office-kicker">TEAM SPACE</span><h3>办公室</h3></div><span>每位 AI Worker 一个工位</span></header>'+officeFurnishings()+'<div class="office-floor"><div data-worker-list aria-label="选择工位"></div></div><footer class="office-room-foot"><span><i class="office-legend-dot is-available"></i>槽位有余量</span><span><i class="office-legend-dot is-busy"></i>槽位已满</span><span><i class="office-legend-dot is-disabled"></i>停用</span><span><i class="office-legend-dot is-missing"></i>未配置</span></footer></section><aside id="worker-office-detail" aria-label="选中工位详情"></aside></div>';
  const summary=root.querySelector('[data-worker-summary]'),status=root.querySelector('[data-worker-status]'),list=root.querySelector('[data-worker-list]'),detail=root.querySelector('#worker-office-detail');
  const note=text=>status.textContent=text;
  const dialog=document.createElement('dialog');dialog.className='modal worker-edit-dialog';
  dialog.setAttribute('aria-labelledby','worker-edit-title');document.body.append(dialog);
  function byId(id){return data?.workers?.find(w=>w.id===id);}
  async function readHistory(details,id){
    const body=details.querySelector('[data-worker-history-body]'),seq=(historyReads.get(details)||0)+1;historyReads.set(details,seq);
    body.textContent='正在读取运行历史…';
    try{
      const r=await api('/api/workers/'+encodeURIComponent(id)+'/runs?limit=100');
      if(!details.isConnected||!details.open||seq!==historyReads.get(details))return;
      if(!Array.isArray(r.runs)||!Array.isArray(r.liveRunIds))throw new Error('运行记录格式无效');
      const live=new Set(r.liveRunIds);
      body.innerHTML=r.runs.length?`<ul class="worker-history-runs">${r.runs.map(run=>runRow(run,live.has(run.runId))).join('')}</ul>`:'<p class="muted">暂无持久运行记录。</p>';
    }catch(err){if(details.isConnected&&details.open&&seq===historyReads.get(details))body.textContent='无法读取运行记录：'+err.message;}
  }
  function seat(id){return [...list.querySelectorAll('[data-worker-id]')].find(el=>el.getAttribute('data-worker-id')===id);}
  function renderDetail(rememberHistory=false){
    const w=byId(selectedId),signature=w?JSON.stringify([w,data.connections,data.schedulerState]):'empty';
    if(signature===lastDetailSignature)return;
    lastDetailSignature=signature;
    if(!w){detail.innerHTML='<div class="office-detail-empty"><svg viewBox="0 0 48 48" aria-hidden="true" focusable="false"><path d="M11 19h26v7H11zM15 26v12m18-12v12M19 11h10v8H19z" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg><strong>选择一个工位</strong><p>查看执行者的当前工作、分配历史和配置。这里不创建业务任务。</p></div>';return;}
    detail.innerHTML=workerDetail(w,data.connections,data.schedulerState);
    const d=detail.querySelector('[data-worker-history]');
    d.ontoggle=()=>{if(d.open)void readHistory(d,w.id);};
    if(rememberHistory)d.open=true;
  }
  function selectWorker(id,{focus=false,scroll=false}={}){
    if(id&&!byId(id))return;
    autoSelect=false;
    const prior=selectedId;selectedId=id;
    for(const b of list.querySelectorAll('[data-worker-id]'))b.setAttribute('aria-pressed',String(b.getAttribute('data-worker-id')===id));
    if(id!==prior||!detail.querySelector('[data-worker-detail]'))renderDetail(false);
    const button=seat(id);
    if(focus&&button instanceof HTMLElement)button.focus({preventScroll:true});
    if(scroll&&id){
      const narrow=matchMedia('(max-width: 1000px)').matches;
      const target=narrow?detail.querySelector('.office-inspector-head'):button;
      if(target instanceof HTMLElement){if(narrow){target.tabIndex=-1;target.focus({preventScroll:true});}target.scrollIntoView({block:'nearest'});}
    }
  }
  function focusToken(){
    const el=document.activeElement;
    if(!(el instanceof HTMLElement)||(!list.contains(el)&&!detail.contains(el)))return null;
    const scope=list.contains(el)?'seat':'detail';
    const attr=['data-worker-id','data-edit-worker','data-toggle-worker','data-worker-trace','data-worker-goal','data-clear-worker'].find(a=>el.hasAttribute(a));
    return {el,scope,attr,value:attr?el.getAttribute(attr):null,summary:el.matches('summary')};
  }
  function restoreFocus(token){
    if(!token||token.el.isConnected||document.activeElement!==document.body||document.querySelector('dialog[open]'))return;
    const panel=token.scope==='seat'?list:detail;
    const exact=token.attr?[...panel.querySelectorAll('button')].find(b=>b.getAttribute(token.attr)===token.value):token.summary?panel.querySelector('summary'):null;
    const target=exact instanceof HTMLElement&&exact.getClientRects().length?exact:seat(selectedId);
    if(target instanceof HTMLElement&&target.getClientRects().length)target.focus({preventScroll:true});
  }
  async function refresh(){
    if(mutating)return;
    const seq=++generation;
    if(add)add.disabled=true;
    try{
      const r=await api('/api/workers');
      if(seq!==generation||mutating)return;
      if(!Array.isArray(r.workers)||!Array.isArray(r.connections)||!Array.isArray(r.availableTaskKinds)||!['running','stopped'].includes(r.schedulerState)||r.workers.some(w=>!Number.isFinite(w.occupiedCount)||!Array.isArray(w.unreconciledRuns)))throw new Error('Worker 数据格式无效');
      data=r;
      if(autoSelect&&r.workers.length){selectedId=(r.workers.find(w=>officeState(w).active)||r.workers.find(w=>w.state==='available')||r.workers[0]).id;autoSelect=false;}
      if(selectedId&&!byId(selectedId))selectedId=null;
      const stats=workerStats(r.workers),signature=JSON.stringify(r);
      onCount?.(stats.total);note('');if(add)add.disabled=false;
      if(signature===lastSignature)return;
      const focused=focusToken(),openHistory=Boolean(detail.querySelector('[data-worker-history][open]'));
      lastSignature=signature;
      const occupied=r.workers.reduce((n,w)=>n+w.occupiedCount,0),active=r.workers.reduce((n,w)=>n+w.activeCount,0),unreconciled=r.workers.reduce((n,w)=>n+w.unreconciledRuns.length,0);
      summary.innerHTML=`<div class="worker-summary">${[['工位',stats.total],['占用执行槽位',occupied],['活跃执行',active],['槽位有余量',stats.available],['槽位已满',stats.busy],['停用 / 未配置',stats.unavailable],...(stats.unknown?[['状态待确认',stats.unknown]]:[])].map(([title,n])=>`<div><strong>${esc(n)}</strong><span>${esc(title)}</span></div>`).join('')}</div><p class="office-status-note" data-scheduler-state="${esc(r.schedulerState)}"><strong>${r.schedulerState==='stopped'?'调度已暂停，不接受新分配':'调度运行中'}</strong> · 持久占用 ${esc(occupied)} 槽，活跃 ${esc(active)} 项，待核实 ${esc(unreconciled)} 项。槽位余量与连接配置不代表模型在线或任务一定可执行。</p>`;
      list.innerHTML=r.workers.length?r.workers.map((w,i)=>officeStation(w,i,w.id===selectedId,r.connections,r.schedulerState)).join(''):'<div class="office-no-seats"><strong>办公室还没有工位</strong><p>新增可复用 AI Worker 后，Kith 才能分配匹配它的任务。</p></div>';
      renderDetail(openHistory);restoreFocus(focused);
    }catch(err){if(seq===generation&&!mutating){data=null;lastSignature='';summary.textContent='';list.textContent='无法读取工位：'+err.message;renderDetail();note('当前状态未知，未显示历史可用状态。');onCount?.(null);}}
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
    mutating=true;list.inert=true;detail.inert=true;
    try{await fn();return true;}
    catch(err){showToast(err.message);note('未能保存：'+err.message);return false;}
    finally{mutating=false;list.inert=false;detail.inert=false;}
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
        <p class="muted">这里设置可复用的执行资源。角色是路由标签；Skill/MCP 与业务权限由任务范围决定，不会因工位配置增加。</p>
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
      const success=await saveMutation(async()=>{const result=await request(api,w?'/api/workers/'+encodeURIComponent(w.id):'/api/workers',w?'PATCH':'POST',
        w?{...patch,expectedRevision:w.revision}:{...patch,...(!patch.model?{model:undefined}:{})});
        if(result?.worker?.id){selectedId=result.worker.id;autoSelect=false;} });
      if(success){dialog.close();showToast('Worker 已保存');await changed();}
      else{save.disabled=false;formStatus.textContent='未保存。若配置已被其他操作更新，请关闭刷新后再编辑。';}
    };
    dialog.showModal();
  }
  add?.addEventListener('click',()=>openEditor());reload?.addEventListener('click',()=>void refresh());
  list.addEventListener('click',e=>{const b=e.target instanceof Element?e.target.closest('[data-worker-id]'):null;if(b instanceof HTMLButtonElement)selectWorker(b.dataset.workerId,{scroll:matchMedia('(max-width: 1000px)').matches});});
  detail.addEventListener('click',async e=>{
    const b=e.target instanceof Element?e.target.closest('button'):null;
    if(!(b instanceof HTMLButtonElement))return;
    const w=byId(selectedId);if(!w)return;
    if(b.hasAttribute('data-clear-worker')){const id=selectedId;selectWorker(null);seat(id)?.focus({preventScroll:true});return;}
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
    if(!seat(id))await refresh();
    if(!seat(id))await refresh();
    if(!seat(id)){showToast('这个 Worker 暂时无法读取。');return;}
    selectWorker(id,{focus:true,scroll:true});
  }
  return {refresh,scheduleRefresh(delay=150){clearTimeout(timer);timer=setTimeout(()=>void refresh(),delay);},focusWorker};
}
