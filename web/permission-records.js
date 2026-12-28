import {escapeHtml as esc} from './markdown.js';
import {reviewRows, option} from './permission-editor.js';
import {postPermission} from './mail-mandates.js';

function receiptState(row) {
  if(row.dispatchPhase==='sending')return '发送中，结果未确认';
  const verified=['adapter','user_reconcile','verified_readonly'].includes(row.evidenceSource);
  if(!verified&&['confirmed','failed_safe'].includes(row.status))return '历史台账标记 · 未记录核验证据';
  if(row.status==='reserved'&&!row.dispatchPhase)return '历史台账预留 · 发送边界未记录';
  return ({reserved:'已预留，尚无发送回执',uncertain:'结果不明 · 待核验',confirmed:'已确认接收',failed_safe:'已确认未发出'})[row.status]||'未知状态';
}
function evidenceLabel(row) {
  return ({adapter:'邮件适配器',user_reconcile:'人工核验',verified_readonly:'只读核验'})[row.evidenceSource]||'暂无核验证据';
}
export async function renderPermissionRecords(root,{api,workstreams=[],openAdvanced}) {
  root.innerHTML=`<article class="perm-callout"><strong>授权决定不等于任务完成</strong><p>受控邮件的真实台账回执与历史权限裁决分别展示。SMTP 接收不证明最终投递到收件箱；历史估算不证明操作执行。</p></article>
  <div class="perm-section-head"><h4>需要人工核验的邮件</h4><button type="button" class="btn btn-sm" data-reload>刷新记录</button></div>
  <div data-unresolved>正在读取…</div><p data-record-status role="status"></p>
  <h4>邮件执行回执 · 最近 100 条</h4><div data-receipts>正在读取…</div>
  <h4>权限决策与审批记录</h4><label>范围<select data-audit-scope></select></label><div data-audit>正在读取…</div>`;
  const $=s=>root.querySelector(s), scopes=new Map([['','全部范围'],['main','主对话派单'],...workstreams.map(w=>['ws:'+w.slug,w.title||w.slug])]);
  const scope=$('[data-audit-scope]');
  scope.innerHTML=[...scopes].map(([k,v])=>option(k,v,'')).join('');
  let pageSize=25,receiptGeneration=0,auditGeneration=0;
  async function receipts(){
    const seq=++receiptGeneration;
    const unknown=$('[data-unresolved]'), list=$('[data-receipts]'), status=$('[data-record-status]');
    unknown.inert=true;
    try{
      const {unresolved,receipts:rows}=await api('/api/mail-mandates');
      if(seq!==receiptGeneration||!root.isConnected)return;
      unknown.innerHTML=unresolved.map(r=>`<form class="perm-record" data-settle="${esc(r.id)}">
        <strong>${esc(r.account)} · ${esc(r.scopeId)}</strong>
        <p>主题：${esc(r.title||'无主题')} · 台账主收件人：${esc(r.targetHint||'未记录')}</p>
        <small>${esc(r.taskId)} · ${esc(r.id)} · ${esc(new Date(r.updatedAt).toLocaleString())}</small>
        <p>同范围与发件箱的后续发送暂停。请核实实际回执；收不到回复不等于未发出。</p>
        <label>核验结果<select required name="status"><option value="">请选择</option><option value="confirmed">已确认邮件被接收</option><option value="failed_safe">已确认未发出</option></select></label>
        <label>依据<input name="evidence" required maxlength="500" placeholder="明确的接收或拒收证据"></label>
        <button type="submit" class="btn">记录人工核验</button></form>`).join('')||'<p class="perm-empty">暂无待核验邮件。</p>';
      for(const f of unknown.querySelectorAll('[data-settle]'))f.onsubmit=async e=>{
        e.preventDefault();const btn=f.querySelector('button'),data=new FormData(f);btn.disabled=true;
        try{
          await postPermission(api,'/api/mail-mandates/unresolved/'+encodeURIComponent(f.dataset.settle)+'/resolve',{status:data.get('status'),evidence:data.get('evidence')});
          status.textContent='核验结果已记录，不会触发重发。';await receipts();
        }catch(err){status.textContent=err.message;btn.disabled=false;}
      };
      list.innerHTML=Array.isArray(rows)?rows.map(r=>`<details class="perm-record"><summary><strong>${esc(receiptState(r))}</strong> · ${esc(r.account)}</summary>
        <p>${esc(r.scopeId)} · ${esc(evidenceLabel(r))} · ${esc(new Date(r.updatedAt).toLocaleString())}</p>
        <small>${esc(r.taskId)} · ${esc(r.id)}</small></details>`).join('')||'<p class="perm-empty">暂无邮件执行回执。</p>':'<p>当前后端未提供实际邮件回执。</p>';
    }catch(e){if(seq===receiptGeneration){unknown.textContent='读取待核验邮件失败：'+e.message;list.textContent='回执不可用。';}}
    finally{if(seq===receiptGeneration)unknown.inert=false;}
  }
  async function audit(){
    const seq=++auditGeneration,list=$('[data-audit]');
    list.inert=true;
    try{
      const {policy,rules}=await api('/api/approval-policy');
      const data=await postPermission(api,'/api/approval-policy/preview',{previous:policy,policy,selection:{scopeId:scope.value}});
      if(seq!==auditGeneration||!root.isConnected)return;
      list.innerHTML='<p>历史批准建议需再查看并保存高级规则；不会自动放权。</p>'+reviewRows(data,rules,scopes,pageSize,Boolean(policy.allowAll));
      for(const b of list.querySelectorAll('[data-locate],[data-suggest]'))b.onclick=()=>{
        const suggestion=Object.hasOwn(b.dataset,'suggest');
        const item=suggestion?data.suggestions[Number(b.dataset.suggest)]:data.rows[Number(b.dataset.locate)];
        if(item)openAdvanced({...item.target||item,rule:item.rule,suggest:suggestion});
      };
      const more=list.querySelector('[data-more]');if(more)more.onclick=()=>{pageSize+=25;void audit();};
    }catch(e){if(seq===auditGeneration)list.textContent='读取权限决策失败：'+e.message;}
    finally{if(seq===auditGeneration)list.inert=false;}
  }
  scope.onchange=()=>{pageSize=25;void audit();};$('[data-reload]').onclick=()=>{void receipts();void audit();};
  await Promise.all([receipts(),audit()]);
}
