const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const states={active:'跟进中',paused:'暂停',completed:'已完成',ready:'等待执行',running:'执行中',waiting:'等待条件',verifying:'待独立验收',succeeded:'已验收',failed:'未完成',cancelled:'已取消',eligible:'可用',draining:'回收中',quarantined:'已隔离',archived:'已归档'};
const blockers={dependencies:'等待上游成果',execution_stopping:'等待实际停止',effect_unverified:'外部回执待核实',approval:'等待审批',authorization:'等待目标授权恢复',authorization_missing:'等待目标授权生效',capability:'等待可用 Skill / MCP 能力',budget:'目标预算已达上限'};
let snapshot,view='chat',tab='once',loading=false,lastSnapshot='',lastChat='';
const btn=(text,action,id,revision='')=>`<button data-action="${esc(action)}" data-id="${esc(id)}" data-revision="${esc(revision)}">${esc(text)}</button>`;
const permissionChoice=(risk,mode,id)=>'<select data-permission-rule="'+esc(id)+'" '+(risk==='critical'?'disabled':'')+'><option value="automatic" '+(mode==='automatic'&&risk!=='critical'?'selected':'')+'>目标内自动</option><option value="notify" '+(mode==='notify'&&risk!=='critical'?'selected':'')+'>操作提醒</option><option value="approve" '+(mode==='approve'||risk==='critical'?'selected':'')+'>逐次确认</option></select>';
const budgetButton=(r,id,action)=>r.budget?'<p class="meta">模型步数 '+r.budget.chargedSteps+'/'+r.budget.policy.maxModelSteps+' · 生成 Token '+r.budget.chargedGeneratedTokens+'/'+r.budget.policy.maxGeneratedTokens+'</p>'+btn('调整本次预算',action,id,r.budget.version):'';
function goalAuthorization(g){if(!g.authorizationRef)return '';const now=Date.now(),root=g.authorization,valid=root&&root.goalRevision===g.revision&&root.revokedAt===null&&root.validFrom<=now&&root.validUntil>now;if(valid)return '<p class="meta">目标范围已授权 · '+new Date(root.validUntil).toLocaleDateString()+' 到期</p>';if(!g.authorizationProposal?.length)return '<p class="meta">待明确外部能力和目标范围</p>';return '<details open><summary>目标授权（仅需确认一次）</summary>'+g.authorizationProposal.map(r=>'<p>'+esc(r.capability)+' · '+esc(r.target)+' · '+esc(r.maxRisk)+' '+permissionChoice(r.maxRisk,r.mode,r.id)+'</p>').join('')+btn('授权本目标','goal-authorize',g.id,g.revision)+'</details>';}
function occurrenceBudget(g){const o=snapshot.occurrences.find(o=>o.goalId===g.id&&o.reason==='goal_budget_exhausted');return o?budgetButton(o,JSON.stringify([o.goalId,o.key]),'budget-occurrence'):'';}
const chip=s=>`<span class="chip">${esc(states[s]??s)}</span>`;
async function api(path='',body){
  const response=await fetch('/api/goal-runtime'+path,{method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  if(response.status===401||response.status===403)location.reload();
  const value=await response.json();
  if(!response.ok)throw Error(value.error??'状态已变化，请刷新');
  return value;
}
function message(text){$('notice').textContent=text;$('notice').hidden=!text;}
function render(){
  if(!snapshot)return;
  $('status').textContent=snapshot.stopped?'调度已急停':snapshot.mode==='active'?'目标调度运行':'候选调度运行';
  if(snapshot.models&&!snapshot.models.chat.configured)$('status').textContent+=' · 对话模型待配置';
  if(snapshot.models&&!snapshot.models.task.configured)$('status').textContent+=' · 任务模型待配置';
  if(snapshot.memory?.enabled&&snapshot.memory.blocked)$('status').textContent+=' · 记忆数据集待核实';
  else if(snapshot.memory?.enabled&&snapshot.memory.counts.pending)$('status').textContent+=' · 记忆待同步 '+snapshot.memory.counts.pending;
  $('emergency').textContent=snapshot.stopped?'解除急停':'急停';
  $('task-panel').hidden=view!=='tasks';$('worker-panel').hidden=view!=='workers';$('chat-panel').hidden=view!=='chat';
  $('heading').textContent=view==='chat'?'对话':view==='tasks'?'任务':'Work 工位';
  $('approvals').innerHTML=snapshot.approvals.map(a=>`<article class="card approval"><div class="card-head"><strong>需要你决定 · ${esc(a.risk)}</strong>${chip('待审批')}</div><p>${esc(a.capability)} · ${esc(a.target)}</p><details><summary>具体操作</summary><pre>${esc(a.preview)}</pre></details><div class="actions">${btn('同意本次','approve',a.id,a.operationKey)}${btn('拒绝','reject',a.id,a.operationKey)}</div></article>`).join('');
  for(const q of snapshot.scopeRequests??[]){$('approvals').insertAdjacentHTML('beforeend','<article class="card approval"><div class="card-head"><strong>需要扩大目标授权 · '+esc(q.risk)+'</strong></div><p>'+esc(q.capability)+' · '+esc(q.target)+'</p><details><summary>具体范围</summary><pre>'+esc(q.preview)+'</pre></details><div class="actions">'+permissionChoice(q.risk,q.risk==='low'?'automatic':q.risk==='medium'?'notify':'approve',q.id)+btn('允许此范围','scope-approve',q.id,q.rootRevision)+btn('拒绝','scope-reject',q.id,q.rootRevision)+'</div></article>');}
  const goals=snapshot.goals.filter(g=>g.kind===tab);
  $('task-list').innerHTML=tab==='runs'?snapshot.runs.map(r=>`<article class="card"><div class="card-head"><strong>${esc(r.title)}</strong>${chip(r.state)}</div><p class="meta">${r.accepted?'业务目标已验收':'业务目标未验收'} · ${r.tasks.filter(t=>t.accepted).length}/${r.tasks.length} 项已验收</p>
  ${r.tasks.some(t=>t.blocker==='budget')||r.verifications?.some(v=>v.reason==='goal_budget_exhausted')?budgetButton(r,r.id,'budget-run'):''}
  ${r.state==='active'||r.state==='verifying'?`<div class="actions">${btn(r.mode==='paused'?'恢复执行':'暂停执行',r.mode==='paused'?'run-resume':'run-pause',r.id,r.revision)}${btn('取消执行','run-cancel',r.id,r.revision)}</div>`:''}
  <details><summary>执行步骤与实际回执</summary>${r.tasks.map(t=>`<div class="meta"><strong>${esc(t.title)}</strong> ${chip(t.state)} ${esc(blockers[t.blocker]??'')}${(t.incidents??[]).map(i=>'<p class="meta">问题记录：'+esc(i.suspectedLayer)+' · '+esc(i.state)+' · '+esc(i.evidence.code)+'</p>').join('')}${(t.artifacts??[]).map(a=>'<p><a target="_blank" rel="noopener" href="/api/goal-runtime/browser-artifacts/'+encodeURIComponent(a.id)+'">查看本次截图</a> · '+esc(a.target)+'</p>').join('')}${t.attempts.map(a=>`<p>${esc(a.workerId)} · 第 ${a.number} 次 · ${a.stopped?'执行已停止':'停止未核实'}</p>${a.observation?`<pre>${esc(a.observation)}</pre>`:''}`).join('')}</div>`).join('')}</details></article>`).join(''):goals.map(g=>`<article class="card"><div class="card-head"><strong>${esc(g.title)}</strong>${chip(g.state)}</div><p>${esc(g.objective)}</p><div class="meta">${snapshot.runs.filter(r=>r.goalId===g.id).length} 次执行 · ${esc(snapshot.occurrences.find(o=>o.goalId===g.id)?.reason==='goal_budget_exhausted'?'目标预算已达上限':snapshot.occurrences.find(o=>o.goalId===g.id)?.reason??'')}</div><div class="actions">${g.state==='active'||g.state==='paused'?btn(g.state==='paused'?'恢复目标':'暂停目标',g.state==='paused'?'goal-resume':'goal-pause',g.id,g.revision):''}${g.kind==='recurring'&&g.state==='active'?btn('执行一次','goal-run',g.id):''}${goalAuthorization(g)}${occurrenceBudget(g)}</div></article>`).join('');
  if(!$('task-list').innerHTML)$('task-list').innerHTML='<p class="muted">暂时没有记录。</p>';
  $('worker-list').innerHTML=snapshot.workers.map(w=>`<article class="card"><div class="card-head"><strong>${esc(w.title)}</strong>${chip(w.state==='eligible'&&!w.capabilities.length?'能力暂不可用':w.state)}</div><p class="meta">${w.lifecycle==='temporary'?'临时协作者':'长期协作者'} · ${esc(w.role)}</p><progress value="${w.occupied}" max="${w.capacity}"></progress><p>${w.occupied}/${w.capacity} 工位占用</p><details><summary>已登记能力（${w.capabilities.length}）</summary><p>${esc(w.capabilities.join(' · '))}</p>${w.state==='eligible'?btn('下线并回收','worker-retire',w.id,w.revision):''}</details></article>`).join('')||'<p class="muted">没有已登记工位。候选模式需要在配置中选择已验证 API 模型。</p>';
  if(snapshot.skills?.length)$('worker-list').insertAdjacentHTML('beforeend','<article class="card"><details><summary>全局 Skill 池（'+snapshot.skills.length+' 个版本）</summary>'+snapshot.skills.map(s=>'<p>'+esc(s.id)+' · '+esc(s.state)+' · '+esc(s.reviewReason??'')+'</p>').join('')+'</details></article>');
}
async function refresh(){if(loading)return;loading=true;try{snapshot=await api();const json=JSON.stringify(snapshot);if(json!==lastSnapshot){lastSnapshot=json;render();}if(view==='chat'){const data=await api('/chat');const history=JSON.stringify(data);if(history!==lastChat){lastChat=history;$('chat-history').innerHTML=data.messages.map(m=>`<article class="message ${esc(m.role)}"><small>${m.role==='user'?'你':'Kith'}</small><p>${esc(m.text)}</p></article>`).join('');}}}catch(e){message(e.message);}finally{loading=false;}}
$('new-goal').kind.addEventListener('change',e=>{$('interval-label').hidden=e.target.value!=='recurring';});
$('new-goal').addEventListener('submit',async e=>{
  e.preventDefault();const f=new FormData(e.target),objective=String(f.get('objective')).trim(),kind=String(f.get('kind')),interval=Number(f.get('interval'));
  const goal={kind,title:objective.slice(0,100),objective,acceptance:[String(f.get('acceptance')).trim()||'完成目标并提供可核实的结果'],constraints:[],authorizationRef:null,requiredCapabilities:['goal.compute'],triggerSpec:kind==='once'?null:[{id:'manual',kind:'manual',overlap:'queue'},...(interval>=1?[{id:'schedule',kind:'interval',startAt:Date.now(),intervalMs:interval*60000,overlap:'queue'}]:[])]};
  try{await api('/goals',{goal});e.target.reset();$('interval-label').hidden=true;message('已登记目标');tab=kind;await refresh();}catch(error){message(error.message);}
});
document.addEventListener('click',async e=>{
  const b=e.target.closest('button');if(!b||!snapshot)return;
  if(b.dataset.tab){tab=b.dataset.tab;document.querySelectorAll('[data-tab]').forEach(x=>x.setAttribute('aria-pressed',String(x.dataset.tab===tab)));render();return;}
  if(b.dataset.view){view=b.dataset.view;document.querySelectorAll('[data-view]').forEach(x=>x.setAttribute('aria-pressed',String(x.dataset.view===view)));render();void refresh();return;}
  const a=b.dataset.action,id=encodeURIComponent(b.dataset.id??''),revision=b.dataset.revision;let route,body;
  if(b.id==='emergency'){route='/emergency-stop';body={stopped:!snapshot.stopped};}
  else if(a==='budget-run'||a==='budget-occurrence'){let run;if(a==='budget-run')run=snapshot.runs.find(r=>r.id===b.dataset.id);else{const [g,k]=JSON.parse(b.dataset.id);const o=snapshot.occurrences.find(o=>o.goalId===g&&o.key===k);if(o)run={...o,goalRevision:o.goalRevision};}const u=run?.budget;if(!u)return;
    if(!window.confirm('将本次目标的模型步数、生成 Token 和执行时限上限增加一倍？'))return;
    route='/extend-budget';body={scope:{goalId:run.goalId,revision:run.goalRevision,key:run.key},version:u.version,policy:{maxModelSteps:Math.min(4096,u.policy.maxModelSteps*2),maxGeneratedTokens:Math.min(16777216,u.policy.maxGeneratedTokens*2),maxWallMs:Math.min(2592000000,u.policy.maxWallMs*2)}};}
  else if(a==='goal-authorize'){const g=snapshot.goals.find(v=>v.id===b.dataset.id);if(!g?.authorizationProposal?.length)return;
    if(!window.confirm('确认只授权此目标列出的对象和操作范围？关键风险仍会单独提醒。'))return;
    route='/goals/'+id+'/authorization';const now=Date.now();body={authorization:{id:g.authorizationRef,revision:(g.authorization?.revision??0)+1,goalId:g.id,goalRevision:g.revision,validFrom:now,validUntil:now+(g.kind==='recurring'?30:1)*86400000,revokedAt:null,rules:g.authorizationProposal.map(r=>({...r,mode:r.maxRisk==='critical'?'approve':Array.from(b.closest('details').querySelectorAll('select')).find(el=>el.dataset.permissionRule===r.id)?.value??r.mode}))}};}
  else if(a?.startsWith('goal-')){route='/goals/'+id+'/'+a.slice(5);body=a==='goal-run'?{requestId:crypto.randomUUID()}:{revision:Number(revision)};}
  else if(a?.startsWith('run-')){route='/runs/'+id+'/'+a.slice(4);body={revision:Number(revision)};}
  else if(a==='scope-approve'||a==='scope-reject'){route='/scope-requests/'+id+'/decision';body={approved:a==='scope-approve',rootRevision:Number(revision),mode:b.parentElement.querySelector('select')?.value};}
  else if(a==='approve'||a==='reject'){route='/approvals/'+id+'/decision';body={approved:a==='approve',operationKey:revision};}
  else if(a==='worker-retire'){if(!window.confirm('此工位停止接单，已有执行安全收尾；共享能力不会删除。'))return;route='/workers/'+id+'/retire';body={revision};}
  if(!route)return;b.disabled=true;try{await api(route,body);message('');await refresh();}catch(error){message(error.message);}finally{b.disabled=false;}
});
void refresh();setInterval(refresh,1500);

$('chat-form').addEventListener('submit',async e=>{e.preventDefault();const input=e.target.querySelector('textarea'),text=input.value.trim();if(!text)return;
  try{await api('/chat',{requestId:crypto.randomUUID(),text});input.value='';await refresh();}catch(error){message(error.message);}
});
