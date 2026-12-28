import {escapeHtml as esc} from './markdown.js';
import {approvalCards,bindApprovalCards} from './approval-cards.js';
import {renderMailMandates} from './mail-mandates.js';
import {renderRestrictions} from './permission-restrictions.js';
import {renderPermissionRecords} from './permission-records.js';

export function renderPermissionCenter(root,{api,showToast,emails=[],workstreams=[],emailsError,workstreamsError,focus,onResolved,openChat}){
  root.innerHTML=`<section class="goal-center">
    ${emailsError||workstreamsError?`<p role="alert">部分配置无法读取：${esc([emailsError?'邮箱：'+emailsError:'',workstreamsError?'工位：'+workstreamsError:''].filter(Boolean).join('；'))}。请重新打开设置。</p>`:''}
    <div data-goals></div>
    <section class="goal-pending" data-decisions>
      <div class="goal-heading"><h3>待我决定 <span data-count></span></h3><button type="button" class="btn btn-sm" data-pending-reload>刷新</button></div>
      <div data-pending aria-live="polite">正在读取…</div>
    </section>
    <details class="goal-secondary" data-limit-details><summary>暂停与执行限制</summary><div data-limits></div></details>
    <details class="goal-secondary" data-history-details><summary>执行和授权记录</summary><div data-history></div></details>
    <details class="goal-secondary"><summary>Kith 怎样保护我的授权</summary><p>没有任何能让所有工具自动执行的旧开关。只有已验证、能完整检查授权边界的受控能力才可能自动执行；目前仅受控邮件。其他改变外部状态的操作需要你针对本次明确确认；安全隔离、敏感数据保护和明确禁令不能被委托覆盖。任务只获得本次必要授权，授权外动作不会静默解锁。</p></details>
  </section>`;
  const $=s=>root.querySelector(s),options={api,showToast,emails,workstreams,emailsError,openChat,openLimits:()=>{
    const details=$('[data-limit-details]');details.open=true;details.scrollIntoView({block:'nearest'});
  }};
  const goals=renderMailMandates($('[data-goals]'),options);
  const pending=renderPending($('[data-decisions]'),{api,showToast,onResolved});
  const limits=$('[data-limit-details]'),history=$('[data-history-details]');
  let limitView,historyView;
  function updateLimits(){if(limits.open)limitView?.refresh?.();goals.refresh();}
  limits.ontoggle=()=>{if(limits.open){if(!limitView)limitView=renderRestrictions($('[data-limits]'),{...options,onChanged:()=>goals.refresh()});else limitView.refresh();}};
  history.ontoggle=()=>{if(history.open){if(!historyView)historyView=renderPermissionRecords($('[data-history]'),{...options,onChanged:()=>updateLimits()});else historyView.refresh();}};
  // Old context links are still navigable, without restoring the retired rule editor.
  if(focus){
    const target=focus.tab==='restrictions'?limits:focus.tab==='records'?history:focus.tab==='pending'||focus.rule?$('[data-decisions]'):$('[data-goals]');
    if(target.tagName==='DETAILS')target.open=true;
    requestAnimationFrame(()=>target.isConnected&&target.scrollIntoView({block:'start'}));
  }
  return {canLeave:()=>true,refresh(){void pending.refresh();}};
}

function renderPending(root,{api,showToast,onResolved}){
  const list=root.querySelector('[data-pending]'),count=root.querySelector('[data-count]');let generation=0;
  async function refresh(){
    if(list.querySelector('button:disabled'))return;
    const seq=++generation;list.inert=true;
    try{
      const {approvals}=await api('/api/approvals');
      if(!root.isConnected||seq!==generation)return;
      count.textContent=String(approvals.length);
      list.innerHTML=approvalCards(approvals)||'<div class="goal-empty">目前没有需要你决定的操作。</div>';
      bindApprovalCards(list,approvals,{api,showToast,onResolved:async()=>{list.replaceChildren();await refresh();await onResolved?.();}});
    }catch(err){if(seq===generation){count.textContent='';list.textContent='无法读取待确认操作：'+err.message;}}
    finally{if(seq===generation)list.inert=false;}
  }
  root.querySelector('[data-pending-reload]').onclick=()=>void refresh();
  void refresh();return {refresh};
}
