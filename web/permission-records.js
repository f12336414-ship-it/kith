import {escapeHtml as esc} from './markdown.js';
import {postPermission} from './mail-mandates.js';

function receiptState(row){
  if(row.dispatchPhase==='sending')return '发送中，结果未确认';
  const verified=['adapter','user_reconcile','verified_readonly'].includes(row.evidenceSource);
  if(!verified&&['confirmed','failed_safe'].includes(row.status))return '历史台账标记 · 未记录核验证据';
  if(row.status==='reserved'&&!row.dispatchPhase)return '历史台账预留 · 发送边界未记录';
  return ({reserved:'已预留，尚无发送回执',uncertain:'结果不明，待核验',confirmed:'已确认接收',failed_safe:'已确认未发出'})[row.status]||'未知状态';
}
const evidenceLabel=row=>({adapter:'邮件系统',user_reconcile:'人工核验',verified_readonly:'只读核验'})[row.evidenceSource]||'暂无核验证据';
const decisionLabel={allow:'允许进行',ask:'需要我确认',deny:'已阻止',redirect:'换安全方式'};
const outcomeLabel={once:'仅本次同意',approved:'已批准',denied:'已拒绝',expired:'已过期',pending:'待确认'};
const stamp=value=>esc(new Date(value).toLocaleString('zh-CN',{hourCycle:'h23'}));

export function renderPermissionRecords(root,{api,onChanged}){
  root.innerHTML=`<p>审批决定不代表任务已经成功；邮件服务商接受也不证明最终投递到收件箱。</p>
    <h4>需要核验的邮件</h4><div data-unresolved>正在读取…</div><p role="status" data-record-status></p>
    <h4>邮件执行回执</h4><div data-receipts>正在读取…</div>
    <h4>近期许可与阻止记录</h4><div data-audit>正在读取…</div>
    <button type="button" class="btn btn-sm" data-reload>刷新记录</button>`;
  const $=s=>root.querySelector(s);let generation=0;
  async function refresh(){
    const seq=++generation,unknown=$('[data-unresolved]'),list=$('[data-receipts]'),audit=$('[data-audit]'),status=$('[data-record-status]');
    unknown.inert=true;
    try{
      const {unresolved,receipts:rows}=await api('/api/mail-mandates');
      if(seq!==generation||!root.isConnected)return;
      unknown.innerHTML=unresolved.map(r=>`<form class="goal-card" data-settle="${esc(r.id)}">
        <strong>${esc(r.account)} · ${esc(r.scopeId)}</strong>
        <p>主题：${esc(r.title||'无主题')} · 台账主收件人：${esc(r.targetHint||'未记录')}</p>
        <small>${esc(r.taskId)} · ${esc(r.id)} · ${stamp(r.updatedAt)}</small>
        <p>相同发件箱和适用范围的新发送暂停。没有回复不等于未发出。</p>
        <label>核验结果<select required name="status"><option value="">请选择</option><option value="confirmed">已确认邮件被接收</option><option value="failed_safe">已明确未发出</option></select></label>
        <label>根据什么确定<input required name="evidence" maxlength="500" placeholder="明确接收或拒收证据"></label>
        <button type="submit" class="btn">记录核验结果</button></form>`).join('')||'<p>暂无待核验邮件。</p>';
      for(const f of unknown.querySelectorAll('[data-settle]'))f.onsubmit=async e=>{
        e.preventDefault();const data=new FormData(f),b=f.querySelector('button');b.disabled=true;
        try{
          await postPermission(api,'/api/mail-mandates/unresolved/'+encodeURIComponent(f.dataset.settle)+'/resolve',{status:data.get('status'),evidence:data.get('evidence')});
          status.textContent='核验已记录，不会触发重发。';await refresh();onChanged?.();
        }catch(err){status.textContent=err.message;b.disabled=false;}
      };
      list.innerHTML=Array.isArray(rows)?rows.map(r=>`<details class="goal-history"><summary>${esc(receiptState(r))} · ${esc(r.account)} · ${stamp(r.updatedAt)}</summary>
        <p>${esc(r.scopeId)} · ${esc(evidenceLabel(r))}</p><small>${esc(r.taskId)} · ${esc(r.id)}</small></details>`).join('')||'<p>暂无邮件执行回执。</p>':'<p>邮件回执不可用。</p>';
    }catch(err){if(seq===generation){unknown.textContent='读取待查邮件失败：'+err.message;list.textContent='邮件回执不可用。';}}
    finally{if(seq===generation)unknown.inert=false;}
    try{
      const {audit:rows}=await api('/api/permissions');
      if(seq!==generation||!root.isConnected)return;
      audit.innerHTML=rows.map(r=>`<details class="goal-history"><summary>${esc(decisionLabel[r.decision]||r.decision)} · ${esc(outcomeLabel[r.outcome]||r.outcome||'')} · ${stamp(r.time)}</summary>
        <p>${esc(r.reason||'')} · ${esc(r.source||'')}</p><small>${esc(r.scopeId)} · ${esc([r.taskId,r.approvalId].filter(Boolean).join(' · '))}</small></details>`).join('')||'<p>暂无权限裁决记录。</p>';
    }catch(err){if(seq===generation)audit.textContent='读取权限记录失败：'+err.message;}
  }
  $('[data-reload]').onclick=()=>void refresh();void refresh();return {refresh};
}
