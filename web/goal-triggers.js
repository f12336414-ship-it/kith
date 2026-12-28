import { escapeHtml as esc } from './markdown.js';

const request=(api,url,method,data)=>api(url,{method,...(data===undefined?{}:{body:JSON.stringify(data)})});
const dateText=at=>at&&Number.isFinite(Date.parse(at))?new Date(at).toLocaleString('zh-CN'):'未记录';
const eventTypes={'comment.notification':'博客评论通知','social.interaction':'社交互动通知','auth.alert':'账号安全通知','email.inbound':'匹配关键词的新邮件'};
const stateText={active:'已启用',paused:'已暂停',disabled:'已停用',error:'运行异常'};
const minutes=sec=>Number.isFinite(sec)?Math.max(1,Math.round(sec/60)):'未知';
const pathFor=g=>'/api/workstreams/'+encodeURIComponent(g.scopeId.slice(3));

export function triggerPlanLabel(p){
  if(p.kind==='scheduled_task'&&p.scheduleLocalTime&&p.scheduleTimeZone)return `每天 ${p.scheduleLocalTime}（${p.scheduleTimeZone}）`;
  if(p.kind==='scheduled_task')return `按间隔每 ${minutes(p.intervalSec)} 分钟`;
  if(p.kind==='builtin_email')return `邮件巡检 · 每 ${minutes(p.intervalSec)} 分钟`;
  return `已有监控 · 每 ${minutes(p.intervalSec)} 分钟`;
}
function rows(plans,subs,editable,goalActive){
  return (plans.map(p=>`<li class="goal-trigger-row"><strong>${esc(p.name)}</strong>
    <span>${esc(triggerPlanLabel(p))} · ${esc(stateText[p.status]||'状态未知')}</span>
    <small>下次记录：${esc(dateText(p.nextRunAt))}</small>
    ${p.lastError?`<p class="goal-error">${esc(p.lastError)}</p>`:''}
    ${editable&&['scheduled_task','builtin_email'].includes(p.kind)?`<div class="row-actions">
      <button type="button" class="btn btn-sm" data-trigger-run="${esc(p.id)}" ${!goalActive||['paused','disabled'].includes(p.status)?'disabled':''}>${p.kind==='builtin_email'?'立即检查邮件':'立即请求推进'}</button>
      <button type="button" class="btn btn-sm" data-trigger-toggle="${esc(p.id)}" data-trigger-state="${esc(p.status)}">${['paused','disabled'].includes(p.status)?'启用':'暂停'}</button>
      <button type="button" class="btn btn-sm" data-trigger-delete="${esc(p.id)}">移除触发</button></div>`:''}</li>`).join(''))
    +subs.map(p=>`<li class="goal-trigger-row"><strong>事件订阅 · ${esc(eventTypes[p.eventType]||p.eventType)}</strong>
      <span>来源：${esc(p.source)}${p.platform?' · '+esc(p.platform):''} · ${p.enabled?'已登记':'已停用'}</span>
      ${p.matchPattern?`<small>匹配条件：${esc(p.matchPattern)}</small>`:''}
      <p class="muted small">收到对应的真实事件才会触发，不保证事件源已连接。</p>
      ${editable?`<button type="button" class="btn btn-sm" data-sub-delete="${esc(p.id)}">移除订阅</button>`: ''}</li>`).join('');
}

/** Real goal-owned triggers. The worker pool may never create these records. */
export function createGoalTriggerUi({api,showToast,onChanged}){
  let opening=0,mutating=false;
  const dialog=document.createElement('dialog');dialog.className='modal goal-trigger-dialog';
  dialog.setAttribute('aria-labelledby','goal-trigger-title');document.body.append(dialog);

  async function read(details,g){
    const body=details.querySelector('[data-trigger-body]');
    body.textContent='正在读取已登记的触发条件…';
    try{
      const r=await api(pathFor(g)+'/monitoring');
      if(!details.isConnected||!details.open)return;
      if(!Array.isArray(r.plans)||!Array.isArray(r.subscriptions))throw new Error('触发数据格式无效');
      const editable=['active','paused'].includes(g.status);
      body.innerHTML=`<p>触发条件属于这个长期目标。到达时间或收到实际事件后，由 Kith 协调并分配 Worker。</p>
        ${r.plans.length||r.subscriptions.length?`<ul class="goal-trigger-list">${rows(r.plans,r.subscriptions,editable,g.status==='active')}</ul>`:'<p class="muted">尚无已登记的触发条件。</p>'}
        ${editable?'<button type="button" class="btn btn-sm btn-primary" data-add-trigger>＋ 新增触发条件</button>':''}`;
      body.onclick=async e=>{
        const b=e.target instanceof Element?e.target.closest('button'):null;
        if(!(b instanceof HTMLButtonElement)||mutating)return;
        if(b.hasAttribute('data-add-trigger')){await openEditor(g);return;}
        if(!editable)return;
        let run;
        if(b.dataset.triggerRun)run=()=>request(api,pathFor(g)+'/plans/'+encodeURIComponent(b.dataset.triggerRun)+'/run','POST',{});
        if(b.dataset.triggerToggle){const next=['disabled','paused'].includes(b.dataset.triggerState)?'active':'paused';run=()=>request(api,pathFor(g)+'/plans/'+encodeURIComponent(b.dataset.triggerToggle),'PATCH',{status:next});}
        if(b.dataset.triggerDelete&&confirm('移除这个触发条件？正在执行的任务不会被取消。'))
          run=()=>request(api,pathFor(g)+'/plans/'+encodeURIComponent(b.dataset.triggerDelete),'DELETE');
        if(b.dataset.subDelete&&confirm('移除这个事件订阅？已经收到的事件不会被改写。'))
          run=()=>request(api,pathFor(g)+'/subscriptions/'+encodeURIComponent(b.dataset.subDelete),'DELETE');
        if(!run)return;
        mutating=true;b.disabled=true;
        try{const result=await run();if(result.deleted===false)throw new Error('触发条件不存在或未被移除');if(result.error)throw new Error(result.error);showToast?.(b.dataset.triggerRun?'已请求执行此触发，实际结果以运行记录为准。':'触发条件已更新');await onChanged?.();}
        catch(err){showToast?.(err.message);}
        finally{mutating=false;b.disabled=false;if(details.isConnected&&details.open)void read(details,g);}
      };
    }catch(err){if(details.isConnected&&details.open)body.textContent='无法读取触发条件：'+err.message;}
  }

  async function openEditor(g){
    const seq=++opening;
    let accounts=[];
    try{const r=await api('/api/emails');accounts=Array.isArray(r.accounts)?r.accounts.filter(a=>a.hasPassword===true).map(a=>({id:a.id,label:a.label,email:a.email})):[];}catch{}
    if(seq!==opening||dialog.open)return;
    const tz=Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';
    const fallback=g.next?.title||g.objective||g.title||'';
    dialog.innerHTML=`<div class="modal-head"><h2 id="goal-trigger-title">为目标设置触发条件</h2><button type="button" class="btn btn-sm" data-trigger-close>关闭</button></div>
      <form class="goal-trigger-form">
        <p><strong>${esc(g.title)}</strong></p>
        <label class="field">什么时候推进这个目标？<select name="kind">
          <option value="daily">每天固定时间</option><option value="mail">收到新邮件时（内置邮箱巡检）</option><option value="event">收到指定业务事件时</option></select></label>
        <div data-trigger-daily>
          <label class="field">每天时间<input type="time" name="time" value="09:00" required></label>
          <label class="field">时区<input name="timezone" value="${esc(tz)}" maxlength="80" required></label>
          <label class="field">到时要推进什么？<textarea name="target" maxlength="600" rows="3" required>${esc(fallback)}</textarea></label>
          <p class="muted small">已有当前阶段时由协调层按计划推进；没有阶段时使用这里的事项。不是直接承诺执行外部操作。</p>
        </div>
        <div data-trigger-mail hidden>
          <label class="field">已配置邮箱<select name="account">${accounts.map(a=>`<option value="${esc(a.id)}">${esc(a.label||a.email)} · ${esc(a.email)}</option>`).join('')}</select></label>
          <label class="field">每隔多少分钟检查<input type="number" name="interval" min="1" max="1440" value="5"></label>
          <p class="muted small">实际轮询；普通新邮件可唤醒协调层，低价值自动邮件可能只通知，已有业务订阅优先路由。不是所有邮件都会执行任务。首次建立基线不会重跑历史邮件。</p>
          ${accounts.length?'':'<p class="goal-error">尚无可用邮箱绑定。先在「模型与设置 → 邮箱绑定」完成配置。</p>'}
        </div>
        <div data-trigger-event hidden>
          <label class="field">事件类型<select name="event">${Object.entries(eventTypes).map(([v,t])=>`<option value="${esc(v)}">${esc(t)}</option>`).join('')}</select></label>
          <label class="field">平台（可选）<input name="platform" maxlength="60" placeholder="例如 x、csdn"></label>
          <label class="field" data-event-keyword>邮件关键词<input name="keyword" maxlength="160" placeholder="例如 面试通知"></label>
          <p class="muted small">此订阅只匹配已产生的邮件业务事件；关键词用于未被现有规则归类的邮件。必须有实际邮箱巡检源，不能保证所有新邮件或所有平台都产生此事件。</p>
        </div>
        <div role="status" class="goal-error" data-trigger-form-status></div>
        <div class="row-actions"><button class="btn" type="button" data-trigger-close>取消</button><button class="btn btn-primary" type="submit">保存触发条件</button></div>
      </form>`;
    const form=dialog.querySelector('form'),kind=/** @type {HTMLSelectElement} */ (form.querySelector('select[name=kind]')),event=/** @type {HTMLSelectElement} */ (form.querySelector('select[name=event]')),keyword=/** @type {HTMLInputElement} */ (form.querySelector('input[name=keyword]'));
    const submit=/** @type {HTMLButtonElement} */ (form.querySelector('button[type=submit]')),formStatus=form.querySelector('[data-trigger-form-status]');
    function sync(){
      for(const k of ['daily','mail','event']){
        const panel=/** @type {HTMLElement} */ (form.querySelector('[data-trigger-'+k+']'));panel.hidden=k!==kind.value;
        panel.querySelectorAll('input,select,textarea').forEach(el=>{if(el instanceof HTMLInputElement||el instanceof HTMLSelectElement||el instanceof HTMLTextAreaElement)el.disabled=panel.hidden;});
      }
      const custom=event.value==='email.inbound';keyword.required=custom&&kind.value==='event';
      form.querySelector('[data-event-keyword]').toggleAttribute('hidden',!custom);
      keyword.disabled=kind.value!=='event'||!custom;
      submit.disabled=kind.value==='mail'&&accounts.length===0;
    }
    kind.onchange=sync;event.onchange=sync;sync();
    dialog.querySelectorAll('[data-trigger-close]').forEach(b=>b.addEventListener('click',()=>dialog.close()));
    form.onsubmit=async e=>{
      e.preventDefault();if(mutating||submit.disabled)return;
      const f=new FormData(form),type=String(f.get('kind')),base=pathFor(g);
      let target,body;
      try{
        if(type==='daily'){
          const time=String(f.get('time')),timezone=String(f.get('timezone')).trim(),goal=String(f.get('target')).trim();
          if(!/^\d{2}:\d{2}$/.test(time)||!goal)throw new Error('请输入每日执行时间和事项。');
          new Intl.DateTimeFormat('zh-CN',{timeZone:timezone});
          target=base+'/plans';body={name:'定时推进目标',platform:'general',kind:'scheduled_task',target:goal,eventType:'schedule.due',intervalSec:86400,
            scheduleLocalTime:time,scheduleTimeZone:timezone,allowNetwork:false,status:'active'};
        }else if(type==='mail'){
          const account=accounts.find(a=>a.id===f.get('account'));
          if(!account)throw new Error('请选择真实的已绑定邮箱。');
          target=base+'/plans';body={name:'新邮件巡检 · '+(account.label||account.email),platform:'email',kind:'builtin_email',
            target:'builtin:email:'+account.id,eventType:'email.inbound',intervalSec:Number(f.get('interval'))*60,status:'active'};
        }else{
          const eventType=String(f.get('event')),pattern=String(f.get('keyword')||'').trim();
          if(eventType==='email.inbound'&&!pattern)throw new Error('请明确匹配的邮件关键词。');
          const literal=pattern.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
          target=base+'/subscriptions';body={source:'email',eventType,platform:String(f.get('platform')||'').trim()||undefined,
            ...(eventType==='email.inbound'?{matchPattern:literal}:{}),enabled:true};
        }
      }catch(err){formStatus.textContent=err.message;return;}
      mutating=true;submit.disabled=true;formStatus.textContent='';
      try{await request(api,target,'POST',body);dialog.close();showToast?.('触发条件已登记；实际进展以运行记录为准。');await onChanged?.();}
      catch(err){formStatus.textContent='未保存：'+err.message;}
      finally{mutating=false;submit.disabled=false;}
    };
    dialog.showModal();
  }
  return {bind(details,g){details.ontoggle=()=>{if(details.open)void read(details,g);};if(details.open)void read(details,g);}};
}
