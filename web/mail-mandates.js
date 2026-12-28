import {escapeHtml as esc} from './markdown.js';

const url='/api/mail-mandates';
export const postPermission=(api,url,value)=>api(url,{method:'POST',body:JSON.stringify(value)});
export const option=(v,label,active)=>`<option value="${esc(v)}" ${v===active?'selected':''}>${esc(label)}</option>`;
export const mailScopes=workstreams=>[['main','主对话'],...workstreams.filter(w=>w.status==='active'&&w.slug!=='discovery').map(w=>['ws:'+w.slug,w.title||w.slug])];
const days=['一','二','三','四','五','六','日'];
const hhmm=m=>String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0');
const minuteOf=time=>{const [h,m]=time.split(':').map(Number);return h*60+m;};
const localDate=date=>new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,16);
const stamp=value=>new Date(value).toLocaleString('zh-CN',{hourCycle:'h23'});
const mailTitle=m=>m.goal?.trim()||'发送邮件';
const recipientsText=m=>m.recipients.join('、');
const dayText=weekdays=>weekdays.length===7?'每天':weekdays.join(',')==='1,2,3,4,5'?'工作日':weekdays.map(n=>'周'+days[n-1]).join('、');

export function draftMailGoal(text){
  const value=String(text).trim().slice(0,500);
  // This is an editable suggestion, never a semantic interpretation or an authorization.
  const stopHint=/(?:先别|停止|暂停|禁止|不要|不再|取消|不许|别再|do not|don't|never).{0,180}(?:发(?:送)?邮件|发信|send|email)/iu.test(value);
  const explicitSend=!stopHint&&/(?:发(?:送)?(?:一封|个)?邮件|邮件.{0,12}(?:发给|发送)|发送.{0,20}@|寄(?:送)?邮件|\bsend\b.{0,40}\b(?:mail|email)\b)/iu.test(value);
  const found=value.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu)||[];
  return {goal:value,explicitSend,recipients:[...new Set(found)],...(stopHint?{stopHint:true}:{})};
}

export function mailMandateSummary(s,scopes=new Map()){
  const review=(s.softCriteria?.length||0)>0;
  return `<dl class="goal-summary">
    <dt>交给 Kith 的事</dt><dd>${esc(mailTitle(s))}</dd>
    <dt>只能代谁发</dt><dd>${esc(s.sender)}</dd>
    <dt>只能发给</dt><dd>${esc(recipientsText(s))}<small>包括抄送、密送和回复地址。</small></dd>
    <dt>什么时候可以做</dt><dd>${esc(dayText(s.weekdays))} ${hhmm(s.startMinute)}–${hhmm(s.endMinute)}（${esc(s.timeZone)}），每天最多 ${esc(s.dailyLimit)} 封</dd>
    <dt>授权截止</dt><dd>${esc(stamp(s.expiresAt))}</dd>
    <dt>怎样做</dt><dd>${review?'每封先给我确认':'满足以上全部条件时，可以直接发'} ${s.softCriteria?.length?'<small>'+s.softCriteria.map(esc).join('；')+'</small>':''}</dd>
    <dt>在哪里生效</dt><dd>${esc(scopes.get(s.scopeId)||s.scopeId)}</dd>
  </dl><p>仅限受控纯邮件，不含附件；目标描述不能自动证明邮件正文符合你的意图。授权不是定时任务，也无法撤回已经交给邮件服务商的邮件。</p>`;
}

export function renderMailMandates(root,{api,emails=[],workstreams=[],emailsError,openChat,openLimits}){
  const scopes=new Map(mailScopes(workstreams)),zone=Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';
  root.innerHTML=`<section class="goal-intro">
      <h2>想交给 Kith 做什么？</h2><p>告诉我目标，然后一起确认允许的边界。请不要把密码或密钥写进目标。</p>
      <form data-goal-intake>
        <textarea name="goal" required maxlength="500" rows="3" placeholder="例如：以后给 team@example.test 发邮件，汇报项目进展。"></textarea>
        <div class="goal-actions"><button class="btn btn-primary" type="submit">准备授权草稿</button><button type="button" class="btn" data-discuss>先聊聊</button></div>
      </form><p data-intake-message role="status"></p>
      <small>目前可长期授权的是受控发邮件。其他事情可以先交给 Kith 规划，需要写入或外发时逐次确认；没有底层工具的长期自动开关。</small>
    </section>
    <section data-draft hidden></section>
    <div class="goal-heading"><h3>交给 Kith 的事</h3><button class="btn btn-sm" type="button" data-goals-reload>刷新</button></div>
    <div data-list aria-live="polite">正在读取…</div><p data-status role="status"></p>`;
  const $=s=>root.querySelector(s),draftRoot=$('[data-draft]'),list=$('[data-list]'),status=$('[data-status]'),intake=$('[data-goal-intake]');
  let revision=0,generation=0;
  const invalidate=()=>{revision++;draftRoot.querySelector('[data-preview]')?.replaceChildren();};
  function discuss(){const text=intake.elements.goal.value.trim();if(text)openChat?.(text,{verbatim:Boolean(draftMailGoal(text).stopHint)});}
  $('[data-discuss]').onclick=discuss;
  intake.oninput=()=>{revision++;draftRoot.hidden=true;draftRoot.replaceChildren();$('[data-intake-message]').textContent='';};
  intake.onsubmit=e=>{
    e.preventDefault();
    const suggested=draftMailGoal(intake.elements.goal.value);
    if(!suggested.goal)return;
    if(suggested.explicitSend){openDraft(suggested);return;}
    draftRoot.hidden=true;draftRoot.replaceChildren();revision++;
    if(suggested.stopHint){
      const hint=$('[data-intake-message]');
      hint.innerHTML='这听起来是想停止或收紧发信，不应创建新授权。 <button class="btn btn-sm" type="button" data-open-limits>查看暂停与限制</button>';
      hint.querySelector('[data-open-limits]').onclick=()=>openLimits?.();return;
    }
    const hint=$('[data-intake-message]');
    hint.innerHTML='这个目标还没有可直接签发的受控执行方式。你可以在主对话中讨论，并按实际操作逐次确认。 <button type="button" class="btn btn-sm" data-as-email>如果是代发邮件，继续准备邮件草稿</button>';
    hint.querySelector('[data-as-email]').onclick=()=>openDraft(suggested);
  };
  function openDraft(suggested){
    revision++;draftRoot.hidden=false;
    $('[data-intake-message]').textContent='';
    const expires=localDate(new Date(Date.now()+86400000));
    draftRoot.innerHTML=`<article class="goal-card goal-draft">
      <div class="goal-heading"><strong>先确认这个目标的边界</strong><button type="button" class="btn btn-sm" data-cancel-draft>取消</button></div>
      <form data-create>
        <strong>${esc(suggested.goal)}</strong><input type="hidden" name="goal" value="${esc(suggested.goal)}">
        ${emails.length===1?`<p>用 ${esc(emails[0].email)} 代发（当前绑定的唯一邮箱）</p><input type="hidden" name="accountId" value="${esc(emails[0].id)}">`:`<label>用哪个邮箱<select name="accountId" required><option value="">请选择</option>${emails.map(a=>option(a.id,a.email,'')).join('')}</select></label>`}
        <label>可以发给谁<textarea name="recipients" required rows="2" maxlength="12000">${esc(suggested.recipients.join(', '))}</textarea></label>
        <label>怎么做<select name="sendMode"><option value="review">每封先让我确认</option><option value="automatic">满足授权卡的边界可以直接发</option></select></label>
        <details data-edit-boundaries><summary data-boundary-summary>调整边界 · 默认工作日 08:00–17:00、每天 1 封、主对话</summary>
          <div class="goal-fields">
            <label>授权截止<input name="expiresAt" type="datetime-local" value="${esc(expires)}" required></label>
            <label>每天最多发几封<input name="dailyLimit" type="number" value="1" min="1" max="1000" required></label>
            <label>适用于<select name="scopeId">${[...scopes].map(([id,n])=>option(id,n,'main')).join('')}</select></label>
            <label>时区<input name="timeZone" value="${esc(zone)}" maxlength="80" required></label>
            <label>每天从<input name="start" type="time" value="08:00" required></label>
            <label>每天到（不含）<input name="end" type="time" value="17:00" required></label>
          </div>
          <fieldset><legend>星期</legend>${days.map((d,i)=>`<label class="goal-check"><input type="checkbox" name="day" value="${i+1}" ${i<5?'checked':''}>周${d}</label>`).join('')}</fieldset>
          <label>哪些内容要我检查（每行一条；填写后每封仍先确认）<textarea name="criteria" rows="2" maxlength="3600"></textarea></label>
        </details>
        ${emails.length?'':`<p>${emailsError?'无法读取邮箱配置，暂不能授权。':'还没绑定邮箱；先在设置的邮箱绑定里添加。'}</p>`}
        <button class="btn btn-primary" type="submit" ${emails.length?'':'disabled'}>看看最终授权卡</button>
      </form>
      <div data-preview aria-live="polite"></div><p role="status" data-draft-status></p>
    </article>`;
    const form=draftRoot.querySelector('[data-create]'),preview=draftRoot.querySelector('[data-preview]'),notice=draftRoot.querySelector('[data-draft-status]');
    function updateBoundarySummary(){
      const d=new FormData(form),end=new Date(d.get('expiresAt'));
      form.querySelector('[data-boundary-summary]').textContent='调整边界 · '+dayText(d.getAll('day').map(Number))+' '+d.get('start')+'–'+d.get('end')+' · 每天最多 '+d.get('dailyLimit')+' 封 · '+(Number.isFinite(+end)?stamp(end):'待设截止')+' 截止';
    }
    form.oninput=form.onchange=()=>{invalidate();updateBoundarySummary();};updateBoundarySummary();
    form.addEventListener('invalid',()=>{form.querySelector('[data-edit-boundaries]').open=true;},true);
    draftRoot.querySelector('[data-cancel-draft]').onclick=()=>{revision++;draftRoot.hidden=true;draftRoot.replaceChildren();$('[data-intake-message]').textContent='已取消草稿，没有产生授权。';};
    form.onsubmit=async e=>{
      e.preventDefault();invalidate();notice.textContent='';
      const seq=revision,data=new FormData(form),val=k=>String(data.get(k)??'').trim();
      const end=new Date(val('expiresAt'));
      if(!Number.isFinite(+end)){notice.textContent='请选择授权截止时间。';return;}
      const criteria=val('criteria').split(/\n/).map(x=>x.trim()).filter(Boolean);
      if(val('sendMode')==='review'&&!criteria.length)criteria.push('每封邮件由本人核对完整草稿后确认。');
      const value={goal:val('goal'),scopeId:val('scopeId'),accountId:val('accountId'),recipients:val('recipients').split(/[\s,，;；]+/).filter(Boolean),
        dailyLimit:Number(val('dailyLimit')),timeZone:val('timeZone'),weekdays:data.getAll('day').map(Number),
        startMinute:minuteOf(val('start')),endMinute:minuteOf(val('end')),expiresAt:end.toISOString(),softCriteria:criteria};
      try{
        const {previewId,spec}=await postPermission(api,url+'/preview',value);
        if(seq!==revision||!draftRoot.isConnected)return;
        preview.innerHTML=`<article class="goal-preview"><strong>请确认最终授权 · 还未生效</strong>
          ${mailMandateSummary(spec,scopes)}
          <div class="goal-actions"><button class="btn btn-primary" type="button" data-issue>确认这份授权</button><button class="btn" type="button" data-cancel-preview>取消预览</button></div></article>`;
        preview.querySelector('[data-cancel-preview]').onclick=()=>{invalidate();notice.textContent='已取消预览，未签发任何授权。';};
        const btn=preview.querySelector('[data-issue]');
        btn.onclick=async()=>{
          btn.disabled=true;draftRoot.inert=true;intake.inert=true;
          try{
            await postPermission(api,url+'/issue',{previewId});
            revision++;draftRoot.hidden=true;draftRoot.replaceChildren();intake.reset();
            status.textContent='授权已保存；还没有发出邮件。';await refresh();
            draftRoot.inert=false;intake.inert=false;
          }catch(err){invalidate();notice.textContent=err.message;draftRoot.inert=false;intake.inert=false;}
        };
      }catch(err){if(seq===revision)notice.textContent=err.message;}
    };
  }

  async function refresh(){
    const seq=++generation;list.inert=true;
    try{
      const {mandates,restrictions=[],unresolved=[]}=await api(url);
      if(seq!==generation||!list.isConnected)return;
      const card=m=>{
        const expired=Date.parse(m.expiresAt)<=Date.now(),active=m.status==='active'&&!expired;
        const review=(m.softCriteria?.length||0)>0;
        // Only assert a pause when its whole selector is understood. Migrated
        // exceptions are not permission grants, and a complex selector must not
        // turn into a false "stopped" badge.
        const matching=restrictions.filter(r=>{
          const account=r.mailTarget?.account||r.exactTarget?.account;
          return (!account||account.toLowerCase()===m.sender.toLowerCase())
            && (!r.exactTarget?.platform||r.exactTarget.platform==='email')
            && (!r.exactTarget?.rule||r.exactTarget.rule==='mail')
            && !r.exactTarget?.excluded?.length && ['global','email',m.scopeId].includes(r.scopeKey);
        });
        const pause=matching.some(r=>r.effect==='forbid');
        const ask=review||matching.some(r=>r.effect==='ask');
        const unknown=unresolved.some(r=>r.scopeId===m.scopeId&&r.account.toLowerCase()===m.sender.toLowerCase());
        const behavior=!active?'不可凭这项授权继续发送':pause?'发信已暂停':unknown?'待核验，暂不发送':ask?'每封先确认':restrictions.length?'有额外执行限制，详情见下方':'满足边界及其他限制才可自动发';
        return `<article class="goal-card">
          <div class="goal-heading"><strong>${esc(mailTitle(m))}</strong><span class="goal-tag">${active?'授权已保存':m.status==='revoked'?'已停止':'已到期'}</span></div>
          <p>给 ${esc(recipientsText(m))}</p>
          <p>${behavior} · 每天最多 ${esc(m.dailyLimit)} 封 · ${esc(stamp(m.expiresAt))} 截止</p>
          ${active?'<div class="goal-actions"><button type="button" class="btn btn-sm" data-run="'+esc(m.id)+'">交给 Kith 处理一次</button><button type="button" class="btn btn-sm btn-danger" data-revoke="'+esc(m.id)+'">停止这项授权</button></div>':''}
          <details><summary>查看完整边界与授权记录</summary>${mailMandateSummary(m,scopes)}<small>记录 ${esc(m.id)} · 版本 ${esc(m.version)}</small></details>
          ${active?`<form data-dispatch="${esc(m.id)}" hidden><label>这次具体要做什么<textarea required name="objective" maxlength="2000">${esc(mailTitle(m))}</textarea></label>
            <fieldset><legend>这次可以发给谁</legend>${m.recipients.map(a=>`<label class="goal-check"><input type="checkbox" name="target" value="${esc(a)}" ${m.recipients.length===1?'checked':''}>${esc(a)}</label>`).join('')}</fieldset>
            <p>点确认后会派出任务；符合授权与禁令时，邮件可能直接发出。</p><button type="submit" class="btn btn-primary">确认交给 Kith</button></form>`:''}
        </article>`;
      };
      const isActive=m=>m.status==='active'&&Date.parse(m.expiresAt)>Date.now();
      const active=mandates.filter(isActive),ended=mandates.filter(m=>!isActive(m));
      list.innerHTML=(active.map(card).join('')||'<div class="goal-empty"><strong>还没有正在生效的目标授权</strong><p>先告诉 Kith 想让它做什么，再核对具体授权。当前未覆盖的发信仍需单次确认。</p></div>')
        +(ended.length?`<details data-ended><summary>已结束的目标（${ended.length}）</summary>${ended.map(card).join('')}</details>`:'');
      for(const b of list.querySelectorAll('[data-run]'))b.onclick=()=>{
        const f=b.closest('.goal-card').querySelector('[data-dispatch]');f.hidden=!f.hidden;
      };
      for(const f of list.querySelectorAll('[data-dispatch]')){
        const m=mandates.find(row=>row.id===f.dataset.dispatch);
        let key=crypto.randomUUID();f.oninput=()=>{key=crypto.randomUUID();};
        f.onsubmit=async e=>{
          e.preventDefault();const data=new FormData(f),recipients=data.getAll('target'),objective=String(data.get('objective')??'').trim(),btn=f.querySelector('button');
          if(!recipients.length||!objective){status.textContent='请选择这次的对象并填写要做的事。';return;}
          btn.disabled=true;
          try{
            const r=await postPermission(api,'/api/tasks',{kind:'agent-job',scopeId:m.scopeId,title:mailTitle(m),sideEffect:true,idempotencyKey:'mail-ui:'+key,payload:{objective,mailRequest:{mandateId:m.id,recipients}}});
            status.textContent='已派出任务：'+r.task.id+'。尚不代表邮件已发送。';await refresh();
          }catch(err){status.textContent=err.message+'；如果请求超时，请先核对任务记录。';btn.disabled=false;}
        };
      }
      for(const btn of list.querySelectorAll('[data-revoke]'))btn.onclick=async()=>{
        const m=mandates.find(row=>row.id===btn.dataset.revoke);btn.disabled=true;
        try{
          await postPermission(api,url+'/'+encodeURIComponent(m.id)+'/revoke',{expectedVersion:m.version});
          status.textContent='已停止这项授权；还在途的邮件不能撤回。';await refresh();
        }catch(err){status.textContent=err.message;btn.disabled=false;}
      };
    }catch(err){if(seq===generation)list.textContent='读取已交给 Kith 的事情失败：'+err.message;}
    finally{if(seq===generation)list.inert=false;}
  }
  $('[data-goals-reload]').onclick=()=>void refresh();
  void refresh();return {refresh};
}
