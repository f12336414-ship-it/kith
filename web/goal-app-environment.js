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
    '<fieldset class="group"><legend>QQ / 微信 / 飞书 / Telegram 推送</legend><div class="stack-list" id="goal-im-status">读取消息通道状态…</div><div class="field-hint">历史配置：飞书 '+(im.feishuEnabled?'启用':'禁用')+' · Telegram '+(im.telegramEnabled?'启用':'禁用')+'（仅保留旧配置，未接入 Goal 运行时）</div></fieldset>';
  void api('/api/goal-runtime').then(result=>{
    const root=pane.querySelector('#goal-env-status');if(!root)return;
    root.innerHTML=['chat','task'].map(lane=>{
      const item=result.models?.[lane];return '<div class="status-banner '+(item?.native?(item.blocked||!item.configured?'err':''):(item?.configured&&!item.blocked?'ok':'err'))+'"><span>'+ICONS.cpu+'</span><div><strong>'+(lane==='chat'?'主对话':'后台执行')+'</strong><div>'+esc(item?.label??'未配置')+' · '+esc(item?.status??'待核实')+'</div>'+(item?.native?nativeStatusMarkup(item):'')+'</div></div>';
    }).join('')+(result.sandboxCandidates??[]).map(item=>'<div class="field-hint">'+esc(item.name)+' '+esc(item.version)+' · '+esc(item.status)+'</div>').join('');
  }).catch(error=>{const el=pane.querySelector('#goal-env-status');if(el)el.textContent='无法核实执行环境：'+error.message;});
  void Promise.all([
    api('/api/channels/weixin/status').catch(error=>({error:error.message})),
    api('/api/channels/qqbot/status').catch(error=>({error:error.message})),
  ]).then(([wx,qq])=>{
    const root=pane.querySelector('#goal-im-status');if(!root)return;
    const renderWx=wx.error
      ? '<div class="status-banner err"><span>'+ICONS.alert+'</span><div><strong>微信</strong><div>状态读取失败：'+esc(wx.error)+'</div></div></div>'
      : '<div class="status-banner '+(!wx.enabled?'':wx.connected?'ok':'err')+'"><span>'+(wx.connected?ICONS.check:ICONS.alert)+'</span><div><strong>微信</strong><div>'+(!wx.enabled?'已禁用':wx.connected?'已连接':'未连接')+(wx.botId?' · Bot '+esc(wx.botId):'')+' · 已授权用户 '+esc(wx.allowedCount??0)+'</div></div></div>';
    const renderQq=qq.error
      ? '<div class="status-banner err"><span>'+ICONS.alert+'</span><div><strong>QQ 机器人</strong><div>状态读取失败：'+esc(qq.error)+'</div></div></div>'
      : '<div class="status-banner '+(!qq.enabled?'':qq.connected?'ok':'err')+'"><span>'+(qq.connected?ICONS.check:ICONS.alert)+'</span><div><strong>QQ 机器人</strong><div>'+(!qq.enabled?'已禁用':qq.connected?'已连接':'未连接')+' · 模式 '+esc(qq.mode??'websocket')+' · 已配对 '+esc(qq.pairedCount??0)+'</div></div></div>';
    root.innerHTML=renderWx+renderQq;
  });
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
