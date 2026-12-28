import {escapeHtml as esc} from './markdown.js';
import {createGoalTriggerUi} from './goal-triggers.js';
import {workerPortrait} from './worker-avatar.js';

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
function goalCard(g,children=[],nested=false){
  const p=g.progress,hasPlan=Boolean(g.plan?.id&&!['unplanned','none'].includes(g.plan.state));
  const actions=g.actions||{},st=label(g.status),planState=g.plan?.state;
  const current=g.current?.title,next=g.next?.title===current?undefined:g.next?.title;
  const taskId=g.current?.taskId||(g.kind==='workstream'?g.current?.id:undefined);
  const planText=hasPlan?(g.plan.kind==='finite'?'一次性计划':'长期跟进计划')+' · '+label(planState):'尚无可执行的计划';
  return `<article class="goal-overview-card ${nested?'goal-overview-child':''}" data-overview-id="${esc(g.id)}">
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
    ${children.length?`<section class="goal-child-list" aria-label="此目标的有限计划"><h4>关联的计划</h4>${children.map(child=>goalCard(child,[],true)).join('')}</section>`:''}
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

export function renderGoalOverview(root,{api,showToast,openDecisions,openDiagnostics,openDiscussion,openPreview,openWorker,openTask,onCount}){
  let revision=0,timer,busy=false,records=new Map(),lastOverview='';
  root.innerHTML='<div class="goal-overview-status" role="status">正在读取目标…</div><div data-goal-overview-list aria-live="polite"></div>';
  const list=root.querySelector('[data-goal-overview-list]'),live=root.querySelector('[role=status]');
  const note=text=>live.textContent=text;
  const triggerUi=createGoalTriggerUi({api,showToast,onChanged:()=>refresh()});
  async function loadRuns(el,g){
    if(!el.open)return;
    const target=el.querySelector('[data-goal-runs-body]'),seq=revision;
    target.textContent='正在读取持久执行记录…';
    try{
      const {detail:{workstream:ws}}=await api('/api/workstreams/'+encodeURIComponent(workSlug(g))+'/detail');
      if(seq!==revision||!el.isConnected||!el.open)return;
      const runs=(ws.recentRuns||[]).filter(r=>r.scopeId===g.scopeId&&r.kind==='workstream-step');
      target.innerHTML=runs.length?`<ul class="goal-run-list">${runs.map(r=>`<li><div class="goal-run-top"><strong>${esc(r.title||'任务')}</strong><span class="goal-overview-state">${esc(label(r.status))}</span></div>
        <small>创建 ${esc(dateText(r.createdAt)||'时间未记录')}${r.receipt?.finishedAt?' · 回执 '+esc(dateText(r.receipt.finishedAt)):''}</small>
        ${r.workerAssignment?.workerId?`<button type="button" class="btn btn-sm goal-worker-link" data-goal-worker="${esc(r.workerAssignment.workerId)}">${workerPortrait(r.workerAssignment.workerId,'sm')}<span>${esc(r.workerAssignment.workerName||'AI 执行者')}<small>分配时的身份</small></span></button>`:''}
        <button type="button" class="btn btn-sm" data-goal-task="${esc(r.id)}">查看任务轨迹</button></li>`).join('')}</ul>`:'<p class="muted">暂无已保存的执行记录。</p>';
    }catch(err){if(seq===revision&&el.isConnected&&el.open)target.textContent='无法读取执行记录：'+err.message;}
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
    finally{busy=false;btn.disabled=false;await refresh();}
  }
  async function loadPlan(el,g){
    if(!el.open)return;
    const body=el.querySelector('[data-plan-body]'),seq=revision;
    body.textContent='正在读取真实计划…';
    try{
      const {mission,nodes}=await api('/api/missions/'+encodeURIComponent(missionId(g)));
      if(seq!==revision||!el.isConnected||!el.open)return;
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
    }catch(err){if(seq===revision&&el.isConnected)body.textContent='无法读取计划详情：'+err.message;}
  }
  async function refresh(){
    if(busy)return;
    const seq=++revision;
    try{
      const {goals}=await api('/api/goals');
      if(seq!==revision||busy||!root.isConnected)return;
      if(!Array.isArray(goals))throw new Error('目标数据格式无效');
      const opened=new Set([...list.querySelectorAll('[data-plan-detail][open]')].map(el=>el.closest('[data-overview-id]').dataset.overviewId));
      const diagnostics=new Set([...list.querySelectorAll('.goal-work-detail[open]')].map(el=>el.closest('[data-overview-id]').dataset.overviewId));
      const endedOpen=Boolean(list.querySelector('[data-ended-goals][open]'));
      const runsOpen=new Set([...list.querySelectorAll('[data-goal-runs][open]')].map(el=>el.closest('[data-overview-id]').dataset.overviewId));
      const triggersOpen=new Set([...list.querySelectorAll('[data-goal-triggers][open]')].map(el=>el.closest('[data-overview-id]').dataset.overviewId));
      records=new Map(goals.map(g=>[g.id,g]));
      const groups=groupGoals(goals),signature=JSON.stringify(goals);
      onCount?.(groups.active.length);
      // A network refresh must not make the still-rendered page inert. While a
      // modal is open its native focus trap is the only necessary isolation.
      if(signature===lastOverview&&!opened.size&&!runsOpen.size&&!triggersOpen.size){if(!live.textContent.startsWith('已请求')&&!live.textContent.startsWith('未能完成'))note('');return;}
      const active=document.activeElement,anchor=active instanceof HTMLElement&&list.contains(active)?active:null;
      const focusId=anchor?.closest('[data-overview-id]')?.getAttribute('data-overview-id');
      const focusAttr=anchor&&['data-goal-task','data-goal-worker','data-goal-action','data-trigger-run'].find(a=>anchor.hasAttribute(a));
      const focusValue=focusAttr?anchor.getAttribute(focusAttr):null;
      lastOverview=signature;
      list.innerHTML=(groups.active.map(g=>goalCard(g,groups.children.get(g.id)||[])).join('')||'<div class="goal-empty"><strong>还没有需要跟进的目标</strong><p>在对话中交代想完成什么，等待 Kith 整理目标或计划。这里不会把未授权或尚未执行的提议当成进度。</p></div>')
        +(groups.ended.length?`<details data-ended-goals ${endedOpen?'open':''}><summary>已结束的目标（${groups.ended.length}）</summary>${groups.ended.map(g=>goalCard(g,groups.children.get(g.id)||[])).join('')}</details>`:'');
      for(const el of list.querySelectorAll('[data-plan-detail]')){
        const id=el.closest('[data-overview-id]').dataset.overviewId;
        const g=records.get(id);
        el.ontoggle=()=>void loadPlan(el,g);
        if(opened.has(id))el.open=true;
      }
      for(const el of list.querySelectorAll('[data-goal-runs]')){
        const id=el.closest('[data-overview-id]').dataset.overviewId;
        el.ontoggle=()=>void loadRuns(el,records.get(id));
        if(runsOpen.has(id))el.open=true;
      }
      for(const el of list.querySelectorAll('[data-goal-triggers]')){
        const id=el.closest('[data-overview-id]').dataset.overviewId;
        if(triggersOpen.has(id))el.open=true;
        triggerUi.bind(el,records.get(id));
      }
      for(const el of list.querySelectorAll('.goal-work-detail')){
        if(diagnostics.has(el.closest('[data-overview-id]').dataset.overviewId))el.open=true;
      }
      if(focusId&&anchor&&!anchor.isConnected&&document.activeElement===document.body&&!document.querySelector('dialog[open]')){
        const card=[...list.querySelectorAll('[data-overview-id]')].find(el=>el.getAttribute('data-overview-id')===focusId);
        const target=focusAttr&&card?[...card.querySelectorAll('button')].find(el=>el.closest('[data-overview-id]')===card&&el.getAttribute(focusAttr)===focusValue&&el.getClientRects().length):null;
        if(target instanceof HTMLElement)target.focus({preventScroll:true});
        else if(card instanceof HTMLElement){card.tabIndex=-1;card.focus({preventScroll:true});}
      }
      if(!live.textContent.startsWith('已请求')&&!live.textContent.startsWith('未能完成'))note('');
    }catch(err){if(seq===revision){lastOverview='';records=new Map();list.textContent='无法读取当前目标：'+err.message;note('未能确认最新进展。');onCount?.(null);}}
  }
  list.addEventListener('click',e=>{
    if(e.target instanceof Element){
      const task=e.target.closest('[data-goal-task]');if(task instanceof HTMLButtonElement){openTask?.(task.dataset.goalTask,task);return;}
      const worker=e.target.closest('[data-goal-worker]');if(worker instanceof HTMLButtonElement){openWorker?.(worker.dataset.goalWorker);return;}
    }
    const b=e.target.closest('[data-goal-action]');if(!b)return;
    const g=records.get(b.closest('[data-overview-id]').dataset.overviewId);if(!g)return;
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
  return {refresh,scheduleRefresh(){clearTimeout(timer);timer=setTimeout(()=>void refresh(),150);},
    async focusGoal(id){
      await refresh();
      const row=[...list.querySelectorAll('[data-overview-id]')].find(el=>el.dataset.overviewId===id);
      if(!row){showToast?.('没有找到对应的目标，可能属于早期运行记录。');return;}
      const ended=row.closest('[data-ended-goals]');if(ended)ended.open=true;
      row.tabIndex=-1;row.focus();row.scrollIntoView({block:'start'});
    }};
}
