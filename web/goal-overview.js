import {modelExecutionLabel} from './model-execution.js';
import {escapeHtml as esc} from './markdown.js';
import {createGoalTriggerUi} from './goal-triggers.js';
import {workerPortrait} from './worker-avatar.js';
import {ACTIVE_RUN_STATUSES,RUN_STATUS_LABELS} from './work-view-model.js';

const statusLabels={active:'跟进中',ready:'等待推进',running:'正在推进',waiting_event:'等待条件',waiting_user:'需要你决定',
  circuit_open:'暂时受阻',paused:'已暂停',done:'已完成',failed:'未能完成',cancelled:'已停止',archived:'已归档',
  pending:'等待开始',waiting_approval:'待确认',needs_human_check:'待人工核验',needs_review:'结果待核验',waiting_review:'结果待核验',queued:'等待执行',skipped:'已跳过',
  blocked:'暂时受阻',unplanned:'尚无计划',none:'尚无计划'};
const inactive=new Set(['done','cancelled','archived']);
const label=state=>statusLabels[state]||'状态待确认';
const dateText=at=>at&&Number.isFinite(Date.parse(at))?new Date(at).toLocaleString('zh-CN',{hourCycle:'h23'}):'';
const post=(api,url,value={})=>api(url,{method:'POST',body:JSON.stringify(value)});
const workSlug=g=>g.scopeId?.startsWith('ws:')?g.scopeId.slice(3):g.id;
const missionId=g=>g.plan?.id||g.id;
const canCancelMission=mission=>['active','paused'].includes(mission.status);

/** Arrange a workstream's finite plans under their authoritative parent, not a second goal list. */
export function groupGoals(goals){
  const top=[],children=new Map();
  const parents=new Set(goals.filter(g=>g.kind==='workstream').map(g=>g.id));
  for(const g of goals){
    if(g.kind==='mission'&&g.parentGoalId&&parents.has(g.parentGoalId)){
      const rows=children.get(g.parentGoalId)||[];
      rows.push(g);children.set(g.parentGoalId,rows);
    }else top.push(g);
  }
  const active=g=>!inactive.has(g.status)||(children.get(g.id)||[]).some(child=>!inactive.has(child.status));
  return {active:top.filter(active),ended:top.filter(g=>!active(g)),children};
}

export function goalProgressText(g){
  const p=g.progress;
  if(!p)return '尚无可核对的进展记录';
  const done=Math.max(0,Number.isFinite(p.completed)?p.completed:0);
  if(g.kind==='mission'&&Number.isFinite(p.total)&&p.total>0)
    return `计划已有 ${done}/${p.total} 步完成（不代表业务结果已验收）`;
  if(g.kind==='workstream'&&done>0)return `已有 ${done} 条完成回执（不代表目标全部达成）`;
  return p.latest?.summary?'已有进展记录':'尚无完成回执';
}

export function canRetryPlanStep(mission,node,nodes){
  if(!mission||mission.status==='cancelled')return false;
  const retryable=node.status==='failed'||node.status==='cancelled';
  if(!retryable)return false;
  const states=new Map(nodes.map(n=>[n.nodeKey,n.status]));
  return (node.dependsOn||[]).every(key=>states.get(key)==='done');
}

const triggerKinds={schedule:'定时',monitor:'监控',event:'事件',wakeup:'一次唤醒'};
const triggerStates={active:'已启用',registered:'已登记',paused:'已暂停',disabled:'已停用',error:'异常'};
function overviewTriggers(goal){
  const items=Array.isArray(goal.triggers)?goal.triggers:[];
  if(!items.length)return '';
  return `<section class="goal-trigger-summary"><small>触发条件${goal.status==='paused'?'（目标已暂停）':''}</small>
    <ul>${items.slice(0,3).map(t=>`<li><strong>${esc(triggerKinds[t.kind]||'触发')}</strong> ${esc(t.label)} · ${esc(triggerStates[t.status]||'状态未知')}${t.nextAt&&goal.status==='active'?' · 下次 '+esc(dateText(t.nextAt)):''}</li>`).join('')}</ul>
    ${items.length>3?`<small>另有 ${items.length-3} 项，展开触发条件查看。</small>`:''}</section>`;
}
const boardGroups=[
  {id:'decision',title:'待你处理'},{id:'review',title:'待核验'},{id:'running',title:'进行中'},
  {id:'queued',title:'等待执行'},{id:'failed',title:'未完成'},{id:'recurring',title:'长期跟进'},
  {id:'paused',title:'暂停'},{id:'ended',title:'已结束'},
];
const statusGroup=(state,pending=false)=>{
  if(['waiting_approval'].includes(state))return 'decision';
  if(['needs_human_check','needs_review','waiting_review'].includes(state))return 'review';
  if(['failed','interrupted','blocked','circuit_open'].includes(state))return 'failed';
  if(inactive.has(state))return 'ended';
  if(['running'].includes(state))return 'running';
  if(['queued','pending','ready'].includes(state))return 'queued';
  if(pending||state==='waiting_user')return 'decision';
  if(state==='paused')return 'paused';
  return 'recurring';
};
const planChild=(g,goals)=>goals.find(p=>p.id===g.parentGoalId);
const runId=id=>'run:'+id;
const shortDate=at=>at&&Number.isFinite(Date.parse(at))?new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(at)):'—';
const currentTaskId=g=>g.current?.taskId||(g.kind==='workstream'?g.current?.id:undefined);

/** Each planned task is listed once. Execution records are individually accessible, never inferred. */
export function buildTaskBoardViews(goals,runs,showSandbox=false){
  const allRuns=runs||[],byId=new Map(allRuns.map(r=>[r.id,r]));
  const normalRuns=allRuns.filter(r=>showSandbox||r.kind!=='sandbox');
  const planRows=goals.map(g=>{
    const actual=byId.get(currentTaskId(g));
    const latestRun=allRuns.filter(r=>g.kind==='mission'?r.capabilityCeiling?.missionId===g.id:r.kind==='workstream-step'&&r.scopeId===g.scopeId).sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')))[0];
    const rawState=g.status;
    const currentState=['needs_review','needs_human_check','waiting_review'].includes(g.current?.status)?g.current.status:actual?.status||g.current?.status;
    // A stopped or failed plan must not look like live work because a previous run is still present.
    const state=['done','archived','cancelled','failed'].includes(rawState)?rawState
      :['needs_review','needs_human_check','waiting_review','waiting_approval'].includes(currentState)?currentState
      :rawState==='paused'?'paused'
      :['running','queued','pending','blocked','interrupted'].includes(currentState)?currentState
      :g.status==='active'&&g.kind==='mission'&&g.next?'queued'
      :g.pendingDecision?'waiting_user':rawState;
    const worker=actual?.status==='queued'?undefined:actual?.workerAssignment?.workerId?{id:actual.workerAssignment.workerId,name:actual.workerAssignment.workerName}:g.current?.worker;
    const trigger=g.kind==='mission'?(g.progress?.total>0?g.progress.completed+'/'+g.progress.total+' 步完成':'尚无计划步骤'):(g.triggers||[]).length?(g.triggers||[]).map(t=>triggerKinds[t.kind]||'触发').filter((x,i,a)=>a.indexOf(x)===i).join(' / '):'未登记自动触发';
    const nextAt=(g.triggers||[]).filter(t=>!['paused','disabled'].includes(t.status)&&Number.isFinite(Date.parse(t.nextAt))).map(t=>t.nextAt).sort()[0]||g.next?.at;
    const parent=planChild(g,goals);
    const baseGroup=statusGroup(state,Boolean(g.pendingDecision));
    const group=g.pendingDecision&&!['review','failed','ended'].includes(baseGroup)?'decision':baseGroup;
    return {id:g.id,kind:g.kind,goal:g,title:g.title||g.objective||'未命名任务',subtitle:parent?'关联计划 · '+parent.title:g.kind==='mission'?'一次性计划':g.objective||'长期目标',
      state,group,stateLabel:label(state),pendingDecision:group==='decision'&&state!=='waiting_approval'&&state!=='waiting_user',worker,taskId:currentTaskId(g),trigger,
      schedule:nextAt&&rawState==='active'?'下次 '+shortDate(nextAt):'',
      latestAt:actual?.updatedAt||latestRun?.updatedAt||g.progress?.latest?.at,updatedAt:g.updatedAt,
      search:[g.title,g.objective,g.current?.title,g.next?.title,parent?.title,worker?.name,trigger,...(g.triggers||[]).map(t=>t.label),g.pendingDecision].filter(Boolean).join(' ')};
  });
  const runRows=normalRuns.map(r=>{
    const owner=goals.find(g=>g.id===r.capabilityCeiling?.missionId)||goals.find(g=>g.scopeId===r.scopeId&&g.kind==='workstream');
    const parent=r.parentTaskId&&byId.get(r.parentTaskId);
    const source=r.capabilityCeiling?.missionId||r.kind==='mission-step'?'临时任务':r.kind==='workstream-step'?'长期任务':r.parentTaskId?'子任务执行':['sandbox','system-sandbox'].includes(r.kind)?'沙箱执行':'独立任务';
    return {id:runId(r.id),kind:'run',run:r,title:r.title||'未命名执行',subtitle:parent?.title||owner?.title||(r.parentTaskId?'关联子任务':'独立执行'),state:r.status,group:statusGroup(r.status),
      stateLabel:r.status==='done'?'已结束':RUN_STATUS_LABELS[r.status]||label(r.status),worker:r.workerAssignment?.workerId?{id:r.workerAssignment.workerId,name:r.workerAssignment.workerName}:undefined,
      taskId:r.id,trigger:source,schedule:'',latestAt:r.receipt?.finishedAt||r.updatedAt,updatedAt:r.updatedAt,
      search:[r.title,parent?.title,owner?.title,r.workerAssignment?.workerName,r.kind,source].filter(Boolean).join(' ')};
  });
  const standalone=runRows.filter(r=>!['workstream-step','mission-step','sandbox','system-sandbox'].includes(r.run.kind)&&!r.run.parentTaskId&&!r.run.capabilityCeiling?.missionId);
  const ordered=rows=>rows.sort((a,b)=>boardGroups.findIndex(x=>x.id===a.group)-boardGroups.findIndex(x=>x.id===b.group)||String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')));
  return {temporary:ordered([...planRows.filter(r=>r.kind==='mission'),...standalone]),recurring:ordered(planRows.filter(r=>r.kind==='workstream')),runs:ordered(runRows)};
}
function boardRow(row,selected,mode){
  const worker=row.worker?.id;
  return `<article class="task-board-row" ${row.kind==='run'?'data-run-id':'data-overview-id'}="${esc(row.kind==='run'?row.run.id:row.id)}" data-board-key="${esc(row.id)}" data-board-state="${esc(row.group)}">
    <button type="button" class="task-board-title" data-select-task="${esc(row.id)}" aria-pressed="${selected===row.id}"><strong>${esc(row.title)}</strong><small>${esc(row.subtitle)}</small>${mode==='recurring'?'<small class="task-board-mobile-trigger">'+esc([row.trigger,row.schedule].filter(Boolean).join(' · '))+'</small>':''}</button>
    <span class="task-board-state" data-state="${esc(row.state)}"><i aria-hidden="true"></i><span>${esc(row.stateLabel)}${row.pendingDecision?'<small class="task-board-pending">待你决定</small>':''}</span></span>
    <div class="task-board-worker">${worker?`<button type="button" class="task-board-inline" data-goal-worker="${esc(worker)}">${workerPortrait(worker,'sm')}<span>${esc(row.worker.name||'AI 执行者')}</span></button>`:'<span class="muted">未记录</span>'}</div>
    <div class="task-board-trigger"><span>${esc(mode==='temporary'&&row.kind==='run'?'单次执行':row.trigger)}</span>${row.schedule?`<small>${esc(row.schedule)}</small>`:''}</div>
    <div class="task-board-recent"><span>${esc(shortDate(row.latestAt))}</span>${row.taskId?`<button type="button" class="task-board-inline task-board-trace" data-goal-task="${esc(row.taskId)}" title="查看本次任务轨迹">轨迹 <span aria-hidden="true">↗</span></button>`:''}</div>
  </article>`;
}
function goalCard(g,children=[]){
  const p=g.progress,hasPlan=Boolean(g.plan?.id&&!['unplanned','none'].includes(g.plan.state));
  const actions=g.actions||{},st=label(g.status),planState=g.plan?.state;
  const current=g.current?.title,next=g.next?.title===current?undefined:g.next?.title;
  const taskId=g.current?.taskId||(g.kind==='workstream'?g.current?.id:undefined);
  const planText=hasPlan?(g.plan.kind==='finite'?'一次性计划':'长期跟进计划')+' · '+label(planState):'尚无可执行的计划';
  return `<article class="goal-overview-card" data-selected-overview-id="${esc(g.id)}">
    <div class="goal-overview-title"><strong>${esc(g.title||g.objective||'未命名目标')}</strong><span class="goal-overview-state" data-state="${esc(g.status)}">${esc(st)}</span></div>
    ${g.objective&&g.objective!==g.title?`<p class="goal-objective">${esc(g.objective)}</p>`:''}
    <p class="goal-plan-line">${esc(planText)}</p>
    ${overviewTriggers(g)}
    <div class="goal-overview-progress"><strong>${esc(goalProgressText(g))}</strong>
      ${p?.latest?.summary?`<p>${esc(p.latest.summary)}</p>`:''}
      ${p?.latest?.at?`<small>记录于 ${esc(dateText(p.latest.at))}</small>`:''}
    </div>
    ${current?`<div class="goal-step"><small>当前在做</small><span>${esc(current)} · ${esc(label(g.current.status))}</span>
      ${g.current?.worker?.id?`<span class="goal-assigned-worker"><button type="button" class="btn btn-sm goal-worker-link" data-goal-worker="${esc(g.current.worker.id)}">${workerPortrait(g.current.worker.id,'sm')}<span>${esc(g.current.worker.name||'AI 执行者')}<small>AI Worker · 已分配记录</small></span></button></span>`:g.current?.waitingReason?`<small>${g.current.waitingReason==='worker_capacity'?'符合要求的 Worker 暂无空闲槽位':'暂时没有符合要求的可分配 Worker'} <button type="button" class="btn btn-sm" data-goal-worker="">查看 Work</button></small>`:'<small>尚无已记录的 Worker 分配</small>'}
      ${taskId?`<button type="button" class="btn btn-sm" data-goal-task="${esc(taskId)}">查看任务轨迹</button>`:''}</div>`:''}
    ${next?`<div class="goal-step"><small>下一步</small><span>${esc(next)}${g.next.at?' · '+esc(dateText(g.next.at)):''}</span></div>`:inactive.has(g.status)?'<p>这个目标已结束。</p>':current?'<p>收到本步执行结果后再确定下一步。</p>':'<p>尚未记录下一步。</p>'}
    ${g.pendingDecision?`<div class="goal-decision"><strong>${g.current?.status==='waiting_approval'?'需要你决定':'待核对的情况'}</strong><p>${esc(g.pendingDecision)}</p>${['waiting_approval','needs_human_check'].includes(g.current?.status)?'<button class="btn btn-sm" type="button" data-goal-action="decide">查看待决定事项</button>':''}</div>`:''}
    ${g.status==='failed'?'<p class="goal-error">计划未能完成。请查看真实失败原因及可用的重试操作。</p>':''}
    <div class="goal-overview-actions">
      ${actions.canTrigger?`<button class="btn btn-primary" type="button" data-goal-action="trigger">让 Kith 推进一步</button>`:''}
      ${actions.canPause?`<button class="btn" type="button" data-goal-action="pause">暂停目标</button>`:''}
      ${actions.canResume?`<button class="btn" type="button" data-goal-action="resume">恢复目标</button>`:''}
      <button class="btn btn-sm" type="button" data-goal-action="discuss">讨论这个目标</button>
    </div>
    ${children.length?`<section class="goal-child-list" aria-label="此目标的有限计划"><h4>关联的计划</h4>${children.map(child=>`<button type="button" class="btn" data-board-focus="${esc(child.id)}">${esc(child.title)}</button>`).join('')}</section>`:''}
    ${g.kind==='mission'?`<details class="goal-plan-detail" data-plan-detail><summary>计划详情、失败与重试</summary><div data-plan-body></div></details>`
      :'<details class="goal-run-details" data-goal-runs><summary>每次执行记录</summary><div data-goal-runs-body></div></details><details class="goal-trigger-details" data-goal-triggers><summary>触发条件（日程、事件）</summary><div data-trigger-body></div></details><details class="goal-work-detail"><summary>执行诊断</summary><p>查看这个目标的运行记录、平台状态与技术配置。</p><button class="btn btn-sm" type="button" data-goal-action="diagnostics">打开执行详情</button></details>'}
  </article>`;
}

function nodeRow(mission,node,nodes){
  const retry=canRetryPlanStep(mission,node,nodes);
  const review=node.status==='needs_review'&&mission.status==='paused';
  return `<li class="goal-plan-node"><div class="goal-overview-title"><strong>${esc(node.title||'未命名步骤')}</strong><span class="goal-overview-state">${esc(label(node.status))}</span></div>
    ${node.outputSummary?`<p>${node.status==='needs_review'?'待核验的结果':'记录的结果'}：${esc(node.outputSummary)}</p>`:''}
    ${Array.isArray(node.acceptanceCriteria)&&node.acceptanceCriteria.length?`<p>核验标准：${node.acceptanceCriteria.map(esc).join('；')}</p>`:typeof node.acceptanceCriteria==='string'?`<p>核验标准：${esc(node.acceptanceCriteria)}</p>`:''}
    ${node.errorMessage?`<p class="goal-error">${esc(node.errorMessage)}</p>`:''}
    ${retry?`<button class="btn btn-sm" type="button" data-retry-node="${esc(node.id)}">让 Kith 重试这一步</button>`:''}
    ${review?`<p>仅重新检查原任务的回执与已核实的证据，不会再次执行原步骤。</p><button class="btn btn-sm" type="button" data-review-node="${esc(node.id)}">重新核对已有证据</button>`:''}
    ${node.taskId?`<button type="button" class="btn btn-sm" data-run-trace="${esc(node.taskId)}">查看任务轨迹</button>`:''}
    <details class="goal-execution-detail"><summary>任务执行信息</summary>
      <p>${esc(node.objective||'')}</p>
      <small>${esc([node.workerType==='workstream'?'目标作用域':node.workerType==='temp'?'专项角色要求':'执行方式',node.targetSlug||node.tempRole,node.taskId,node.nodeKey].filter(Boolean).join(' · '))}</small>
      ${node.dependsOn?.length?`<p>依赖：${esc(node.dependsOn.join('、'))}</p>`:''}
      ${Number.isFinite(node.attempt)?`<p>执行尝试 ${esc(node.attempt)} 次</p>`:''}
      ${(node.outputArtifacts||[]).map(path=>`<button type="button" class="btn btn-sm" data-goal-artifact="${esc(path)}">查看产物</button>`).join('')}
    </details></li>`;
}

const boardModes={
  temporary:{title:'临时任务',description:'一次性委托，完成即结束',column:'任务进度',empty:'暂无临时任务',hint:'告诉 Kith 这次要完成什么。'},
  recurring:{title:'长期任务',description:'持续跟进、定时或事件触发',column:'触发条件 / 下次',empty:'暂无长期任务',hint:'告诉 Kith 需要持续负责什么，可约定执行时间或触发事件。'},
  runs:{title:'执行记录',description:'每次派工、回执与证据',column:'任务来源',empty:'暂无执行记录',hint:'任务触发或派工后，会在这里记录每一次执行。'},
};

export function renderGoalOverview(root,{api,showToast,openDecisions,openDiagnostics,openDiscussion,openPreview,openWorker,openTask,onCount,getRuns=()=>[],getRunsWarning=()=>'',onRunsChanged=()=>{},onModeChanged=(_mode)=>{}}){
  let revision=0,timer,busy=false,records=new Map(),lastOverview='',lastDetail='',lastMetrics='',selected=null,mode='temporary',filter='all',query='',showSandbox=false,failed=false,ready=false;
  root.innerHTML=`<nav class="task-board-tabs" aria-label="任务类型">${Object.entries(boardModes).map(([id,m])=>`<button type="button" class="task-board-tab" data-board-mode="${id}" aria-label="${m.title}" aria-pressed="${id===mode}"><span class="task-board-tab-head"><strong>${m.title}</strong><span class="task-board-tab-count" data-tab-count>—</span></span><span class="task-board-tab-desc">${m.description}</span><span class="task-board-tab-attention" data-tab-attention hidden></span></button>`).join('')}</nav>
    <div class="task-board-metrics" aria-label="当前类型状态统计" data-board-metrics></div>
    <div class="task-board-toolbar"><span class="task-board-total" data-board-total></span>
    <label class="task-board-search"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg><span class="visually-hidden">搜索任务</span><input type="search" aria-label="搜索任务" placeholder="搜索任务、执行者…" data-board-search></label>
    <label class="task-board-select"><span class="visually-hidden">按状态筛选</span><select aria-label="按状态筛选" data-board-filter><option value="all">全部状态</option>${boardGroups.map(g=>`<option value="${g.id}">${g.title}</option>`).join('')}</select></label><label class="task-board-sandbox" hidden><input type="checkbox" data-board-sandbox> 含沙箱</label></div>
    <p data-board-run-warning class="goal-error task-board-warning" role="status" hidden></p><div class="goal-overview-status" role="status">正在读取任务…</div>
    <div class="task-board-layout"><div class="task-board-list"><div class="task-board-columns" aria-hidden="true"><span>任务名称</span><span>状态</span><span>执行者</span><span data-board-column>任务进度</span><span>最近记录</span></div><div data-goal-overview-list></div></div>
    <aside id="task-board-detail" class="task-board-detail" aria-label="选中任务详情" hidden><header><span>任务详情</span><button type="button" class="btn btn-sm" data-board-close aria-label="关闭任务详情">关闭</button></header><div data-board-detail-body></div></aside></div>`;
  const list=root.querySelector('[data-goal-overview-list]'),live=root.querySelector('.goal-overview-status'),metrics=root.querySelector('[data-board-metrics]');
  const detailPanel=/** @type {HTMLElement} */ (root.querySelector('#task-board-detail'));
  const detailBody=root.querySelector('[data-board-detail-body]'),layout=root.querySelector('.task-board-layout');
  const note=text=>live.textContent=text;
  const views=()=>buildTaskBoardViews([...records.values()],getRuns(),showSandbox);
  const rows=()=>views()[mode];
  const searchEl=/** @type {HTMLInputElement} */ (root.querySelector('[data-board-search]')),filterEl=/** @type {HTMLSelectElement} */ (root.querySelector('[data-board-filter]'));
  function preserveFocus(container,fn){
    const active=document.activeElement,anchor=active instanceof HTMLElement&&container.contains(active)?active:null;
    const key=anchor?.closest('[data-board-key]')?.getAttribute('data-board-key');
    const attr=anchor&&['data-board-stat','data-select-task','data-goal-task','data-goal-worker','data-goal-action','data-trigger-run','data-run-trace','data-retry-node','data-review-node','data-board-focus','data-add-trigger'].find(a=>anchor.hasAttribute(a));
    const value=attr?anchor.getAttribute(attr):null;fn();
    if(anchor&&!anchor.isConnected&&document.activeElement===document.body&&!document.querySelector('dialog[open]')){
      const base=key?[...container.querySelectorAll('[data-board-key]')].find(el=>el.getAttribute('data-board-key')===key):container;
      const target=attr&&base?[...base.querySelectorAll('button')].find(el=>el.getAttribute(attr)===value&&el.getClientRects().length):null;
      if(target instanceof HTMLElement)target.focus({preventScroll:true});
      else if(key){const fallback=base?.querySelector('[data-select-task]');if(fallback instanceof HTMLElement)fallback.focus({preventScroll:true});}
      else if(container===detailBody){const close=detailPanel.querySelector('[data-board-close]');if(close instanceof HTMLElement)close.focus({preventScroll:true});}
    }
  }
  function renderList(){
    const warning=root.querySelector('[data-board-run-warning]'),warningText=getRunsWarning();if(warning){warning.textContent=warningText;warning.toggleAttribute('hidden',!warningText);}
    const tabs=root.querySelectorAll('[data-board-mode]');
    if(!ready||failed){list.innerHTML='';lastMetrics='';metrics.innerHTML='';root.querySelector('[data-board-total]').textContent='';tabs.forEach(b=>{b.querySelector('[data-tab-count]').textContent='—';b.querySelector('[data-tab-attention]').setAttribute('hidden','');b.removeAttribute('aria-description');});return;}
    const byMode=views();
    tabs.forEach(b=>{
      const id=b.getAttribute('data-board-mode'),items=byMode[id],attention=items.filter(r=>['decision','review'].includes(r.group)).length;
      b.querySelector('[data-tab-count]').textContent=items.length+(id==='runs'?' 次':' 项');
      const badge=b.querySelector('[data-tab-attention]');badge.textContent=attention?'需处理 '+attention+' 项':'';
      badge.toggleAttribute('hidden',!attention);b.setAttribute('aria-description',items.length+' '+(id==='runs'?'次执行':'项任务')+(attention?'，'+attention+' 项需处理':''));
    });
    root.querySelector('[data-board-column]').textContent=boardModes[mode].column;
    const all=byMode[mode], counts=Object.fromEntries(boardGroups.map(g=>[g.id,all.filter(r=>r.group===g.id).length]));
    const total=root.querySelector('[data-board-total]');total.textContent=boardModes[mode].title+' · '+all.length+(mode==='runs'?' 次（近期与未结束）':' 项');total.setAttribute('title',mode==='recurring'?'已保存的长期任务':mode==='runs'?'包含近 50 条执行记录和所有未结束/待处理执行，不代表全量历史。':'已保存的一次性计划与近期、未结束的独立任务。');
    metrics.setAttribute('aria-label',boardModes[mode].title+'状态统计');
    const cards=mode==='recurring'?[['decision','待你处理',counts.decision],['review','待核验',counts.review],['running','进行中',counts.running],['recurring','长期跟进',counts.recurring],['paused','已暂停',counts.paused]]:[['decision','待你处理',counts.decision],['review','待核验',counts.review],['running','进行中',counts.running],['queued','等待执行',counts.queued],['ended','已结束',counts.ended]];
    const metricSignature=JSON.stringify([cards,filter]);
    if(metricSignature!==lastMetrics){lastMetrics=metricSignature;preserveFocus(metrics,()=>{metrics.innerHTML=cards.map(([id,title,n])=>`<button type="button" class="task-board-metric" data-board-stat="${id}" aria-pressed="${filter===id}"><span><i data-dot="${id}" aria-hidden="true"></i>${title}</span><strong>${n}</strong></button>`).join('');});}
    const match=all.filter(r=>(filter==='all'||r.group===filter)&&(!query||r.search.toLocaleLowerCase().includes(query)));
    const signature=JSON.stringify([mode,match,selected]);if(signature===lastOverview)return;lastOverview=signature;
    preserveFocus(list,()=>{list.innerHTML=match.length?boardGroups.filter(g=>match.some(r=>r.group===g.id)).map(g=>{
      const subset=match.filter(r=>r.group===g.id);
      return `<section class="task-board-group" data-group="${g.id}"><header><i data-dot="${g.id}" aria-hidden="true"></i><h3>${g.title}</h3><span>${subset.length}</span></header>${subset.map(r=>boardRow(r,selected,mode)).join('')}</section>`;
    }).join(''):`<div class="goal-empty"><strong>${all.length?'当前筛选没有匹配的任务':boardModes[mode].empty}</strong><p>${all.length?'调整搜索或切换筛选查看其他任务。':boardModes[mode].hint}</p></div>`;});
  }
  function runDetail(row){
    const r=row.run;
    return `<article class="goal-overview-card"><div class="goal-overview-title"><strong>${esc(row.title)}</strong><span class="goal-overview-state">${esc(row.stateLabel)}</span></div><p>${esc(row.subtitle)}</p>
      <p>记录于 ${esc(dateText(r.updatedAt)||'未记录时间')}</p>${r.receipt?'<div class="goal-overview-progress"><strong>已有执行回执</strong><p>请打开轨迹核对真实结果。</p></div>':''}
      ${row.worker?`<button type="button" class="btn btn-sm goal-worker-link" data-goal-worker="${esc(row.worker.id)}">${workerPortrait(row.worker.id,'sm')} ${esc(row.worker.name||'AI 执行者')}</button>`:''}
      <div class="goal-overview-actions"><button type="button" class="btn btn-primary" data-goal-task="${esc(r.id)}">查看任务轨迹</button>
      ${['waiting_approval','needs_human_check'].includes(r.status)?'<button type="button" class="btn" data-board-decide>查看待决定事项</button>':''}
      ${r.receipt?.artifactPath?`<button type="button" class="btn" data-goal-artifact="${esc(r.receipt.artifactPath)}">查看结果</button>`:''}
      ${ACTIVE_RUN_STATUSES.has(r.status)?`<button type="button" class="btn btn-danger-outline" data-board-cancel="${esc(r.id)}">取消执行</button>`:''}</div><details><summary>执行详情</summary>${modelExecutionLabel(r)}<p class="muted small">执行标识 ${esc(r.id)} · ${esc(r.kind||'未知类型')}</p></details></article>`;
  }
  function renderDetail(force=false){
    const row=rows().find(r=>r.id===selected);
    if(!row){detailPanel.hidden=true;layout.classList.remove('has-detail');lastDetail='';return;}
    const signature=JSON.stringify(row);if(!force&&signature===lastDetail)return;
    const opened=[...detailBody.querySelectorAll('details[open]')].map(el=>el.hasAttribute('data-plan-detail')?'data-plan-detail':el.hasAttribute('data-goal-runs')?'data-goal-runs':el.hasAttribute('data-goal-triggers')?'data-goal-triggers':el.matches('.goal-work-detail')?'work':null).filter(Boolean);
    lastDetail=signature;detailPanel.hidden=false;layout.classList.add('has-detail');
    preserveFocus(detailBody,()=>{
      detailBody.innerHTML=row.kind==='run'?runDetail(row):goalCard(row.goal,[...records.values()].filter(g=>g.parentGoalId===row.id));
      const plan=/** @type {HTMLDetailsElement|null} */ (detailBody.querySelector('[data-plan-detail]'));
      const runs=/** @type {HTMLDetailsElement|null} */ (detailBody.querySelector('[data-goal-runs]'));
      const triggers=/** @type {HTMLDetailsElement|null} */ (detailBody.querySelector('[data-goal-triggers]'));
      const work=/** @type {HTMLDetailsElement|null} */ (detailBody.querySelector('.goal-work-detail'));
      if(plan){plan.ontoggle=()=>void loadPlan(plan,row.goal);if(opened.includes('data-plan-detail'))plan.open=true;}
      if(runs){runs.ontoggle=()=>void loadRuns(runs,row.goal);if(opened.includes('data-goal-runs'))runs.open=true;}
      if(triggers){if(opened.includes('data-goal-triggers'))triggers.open=true;triggerUi.bind(triggers,row.goal);}
      if(work&&opened.includes('work'))work.open=true;
    });
  }
  function select(id,focus=true){
    if(selected!==id){selected=id;lastDetail='';detailBody.replaceChildren();}
    renderList();renderDetail();
    if(focus&&!detailPanel.hidden){const close=detailPanel.querySelector('[data-board-close]');if(close instanceof HTMLElement)close.focus({preventScroll:true});detailPanel.scrollIntoView({block:'nearest'});}
  }
  function closeDetail(){
    const previous=selected;selected=null;lastDetail='';renderList();renderDetail();detailBody.replaceChildren();
    const target=[...list.querySelectorAll('[data-select-task]')].find(el=>el.getAttribute('data-select-task')===previous);if(target instanceof HTMLElement)target.focus({preventScroll:true});else searchEl.focus();
  }
  function selectMode(value){
    mode=Object.hasOwn(boardModes,value)?value:'temporary';onModeChanged(mode);selected=null;lastDetail='';detailBody.replaceChildren();filter='all';query='';searchEl.value='';filterEl.value='all';root.querySelector('.task-board-sandbox').toggleAttribute('hidden',mode!=='runs');
    root.querySelectorAll('[data-board-mode]').forEach(el=>el.setAttribute('aria-pressed',String(el.getAttribute('data-board-mode')===mode)));renderList();renderDetail();
  }
  searchEl.addEventListener('input',()=>{query=searchEl.value.trim().toLocaleLowerCase();renderList();});
  filterEl.addEventListener('change',()=>{filter=filterEl.value;renderList();});
  root.querySelector('[data-board-sandbox]').addEventListener('change',e=>{showSandbox=/** @type {HTMLInputElement} */ (e.target).checked;renderList();renderDetail();});
  root.addEventListener('keydown',e=>{if(e.key==='Escape'&&!detailPanel.hidden&&!document.querySelector('dialog[open]')){e.preventDefault();closeDetail();}});
  const triggerUi=createGoalTriggerUi({api,showToast,onChanged:()=>refresh()});
  async function loadRuns(el,g){
    if(!el.open)return;
    const target=el.querySelector('[data-goal-runs-body]');
    target.textContent='正在读取持久执行记录…';
    try{
      const {detail:{workstream:ws}}=await api('/api/workstreams/'+encodeURIComponent(workSlug(g))+'/detail');
      if(!el.isConnected||!el.open)return;
      const runs=(ws.recentRuns||[]).filter(r=>r.scopeId===g.scopeId&&r.kind==='workstream-step');
      target.innerHTML=runs.length?`<ul class="goal-run-list">${runs.map(r=>`<li><div class="goal-run-top"><strong>${esc(r.title||'任务')}</strong><span class="goal-overview-state">${esc(label(r.status))}</span></div>
        <small>创建 ${esc(dateText(r.createdAt)||'时间未记录')}${r.receipt?.finishedAt?' · 回执 '+esc(dateText(r.receipt.finishedAt)):''}</small>
        ${r.workerAssignment?.workerId?`<button type="button" class="btn btn-sm goal-worker-link" data-goal-worker="${esc(r.workerAssignment.workerId)}">${workerPortrait(r.workerAssignment.workerId,'sm')}<span>${esc(r.workerAssignment.workerName||'AI 执行者')}<small>分配时的身份</small></span></button>`:''}
        <button type="button" class="btn btn-sm" data-goal-task="${esc(r.id)}">查看任务轨迹</button></li>`).join('')}</ul>`:'<p class="muted">暂无已保存的执行记录。</p>';
    }catch(err){if(el.isConnected&&el.open)target.textContent='无法读取执行记录：'+err.message;}
  }
  async function showArtifact(path){
    const raw='/api/artifacts?path='+encodeURIComponent(path)+'&raw=1';
    if(/\.(?:png|jpe?g|webp|gif)$/i.test(path)){openPreview?.(path,raw,'image');return;}
    if(/\.(?:mp4|webm|mov|m4v)$/i.test(path)){openPreview?.(path,raw,'video');return;}
    const r=await api('/api/artifacts?path='+encodeURIComponent(path));
    openPreview?.(r.path||path,String(r.content??''),/\.md$/i.test(r.path||path)?'markdown':'text');
  }
  async function mutate(btn,fn){
    if(busy||btn.disabled)return;busy=true;btn.disabled=true;
    try{await fn();}
    catch(err){note('未能完成：'+err.message);showToast?.(err.message);}
    finally{busy=false;btn.disabled=false;await refresh();renderDetail(true);}
  }
  async function loadPlan(el,g){
    if(!el.open)return;
    const body=el.querySelector('[data-plan-body]');
    body.textContent='正在读取真实计划…';
    try{
      const {mission,nodes}=await api('/api/missions/'+encodeURIComponent(missionId(g)));
      if(!el.isConnected||!el.open)return;
      const items=Array.isArray(nodes)?nodes:[];
      body.innerHTML=`<p>由 Kith 在目标层协调以下步骤。执行者只完成分配的动作。</p>
        ${mission.failureReason?`<p class="goal-error">${esc(mission.failureReason)}</p>`:''}
        ${items.length?`<ol class="goal-plan-nodes">${items.map(n=>nodeRow(mission,n,items)).join('')}</ol>`:'<p>计划没有记录任何执行步骤。</p>'}
        ${canCancelMission(mission)?'<button class="btn btn-danger" type="button" data-stop-mission>停止这个计划</button>':''}`;
      body.onclick=e=>{
        const b=e.target.closest('button');if(!b)return;
        if(b.dataset.retryNode)void mutate(b,async()=>{
          await post(api,'/api/missions/'+encodeURIComponent(missionId(g))+'/nodes/'+encodeURIComponent(b.dataset.retryNode)+'/retry');
          note('已请求重试，结果以新的计划状态为准。');
        });
        if(b.dataset.reviewNode)void mutate(b,async()=>{
          const result=await post(api,'/api/missions/'+encodeURIComponent(missionId(g))+'/nodes/'+encodeURIComponent(b.dataset.reviewNode)+'/review');
          const node=result.nodes?.find(n=>n.id===b.dataset.reviewNode);
          if(!node)throw new Error('核对结果暂时无法读取');
          const message=node.status==='needs_review'?'核对后仍缺少可靠证据，保持待核对，未重试原步骤。'
            :node.status==='done'?'已有证据通过核对，原步骤未重复执行。'
            :node.status==='failed'?'已有证据表明原步骤未完成，未重试原步骤。':'核对已返回，请查看最新计划状态。';
          note('已请求核对：'+message);showToast?.(message);
        });
        if(b.hasAttribute('data-stop-mission')&&confirm('停止这个计划？进行中的任务将尝试取消，已执行的外部操作不会自动撤回。'))
          void mutate(b,async()=>{await post(api,'/api/missions/'+encodeURIComponent(missionId(g))+'/cancel');note('已请求停止计划。');});
        if(b.dataset.runTrace)openTask?.(b.dataset.runTrace,b);
        if(b.dataset.goalArtifact)void showArtifact(b.dataset.goalArtifact).catch(e=>showToast?.(e.message));
      };
    }catch(err){if(el.isConnected)body.textContent='无法读取计划详情：'+err.message;}
  }
  async function refresh(){
    if(busy)return;
    const seq=++revision;
    try{
      const {goals}=await api('/api/goals');
      if(seq!==revision||busy||!root.isConnected)return;
      if(!Array.isArray(goals))throw new Error('任务数据格式无效');
      records=new Map(goals.map(g=>[g.id,g]));ready=true;failed=false;
      const groups=groupGoals(goals);onCount?.(groups.active.length);
      renderList();renderDetail();
      if(!live.textContent.startsWith('已请求')&&!live.textContent.startsWith('未能完成'))note('');
    }catch(err){if(seq===revision){failed=true;lastOverview='';lastMetrics='';records=new Map();list.textContent='';metrics.textContent='';root.querySelector('[data-board-total]').textContent='';renderList();note('无法读取当前目标：'+err.message+'。未能确认最新进展。');onCount?.(null);selected=null;renderDetail();}}
  }
  root.addEventListener('click',e=>{
    const b=e.target instanceof Element?e.target.closest('button'):null;
    if(!(b instanceof HTMLButtonElement))return;
    if(b.dataset.boardMode){selectMode(b.dataset.boardMode);return;}
    if(b.dataset.boardStat){filter=filter===b.dataset.boardStat?'all':b.dataset.boardStat;filterEl.value=filter;renderList();return;}
    if(b.dataset.selectTask){select(b.dataset.selectTask);return;}
    if(b.dataset.boardFocus){void focusGoal(b.dataset.boardFocus);return;}
    if(b.hasAttribute('data-board-close')){closeDetail();return;}
    if(b.hasAttribute('data-board-decide')){openDecisions?.({tab:'pending'});return;}
    if(b.hasAttribute('data-goal-task')){openTask?.(b.dataset.goalTask,b);return;}
    if(b.hasAttribute('data-goal-worker')){openWorker?.(b.dataset.goalWorker);return;}
    if(b.dataset.boardCancel&&confirm('取消这个执行任务？已执行的外部操作不会自动撤回。')){
      void mutate(b,async()=>{await post(api,'/api/tasks/'+encodeURIComponent(b.dataset.boardCancel)+'/cancel');await onRunsChanged?.();note('已请求取消该执行任务。');});return;
    }
    if(b.dataset.goalArtifact&&!b.closest('[data-plan-body]')){void showArtifact(b.dataset.goalArtifact).catch(err=>showToast?.(err.message));return;}
    if(!b.hasAttribute('data-goal-action'))return;
    const g=records.get(selected);if(!g)return;
    const action=b.dataset.goalAction;
    if(action==='decide'){openDecisions?.({tab:'pending'});return;}
    if(action==='diagnostics'){openDiagnostics?.(workSlug(g));return;}
    if(action==='discuss'){openDiscussion?.(g);return;}
    if(g.kind!=='workstream')return;
    if(action==='trigger'&&g.actions?.canTrigger)void mutate(b,async()=>{
      const r=await post(api,'/api/workstreams/'+encodeURIComponent(workSlug(g))+'/trigger');
      if(!r.accepted)throw new Error(r.reason||'当前不能推进');
      note('已请求 Kith 推进，尚未完成目标。');
    });
    if((action==='pause'&&g.actions?.canPause)||(action==='resume'&&g.actions?.canResume))void mutate(b,async()=>{
      const url='/api/workstreams/'+encodeURIComponent(workSlug(g));
      const {detail:{workstream:ws}}=await api(url+'/detail');
      const expected=action==='pause'?'active':'paused';
      if(ws.status!==expected||(g.revision&&ws.revision!==g.revision))throw new Error('目标状态已改变；请查看最新状态再操作。');
      await api(url,{method:'PATCH',body:JSON.stringify({revision:g.revision||ws.revision,status:action==='pause'?'paused':'active'})});
      note(action==='pause'?'已请求暂停目标。':'已请求恢复目标。');
    });
  });
  async function focusGoal(id){
    await refresh();
    if(!records.has(id)){showToast?.('没有找到对应的目标，可能属于早期运行记录。');return;}
    const nextMode=records.get(id).kind==='workstream'?'recurring':'temporary';if(mode!==nextMode)selectMode(nextMode);query='';searchEl.value='';filter='all';filterEl.value='all';select(id);
  }
  onModeChanged(mode);
  return {getMode:()=>mode,refresh,scheduleRefresh(){clearTimeout(timer);timer=setTimeout(()=>void refresh(),150);},focusGoal,
    runsChanged(){renderList();renderDetail();},showSandboxRuns(){selectMode('runs');showSandbox=true;root.querySelector('[data-board-sandbox]').checked=true;renderList();renderDetail();}};
}
