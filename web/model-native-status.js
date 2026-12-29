import {escapeHtml as esc} from './markdown.js';

// Goal's native adapter projection is authoritative. Old connection records,
// timestamps and model lists are configuration history, not execution proofs.
const adapterLabels={
  configured:'已配置 · 隔离待核实',
  image_required:'需要已审核隔离镜像',
  qualification_required:'适配资格待验证',
  unsupported:'执行适配尚未接入',
  invalid_binding:'绑定与当前适配要求不符',
};
export const isGoalNative=(connection,features)=>connection?.kind==='acp'&&(!!connection.native||features?.oauth===false);
export function nativeAdapterLabel(record){
  if(record?.native?.adapter==='configured'&&record?.native?.login==='verified')return '已核实 · 隔离就绪';
  return Object.hasOwn(adapterLabels,record?.native?.adapter)?adapterLabels[record.native.adapter]:'适配状态待核实';
}
export function nativeCanAssign(connection,model){
  return connection?.kind==='acp'&&connection.goalSupported===true&&connection.native?.adapter==='configured'&&
    typeof model==='string'&&model.length>0&&Array.isArray(connection.models)&&connection.models.includes(model);
}
export function nativeAssignmentProblem(connection,model){
  if(connection?.goalSupported!==true||connection.native?.adapter!=='configured')return nativeAdapterLabel(connection);
  if(!model)return '需要明确固定模型';
  return nativeCanAssign(connection,model)?'':'配置模型不在已保存列表中';
}
function nativeModelLabel(record,choice){
  const verified=record?.native?.login==='verified';
  if(choice!==undefined){
    const model=choice?.model;
    if(!model)return '未固定模型';
    if(!Array.isArray(record.models)||!record.models.includes(model))return '配置模型 '+model+' 不在已保存列表中';
    return model+(verified?' · 已固定，已核验':' · 已固定，未核验');
  }
  if(record.modelPin==='fixed')return verified?'已固定 · 已核验':'已固定 · 未核验';
  if(record.modelPin==='missing')return '未固定模型';
  if(record.modelPin==='unavailable')return '固定配置不可用 · 待核实';
  if(record.native?.model==='verified')return '当前模型已核验';
  if(record.native?.model==='history_only')return Array.isArray(record.models)?'历史列表 '+record.models.length+' 个 · 尚未核验':'历史模型记录 · 尚未核验';
  return '当前模型尚未核验';
}
/** @param {{ native?: {binding?:string,adapter?:string,login?:string,model?:string,detail?:string}, verifiedAt?:string, modelPin?:string, models?:readonly string[] }} record
 * @param {{ choice?:{model?:string}|null, history?:boolean, compact?:boolean }} [options] */
export function nativeStatusMarkup(record,{choice,history=false,compact=false}={}){
  const n=record?.native??{};
  const bound=n.binding==='retained'?'原连接记录已保留':'连接记录保留 · 当前状态未核实';
  // The current Goal backend has no positive isolated-login receipt. Even an
  // old profile ID or verifiedAt is deliberately not projected as logged in.
  const items=[
    ['binding','账号档案',bound],
    ['adapter','执行适配',nativeAdapterLabel(record)],
    ['login','登录状态',n.login==='verified'?'隔离账号已核实':'当前隔离账号尚未核实'],
    ['model','模型状态',nativeModelLabel(record,choice)],
  ];
  const when=history&&record.verifiedAt&&Number.isFinite(Date.parse(record.verifiedAt))?'历史连接验证：'+new Date(record.verifiedAt).toLocaleString()+'（不是当前隔离或登录证明）':'';
  const detail=n.detail||'尚未取得新运行时的适配状态，不能据历史绑定判断可执行。';
  return '<span class="model-native-state'+(compact?' is-compact':'')+'" data-native-adapter="'+esc(Object.hasOwn(adapterLabels,n.adapter)?n.adapter:'unknown')+'">'+
    items.map(([key,title,value])=>'<span class="model-native-row" data-native-dimension="'+key+'"><span>'+title+'</span><span>'+esc(value)+'</span></span>').join('')+
    (when?'<span class="model-native-note" data-native-history>'+esc(when)+'</span>':'')+
    '<span class="model-native-note" data-native-detail>'+esc(detail)+'</span></span>';
}
