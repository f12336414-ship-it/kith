import {officeStation,officeFurnishings} from './worker-office.js';
import {workerPortrait} from './worker-avatar.js';
import {ICONS} from './icons.js';

let selectedId;
function displayState(w){
  if(w.state!=='eligible')return w.state==='quarantined'?'unknown':'disabled';
  if(!w.capabilities.length)return 'unconfigured';
  return w.occupied>=w.capacity?'busy':'available';
}
function executions(snapshot,id){
  return snapshot.runs.flatMap(r=>(r.tasks??[]).flatMap(t=>(t.attempts??[]).filter(a=>a.workerId===id).map(a=>({runId:r.id,title:t.title,status:t.state,attempt:a.number,stopped:a.stopped,observation:a.observation}))));
}
export function renderOffice(snapshot,esc,chip,btn){
  const host=document.getElementById('worker-list');
  const workers=snapshot.workers??[],permanent=workers.filter(w=>w.lifecycle==='permanent'),temporary=workers.filter(w=>w.lifecycle==='temporary');
  const metrics=[['工位总数',workers.length],['长期工位',permanent.length],['临时协作者',temporary.length],['可分配',workers.filter(w=>displayState(w)==='available').length],['执行槽占用',workers.reduce((s,w)=>s+w.occupied,0)]];
  if(!workers.some(w=>w.id===selectedId))selectedId=permanent[0]?.id??temporary[0]?.id;
  const nameByRun=w=>executions(snapshot,w.id).filter(a=>!a.stopped);
  const seat=(w,i)=>officeStation({id:w.id,name:w.title,role:w.role,state:displayState(w),activeCount:w.occupied,maxConcurrency:w.capacity,runs:nameByRun(w)},i,selectedId===w.id);
  const summary='<div class="worker-summary" aria-label="工位概览">'+metrics.map(([l,n])=>'<div><strong>'+n+'</strong><span>'+l+'</span></div>').join('')+'</div>';
  const room='<div class="worker-office-room"><header class="office-room-head"><div><div class="office-kicker">KITH AI OFFICE</div><h3>团队办公室</h3></div><span>按安全与执行域收敛，跨能力任务按需装配临时协作者</span></header>'+officeFurnishings()+
    '<div class="office-floor"><div data-worker-list>'+permanent.map(seat).join('')+'</div>'+
    (!permanent.length?'<div class="candidate-empty"><span>'+ICONS.briefcase+'</span><strong>等待长期工位就绪</strong><p>配置模型和已验证能力；系统将按目标需要装配 Worker。</p><button type="button" class="btn" data-settings-open="engines">模型与连接</button></div>':'')+
    (temporary.length?'<div class="candidate-temp-seats"><p class="muted small">临时协作者 · '+temporary.length+'</p><div data-worker-list>'+temporary.map((w,i)=>seat(w,permanent.length+i)).join('')+'</div></div>':'')+
    '</div><div class="office-room-foot"><span class="muted small">工位是可复用的执行资源，不代表长期任务本身在线。</span></div></div>';
  const w=workers.find(w=>w.id===selectedId);
  const detail=w?'<header class="office-inspector-head">工位详情 <span class="muted">'+esc(w.lifecycle==='temporary'?'临时协作者':'长期工位')+'</span></header>'+
    '<div class="worker-detail"><div class="worker-card-head"><div class="worker-identity"><span class="worker-portrait">'+workerPortrait(w.id)+'</span><div><h3>'+esc(w.title)+'</h3><p>'+esc(w.role)+'</p></div></div>'+chip(w.state==='eligible'&&!w.capabilities.length?'能力暂不可用':w.state)+'</div>'+
    '<div class="worker-capacity"><strong>'+w.occupied+'/'+w.capacity+'</strong><span>当前执行槽占用</span></div><div class="worker-assigned"><h4>真实执行记录 <span class="worker-count">'+executions(snapshot,w.id).length+'</span></h4>'+
    (executions(snapshot,w.id).length?'<ul>'+executions(snapshot,w.id).slice(0,12).map(a=>'<li class="worker-run"><div><strong>'+esc(a.title)+'</strong>'+chip(a.status)+'</div><small>第 '+esc(a.attempt)+' 次 · '+(a.stopped?'已核实停止':'尚未核实停止')+'</small><button type="button" class="btn btn-sm" data-run-link="'+esc(a.runId)+'">查看执行记录</button></li>').join('')+'</ul>':'<p class="muted">暂无已登记的执行记录。</p>')+
    '</div><dl class="worker-facts"><div><dt>登记能力</dt><dd>'+esc(w.capabilities.join(' · ')||'等待能力验证')+'</dd></div>'+(w.resourceLocks?.length?'<div><dt>串行资源锁</dt><dd>'+esc(w.resourceLocks.join(' · '))+'</dd></div>':'')+'<div><dt>工位状态</dt><dd>'+esc(({eligible:'可接任务',draining:'回收中',quarantined:'已隔离',archived:'已归档'})[w.state]??w.state)+'</dd></div></dl>'+
    (w.state==='eligible'?'<div class="worker-card-actions row-actions">'+btn('下线并回收','worker-retire',w.id,w.revision)+'</div>':'')+'</div>':'<div class="office-detail-empty">'+ICONS.briefcase+'<strong>工位详情</strong><p>工位登记后可查看能力、分配与执行历史。</p></div>';
  host.innerHTML=summary+'<div class="worker-office-layout">'+room+'<aside id="worker-office-detail" class="office-inspector" aria-label="工位详情">'+detail+'</aside></div>';
  host.querySelectorAll('[data-worker-id]').forEach(el=>el.addEventListener('click',()=>{selectedId=el.getAttribute('data-worker-id');renderOffice(snapshot,esc,chip,btn);const replacement=host.querySelector('[data-worker-id="'+CSS.escape(selectedId)+'"]');if(replacement instanceof HTMLElement)replacement.focus();}));
}
