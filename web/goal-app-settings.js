import {initSettingsModal} from './settings-ui.js';
import {ICONS} from './icons.js';
import {escapeHtml as esc} from './markdown.js';
/** Reuse production settings with the Goal owner-control-plane revisions. */
export function initGoalSettings({message,refresh}){
  let settingsRevision,mcpRevision;
  async function api(path,options={}){
    const {method='GET',body,...rest}=options;
    let payload=body;
    if(method==='PUT'&&(path==='/api/settings'||path==='/api/mcps')){
      const revision=path==='/api/settings'?settingsRevision:mcpRevision;
      if(!revision)throw Error('尚未读取配置版本，请刷新后重试。');
      payload=JSON.stringify({...JSON.parse(body??'{}'),revision});
    }
    const headers=new Headers(rest.headers);
    if(payload!==undefined&&!headers.has('Content-Type'))headers.set('Content-Type','application/json');
    const res=await fetch(path,{...rest,method,headers,body:payload,credentials:'same-origin'});
    const text=await res.text();
    let data;try{data=text?JSON.parse(text):{};}catch{throw Error('服务器未返回有效配置。');}
    if(!res.ok)throw Error((res.status===409?'配置已变化，请关闭并重新打开设置。':data.error)||('操作失败（'+res.status+'）'));
    if(path==='/api/settings'&&data.revision)settingsRevision=data.revision;
    if(path==='/api/mcps'&&data.revision)mcpRevision=data.revision;
    return data;
  }
  const modal=initSettingsModal(api,refresh,message,()=>message('旧网站登录执行尚未接入新调度，账号配置仍保留。'),{goalRuntime:true});
  const dialog=document.getElementById('settings-dialog'),root=document.getElementById('settings-root');
  let version=0;
  async function open(section='engines'){
    const seq=++version;
    const feedback=document.getElementById('settings-feedback');feedback.textContent='';feedback.hidden=true;
    if(!dialog.open)dialog.showModal();
    root.innerHTML='<div class="candidate-settings-error muted" role="status">正在读取本机设置…</div>';
    try{await modal.render(section);}catch(error){
      if(seq!==version||!dialog.open)return;
      root.innerHTML='<div class="candidate-settings-error" role="alert"><p>'+ICONS.alert+' '+esc(error.message)+'</p><button type="button" class="btn">重新加载设置</button></div>';
      root.querySelector('button').onclick=()=>void open(section);
    }
  }
  dialog.addEventListener('close',()=>{version++;});
  return {open};
}
