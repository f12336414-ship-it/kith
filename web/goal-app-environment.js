import {nativeStatusMarkup} from './model-native-status.js';
import {ICONS} from './icons.js';
import {escapeHtml as esc} from './markdown.js';
export function renderGoalEnvironmentPane(pane,settings,features,{api,showToast,withBusyButton,onSettingsApplied,render}){
  const obs=settings.observability||{},im=settings.im||{},memory=settings.memoryService||{};
  const fields=[['baseUrl','服务地址'],['sourceId','数据来源 ID'],['ownerId','数据所有者 ID'],['mcpGatewayUrl','MCP 网关地址']];
  pane.innerHTML='<fieldset class="group"><legend>隔离执行环境</legend><p class="candidate-feature-note">执行环境由目标及核实过的配置自动选择，不会降级到未经验证的后端。原沙箱配置保留。</p><div class="stack-list" id="goal-env-status">读取实际状态…</div></fieldset>'+
    '<fieldset class="group"><legend>长期记忆引擎</legend><form id="goal-memory-config" class="stack-form"><label class="check-row"><input type="checkbox" name="enabled" '+(memory.enabled?'checked':'')+'> 启用长期记忆</label>'+
    fields.map(([k,label])=>'<label class="field">'+label+'<input name="'+k+'" value="'+esc(memory[k]??'')+'"/></label>').join('')+
    '<button type="submit" class="btn btn-primary" '+(features.memoryService?'':'disabled')+'>保存记忆连接</button></form></fieldset>'+
    '<fieldset class="group"><legend>本地 Langfuse 全链路观测</legend><p class="candidate-feature-note">原配置已保留。新 Goal 执行链路尚未接入此观测控制面，当前不可修改或测试。</p><div class="field-hint">原配置：'+(obs.langfuseEnabled?'启用':'禁用')+' · '+esc(obs.langfuseBaseUrl??'')+'</div></fieldset>'+
    '<fieldset class="group"><legend>QQ / 微信 / 飞书 / Telegram 推送</legend><p class="candidate-feature-note">历史消息渠道配置已保留，新 Goal 尚未接入登录与推送控制面，不会创建新连接。</p><div class="field-hint">原配置：QQ '+(im.qqBot?.enabled?'启用':'禁用')+' · 飞书 '+(im.feishuEnabled?'启用':'禁用')+' · Telegram '+(im.telegramEnabled?'启用':'禁用')+'</div></fieldset>';
  void api('/api/goal-runtime').then(result=>{
    const root=pane.querySelector('#goal-env-status');if(!root)return;
    root.innerHTML=['chat','task'].map(lane=>{
      const item=result.models?.[lane];return '<div class="status-banner '+(item?.native?(item.blocked||!item.configured?'err':''):(item?.configured&&!item.blocked?'ok':'err'))+'"><span>'+ICONS.cpu+'</span><div><strong>'+(lane==='chat'?'主对话':'后台执行')+'</strong><div>'+esc(item?.label??'未配置')+' · '+esc(item?.status??'待核实')+'</div>'+(item?.native?nativeStatusMarkup(item):'')+'</div></div>';
    }).join('')+(result.sandboxCandidates??[]).map(item=>'<div class="field-hint">'+esc(item.name)+' '+esc(item.version)+' · '+esc(item.status)+'</div>').join('');
  }).catch(error=>{const el=pane.querySelector('#goal-env-status');if(el)el.textContent='无法核实执行环境：'+error.message;});
  pane.querySelector('#goal-memory-config').addEventListener('submit',e=>{
    e.preventDefault();if(!features.memoryService)return;
    const f=new FormData(e.currentTarget),body={enabled:f.has('enabled')};
    for(const [k] of fields)body[k]=String(f.get(k)||'').trim();
    void withBusyButton(e.currentTarget.querySelector('button'),'保存中…',async()=>{
      await api('/api/settings',{method:'PUT',body:JSON.stringify({memoryService:body})});
      showToast('已保存记忆引擎连接，实际数据集仍需核实。');await onSettingsApplied?.();await render();
    });
  });
}
