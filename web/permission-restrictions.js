import {escapeHtml as esc} from './markdown.js';
import {mailScopes,option,postPermission} from './mail-mandates.js';

const listUrl='/api/memory/local-constraints';
const labels={mail:'发邮件',publish:'公开发布',reply:'评论和回复',draft:'保存草稿',delete:'删除',sandbox:'运行脚本',external_write:'外部修改',general:'一般操作'};

function selectorSummary(target,scopes){
  if(!target)return '';
  const scope=scopes.get(target.scopeId)||target.scopeId;
  return [scope,target.platform,target.account].filter(Boolean).join(' / ')||'所有对象';
}

export function renderRestrictions(root,{api,emails=[],workstreams=[],onChanged}){
  const scopes=new Map([['global','所有事情'],...mailScopes(workstreams)]);
  root.innerHTML=`<p>你可以直接告诉 Kith “先别发邮件”。在主对话说时会停止全范围；在某一工位说时只限制该工位。明确的限制优先于已保存的授权。</p>
    <div class="goal-actions"><button class="btn btn-danger" type="button" data-stop-mail>停止所有发信</button><button class="btn" type="button" data-confirm-mail>每封发信先问我</button></div>
    <details><summary>只限制某个邮箱或工位</summary><form data-restrict>
      <label>适用于<select name="scopeId">${[...scopes].map(([id,n])=>option(id,n,'global')).join('')}</select></label>
      <label>发件邮箱<select name="accountId"><option value="">全部邮箱</option>${emails.map(a=>option(a.id,a.email,'')).join('')}</select></label>
      <label>限制方式<select name="effect"><option value="forbid">停止发送</option><option value="ask">每封先问我</option></select></label>
      <button type="submit" class="btn">确认添加限制</button>
    </form></details>
    <div data-restrictions aria-live="polite">正在读取…</div><p role="status"></p>`;
  const $=s=>root.querySelector(s),list=$('[data-restrictions]'),status=$('[role=status]');
  let generation=0;
  async function refresh(){
    const seq=++generation;list.inert=true;
    try{
      const {restrictions}=await api('/api/permissions');
      if(seq!==generation||!list.isConnected)return;
      list.innerHTML=restrictions.map(r=>`<article class="goal-card goal-restriction">
        <div class="goal-heading"><strong>${esc(labels[r.actionKey]||r.actionKey)}</strong><span class="goal-tag">${r.effect==='forbid'?'已停止':'需要确认'}</span></div>
        <p>${esc(scopes.get(r.scopeKey)||r.scopeKey)}${r.mailTarget?.account?' · '+esc(r.mailTarget.account):''}
          ${r.exactTarget?.platform?' · '+esc(r.exactTarget.platform):''}${r.exactTarget?.account?' · '+esc(r.exactTarget.account):''}</p>
        ${r.exactTarget?.rule?`<small>保留的原操作限制：${esc(r.exactTarget.rule)}</small>`:''}
        ${r.exactTarget?.excluded?.length?`<small>此限制不覆盖以下旧例外（例外本身不授权）：${r.exactTarget.excluded.map(x=>esc(selectorSummary(x,scopes))).join('；')}</small>`:''}
        <p>${esc(r.sourceText)}</p><button type="button" class="btn btn-sm" data-lift="${esc(r.id)}">解除这项限制</button></article>`).join('')||'<p class="goal-empty">没有额外执行限制。Kith 的系统保护仍有效。</p>';
      for(const btn of list.querySelectorAll('[data-lift]'))btn.onclick=async()=>{
        const r=restrictions.find(item=>item.id===btn.dataset.lift);
        if(!confirm('解除后，原本获准的目标可能恢复自动执行。确定解除？\n'+r.sourceText))return;
        btn.disabled=true;
        try{
          await postPermission(api,listUrl+'/'+encodeURIComponent(r.id)+'/revoke',{reason:'用户从目标详情解除限制'});
          status.textContent='已解除，其余限制仍有效。';await refresh();onChanged?.();
        }catch(err){status.textContent=err.message;btn.disabled=false;}
      };
    }catch(err){if(seq===generation)list.textContent='无法读取已生效限制：'+err.message;}
    finally{if(seq===generation)list.inert=false;}
  }
  async function apply(value,btn){
    btn.disabled=true;
    try{
      await postPermission(api,'/api/mail-mandates/restrictions',value);
      status.textContent='限制已立即生效；在途邮件需核实。';await refresh();onChanged?.();
    }catch(err){status.textContent=err.message;}
    finally{btn.disabled=false;}
  }
  $('[data-stop-mail]').onclick=e=>apply({scopeId:'global',effect:'forbid'},e.currentTarget);
  $('[data-confirm-mail]').onclick=e=>apply({scopeId:'global',effect:'ask'},e.currentTarget);
  $('[data-restrict]').onsubmit=e=>{
    e.preventDefault();const d=new FormData(e.currentTarget);
    void apply({scopeId:d.get('scopeId'),accountId:d.get('accountId')||undefined,effect:d.get('effect')},e.currentTarget.querySelector('button'));
  };
  void refresh();return {refresh};
}
