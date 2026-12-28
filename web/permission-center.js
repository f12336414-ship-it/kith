import {escapeHtml as esc} from './markdown.js';
import {approvalCards,bindApprovalCards} from './approval-cards.js';
import {renderAdvancedSecurity} from './approval-settings.js';
import {renderMailMandates} from './mail-mandates.js';
import {renderRestrictions} from './permission-restrictions.js';
import {renderPermissionRecords} from './permission-records.js';

export function renderPermissionCenter(root,{api,showToast,emails=[],workstreams=[],emailsError,workstreamsError,focus,onResolved}) {
  const tabs=[['mandates','业务委托'],['pending','待我确认'],['restrictions','暂停与限制'],['records','执行与审计'],['advanced','高级安全设置']];
  root.innerHTML=`<section class="permission-center">
    <div class="perm-overview"><strong>我的授权，我决定</strong><p>长期委托、单次确认和明确禁令分开管理。授权只在实际可验证的范围内生效。</p></div>
    <nav class="perm-main-tabs" aria-label="权限中心分类">${tabs.map(([id,label])=>`<button type="button" data-perm-tab="${id}" aria-pressed="false">${label}</button>`).join('')}</nav>
    ${emailsError||workstreamsError?`<p role="alert">部分配置未能读取：${esc([emailsError?'邮箱：'+emailsError:'',workstreamsError?'工位：'+workstreamsError:''].filter(Boolean).join('；'))}。请关闭并重新打开设置后重试；不会假装这些配置为空。</p>`:''}
    <div data-perm-body></div>
  </section>`;
  let selected, controller, mount;
  const body=root.querySelector('[data-perm-body]');
  const options={api,showToast,emails,workstreams,emailsError,openAdvanced:detail=>void select('advanced',detail)};
  function canLeave(){
    return !controller?.isDirty?.()||confirm('高级安全设置有未保存的草稿。确定丢弃并离开？');
  }
  async function select(id,detail){
    if(!tabs.some(([key])=>key===id))id='mandates';
    if(selected===id&&!detail)return;
    if(!canLeave())return;
    selected=id;controller=null;
    for(const b of root.querySelectorAll('[data-perm-tab]'))b.setAttribute('aria-pressed',String(b.dataset.permTab===id));
    const pane=document.createElement('section');
    pane.className='perm-pane';
    body.replaceChildren(pane);
    mount=pane;
    let view;
    if(id==='mandates')await renderMailMandates(pane,options);
    else if(id==='restrictions')await renderRestrictions(pane,options);
    else if(id==='records')await renderPermissionRecords(pane,options);
    else if(id==='pending')view=renderPending(pane,options,detail=>{
      void select(detail.rule==='mail'?'restrictions':'advanced',detail);
    },onResolved);
    else view=await renderAdvancedSecurity(pane,{...options,focus:detail});
    if(pane===mount&&pane.isConnected)controller=view;
  }
  for(const b of root.querySelectorAll('[data-perm-tab]'))b.onclick=()=>void select(b.dataset.permTab);
  void select(focus?.tab||(focus?.rule?(focus.rule==='mail'?'restrictions':'advanced'):'mandates'),focus);
  return {canLeave, refresh(){if(selected==='pending')void controller?.refresh?.();}};
}

function renderPending(root,{api,showToast},locate,onResolved){
  root.innerHTML=`<article class="perm-callout"><strong>等待你做决定</strong><p>待确认的操作来自所有工位和主对话。邮件需要核对完整发件箱、所有收件人及正文，只批准本次；历史同意不会自动扩大邮件委托。对于未迁移工具，仍保留原有的单次或范围授权。</p></article>
    <div class="perm-section-head"><h4>待确认操作</h4><button type="button" class="btn btn-sm" data-pending-reload>刷新</button></div><div data-pending aria-live="polite">正在读取…</div>`;
  const list=root.querySelector('[data-pending]');let generation=0;
  async function refresh(){
    if(list.querySelector('button:disabled'))return;
    const seq=++generation;list.inert=true;
    try{
      const {approvals}=await api('/api/approvals');
      if(!root.isConnected||seq!==generation)return;
      list.innerHTML=approvalCards(approvals)||'<div class="perm-empty"><strong>目前没有待确认操作</strong><p>需要你判断的请求将在这里出现。</p></div>';
      bindApprovalCards(list,approvals,{api,showToast,locate,onResolved:async()=>{
        // Server response is authoritative. Remove the stale, just-resolved card only after
        // resolve returns, while retaining other pending approvals from a fresh read.
        list.replaceChildren();await refresh();await onResolved?.();
      }});
    }catch(e){if(seq===generation)list.textContent='读取待确认操作失败：'+e.message;}
    finally{if(seq===generation)list.inert=false;}
  }
  root.querySelector('[data-pending-reload]').onclick=()=>void refresh();
  void refresh();return {refresh};
}
