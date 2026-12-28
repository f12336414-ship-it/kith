import {escapeHtml as esc} from './markdown.js';
import {workerPortrait} from './worker-avatar.js';

const kinds={trigger:'触发',queued:'排队',assigned:'分配',started:'开始',approval:'审批',execution:'执行',external_action:'外部动作',verification:'核验',retry:'重试',result:'结果',status:'状态'};
const statuses={queued:'排队中',pending:'待处理',running:'进行中',started:'已开始',assigned:'已分配',waiting_approval:'待确认',
  approved:'已批准',denied:'已拒绝',rejected:'已拒绝',expired:'已失效',cancelled:'已取消',done:'已结束',completed:'已完成',
  failed:'失败',blocked:'受阻',incomplete:'未完成',needs_human_check:'待人工核验',needs_review:'待核对',uncertain:'结果不明',
  confirmed:'已确认',failed_safe:'确认未产生副作用',reserved:'已预留',interrupted:'已中断',verified:'已核验',deduplicated:'已去重',
  registered:'已登记',active:'已启用',dispatched:'已派发',accepted:'已受理',receipt_only:'执行回执',trusted_external_receipts:'可信外部回执',
  recorded:'已记录',unknown:'未知',retry:'重试',ready:'等待推进',skipped:'已跳过',error:'异常',submitted:'已提交',stale:'已失效',observed:'已观察',needs_check:'待人工核对',allowed:'已放行',allow:'已放行',deny:'已拒绝'};
export const timelineStatus=s=>statuses[s]||'状态待核实';
export const verificationText={
  pending:'尚无最终执行回执。',receipt_only:'已有执行回执；不代表外部业务结果已经验收。',
  trusted_external_receipts:'已有可信外部回执；仍不等于整个业务目标已验收。',
  needs_review:'需要核对实际证据；不会把未知结果当作成功。',
  failed:'这次执行未取得完成结果。',cancelled:'这次执行已取消，已发生的操作不会自动撤回。',
};
const waiting={worker_unconfigured:'暂无符合条件的可分配执行者。',worker_capacity:'符合条件的执行者暂无空闲槽位。',scheduler_stopped:'调度已暂停。'};
const sources={task:'任务记录',worker_run:'执行者分配台账',event:'事件台账',approval:'审批记录',action:'外部动作台账',verification:'人工/适配器核验',permission:'权限决策',trace:'受控轨迹',checkpoint:'执行检查点',mission:'计划记录'};
const relations={parent:'来源任务',retry_of:'前一次执行',child:'后续任务',related_attempt:'同一计划的其他尝试'};
const clock=at=>typeof at==='string'&&Number.isFinite(Date.parse(at))?new Date(at).toLocaleString('zh-CN',{hour12:false}):'时间未记录';

function workerButton(w){
  return w?.id?`<button type="button" class="timeline-worker btn" data-timeline-worker="${esc(w.id)}">${workerPortrait(w.id,'sm')}<span><strong>${esc(w.name||'AI 执行者')}</strong><small>AI Worker${w.revision!==undefined?' · 配置版本 '+esc(w.revision):''}</small></span></button>`:'';
}
function timelineBody({task,entries,relatedTasks,truncated}){
  const result=task.result;
  const verdict=result?verificationText[result.verification]||'核验状态未知。':'尚无最终执行回执。';
  const sourceCounts=new Map();for(const e of entries){const type=sources[e.source]||'其他记录';sourceCounts.set(type,(sourceCounts.get(type)||0)+1);}
  return `<section class="timeline-intro">
    <div class="timeline-heading"><div><span class="eyebrow">本次任务</span><h2>${esc(task.title||'未命名任务')}</h2></div><span class="status-badge" data-task-status="${esc(task.status)}">${esc(timelineStatus(task.status))}</span></div>
    ${task.worker?`<small class="muted">${task.live?'当前运行中的分配记录':'已保存的分配记录（不代表正在运行）'}</small>${workerButton(task.worker)}`:'<p class="timeline-unassigned">尚无已记录的 Worker 分配。</p>'}
    ${task.waitingReason?`<p class="timeline-wait">${esc(waiting[task.waitingReason]||'等待协调层处理。')}</p>`:''}
    <div class="timeline-dates"><span>创建：${esc(clock(task.createdAt))}</span><span>更新：${esc(clock(task.updatedAt))}</span></div>
    <div class="row-actions">${task.goalId?`<button type="button" class="btn btn-sm" data-timeline-goal="${esc(task.goalId)}">查看所属目标</button>`:''}
      ${task.status==='waiting_approval'?'<button type="button" class="btn btn-primary btn-sm" data-timeline-approvals>查看待确认事项</button>':''}</div>
  </section>
  <section class="timeline-verdict" data-verification="${esc(result?.verification||'pending')}" aria-label="本次执行结果">
    <h3>执行结果与证据</h3><p>${esc(result?.summary||verdict)}</p>
    ${result?.verification==='needs_review'?'<small>不会把未知结果当作成功。</small>':''}
    ${result?.reportedOutcome?`<small>执行报告：${esc(timelineStatus(result.reportedOutcome))}</small>`:''}
    ${result?.finishedAt?`<small>回执时间：${esc(clock(result.finishedAt))}</small>`:''}
    ${Number.isFinite(result?.externalActions)?`<small>已记录外部动作：${esc(result.externalActions)} 项</small>`:''}
    ${result?.artifactAvailable?'<small>有记录的产物，可通过所属目标中的产出记录查看。</small>':''}
  </section>
  <section class="timeline-events" aria-label="实际任务轨迹"><div class="timeline-section-heading"><h3>任务轨迹</h3><small>仅记录可核对的状态及时间</small></div>
    ${entries.length?`<ol class="timeline-list">${entries.map(e=>`<li class="timeline-event" data-timeline-kind="${esc(e.kind)}">
      <span class="timeline-marker" aria-hidden="true"></span><div class="timeline-event-content">
        <div class="timeline-event-head"><strong>${esc(kinds[e.kind]||'记录')}</strong><span class="status-badge subtle">${esc(timelineStatus(e.status))}</span><time ${e.at&&Number.isFinite(Date.parse(e.at))?`datetime="${esc(e.at)}"`:''}>${esc(clock(e.at))}</time></div>
        <p>${esc(e.label||'已有记录，详情不可用。')}${Number.isFinite(e.count)?' · '+esc(e.count)+' 项':''}</p>${workerButton(e.worker)}
      </div></li>`).join('')}</ol>`:'<p class="muted">没有可核对的轨迹记录。</p>'}
    ${truncated?'<p class="muted">仅显示有界的追踪记录，较早或不可用的记录未全部列出。</p>':''}
  </section>
  ${relatedTasks?.length?`<section class="timeline-related"><h3>关联执行</h3><ul>${relatedTasks.map(r=>`<li><button type="button" class="btn timeline-related-btn" data-timeline-task="${esc(r.id)}"><span>${esc(relations[r.relation]||'关联任务')} · ${esc(r.title||'任务')}</span><span class="status-badge subtle">${esc(timelineStatus(r.status))}</span></button></li>`).join('')}</ul></section>`:''}
  <details class="timeline-audit"><summary>记录说明与标识</summary><p>任务轨迹展示已保存的结构化事实，不显示模型思考、工具正文、凭据或外部地址。缺失的旧记录不会被补造。</p><dl><dt>任务 ID</dt><dd>${esc(task.id)}</dd><dt>作用域</dt><dd>${esc(task.scopeId||'未记录')}</dd><dt>任务类型</dt><dd>${esc(task.kind||'未知')}</dd><dt>本页依据</dt><dd>${sourceCounts.size?esc([...sourceCounts].map(([s,n])=>s+' '+n+' 条').join('、')):'没有可核对的来源'}</dd></dl>
  </details>`;
}

/** A single owner timeline for every entry point. Race-safe refresh stores no raw logs. */
export function createTaskTimeline({api,openGoal,openWorker,openDecisions,showToast}){
  const dialog=document.createElement('dialog');dialog.id='task-timeline-dialog';dialog.className='modal task-timeline-dialog';
  dialog.setAttribute('aria-labelledby','timeline-dialog-title');
  dialog.innerHTML='<header class="modal-head timeline-modal-head"><div><p class="eyebrow">工作记录</p><h2 id="timeline-dialog-title">任务追踪</h2></div><div class="row-actions"><button type="button" class="btn btn-sm hidden" data-timeline-back>返回上一任务</button><button type="button" class="btn btn-sm" data-timeline-refresh>刷新</button><button type="button" class="btn" data-timeline-close autofocus>关闭</button></div></header><div class="timeline-scroll"><div role="status" aria-atomic="true" class="timeline-status"></div><div data-timeline-body></div></div>';
  document.body.append(dialog);
  const body=dialog.querySelector('[data-timeline-body]'),message=dialog.querySelector('.timeline-status');
  const scroll=dialog.querySelector('.timeline-scroll'),close=/** @type {HTMLButtonElement} */ (dialog.querySelector('[data-timeline-close]'));
  const refreshButton=/** @type {HTMLButtonElement} */ (dialog.querySelector('[data-timeline-refresh]')),back=/** @type {HTMLButtonElement} */ (dialog.querySelector('[data-timeline-back]'));
  let taskId=null,gen=0,timer,poll,opener=null,openerKey=null,navigating=false,trail=[],lastSignature='';
  const linkAttrs=['data-goal-task','data-run-trace','data-worker-trace','data-trace','data-expand-trace','data-jump-trace','data-chat-task-link','data-task-link'];
  function select(id,{remember=false}={}){
    if(!id||typeof id!=='string')return;
    if(remember&&taskId&&taskId!==id)trail.push(taskId);
    taskId=id;lastSignature='';gen++;
    back.classList.toggle('hidden',trail.length===0);body.replaceChildren();scroll.scrollTop=0;
    message.textContent='正在读取任务记录…';
    void refresh();
  }
  function keyOf(el){
    if(!(el instanceof HTMLElement))return '';
    for(const attr of ['data-timeline-worker','data-timeline-goal','data-timeline-task','data-timeline-approvals'])
      if(el.hasAttribute(attr))return attr+'|'+(el.getAttribute(attr)||'');
    return el.matches('summary')?'summary':'';
  }
  async function refresh(){
    if(!dialog.open||!taskId||document.hidden)return;
    const id=taskId,seq=++gen;refreshButton.disabled=true;
    try{
      const data=await api('/api/tasks/'+encodeURIComponent(id)+'/timeline');
      if(seq!==gen||id!==taskId||!dialog.open)return;
      if(data.task?.id!==id||!Array.isArray(data.entries))throw new Error('任务追踪数据格式无效');
      const signature=JSON.stringify(data);
      if(signature===lastSignature){message.textContent='';return;}
      const focused=body.contains(document.activeElement)?keyOf(document.activeElement):'';
      const previouslyOpen=body.querySelector('.timeline-audit')?.hasAttribute('open');
      const offset=scroll.scrollTop;
      body.innerHTML=timelineBody(data);
      if(previouslyOpen)body.querySelector('.timeline-audit')?.setAttribute('open','');
      scroll.scrollTop=offset;
      if(focused){const found=[...body.querySelectorAll('button,summary')].find(el=>keyOf(el)===focused);if(found instanceof HTMLElement)found.focus({preventScroll:true});}
      lastSignature=signature;message.textContent='';
    }catch(err){if(seq===gen&&id===taskId&&dialog.open){
      lastSignature='';body.replaceChildren();message.textContent='无法读取当前任务：'+err.message+'。没有显示其他任务或陈旧状态。';
    }}finally{if(seq===gen)refreshButton.disabled=false;}
  }
  function schedule(id){
    if(!dialog.open||!taskId||(id&&id!==taskId))return;
    clearTimeout(timer);timer=setTimeout(()=>void refresh(),130);
  }
  function closeForNavigation(fn){navigating=true;dismiss();fn?.();}
  body.addEventListener('click',e=>{
    const b=e.target instanceof Element?e.target.closest('button'):null;if(!(b instanceof HTMLButtonElement))return;
    if(b.dataset.timelineTask)select(b.dataset.timelineTask,{remember:true});
    else if(b.dataset.timelineGoal)closeForNavigation(()=>openGoal?.(b.dataset.timelineGoal));
    else if(b.dataset.timelineWorker)closeForNavigation(()=>openWorker?.(b.dataset.timelineWorker));
    else if(b.hasAttribute('data-timeline-approvals'))closeForNavigation(()=>openDecisions?.());
  });
  function dismiss(){
    if(!dialog.open)return;
    dialog.close();finishClose();
  }
  close.addEventListener('click',dismiss);refreshButton.addEventListener('click',()=>void refresh());
  back.addEventListener('click',()=>{const prev=trail.pop();if(prev)select(prev);});
  dialog.addEventListener('cancel',e=>{e.preventDefault();dismiss();});
  dialog.addEventListener('close',()=>{if(!dialog.open&&taskId)finishClose();});
  function finishClose(){
    gen++;clearTimeout(timer);clearInterval(poll);taskId=null;trail=[];lastSignature='';
    let target=opener;opener=null;
    if(!navigating){
      if(!(target instanceof HTMLElement&&target.isConnected&&target.getClientRects().length&&!target.closest('[inert]'))&&openerKey){
        target=[...document.querySelectorAll('.view.active button')].find(b=>b.getAttribute(openerKey.attr)===openerKey.value&&b.getClientRects().length&&!b.closest('[inert]'));
      }
      if(target instanceof HTMLElement&&target.isConnected&&target.getClientRects().length&&!target.closest('[inert]'))target.focus({preventScroll:true});
      else {const heading=document.querySelector('.view.active .page-head h2')||document.getElementById('chat-input');if(heading instanceof HTMLElement){if(!(heading instanceof HTMLTextAreaElement))heading.tabIndex=-1;heading.focus({preventScroll:true});}}
    }
    openerKey=null;navigating=false;
  }
  return {open(id,source){
    if(!id){showToast?.('没有可追踪的任务标识。');return;}
    if(!dialog.open){
      opener=source instanceof HTMLElement?source:document.activeElement;
      const attr=linkAttrs.find(a=>opener instanceof HTMLElement&&opener.hasAttribute(a));
      openerKey=attr?{attr,value:opener.getAttribute(attr)}:null;trail=[];navigating=false;dialog.showModal();close.focus();
      clearInterval(poll);poll=setInterval(()=>void refresh(),5000);
    }
    select(String(id),{remember:dialog.open&&Boolean(taskId)});
  },schedule,refresh};
}
