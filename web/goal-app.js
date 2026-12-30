import {nativeAdapterLabel,nativeStatusMarkup} from './model-native-status.js';
import {renderGrowth,bindMemory,goalReasonText} from './goal-user-panels.js';
import {createTasksController,buildAdoptDraft,findAdoptedGoal,extractEditableSchedule,computeTaskMetrics} from './goal-app-tasks.js';
import {renderOffice} from './goal-app-work.js';
import {initGoalSettings} from './goal-app-settings.js';
import {ICONS} from './icons.js';
import {requiredControl} from './form-element.js';
const $=id=>document.getElementById(id);
const settingsDialog=requiredControl('settings-dialog',HTMLDialogElement);
const newGoalDialog=requiredControl('new-goal-dialog',HTMLDialogElement);
const newGoalForm=requiredControl('new-goal',HTMLFormElement);
const editGoalDialog=requiredControl('edit-goal-dialog',HTMLDialogElement);
const editGoalForm=requiredControl('edit-goal',HTMLFormElement);
const editSchedMode=requiredControl('edit-goal-sched-mode',HTMLSelectElement);
const goalKind=requiredControl('goal-kind',HTMLSelectElement);
const objectiveField=requiredControl('goal-objective',HTMLTextAreaElement);
const taskFilter=requiredControl('task-filter',HTMLInputElement);
const chatInput=requiredControl('chat-input',HTMLTextAreaElement);
const chatForm=requiredControl('chat-form',HTMLFormElement);
const sendButton=requiredControl('btn-send',HTMLButtonElement);
const esc=s=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const states={active:'跟进中',paused:'暂停',completed:'已完成',ready:'等待执行',running:'执行中',waiting:'等待条件',verifying:'待独立验收',succeeded:'已验收',failed:'未完成',cancelled:'已取消',eligible:'可用',draining:'回收中',quarantined:'已隔离',archived:'已归档'};
const blockers={dependencies:'等待上游成果',execution_stopping:'等待实际停止',effect_unverified:'外部回执待核实',approval:'等待审批',authorization:'等待目标授权恢复',authorization_missing:'等待目标授权生效',capability:'等待可用 Skill / MCP 能力',provider:'等待模型执行环境恢复',budget:'目标预算已达上限',human_review:'待人工复核'};
let snapshot,view='chat',tab='once',loading=false,pendingForceRefresh=false,lastSnapshot='',lastChat='',lastFull=0,adoptLegacyTarget=null,editGoalTarget=null,pendingGoalCreate=null,pendingTriggerNotice=null;const legacyCache=new Map(),recoverFeedback=new Map();
const btn=(text,action,id,revision='')=>`<button type="button" class="btn btn-sm" data-action="${esc(action)}" data-id="${esc(id)}" data-revision="${esc(revision)}">${esc(text)}</button>`;
const UNTIL_REVOKED=253402300799999;
const permissionChoice=(risk,mode,id,allowDeny=false)=>{
  const modes=risk==='critical'?[['approve','逐次确认']]:[['automatic','目标内自动'],['notify','操作提醒'],['approve','逐次确认']];
  if(allowDeny)modes.push(['deny','禁止']);
  return '<select data-permission-rule="'+esc(id)+'">'+modes.map(([v,label])=>'<option value="'+v+'" '+(mode===v?'selected':'')+'>'+label+'</option>').join('')+'</select>';
};
const budgetButton=(r,id,action)=>r.budget?'<p class="meta">模型步数 '+r.budget.chargedSteps+'/'+r.budget.policy.maxModelSteps+' · 生成 Token '+r.budget.chargedGeneratedTokens+'/'+r.budget.policy.maxGeneratedTokens+'</p>'+btn('调整本次预算',action,id,r.budget.version):'';
function goalAuthorization(g){
  if(g.state==='archived'||!g.authorizationRef)return '';
  const now=Date.now(),root=g.authorization,valid=root&&root.goalRevision===g.revision&&root.revokedAt===null&&root.validFrom<=now&&root.validUntil>now;
  const rules=root&&root.goalRevision===g.revision?root.rules:g.authorizationProposal??[];
  if(!rules.length)return '<p class="meta">待明确外部能力和目标范围</p>';
  const expiration=valid?(root.validUntil===UNTIL_REVOKED?'直到撤销':new Date(root.validUntil).toLocaleDateString()+' 到期'):'尚未授权';
  const hasManualRule=rules.some(r=>r.maxRisk!=='critical'&&r.mode!=='automatic');
  return '<details '+(valid?'':'open')+'><summary>'+(valid?'目标范围已授权 · '+expiration:'目标授权（仅需确认一次）')+'</summary>'+rules.map(r=>'<p>'+esc(r.capability)+' · '+esc(r.target)+' · '+esc(r.maxRisk)+' '+permissionChoice(r.maxRisk,r.mode,r.id,true)+'</p>').join('')+
    '<label>有效期<select data-grant-expiry>'+(valid?'<option value="keep" selected>保持当前有效期</option>':'')+'<option value="1" '+(!valid&&g.kind==='once'?'selected':'')+'>1 天</option><option value="30">30 天</option><option value="90">90 天</option><option value="365">1 年</option><option value="until" '+(!valid&&g.kind==='recurring'?'selected':'')+'>直到撤销</option></select></label>'+
    btn(valid?'更新目标授权':'授权本目标','goal-authorize',g.id,g.revision)+(hasManualRule?btn('全部设为目标内自动','goal-authorize-auto',g.id,g.revision):'')+(valid?btn('撤销授权','goal-revoke',g.id,g.revision):'')+'</details>';
}
function triggerScopes(g){
  const scoped=(g.triggerSpec??[]).filter(t=>t.scope);
  return scoped.length?'<details><summary>各触发计划的执行范围（'+scoped.length+'）</summary>'+scoped.map(t=>'<p><strong>'+esc(t.scope.objective)+'</strong></p><p class="meta">'+esc((t.scope.requiredCapabilities??[]).join(' · '))+'</p>'+((t.scope.authorizationTargets??[]).map(r=>'<p class="meta">'+esc(r.capability)+' · '+esc(r.target)+'</p>').join(''))).join('')+'</details>':'';
}
function capabilityGaps(g){
  const reasons={intent_unresolved:'目标能力待识别',authorization_required:'待目标授权',service_offline:'服务暂不可用，等待恢复',candidate_skill:'候选 Skill 待独立评估',binding_unavailable:'绑定或依赖暂不可用',not_in_pool:'能力池没有已验证的实现'};
  return (g.capabilityGaps??[]).length?'<details><summary>未满足的执行条件（'+g.capabilityGaps.length+'）</summary>'+g.capabilityGaps.map(c=>'<p class="meta">'+esc(c.capability)+' · '+esc(reasons[c.reason]??c.reason)+(g.discovery?.some(d=>d.capability===c.capability)?' · 发现状态 '+esc(({resolved:'已恢复',cooldown:'等待重试',submitted:'已提交核验',proposed:'已准备获取方案',exhausted:'自主尝试已达限额',stopped:'已停止'})[g.discovery.find(d=>d.capability===c.capability).state]??'待核实'):'')+(c.candidates?.length?' · '+esc(c.candidates.join('、')):'')+'</p>').join('')+'</details>':'';
}
function legacyWorkMessages(g,data){
  if(!data.workMessageCount)return '';
  return '<details open><summary>原 Work 对话（仅存档，共 '+esc(data.workMessageCount)+' 条）</summary>'+data.workMessages.map(m=>'<article class="meta"><details><summary>'+esc(m.role==='user'?'你':'Worker')+' · '+esc(m.createdAt)+(m.sourceMonth?' · '+esc(m.sourceMonth):'')+'</summary><pre>'+esc(m.contentPreview)+'</pre>'+(m.truncated?'<p>此处为长消息预览，完整原件仍在历史备份中。</p>':'')+'</details></article>').join('')+btn('最新对话','legacy-history',g.id)+(data.workMessageNextBefore?btn('更早对话','legacy-history-before',g.id,data.workMessageNextBefore):'')+'</details>';
}
function legacyPanel(g){
  if(!g.legacy)return '';
  const data=legacyCache.get(g.id),unresolved=g.requiredCapabilities?.includes('capability.unresolved');
  return '<details '+(data?'open':'')+'><summary>原有 Work 历史'+(unresolved?' · 迁移待核实':'')+'</summary>'+btn('查看历史和原计划','legacy-history',g.id)+
    (g.state==='paused'?btn('核实能力并准备恢复','goal-review-legacy',g.id,g.revision):'')+
    (data?'<p class="meta">原状态 '+esc(data.originalState)+' · 历史仅供核实，不会自动重放</p>'+(data.metadata?'<h2>原有计划</h2><pre>'+esc(JSON.stringify(data.metadata,null,2))+'</pre>':'')+legacyWorkMessages(g,data)+data.history.map(r=>'<div class="meta">'+esc(r.title)+' · '+esc(r.state)+' '+esc(r.updatedAt??'')+(r.receiptPreview?'<details><summary>历史回执</summary><pre>'+esc(r.receiptPreview)+'</pre></details>':'')+'</div>').join(''):'')+'</details>';
}
function occurrenceBudget(g){const o=snapshot.occurrences.find(o=>o.goalId===g.id&&o.reason==='goal_budget_exhausted');return o?budgetButton(o,JSON.stringify([o.goalId,o.key]),'budget-occurrence'):'';}
const chip=s=>`<span class="chip" data-status="${esc(s)}">${esc(states[s]??s)}</span>`;
async function api(path='',body){
  const response=await fetch('/api/goal-runtime'+path,{method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  if(response.status===401||response.status===403)location.reload();
  const value=await response.json();
  if(!response.ok)throw Error(value.error??'状态已变化，请刷新');
  return value;
}
function message(text){const feedback=settingsDialog.open?$('settings-feedback'):$('notice');feedback.textContent=text;feedback.hidden=!text;}
const settings=initGoalSettings({message,refresh:()=>refresh(true)});
document.querySelectorAll('[data-icon]').forEach(el=>{el.innerHTML=ICONS[el.getAttribute('data-icon')]||'';});
const empty=(icon,title,body,action='')=>'<div class="candidate-empty"><span>'+ICONS[icon]+'</span><strong>'+esc(title)+'</strong><p>'+esc(body)+'</p>'+action+'</div>';
const metric=(label,count)=>'<div class="candidate-task-metric"><span>'+esc(label)+'</span><strong>'+esc(count)+'</strong></div>';
const badge=(id,value)=>{$(id).textContent=value;$(id).classList.toggle('hidden',!value);};
function closeDrawer(){$('sidebar').classList.remove('open');$('drawer-backdrop').classList.remove('open');}
function switchView(next){
  if(!['chat','tasks','workers','memory','growth'].includes(next))return;
  view=next;closeDrawer();
  for(const [name,id] of Object.entries({chat:'chat-panel',tasks:'task-panel',workers:'worker-panel',memory:'memory-panel',growth:'growth-panel'})){
    $(id).hidden=name!==view;$(id).classList.toggle('active',name===view);
  }
  document.querySelectorAll('.nav-item[data-view]').forEach(x=>{const active=x.getAttribute('data-view')===view;x.setAttribute('aria-pressed',String(active));x.classList.toggle('active',active);});
  render();void refresh(true);
}
function selectTab(next,preserveFilter=false){tab=next;if(!preserveFilter)tasks.handleTabChanged(next);$('tabs').querySelectorAll('[data-tab]').forEach(x=>x.setAttribute('aria-pressed',String(x.getAttribute('data-tab')===tab)));render();}
const tasks=createTasksController({esc,chip,btn,empty,states,blockers,goalAuthorization,triggerScopes,capabilityGaps,legacyPanel,occurrenceBudget,onSelectTab:(next,preserveFilter)=>selectTab(next,preserveFilter)});
function filterTasks(){tasks.filterTasks();}
function openNewGoal(){
  adoptLegacyTarget=null;
  newGoalForm.reset();
  $('adopt-legacy-wrap').hidden=true;
  $('new-goal-title').textContent='交给 Kith 一个目标';
  const submit=newGoalForm.querySelector('button[type=submit]');if(submit)submit.textContent='提交目标';
  goalKind.value=tab==='recurring'?'recurring':'once';$('interval-label').hidden=goalKind.value!=='recurring';
  if(!newGoalDialog.open)newGoalDialog.showModal();objectiveField.focus();
}
function syncEditScheduleFields(){
  const mode=editSchedMode.value;
  $('edit-goal-daily-wrap').hidden=mode!=='daily';
  $('edit-goal-interval-wrap').hidden=mode!=='interval';
}
function openEditGoal(goalId){
  const g=snapshot?.goals.find(x=>x.id===goalId);if(!g)return;
  const sched=extractEditableSchedule(g);
  editGoalTarget={id:g.id,revision:g.revision,scheduleEditable:sched.editable,timeZone:sched.timeZone};
  requiredControl('edit-goal-title-input',HTMLInputElement).value=g.title??'';
  requiredControl('edit-goal-objective',HTMLTextAreaElement).value=g.objective??'';
  requiredControl('edit-goal-acceptance',HTMLTextAreaElement).value=(g.acceptance??[]).join('\n');
  $('edit-goal-schedule-box').hidden=!sched.editable;
  editSchedMode.value=sched.mode;
  requiredControl('edit-goal-daily-time',HTMLInputElement).value=sched.dailyTime;
  requiredControl('edit-goal-interval',HTMLInputElement).value=sched.intervalMinutes;
  const upstreamWrap=$('edit-goal-upstream-wrap');
  const upstreamSel=requiredControl('edit-goal-upstream',HTMLSelectElement);
  upstreamWrap.hidden=!sched.editable;
  if(sched.editable){
    const candidates=(snapshot?.goals??[]).filter(x=>x.id!==g.id&&x.kind==='recurring'&&x.state!=='archived');
    upstreamSel.innerHTML='<option value="">不联动（仅按计划/手动）</option>'+candidates.map(x=>'<option value="'+esc(x.id)+'">'+esc(x.title)+'</option>').join('');
    upstreamSel.value=candidates.some(x=>x.id===sched.upstreamGoalId)?sched.upstreamGoalId:'';
  }
  syncEditScheduleFields();
  if(!editGoalDialog.open)editGoalDialog.showModal();
  requiredControl('edit-goal-title-input',HTMLInputElement).focus();
}
editSchedMode.addEventListener('change',syncEditScheduleFields);
editGoalForm.addEventListener('submit',async e=>{
  e.preventDefault();
  if(!editGoalTarget)return;
  const title=requiredControl('edit-goal-title-input',HTMLInputElement).value.trim();
  const objective=requiredControl('edit-goal-objective',HTMLTextAreaElement).value.trim();
  const acceptance=requiredControl('edit-goal-acceptance',HTMLTextAreaElement).value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  if(!title||!objective||!acceptance.length){message('请填写标题、目标说明和至少一条验收标准。');return;}
  const payload={revision:editGoalTarget.revision,title,objective,acceptance};
  if(editGoalTarget.scheduleEditable){
    const mode=editSchedMode.value;
    if(mode==='manual')payload.schedule={mode:'manual'};
    else if(mode==='daily'){
      const dailyTime=requiredControl('edit-goal-daily-time',HTMLInputElement).value.trim();
      if(!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(dailyTime)){message('请选择有效的每日执行时间。');return;}
      payload.schedule={mode:'daily',dailyTime,timeZone:editGoalTarget.timeZone};
    }else if(mode==='interval'){
      const intervalMinutes=Number(requiredControl('edit-goal-interval',HTMLInputElement).value);
      if(!Number.isInteger(intervalMinutes)||intervalMinutes<1||intervalMinutes>43200){message('间隔必须为 1 到 43200 分钟。');return;}
      payload.schedule={mode:'interval',intervalMinutes};
    }
    const upstreamVal=requiredControl('edit-goal-upstream',HTMLSelectElement).value.trim();
    payload.upstreamGoalId=upstreamVal||null;
  }
  const submit=editGoalForm.querySelector('button[type=submit]');if(!(submit instanceof HTMLButtonElement)||submit.disabled)return;submit.disabled=true;
  try{
    const res=await api('/goals/'+encodeURIComponent(editGoalTarget.id)+'/revise',payload);
    editGoalTarget=null;
    editGoalDialog.close();
    message(res.unchanged?'目标内容未发生变化。':res.requiresReauthorization?'已保存目标修改（v'+res.revision+'）；涉及外部能力，请在详情中重新确认授权。':'已保存目标修改（v'+res.revision+'）。');
    await refresh(true);
  }catch(error){message(error.message);}finally{submit.disabled=false;}
});
function openAdoptLegacy(goalId){
  const g=snapshot?.goals.find(x=>x.id===goalId);if(!g)return;
  const draft=buildAdoptDraft(g);
  adoptLegacyTarget={id:g.id,revision:g.revision};
  objectiveField.value=draft.objective;
  goalKind.value=draft.kind;
  $('interval-label').hidden=draft.kind!=='recurring';
  requiredControl('goal-interval',HTMLInputElement).value=draft.intervalMinutes?String(draft.intervalMinutes):'';
  requiredControl('goal-acceptance',HTMLInputElement).value=draft.acceptance;
  requiredControl('adopt-archive-old',HTMLInputElement).checked=true;
  $('adopt-legacy-wrap').hidden=false;
  $('new-goal-title').textContent='确认并恢复为新版任务';
  const submit=newGoalForm.querySelector('button[type=submit]');if(submit)submit.textContent='确认并启用';
  if(!newGoalDialog.open)newGoalDialog.showModal();objectiveField.focus();
}
$('btn-open-drawer').addEventListener('click',()=>{$('sidebar').classList.add('open');$('drawer-backdrop').classList.add('open');});
$('btn-close-drawer').addEventListener('click',closeDrawer);$('drawer-backdrop').addEventListener('click',closeDrawer);
$('btn-new-goal').addEventListener('click',openNewGoal);taskFilter.addEventListener('input',filterTasks);
document.querySelectorAll('[data-close-dialog]').forEach(el=>el.addEventListener('click',()=>requiredControl(el.getAttribute('data-close-dialog'),HTMLDialogElement).close()));
window.addEventListener('unhandledrejection',e=>{message(e.reason?.message||'操作未完成');});

function render(){
  if(!snapshot)return;
  const chat=snapshot.models?.chat,task=snapshot.models?.task;
  const nativePending=m=>!!m?.native&&!(m.native.adapter==='configured'&&m.native.login==='verified'&&!m.blocked);
  const issue=chat?.blocked||task?.blocked||snapshot.memory?.blocked||chat?.configured===false||task?.configured===false||nativePending(chat)||nativePending(task);
  $('status').textContent=snapshot.stopped?'调度已急停':issue?'有条件待核实':'已就绪';
  $('status-dot').classList.toggle('busy',!!issue||snapshot.stopped);
  $('engine-label').textContent=chat?.label||'对话与后台模型';
  $('btn-composer-engine').textContent=chat?.label||'配置模型';
  $('chat-active-label').textContent=computeTaskMetrics(snapshot).runningRuns+' 项执行中';
  const chatProblem=chat?.native?(chat.native.adapter!=='configured'?nativeAdapterLabel(chat)+' · 原连接记录已保留':chat.blocked?chat.status||'执行环境待恢复':chat.native.login==='verified'?null:'当前隔离、登录和模型仍待核实'):chat&&!chat.configured?'尚未完成对话模型配置':chat?.blocked?'对话模型或执行环境待恢复':null;
  $('chat-health').hidden=!chatProblem;
  if(chatProblem)$('chat-health').innerHTML='<div class="auth-banner-text"><strong>'+ICONS.alert+' '+esc(chatProblem)+'</strong></div><button type="button" class="btn btn-sm" data-settings-open="engines">模型与连接</button>';
  $('emergency').textContent=snapshot.stopped?'恢复自动运行':'全部急停';
  $('emergency').classList.toggle('btn-primary',snapshot.stopped);
  $('emergency').classList.toggle('btn-danger-outline',!snapshot.stopped);
  $('scheduler-stop-banner').hidden=!snapshot.stopped;
  const activeGoals=snapshot.goals.filter(g=>g.state==='active');
  const pending=snapshot.approvals.length+(snapshot.scopeRequests??[]).length;
  const counts={once:snapshot.goals.filter(g=>g.kind==='once'&&g.state!=='archived').length,recurring:snapshot.goals.filter(g=>g.kind==='recurring'&&g.state!=='archived').length,runs:snapshot.runs.length};
  $('tabs').querySelectorAll('[data-count]').forEach(x=>x.textContent=String(counts[x.getAttribute('data-count')]));
  badge('badge-goals',activeGoals.length+pending);badge('badge-work',snapshot.workers.filter(w=>w.state==='eligible').length);
  const mem=snapshot.memory;
  $('memory-status').textContent=mem?.enabled?(mem.blocked?'长期记忆数据集待核实 · 原始对话仍可查询':'长期记忆已连接 · 原始对话可追溯'):'原始对话可查询 · 长期记忆引擎未配置';
  $('growth-metrics').innerHTML=[['技能记录',(snapshot.skills??[]).length],['全局可用',(snapshot.skills??[]).filter(s=>s.state==='active').length],['待复评',(snapshot.skills??[]).filter(s=>s.state==='candidate').length],['故障记录',(snapshot.incidents??[]).length],['已核实解决',(snapshot.incidents??[]).filter(i=>i.state==='resolved').length]].map(([l,c])=>metric(l,c)).join('');
  $('approvals').hidden=!pending;
  $('approvals').innerHTML=snapshot.approvals.map(a=>`<article class="card approval"><div class="card-head"><strong>需要你决定 · ${esc(a.risk)}</strong>${chip('待审批')}</div><p>${esc(a.capability)} · ${esc(a.target)}</p><details><summary>具体操作</summary><pre>${esc(a.preview)}</pre></details><div class="actions">${btn('同意本次','approve',a.id,a.operationKey)}${btn('拒绝','reject',a.id,a.operationKey)}</div></article>`).join('');
  for(const q of snapshot.scopeRequests??[]){
    const ownerGoal=snapshot.goals.find(g=>g.authorizationRef===q.rootId);
    const activeRoot=ownerGoal?.authorization;
    const isAutonomous=!!activeRoot&&activeRoot.goalRevision===ownerGoal.revision&&activeRoot.revokedAt===null&&activeRoot.rules.length>0&&activeRoot.rules.filter(r=>r.maxRisk!=='critical').every(r=>r.mode==='automatic');
    const defaultMode=q.risk==='critical'?'approve':isAutonomous?'automatic':(q.risk==='low'?'automatic':q.risk==='medium'?'notify':'approve');
    $('approvals').insertAdjacentHTML('beforeend','<article class="card approval"><div class="card-head"><strong>需要扩大目标授权 · '+esc(q.risk)+'</strong></div><p>'+esc(q.capability)+' · '+esc(q.target)+'</p><details><summary>具体范围</summary><pre>'+esc(q.preview)+'</pre></details><div class="actions">'+permissionChoice(q.risk,defaultMode,q.id)+btn('允许此范围','scope-approve',q.id,q.rootRevision)+btn('拒绝','scope-reject',q.id,q.rootRevision)+'</div></article>');
  }
  tasks.render(snapshot,tab);
  for(const [taskId,text] of recoverFeedback){
    document.querySelectorAll(`[data-recover-feedback="${CSS.escape(taskId)}"]`).forEach(feedbackEl=>{
      if(feedbackEl instanceof HTMLElement){feedbackEl.textContent=text;feedbackEl.hidden=!text;}
    });
  }
  $('model-status').innerHTML=snapshot.models?'<details class="card"><summary>模型与执行环境</summary>'+['chat','task'].map(lane=>{const m=snapshot.models[lane];return '<p class="meta">'+(lane==='chat'?'对话':'任务')+' · '+esc(m.label)+' · '+esc(m.status)+'</p>'+(m.native?nativeStatusMarkup(m):'')+(m.policyBlocked?'<p class="meta">请恢复原隔离配置，禁止自动降级。</p>':m.blocked&&(!m.native||m.native.adapter==='configured')&&Number.isFinite(m.retryAt)?'<p class="meta">预计重新探测 '+esc(new Date(m.retryAt).toLocaleString())+'</p>'+btn('重新核实','model-retry',lane):'');}).join('')+(snapshot.sandboxCandidates??[]).map(s=>'<p class="meta">'+esc(s.name)+' '+esc(s.version)+' · '+esc(s.status)+'</p>').join('')+'</details>':'';
  renderOffice(snapshot,esc,chip,btn);
  renderGrowth(snapshot,esc,chip);
}
function renderPendingBanner(){
  const banner=$('task-pending-banner');if(!banner)return;
  banner.hidden=!pendingGoalCreate;
  if(pendingGoalCreate)banner.textContent='正在由 Kith 理解目标、装配能力并创建新版任务「'+pendingGoalCreate.label+'」（通常 5–15 秒）…';
}
function reconcilePendingGoal(snap){
  if(!pendingGoalCreate||!snap)return;
  const created=findAdoptedGoal(snap.goals,pendingGoalCreate.existingIds,pendingGoalCreate.expectedKind);
  if(created){
    const pending=pendingGoalCreate;
    pendingGoalCreate=null;
    renderPendingBanner();
    tasks.selectGoal(created.id,created.kind);
    if(pending.adopt?.shouldArchive){
      void api('/goals/'+encodeURIComponent(pending.adopt.id)+'/archive',{revision:pending.adopt.revision})
        .then(()=>refresh(true))
        .catch(()=>undefined);
    }
    message(pending.adopt?.shouldArchive
      ?'新版任务「'+created.title+'」已创建并启用，原旧版记录已归档。'
      :'新版任务「'+created.title+'」已创建并启用。');
    return;
  }
  if(Date.now()-pendingGoalCreate.startedAt>60000){
    const pending=pendingGoalCreate;
    pendingGoalCreate=null;
    renderPendingBanner();
    message(pending.adopt
      ?'新版任务尚未自动登记，请前往「对话」查看 Kith 回复；原旧版记录已保留未归档。'
      :'目标仍在处理或需补充信息，请前往「对话」查看 Kith 回复。');
  }
}
async function refresh(force=false){if(loading){if(force)pendingForceRefresh=true;return;}loading=true;try{
  let full=force||!!pendingGoalCreate||!snapshot||Date.now()-lastFull>=10000;
  if(!full){try{const events=await api('/events?after='+snapshot.eventSeq);full=events.resetRequired||events.events.length>0||events.latest!==snapshot.eventSeq;}catch{full=true;}}
  if(full){snapshot=await api();lastFull=Date.now();const json=JSON.stringify(snapshot);if(json!==lastSnapshot){lastSnapshot=json;render();}}
  if(snapshot){
    reconcilePendingGoal(snapshot);
    if(pendingTriggerNotice){
      const {goalId,prevRunIds,startedAt}=pendingTriggerNotice;
      const newRun=(snapshot.runs??[]).some(r=>r.goalId===goalId&&!prevRunIds.has(r.id));
      const stillPlanning=(snapshot.occurrences??[]).some(o=>o.goalId===goalId&&['pending','planning'].includes(o.state));
      if(newRun||(!stillPlanning&&Date.now()-startedAt>3000)||Date.now()-startedAt>90000){
        pendingTriggerNotice=null;
        if(!settingsDialog.open&&$('notice').textContent.includes('规划'))message('');
      }
    }
  }
  if(view==='chat'){const data=await api('/chat');const history=JSON.stringify(data);if(history!==lastChat){const scroll=$('chat-scroll'),nearBottom=scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<130;lastChat=history;$('chat-welcome').hidden=data.messages.length>0;$('chat-history').innerHTML=data.messages.map(m=>`<article class="msg message ${esc(m.role)}"><div class="meta">${m.role==='user'?'你':'Kith'}</div><div class="candidate-message-body">${esc(m.text)}</div></article>`).join('');if(nearBottom)scroll.scrollTop=scroll.scrollHeight;}}}catch(e){message(e.message);}finally{loading=false;if(pendingForceRefresh){pendingForceRefresh=false;void refresh(true);}}}
goalKind.addEventListener('change',()=>{$('interval-label').hidden=goalKind.value!=='recurring';});
newGoalForm.addEventListener('submit',async e=>{
  e.preventDefault();const f=new FormData(newGoalForm),objective=String(f.get('objective')).trim(),kind=String(f.get('kind')),interval=Number(f.get('interval'));
  if(!objective)return;
  const acceptance=String(f.get('acceptance')).trim()||'完成目标并提供可核实的结果';
  const prefix=kind==='once'?'请创建一次性目标：':interval>=1?'请创建长期目标（每隔 '+interval+' 分钟）：':'请创建长期目标（手动触发）：';
  const submit=newGoalForm.querySelector('button[type=submit]');if(!(submit instanceof HTMLButtonElement)||submit.disabled)return;submit.disabled=true;
  try{
    const adopted=adoptLegacyTarget;
    const shouldArchive=Boolean(adopted&&requiredControl('adopt-archive-old',HTMLInputElement).checked);
    const existingIds=new Set((snapshot?.goals??[]).map(g=>g.id));
    await api('/chat',{requestId:crypto.randomUUID(),text:prefix+objective+'\n验收标准：'+acceptance});
    pendingGoalCreate={
      existingIds,
      expectedKind:kind,
      label:objective.split('\n')[0].slice(0,40),
      startedAt:Date.now(),
      adopt:adopted?{id:adopted.id,revision:adopted.revision,shouldArchive}:null,
    };
    renderPendingBanner();
    adoptLegacyTarget=null;$('adopt-legacy-wrap').hidden=true;
    newGoalForm.reset();$('interval-label').hidden=true;
    $('new-goal-title').textContent='交给 Kith 一个目标';
    submit.textContent='提交目标';
    message(adopted
      ?'已提交新版任务，正在等待 Kith 登记完成后再'+(shouldArchive?'归档原旧版记录。':'展示新任务。')
      :'已交给 Kith 理解目标及装配能力，登记后会出现在任务列表。');
    selectTab(kind);newGoalDialog.close();await refresh(true);
  }catch(error){message(error.message);}finally{submit.disabled=false;}
});
document.addEventListener('keydown',e=>{tasks.handleKeydown(e);});
document.addEventListener('click',async e=>{
  if(!(e.target instanceof Element))return;
  if(tasks.handleClick(e.target))return;
  const b=e.target.closest('button');if(!b)return;
  if(b.dataset.settingsOpen){closeDrawer();void settings.open(b.dataset.settingsOpen);return;}
  if(b.hasAttribute('data-refresh')){void refresh(true);return;}
  if(b.dataset.prompt){chatInput.value=b.dataset.prompt;chatInput.focus();return;}
  if(b.dataset.viewLink||b.matches('.nav-item[data-view]')){switchView(b.dataset.viewLink||b.dataset.view);return;}
  if(b.hasAttribute('data-new-goal')){openNewGoal();return;}
  if(b.dataset.adoptLegacy){openAdoptLegacy(b.dataset.adoptLegacy);return;}
  if(b.dataset.editGoal){openEditGoal(b.dataset.editGoal);return;}
  if(b.dataset.runLink){switchView('tasks');taskFilter.value='';tasks.selectRun(b.dataset.runLink);return;}
  if(b.dataset.authorizeGoal){
    const targetGoal=snapshot?.goals.find(x=>x.id===b.dataset.authorizeGoal);
    if(targetGoal){
      switchView('tasks');
      taskFilter.value='';
      tasks.selectGoal(targetGoal.id,targetGoal.kind);
      requestAnimationFrame(()=>{
        const authBtn=document.querySelector('#task-detail [data-action="goal-authorize"]');
        const details=authBtn?.closest('details');
        if(details instanceof HTMLDetailsElement){details.open=true;details.scrollIntoView({behavior:'smooth',block:'nearest'});}
      });
    }
    return;
  }
  if(!snapshot)return;
  if(b.dataset.tab&&b.closest('#tabs')){selectTab(b.dataset.tab);return;}
  const a=b.dataset.action,id=encodeURIComponent(b.dataset.id??''),revision=b.dataset.revision;let route,body;
  if(a==='recover-task'){
    const taskId=b.dataset.taskId??'',mode=b.dataset.mode??'',expectedAttemptId=b.dataset.attemptId??'';
    if(!taskId||!mode||b.disabled)return;
    const requestKey=crypto.randomUUID();
    b.disabled=true;
    const showFeedback=text=>{
      recoverFeedback.set(taskId,text);
      document.querySelectorAll(`[data-recover-feedback="${CSS.escape(taskId)}"]`).forEach(feedbackEl=>{
        if(feedbackEl instanceof HTMLElement){feedbackEl.textContent=text;feedbackEl.hidden=!text;}
      });
      message(text);
    };
    try{
      const response=await fetch('/api/goal-runtime/recover-task',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({taskId,expectedAttemptId,mode,requestKey})});
      if(response.status===401||response.status===403){location.reload();return;}
      const value=await response.json();
      const rawReason=value?.reason??value?.error??'';
      if(response.ok&&value?.accepted){
        showFeedback(rawReason==='duplicate_request'?'已提交过相同操作，未重复执行。':'已提交处理请求，正在刷新状态…');
        setTimeout(()=>{
          if(recoverFeedback.get(taskId)==='已提交处理请求，正在刷新状态…')recoverFeedback.delete(taskId);
          if(!settingsDialog.open&&$('notice').textContent==='已提交处理请求，正在刷新状态…')message('');
        },4000);
      }else{
        const text=rawReason==='duplicate_request'?'操作已提交过，请勿重复点击。':rawReason==='stale_attempt'?'任务状态已更新，请刷新后重试。':rawReason==='use_run_cancel_endpoint'?'请使用「取消执行」停止整个运行。':goalReasonText(rawReason)||'当前无法执行该操作，请刷新后重试。';
        showFeedback(text);
      }
      await refresh(true);
    }catch(error){showFeedback(error.message||'请求未完成，请重试。');}
    finally{b.disabled=false;}
    return;
  }
  if(a==='legacy-history'||a==='legacy-history-before'){try{legacyCache.set(b.dataset.id,await api('/legacy-history/'+id+(a==='legacy-history-before'?'?before='+encodeURIComponent(revision):'')));render();}catch(error){message(error.message);}return;}
  if(b.id==='emergency'){if(!snapshot.stopped&&!window.confirm('停止新的后台调度并安全停止当前执行？已发生的外部操作不会撤回。'))return;route='/emergency-stop';body={stopped:!snapshot.stopped};}
  else if(a==='budget-run'||a==='budget-occurrence'){let run;if(a==='budget-run')run=snapshot.runs.find(r=>r.id===b.dataset.id);else{const [g,k]=JSON.parse(b.dataset.id);const o=snapshot.occurrences.find(o=>o.goalId===g&&o.key===k);if(o)run={...o,goalRevision:o.goalRevision};}const u=run?.budget;if(!u)return;
    if(!window.confirm('将本次目标的模型步数、生成 Token 和执行时限上限增加一倍？'))return;
    route='/extend-budget';body={scope:{goalId:run.goalId,revision:run.goalRevision,key:run.key},version:u.version,policy:{maxModelSteps:Math.min(4096,u.policy.maxModelSteps*2),maxGeneratedTokens:Math.min(16777216,u.policy.maxGeneratedTokens*2),maxWallMs:Math.min(2592000000,u.policy.maxWallMs*2)}};}
  else if(a==='goal-authorize'||a==='goal-authorize-auto'){
    const g=snapshot.goals.find(v=>v.id===b.dataset.id),now=Date.now(),root=g?.authorization,valid=root&&root.goalRevision===g.revision&&root.revokedAt===null&&root.validUntil>now;
    const rules=root&&root.goalRevision===g.revision?root.rules:g?.authorizationProposal??[];if(!g||!rules.length)return;
    const panel=b.closest('details'),control=panel?.querySelector('[data-grant-expiry]');if(!(control instanceof HTMLSelectElement))return;
    const makeAuto=a==='goal-authorize-auto';
    if(makeAuto){
      panel.querySelectorAll('select[data-permission-rule]').forEach(el=>{
        if(el instanceof HTMLSelectElement&&rules.find(r=>r.id===el.dataset.permissionRule)?.maxRisk!=='critical')el.value='automatic';
      });
    }
    const expiry=control.value;
    const validUntil=expiry==='until'?UNTIL_REVOKED:expiry==='keep'&&valid?root.validUntil:now+Number(expiry)*86400000;
    if(!Number.isSafeInteger(validUntil)||validUntil<=now)return message('请选择有效授权期限');
    if(!window.confirm(makeAuto?'确认将此目标所有非 critical 能力设为「目标内自动」（全自动无需逐次确认）？关键风险仍会单独确认。':'确认只授权此目标列出的对象、操作范围及有效期？关键风险仍会单独确认。'))return;
    route='/goals/'+id+'/authorization';
    body={authorization:{id:g.authorizationRef,revision:(root?.revision??0)+1,goalId:g.id,goalRevision:g.revision,validFrom:now,validUntil,revokedAt:null,rules:rules.map(r=>({...r,mode:r.maxRisk==='critical'?'approve':(makeAuto?'automatic':(Array.from(panel.querySelectorAll('select')).find(el=>el.dataset.permissionRule===r.id)?.value??r.mode))}))}};
  }
  else if(a==='goal-revoke'){
    const g=snapshot.goals.find(v=>v.id===b.dataset.id),root=g?.authorization;if(!root||root.revokedAt!==null||root.goalRevision!==g.revision)return;
    if(!window.confirm('撤销后将安全停止此目标的相关外部操作。已发生的操作不会撤回。'))return;
    route='/goals/'+id+'/authorization';body={authorization:{...root,revision:root.revision+1,revokedAt:Date.now()}};
  }
  else if(a==='model-retry'){route='/models/retry';body={lane:b.dataset.id};}
  else if(a==='retry-verification'){const target=JSON.parse(b.dataset.id);route='/retry-verification';body={subject:target.subject,id:target.id};}
  else if(a==='retry-plan'){const target=JSON.parse(b.dataset.id);route='/retry-plan';body={goalId:target.goalId,key:target.key};}
  else if(a==='goal-archive'){if(!window.confirm('停止后续触发并安全取消正在执行的工作？历史记录不会删除，已发生的外部操作不会撤回。'))return;route='/goals/'+id+'/archive';body={revision:Number(revision)};}
  else if(a?.startsWith('goal-')){route='/goals/'+id+'/'+a.slice(5);body=a==='goal-run'?{requestId:crypto.randomUUID()}:{revision:Number(revision)};}
  else if(a?.startsWith('run-')){route='/runs/'+id+'/'+a.slice(4);body={revision:Number(revision)};}
  else if(a==='scope-approve'||a==='scope-reject'){route='/scope-requests/'+id+'/decision';body={approved:a==='scope-approve',rootRevision:Number(revision),mode:b.parentElement.querySelector('select')?.value};}
  else if(a==='approve'||a==='reject'){route='/approvals/'+id+'/decision';body={approved:a==='approve',operationKey:revision};}
  else if(a==='worker-retire'){if(!window.confirm('此工位停止接单，已有执行安全收尾；共享能力不会删除。'))return;route='/workers/'+id+'/retire';body={revision};}
  if(!route)return;
  const prevLabel=a==='goal-run'?b.textContent:null;
  if(prevLabel!==null)b.textContent='触发中…';
  b.disabled=true;
  try{
    const res=await api(route,body);
    if(a==='goal-run'){
      if(res?.state==='skipped')message('该目标当前已有执行或规划在进行中，未重复入队。');
      else{
        pendingTriggerNotice={goalId:b.dataset.id,prevRunIds:new Set((snapshot?.runs??[]).filter(r=>r.goalId===b.dataset.id).map(r=>r.id)),startedAt:Date.now()};
        message('已触发执行，正在规划任务步骤（通常 15–60 秒）…');
      }
    }
    else if(a==='retry-plan'){
      const target=JSON.parse(b.dataset.id);
      pendingTriggerNotice={goalId:target.goalId,prevRunIds:new Set((snapshot?.runs??[]).filter(r=>r.goalId===target.goalId).map(r=>r.id)),startedAt:Date.now()};
      message('已重新入队规划，请稍候…');
    }
    else if(a==='run-cancel')message(res?.state==='cancelled'?'已取消执行。':'已发起取消执行，正在完成最后核验并收尾…');
    else if(a==='goal-authorize-auto')message('已切换为目标内全自动授权。');
    else if(a==='goal-authorize')message('目标授权已更新。');
    else message('');
    await refresh(true);
  }catch(error){message(error.message);}finally{
    if(prevLabel!==null&&b.isConnected)b.textContent=prevLabel;
    b.disabled=false;
  }
});
chatForm.addEventListener('submit',async e=>{e.preventDefault();const input=chatInput,text=input.value.trim();if(!text)return;
  const send=sendButton;if(send.disabled)return;send.disabled=true;try{await api('/chat',{requestId:crypto.randomUUID(),text});input.value='';await refresh(true);}catch(error){message(error.message);}finally{send.disabled=false;}
});

chatInput.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();chatForm.requestSubmit();}});
bindMemory(api,esc,message);
void refresh();setInterval(()=>void refresh(false),1500);
