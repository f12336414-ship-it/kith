import {escapeHtml as esc} from './markdown.js';

// Only operational role diagnostics remain here. Mission plan control lives on
// the goal page, not in a second worker/plan list.
export function initMissionsUi({api,showToast,onPromoted}){
  const root=document.getElementById('temp-roles-list'),count=document.getElementById('count-work-missions');
  let generation=0,timer;
  async function refresh(){
    const seq=++generation;
    try{
      const {tempRoles=[]}=await api('/api/missions');
      if(seq!==generation||!root)return;
      if(count)count.textContent=String(tempRoles.length);
      root.innerHTML=tempRoles.map(r=>`<article class="card temp-role-row">
        <div class="temp-role-main"><strong>${esc(r.roleSlug)}</strong><p class="muted small">${Number(r.runs||0)} 次执行 · ${Number(r.wins||0)} 次成功 · ${Number(r.fails||0)} 次失败</p>
        ${r.latestSummary?`<p>${esc(r.latestSummary)}</p>`:''}</div>
        ${r.promotedSlug?`<span>已保存为工位 ${esc(r.promotedSlug)}</span>`:Number(r.wins||0)>0?`<button class="btn btn-sm" type="button" data-promote-role="${esc(r.roleSlug)}" data-promote-title="${esc(r.latestTitle||r.roleSlug)}">保存角色为草稿工位</button>`:''}</article>`).join('')||'<p class="muted">暂无执行者记录。</p>';
    }catch(err){if(seq===generation&&root){root.textContent='无法读取执行者记录：'+err.message;if(count)count.textContent='';}}
  }
  root?.addEventListener('click',async e=>{
    const b=e.target instanceof Element?e.target.closest('[data-promote-role]'):null;if(!(b instanceof HTMLButtonElement)||b.disabled)return;
    b.disabled=true;
    try{await api('/api/missions/temp-roles/'+encodeURIComponent(b.dataset.promoteRole)+'/promote',{method:'POST',body:JSON.stringify({title:b.dataset.promoteTitle})});showToast('已保存为草稿工位');await refresh();await onPromoted?.();}
    catch(err){showToast(err.message);}
    finally{b.disabled=false;}
  });
  return {refresh,scheduleRefresh(delay=150){clearTimeout(timer);timer=setTimeout(()=>void refresh(),delay);}};
}
