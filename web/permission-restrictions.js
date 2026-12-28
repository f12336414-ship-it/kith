import {escapeHtml as esc} from './markdown.js';
import {option} from './permission-editor.js';
import {mailScopes, postPermission} from './mail-mandates.js';

const listUrl = '/api/memory/local-constraints';
const labels = {mail:'发送邮件',publish:'公开发布',reply:'评论和回复',draft:'保存草稿',delete:'删除',sandbox:'沙箱执行',external_write:'外部写入',general:'一般执行限制'};

export async function renderRestrictions(root, {api, emails=[], workstreams=[]}) {
  const scopes = new Map([['global','全部工位和主对话'],...mailScopes(workstreams)]);
  root.innerHTML = `<article class="perm-callout perm-safety"><strong>禁令比委托优先</strong><p>在主对话中说“先别发邮件”可立即停止全范围受控发信；在工位内普通停发只限制该工位。其他动作的已识别禁令同样在这里查看。已在途的外部操作无法撤回。</p></article>
    <details class="perm-record" open><summary>添加发信限制</summary>
      <form data-restrict><div class="perm-filter">
        <label>范围<select name="scopeId">${[...scopes].map(([id,n])=>option(id,n,'global')).join('')}</select></label>
        <label>发件账号<select name="accountId"><option value="">全部账号</option>${emails.map(a=>option(a.id,a.email,'')).join('')}</select></label>
        <label>执行限制<select name="effect"><option value="forbid">禁止发送</option><option value="ask">逐封确认</option></select></label>
      </div><button type="submit" class="btn btn-danger">立即生效</button></form>
      <p>表单仅支持受控邮件；其他已有禁令来自明确的用户指令。未迁移工具的基础限制在高级安全设置管理。</p>
    </details>
    <div class="perm-section-head"><h4>已生效的执行限制</h4><button type="button" class="btn btn-sm" data-reload>刷新</button></div>
    <div data-restrictions aria-live="polite">正在读取…</div><p role="status"></p>`;
  const $ = s => root.querySelector(s);
  const status = $('[role=status]'), list = $('[data-restrictions]'), form = $('[data-restrict]');
  let generation=0;
  async function refresh() {
    const seq=++generation;
    list.inert=true;
    try {
      const {constraints} = await api(listUrl);
      if (seq!==generation || !root.isConnected) return;
      list.innerHTML=constraints.map(r=> {
        const scope=scopes.get(r.scopeKey)||r.scopeKey;
        const account=r.mailTarget?.account;
        return `<article class="perm-record"><div class="perm-section-head"><strong>${esc(labels[r.actionKey]||r.actionKey)}</strong>
          <span class="perm-state ${r.effect==='forbid'?'is-danger':'is-warning'}">${r.effect==='forbid'?'禁止':'需要确认'}</span></div>
          <p>${esc(scope)} · ${esc(r.actionKey==='mail'?(account||'所有发件账号'):r.scopeKey)}</p>
          <div>${esc(r.sourceText)}</div><p>生效时间：${esc(new Date(r.createdAt).toLocaleString())}</p>
          <button type="button" class="btn btn-sm" data-lift="${esc(r.id)}">撤销此限制</button></article>`;
      }).join('')||'<div class="perm-empty">暂无显式执行限制；系统硬边界与已有高级规则仍有效。</div>';
      for(const btn of list.querySelectorAll('[data-lift]')) btn.onclick=async()=>{
        const r=constraints.find(item=>item.id===btn.dataset.lift);
        if(!r||!confirm('撤销此限制后，已有授权可能恢复自动执行。其余限制仍有效。确定撤销？\n'+r.sourceText)) return;
        btn.disabled=true;
        try {
          await postPermission(api,listUrl+'/'+encodeURIComponent(r.id)+'/revoke',{reason:'从统一权限中心人工撤销'});
          status.textContent='限制已撤销，其余限制仍有效。';await refresh();
        }catch(e){status.textContent=e.message;btn.disabled=false;}
      };
    }catch(e){if(seq===generation)list.textContent='读取执行限制失败：'+e.message;}
    finally{if(seq===generation)list.inert=false;}
  }
  form.onsubmit=async e=>{
    e.preventDefault();const data=new FormData(form),btn=form.querySelector('button');
    btn.disabled=true;
    try{
      await postPermission(api,'/api/mail-mandates/restrictions',{scopeId:data.get('scopeId'),accountId:data.get('accountId')||undefined,effect:data.get('effect')});
      status.textContent='执行限制已生效。';await refresh();
    }catch(err){status.textContent=err.message;}
    finally{btn.disabled=false;}
  };
  $('[data-reload]').onclick=()=>refresh();await refresh();
}
