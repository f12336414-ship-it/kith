import {legacyPlanMarkup,legacyReviewBlock} from './goal-legacy-plans.js';
import {initChatComposer} from './chat-composer.js';
import {nativeAdapterLabel,nativeStatusMarkup} from './model-native-status.js';
import {scheduleText,renderGrowth,bindMemory,goalReasonText} from './goal-user-panels.js';
import {renderOffice} from './goal-app-work.js';
import {initGoalSettings} from './goal-app-settings.js';
import {ICONS} from './icons.js';
import {requiredControl} from './form-element.js';
const $=id=>document.getElementById(id);
const settingsDialog=requiredControl('settings-dialog',HTMLDialogElement);
const newGoalDialog=requiredControl('new-goal-dialog',HTMLDialogElement);
const newGoalForm=requiredControl('new-goal',HTMLFormElement);
const goalKind=requiredControl('goal-kind',HTMLSelectElement);
const objectiveField=requiredControl('goal-objective',HTMLTextAreaElement);
const taskFilter=requiredControl('task-filter',HTMLInputElement);
const chatInput=requiredControl('chat-input',HTMLTextAreaElement);
const esc=s=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const states={active:'跟进中',paused:'暂停',completed:'已完成',ready:'等待执行',running:'执行中',waiting:'等待条件',verifying:'待独立验收',succeeded:'已验收',failed:'未完成',cancelled:'已取消',eligible:'可用',draining:'回收中',quarantined:'已隔离',archived:'已归档'};
const blockers={dependencies:'等待上游成果',execution_stopping:'等待实际停止',effect_unverified:'外部回执待核实',approval:'等待审批',authorization:'等待目标授权恢复',authorization_missing:'等待目标授权生效',capability:'等待可用 Skill / MCP 能力',provider:'等待模型执行环境恢复',budget:'目标预算已达上限'};
let snapshot,view='chat',tab='once',loading=false,lastSnapshot='',lastChat='',lastFull=0;const legacyCache=new Map();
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
  return '<details '+(valid?'':'open')+'><summary>'+(valid?'目标范围已授权 · '+expiration:'目标授权（仅需确认一次）')+'</summary>'+rules.map(r=>'<p>'+esc(r.capability)+' · '+esc(r.target)+' · '+esc(r.maxRisk)+' '+permissionChoice(r.maxRisk,r.mode,r.id,true)+'</p>').join('')+
    '<label>有效期<select data-grant-expiry>'+(valid?'<option value="keep" selected>保持当前有效期</option>':'')+'<option value="1" '+(!valid&&g.kind==='once'?'selected':'')+'>1 天</option><option value="30">30 天</option><option value="90">90 天</option><option value="365">1 年</option><option value="until" '+(!valid&&g.kind==='recurring'?'selected':'')+'>直到撤销</option></select></label>'+
    btn(valid?'更新目标授权':'授权本目标','goal-authorize',g.id,g.revision)+(valid?btn('撤销授权','goal-revoke',g.id,g.revision):'')+'</details>';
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
  const data=legacyCache.get(g.id),unresolved=g.requiredCapabilities?.includes('capability.unresolved'),block=legacyReviewBlock(data);
  return '<details '+(data?'open':'')+'><summary>原有 Work 历史'+(unresolved?' · 迁移待核实':'')+'</summary>'+btn('查看历史和原计划','legacy-history',g.id)+
    (g.state==='paused'?(block?'<p class="meta" data-legacy-review-block>'+esc(block)+'</p>':btn('核实能力并准备恢复','goal-review-legacy',g.id,g.revision)):'')+
    (data?'<p class="meta">原状态 '+esc(data.originalState)+' · 历史仅供核实，不会自动重放</p>'+legacyPlanMarkup(data)+legacyWorkMessages(g,data)+data.history.map(r=>'<div class="meta">'+esc(r.title)+' · '+esc(r.state)+' '+esc(r.updatedAt??'')+(r.receiptPreview?'<details><summary>历史回执</summary><pre>'+esc(r.receiptPreview)+'</pre></details>':'')+'</div>').join(''):'')+'</details>';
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
function selectTab(next){tab=next;$('tabs').querySelectorAll('[data-tab]').forEach(x=>x.setAttribute('aria-pressed',String(x.getAttribute('data-tab')===tab)));render();}
function filterTasks(){
  const q=taskFilter.value.trim().toLocaleLowerCase();
  const cards=Array.from($('task-list').querySelectorAll(':scope>article'));
  let count=0;
  for(const card of cards){if(!(card instanceof HTMLElement))continue;card.hidden=!!q&&!card.textContent.toLocaleLowerCase().includes(q);if(!card.hidden)count++;}
  $('task-list-count').textContent='共 '+cards.length+' 项'+(q?' · 匹配 '+count:'');
  $('task-list').querySelector('[data-search-empty]')?.remove();
  if(q&&cards.length&&!count)$('task-list').insertAdjacentHTML('beforeend','<div data-search-empty>'+empty('search','未找到匹配记录','换一个关键词试试。')+'</div>');
}
function openNewGoal(){
  goalKind.value=tab==='recurring'?'recurring':'once';$('interval-label').hidden=goalKind.value!=='recurring';
  if(!newGoalDialog.open)newGoalDialog.showModal();objectiveField.focus();
}
$('btn-open-drawer').addEventListener('click',()=>{$('sidebar').classList.add('open');$('drawer-backdrop').classList.add('open');});
$('btn-close-drawer').addEventListener('click',closeDrawer);$('drawer-backdrop').addEventListener('click',closeDrawer);
$('btn-new-goal').addEventListener('click',openNewGoal);taskFilter.addEventListener('input',filterTasks);
document.querySelectorAll('[data-close-dialog]').forEach(el=>el.addEventListener('click',()=>requiredControl(el.getAttribute('data-close-dialog'),HTMLDialogElement).close()));
window.addEventListener('unhandledrejection',e=>{message(e.reason?.message||'操作未完成');});

function chatAttachmentMarkup(a){
  const url='/api/goal-runtime/chat/attachments/'+encodeURIComponent(a.id);
  return '<a class="composer-att-chip" href="'+esc(url)+'" target="_blank" rel="noopener">'+(String(a.mimeType).startsWith('image/')?'<img class="composer-att-thumb" src="'+esc(url)+'" alt="'+esc(a.name)+'">':'')+'<span class="composer-att-name">'+esc(a.name)+'</span></a>';
}
function render(){
  if(!snapshot)return;
  const chat=snapshot.models?.chat,task=snapshot.models?.task;
  const issue=chat?.blocked||task?.blocked||snapshot.memory?.blocked||chat?.configured===false||task?.configured===false||!!chat?.native||!!task?.native;
  $('status').textContent=snapshot.stopped?'调度已急停':issue?'有条件待核实':'已就绪';
  $('status-dot').classList.toggle('busy',!!issue||snapshot.stopped);
  $('engine-label').textContent=chat?.label||'对话与后台模型';
  $('btn-composer-engine').textContent=chat?.label||'配置模型';
  $('chat-active-label').textContent=(snapshot.runs??[]).filter(r=>['active','verifying'].includes(r.state)).length+' 项后台执行';
  const chatProblem=chat?.native?(chat.native.adapter!=='configured'?nativeAdapterLabel(chat)+' · 原连接记录已保留':chat.blocked?chat.status||'执行环境待恢复':'当前隔离、登录和模型仍待核实'):chat&&!chat.configured?'尚未完成对话模型配置':chat?.blocked?'对话模型或执行环境待恢复':null;
  $('chat-health').hidden=!chatProblem;
  if(chatProblem)$('chat-health').innerHTML='<div class="auth-banner-text"><strong>'+ICONS.alert+' '+esc(chatProblem)+'</strong></div><button type="button" class="btn btn-sm" data-settings-open="engines">模型与连接</button>';
  $('emergency').textContent=snapshot.stopped?'恢复自动运行':'全部急停';
  $('emergency').classList.toggle('btn-primary',snapshot.stopped);
  $('emergency').classList.toggle('btn-danger-outline',!snapshot.stopped);
  $('scheduler-stop-banner').hidden=!snapshot.stopped;
  const activeGoals=snapshot.goals.filter(g=>g.state==='active');
  const activeRuns=snapshot.runs.filter(r=>['active','verifying'].includes(r.state));
  const pending=snapshot.approvals.length+(snapshot.scopeRequests??[]).length;
  $('task-metrics').innerHTML=[['进行中',activeGoals.length],['后台执行',activeRuns.length],['待你决定',pending],['暂停',snapshot.goals.filter(g=>g.state==='paused').length],['已验收执行',snapshot.runs.filter(r=>r.accepted).length]].map(([l,c])=>metric(l,c)).join('');
  const counts={once:snapshot.goals.filter(g=>g.kind==='once').length,recurring:snapshot.goals.filter(g=>g.kind==='recurring').length,runs:snapshot.runs.length};
  $('tabs').querySelectorAll('[data-count]').forEach(x=>x.textContent=counts[x.getAttribute('data-count')]+' 项');
  badge('badge-goals',activeGoals.length+pending);badge('badge-work',snapshot.workers.filter(w=>w.state==='eligible').length);
  const mem=snapshot.memory;
  $('memory-status').textContent=mem?.enabled?(mem.blocked?'长期记忆数据集待核实 · 原始对话仍可查询':'长期记忆已连接 · 原始对话可追溯'):'原始对话可查询 · 长期记忆引擎未配置';
  $('growth-metrics').innerHTML=[['技能记录',(snapshot.skills??[]).length],['全局可用',(snapshot.skills??[]).filter(s=>s.state==='active').length],['待复评',(snapshot.skills??[]).filter(s=>s.state==='candidate').length],['故障记录',(snapshot.incidents??[]).length],['已核实解决',(snapshot.incidents??[]).filter(i=>i.state==='resolved').length]].map(([l,c])=>metric(l,c)).join('');
  $('approvals').hidden=!pending;
  $('approvals').innerHTML=snapshot.approvals.map(a=>`<article class="card approval"><div class="card-head"><strong>需要你决定 · ${esc(a.risk)}</strong>${chip('待审批')}</div><p>${esc(a.capability)} · ${esc(a.target)}</p><details><summary>具体操作</summary><pre>${esc(a.preview)}</pre></details><div class="actions">${btn('同意本次','approve',a.id,a.operationKey)}${btn('拒绝','reject',a.id,a.operationKey)}</div></article>`).join('');
  for(const q of snapshot.scopeRequests??[]){$('approvals').insertAdjacentHTML('beforeend','<article class="card approval"><div class="card-head"><strong>需要扩大目标授权 · '+esc(q.risk)+'</strong></div><p>'+esc(q.capability)+' · '+esc(q.target)+'</p><details><summary>具体范围</summary><pre>'+esc(q.preview)+'</pre></details><div class="actions">'+permissionChoice(q.risk,q.risk==='low'?'automatic':q.risk==='medium'?'notify':'approve',q.id)+btn('允许此范围','scope-approve',q.id,q.rootRevision)+btn('拒绝','scope-reject',q.id,q.rootRevision)+'</div></article>');}
  const goals=snapshot.goals.filter(g=>g.kind===tab);
  $('task-list').innerHTML=tab==='runs'?snapshot.runs.map(r=>`<article class="card" data-run-id="${esc(r.id)}"><div class="card-head"><strong>${esc(r.title)}</strong>${chip(r.state)}</div><p class="meta">${r.accepted?'业务目标已验收':'业务目标未验收'} · ${r.tasks.filter(t=>t.accepted).length}/${r.tasks.length} 项已验收</p>
  ${r.verifications?.some(v=>v.reason==='goal_provider_unavailable')?'<p class="meta">等待模型环境恢复后继续验收，不会重复执行外部操作。</p>':''}
  ${[...new Set((r.verifications??[]).filter(v=>['declared_output_uncommitted','goal_verifier_output_invalid'].includes(v.reason)).map(v=>goalReasonText(v.reason)))].map(msg=>'<p class="meta">'+esc(msg)+'</p>').join('')}
  ${r.tasks.some(t=>t.blocker==='budget')||r.verifications?.some(v=>v.reason==='goal_budget_exhausted')?budgetButton(r,r.id,'budget-run'):''}
  ${r.state==='active'||r.state==='verifying'?`<div class="actions">${btn(r.mode==='paused'?'恢复执行':'暂停执行',r.mode==='paused'?'run-resume':'run-pause',r.id,r.revision)}${btn('取消执行','run-cancel',r.id,r.revision)}</div>`:''}
  <details><summary>执行步骤与实际回执</summary>${r.tasks.map(t=>`<div class="meta"><strong>${esc(t.title)}</strong> ${chip(t.state)} ${esc(blockers[t.blocker]??'')}${(t.incidents??[]).map(i=>'<p class="meta">问题记录：'+esc(i.suspectedLayer)+' · '+esc(i.state)+' · '+esc(goalReasonText(i.evidence.code))+'</p>').join('')}${(t.artifacts??[]).map(a=>'<p><a target="_blank" rel="noopener" href="/api/goal-runtime/browser-artifacts/'+encodeURIComponent(a.id)+'">查看本次截图</a> · '+esc(a.target)+'</p>').join('')}${t.attempts.map(a=>`<p>${esc(a.workerId)} · 第 ${a.number} 次 · ${a.stopped?'执行已停止':'停止未核实'}</p>${a.sandbox?'<p class="meta">隔离后端 '+esc(a.sandbox.ref.backendId)+' · '+esc(a.sandbox.enforcementVerified?'外层执行隔离已核实':'仅登记或隔离待核实')+(a.sandbox.executionStopped&&a.sandbox.state==='active'?' · 执行已证实停止，清理待完成':'')+'</p>':''}${a.observation?`<pre>${esc(a.observation)}</pre>`:''}`).join('')}</div>`).join('')}</details></article>`).join(''):goals.map(g=>`<article class="card"><div class="card-head"><strong>${esc(g.title)}</strong>${chip(g.state)}</div><p>${esc(g.objective)}</p><p class="meta">${esc(scheduleText(g))}</p><div class="meta">${snapshot.runs.filter(r=>r.goalId===g.id).length} 次执行 · ${esc(goalReasonText(snapshot.occurrences.find(o=>o.goalId===g.id)?.reason))}</div><div class="actions">${g.state==='active'||g.state==='paused'&&!(g.legacy&&g.requiredCapabilities?.includes('capability.unresolved'))?btn(g.state==='paused'?'恢复目标':'暂停目标',g.state==='paused'?'goal-resume':'goal-pause',g.id,g.revision):''}${g.kind==='recurring'&&g.state==='active'?btn('执行一次','goal-run',g.id):''}${g.kind==='recurring'&&['active','paused'].includes(g.state)&&!(g.triggerSpec??[]).some(t=>t.kind==='event'||t.objective)&&(g.triggerSpec??[]).filter(t=>t.kind!=='manual').length<=1?btn('调整计划','goal-revise',g.id,g.revision):''}${g.state!=='archived'?btn('停止并归档','goal-archive',g.id,g.revision):''}${goalAuthorization(g)}${triggerScopes(g)}${capabilityGaps(g)}${legacyPanel(g)}${occurrenceBudget(g)}</div></article>`).join('');
  if(!$('task-list').innerHTML)$('task-list').innerHTML=tab==='runs'?empty('history','暂无执行记录','当目标被触发后，每次执行与验收证据将在这里展示。'):empty('tasks',tab==='once'?'还没有临时任务':'还没有长期任务',tab==='once'?'把一次性委托交给 Kith，执行完后保留结果。':'交给 Kith 一个持续关注的目标，按计划执行。','<button type="button" class="btn btn-primary" data-new-goal>＋ 新建任务</button>');
  filterTasks();
  $('model-status').innerHTML=snapshot.models?'<details class="card"><summary>模型与执行环境</summary>'+['chat','task'].map(lane=>{const m=snapshot.models[lane];return '<p class="meta">'+(lane==='chat'?'对话':'任务')+' · '+esc(m.label)+' · '+esc(m.status)+'</p>'+(m.native?nativeStatusMarkup(m):'')+(m.policyBlocked?'<p class="meta">请恢复原隔离配置，禁止自动降级。</p>':m.blocked&&(!m.native||m.native.adapter==='configured')&&Number.isFinite(m.retryAt)?'<p class="meta">预计重新探测 '+esc(new Date(m.retryAt).toLocaleString())+'</p>'+btn('重新核实','model-retry',lane):'');}).join('')+(snapshot.sandboxCandidates??[]).map(s=>'<p class="meta">'+esc(s.name)+' '+esc(s.version)+' · '+esc(s.status)+'</p>').join('')+'</details>':'';
  renderOffice(snapshot,esc,chip,btn);
  renderGrowth(snapshot,esc,chip);
}
async function refresh(force=false){if(loading)return;loading=true;try{
  let full=force||!snapshot||Date.now()-lastFull>=10000;
  if(!full){try{const events=await api('/events?after='+snapshot.eventSeq);full=events.resetRequired||events.events.length>0||events.latest!==snapshot.eventSeq;}catch{full=true;}}
  if(full){snapshot=await api();lastFull=Date.now();const json=JSON.stringify(snapshot);if(json!==lastSnapshot){lastSnapshot=json;render();}}
  if(view==='chat'){const data=await api('/chat');const history=JSON.stringify(data);if(history!==lastChat){const scroll=$('chat-scroll'),nearBottom=scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<130;lastChat=history;$('chat-welcome').hidden=data.messages.length>0;$('chat-history').innerHTML=data.messages.map(m=>`<article class="msg message ${esc(m.role)}"><div class="meta">${m.role==='user'?'你':'Kith'}</div><div class="candidate-message-body">${esc(m.text)}</div>${(m.attachments??[]).map(chatAttachmentMarkup).join('')}</article>`).join('');if(nearBottom)scroll.scrollTop=scroll.scrollHeight;}}}catch(e){message(e.message);}finally{loading=false;}}
goalKind.addEventListener('change',()=>{$('interval-label').hidden=goalKind.value!=='recurring';});
newGoalForm.addEventListener('submit',async e=>{
  e.preventDefault();const f=new FormData(newGoalForm),objective=String(f.get('objective')).trim(),kind=String(f.get('kind')),interval=Number(f.get('interval'));
  if(!objective)return;
  const acceptance=String(f.get('acceptance')).trim()||'完成目标并提供可核实的结果';
  const prefix=kind==='once'?'请创建一次性目标：':interval>=1?'请创建长期目标（每隔 '+interval+' 分钟）：':'请创建长期目标（手动触发）：';
  const submit=newGoalForm.querySelector('button[type=submit]');if(!(submit instanceof HTMLButtonElement)||submit.disabled)return;submit.disabled=true;
  try{await api('/chat',{requestId:crypto.randomUUID(),text:prefix+objective+'\n验收标准：'+acceptance});newGoalForm.reset();$('interval-label').hidden=true;message('已交给 Kith 理解目标及装配能力，登记后会出现在任务列表。');selectTab(kind);newGoalDialog.close();await refresh(true);}catch(error){message(error.message);}finally{submit.disabled=false;}
});
document.addEventListener('click',async e=>{
  if(!(e.target instanceof Element))return;
  const b=e.target.closest('button');if(!b)return;
  if(b.dataset.settingsOpen){closeDrawer();void settings.open(b.dataset.settingsOpen);return;}
  if(b.hasAttribute('data-refresh')){void refresh(true);return;}
  if(b.dataset.prompt){chatInput.value=b.dataset.prompt;chatInput.focus();return;}
  if(b.dataset.viewLink||b.matches('.nav-item[data-view]')){switchView(b.dataset.viewLink||b.dataset.view);return;}
  if(b.hasAttribute('data-new-goal')){openNewGoal();return;}
  if(b.dataset.runLink){switchView('tasks');taskFilter.value='';selectTab('runs');const el=Array.from($('task-list').querySelectorAll('[data-run-id]')).find(x=>x.getAttribute('data-run-id')===b.dataset.runLink);el?.scrollIntoView({block:'center'});el?.querySelector('details')?.setAttribute('open','');return;}
  if(!snapshot)return;
  if(b.dataset.tab&&b.closest('#tabs')){selectTab(b.dataset.tab);return;}
  const a=b.dataset.action,id=encodeURIComponent(b.dataset.id??''),revision=b.dataset.revision;let route,body;
  if(a==='legacy-history'||a==='legacy-history-before'){try{legacyCache.set(b.dataset.id,await api('/legacy-history/'+id+(a==='legacy-history-before'?'?before='+encodeURIComponent(revision):'')));render();}catch(error){message(error.message);}return;}
  if(a==='goal-review-legacy'){
    b.disabled=true;
    try{
      // A cached zero is not an authorization: the owner API rechecks the Goal
      // revision, evidence, action history and capabilities before any change.
      const raw=legacyCache.get(b.dataset.id)??await api('/legacy-history/'+id),block=legacyReviewBlock(raw);
      legacyCache.set(b.dataset.id,raw);
      if(block){render();message(block);return;}
      await api('/goals/'+id+'/review-legacy',{revision:Number(revision)});message('已核实准备条件；恢复执行仍需满足目标授权。');await refresh(true);
    }catch(error){message(error.message);}finally{b.disabled=false;}
    return;
  }
  if(b.id==='emergency'){if(!snapshot.stopped&&!window.confirm('停止新的后台调度并安全停止当前执行？已发生的外部操作不会撤回。'))return;route='/emergency-stop';body={stopped:!snapshot.stopped};}
  else if(a==='budget-run'||a==='budget-occurrence'){let run;if(a==='budget-run')run=snapshot.runs.find(r=>r.id===b.dataset.id);else{const [g,k]=JSON.parse(b.dataset.id);const o=snapshot.occurrences.find(o=>o.goalId===g&&o.key===k);if(o)run={...o,goalRevision:o.goalRevision};}const u=run?.budget;if(!u)return;
    if(!window.confirm('将本次目标的模型步数、生成 Token 和执行时限上限增加一倍？'))return;
    route='/extend-budget';body={scope:{goalId:run.goalId,revision:run.goalRevision,key:run.key},version:u.version,policy:{maxModelSteps:Math.min(4096,u.policy.maxModelSteps*2),maxGeneratedTokens:Math.min(16777216,u.policy.maxGeneratedTokens*2),maxWallMs:Math.min(2592000000,u.policy.maxWallMs*2)}};}
  else if(a==='goal-authorize'){
    const g=snapshot.goals.find(v=>v.id===b.dataset.id),now=Date.now(),root=g?.authorization,valid=root&&root.goalRevision===g.revision&&root.revokedAt===null&&root.validUntil>now;
    const rules=root&&root.goalRevision===g.revision?root.rules:g?.authorizationProposal??[];if(!g||!rules.length)return;
    const panel=b.closest('details'),control=panel?.querySelector('[data-grant-expiry]');if(!(control instanceof HTMLSelectElement))return;
    const expiry=control.value;
    const validUntil=expiry==='until'?UNTIL_REVOKED:expiry==='keep'&&valid?root.validUntil:now+Number(expiry)*86400000;
    if(!Number.isSafeInteger(validUntil)||validUntil<=now)return message('请选择有效授权期限');
    if(!window.confirm('确认只授权此目标列出的对象、操作范围及有效期？关键风险仍会单独确认。'))return;
    route='/goals/'+id+'/authorization';
    body={authorization:{id:g.authorizationRef,revision:(root?.revision??0)+1,goalId:g.id,goalRevision:g.revision,validFrom:now,validUntil,revokedAt:null,rules:rules.map(r=>({...r,mode:Array.from(panel.querySelectorAll('select')).find(el=>el.dataset.permissionRule===r.id)?.value??r.mode}))}};
  }
  else if(a==='goal-revoke'){
    const g=snapshot.goals.find(v=>v.id===b.dataset.id),root=g?.authorization;if(!root||root.revokedAt!==null||root.goalRevision!==g.revision)return;
    if(!window.confirm('撤销后将安全停止此目标的相关外部操作。已发生的操作不会撤回。'))return;
    route='/goals/'+id+'/authorization';body={authorization:{...root,revision:root.revision+1,revokedAt:Date.now()}};
  }
  else if(a==='model-retry'){route='/models/retry';body={lane:b.dataset.id};}
  else if(a==='goal-archive'){if(!window.confirm('停止后续触发并安全取消正在执行的工作？历史记录不会删除，已发生的外部操作不会撤回。'))return;route='/goals/'+id+'/archive';body={revision:Number(revision)};}
  else if(a==='goal-revise'){const g=snapshot.goals.find(v=>v.id===b.dataset.id);const current=g?.triggerSpec?.find(t=>t.kind==='interval');const raw=window.prompt('改为每隔多少分钟执行？填 0 表示仅手动触发。新计划将在当前运行结束后生效；原有每日或事件计划将被替换。',String(current?current.intervalMs/60000:0));if(raw===null)return;const interval=Number(raw);if(!Number.isInteger(interval)||interval<0||interval>43200){message('请输入 0 到 43200 分钟');return;}route='/goals/'+id+'/revise';body={revision:Number(revision),intervalMinutes:interval};}
  else if(a?.startsWith('goal-')){route='/goals/'+id+'/'+a.slice(5);body=a==='goal-run'?{requestId:crypto.randomUUID()}:{revision:Number(revision)};}
  else if(a?.startsWith('run-')){route='/runs/'+id+'/'+a.slice(4);body={revision:Number(revision)};}
  else if(a==='scope-approve'||a==='scope-reject'){route='/scope-requests/'+id+'/decision';body={approved:a==='scope-approve',rootRevision:Number(revision),mode:b.parentElement.querySelector('select')?.value};}
  else if(a==='approve'||a==='reject'){route='/approvals/'+id+'/decision';body={approved:a==='approve',operationKey:revision};}
  else if(a==='worker-retire'){if(!window.confirm('此工位停止接单，已有执行安全收尾；共享能力不会删除。'))return;route='/workers/'+id+'/retire';body={revision};}
  if(!route)return;b.disabled=true;try{await api(route,body);message('');await refresh(true);}catch(error){message(error.message);}finally{b.disabled=false;}
});
initChatComposer({
  api:(route,options)=>route==='/api/chat/attachment-limits'?api('/chat/attachment-limits'):api('/chat',JSON.parse(options.body)),
  showToast:message,appendPending:()=>null,onStart:()=>message(''),onComplete:()=>{void refresh(true);},onSettled:()=>{}
});
bindMemory(api,esc,message);
void refresh();setInterval(()=>void refresh(false),1500);
