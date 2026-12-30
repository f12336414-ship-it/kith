import {requiredControl} from './form-element.js';
const outputReasons={
  declared_output_uncommitted:'约定的成果没有完整保存，暂不能验收。已确认的外部操作保留，不会重复执行。',
  goal_verifier_output_invalid:'验收模型已回复，但返回格式无效。任务尚未验收，不会因此重做外部操作。',
  goal_plan_output_invalid:'规划模型已回复，但返回格式无效；本次没有开始执行。',
  goal_plan_failed:'任务规划阶段执行失败（尚未启动后台执行，无外部副作用），可点击「重试规划」或「执行一次」重新开始。',
  goal_plan_timeout:'任务规划超时（模型响应较慢），系统将自动重试；也可点击「重试规划」立即重试。',
  goal_plan_requires_input:'规划方案未通过工位/权限范围校验（尚未启动执行），可点击「重试规划」或编辑目标说明后再试。',
  goal_capability_unavailable:'当前所需能力或工位暂未就绪，就绪后会自动继续规划。',
  goal_worker_output_invalid:'执行模型已回复，但成果格式无效，本次结果未登记。',
  goal_worker_tool_limit:'执行步骤超出工具调用上限（未能按时收敛），建议缩小单次巡检范围或重试。',
  goal_worker_output_limit:'执行输出超过长度上限，结果被截断。',
  goal_worker_idle_timeout:'执行过程长时间无任何输出或工具活动（疑似卡死），系统已自动中止保护。',
  execution_prompt_failed:'执行阶段模型调用中断或失败（未登记成果）。',
  execution_prepare_failed:'执行环境准备失败（尚未开始执行）。',
  execution_validate_failed:'执行结果校验未通过（未登记成果）。',
  managed_adapter_invocation_failed:'受控工具调用失败',
  navigation_scope_blocked:'页面跳转被安全边界拦截',
  page_navigation_failed:'页面导航失败',
  verifier_unavailable:'独立验收阶段调用失败（尚未验收，不会重做外部操作），可排查模型或环境后重新触发验收。',
  verifier_timeout:'独立验收超时（模型响应较慢），系统将自动重试验收，不会重做外部操作。',
  acceptance_not_verified:'独立验收未通过：执行产出未满足验收标准，不会自动重放外部操作。',
  goal_provider_unavailable:'等待模型执行环境恢复',
  goal_provider_quota_or_transient:'模型配额不足、限流或上游网络异常，请检查模型配额或代理后重试。',
  goal_budget_exhausted:'目标预算已达上限',
  invalid_request:'请求参数无效，请刷新后重试',
  duplicate_request:'操作已提交过，请勿重复点击',
  runtime_stopped:'调度已急停，暂不能继续自动恢复或执行',
  stale_or_invalid_task_state:'任务状态已变化，请刷新后再试',
  stale_attempt:'任务状态已更新，请刷新后重试',
  verification_not_blocked:'当前验收未处于阻塞状态，无需重复触发',
  effect_unknown_requires_reconciliation:'外部操作结果尚未确认，须先核实执行结果后再继续',
  unsupported_recovery_mode:'当前不支持该恢复方式',
  recovery_rounds_exhausted:'自动修复次数已达上限，请人工复核',
  attempt_limit_reached:'任务尝试次数已达上限，请人工复核',
  no_read_only_capabilities:'没有可用的只读授权能力，无法自动补充证据',
  task_not_recoverable:'当前任务状态不支持恢复操作',
  task_not_found:'未找到对应任务，可能已过期或被清理',
  human_review_handler_unavailable:'当前环境未启用人工复核处理能力',
  reconcile_handler_unavailable:'当前环境未启用外部结果核实能力',
  recovery_handler_unavailable:'当前环境未启用任务恢复能力',
  reconcile_rejected:'当前无法核实外部执行结果，请刷新后重试',
  reconcile_requested:'已发起外部结果核实',
  reverify_queued:'已重新加入独立验收队列',
  recovery_dispatched:'已发起任务恢复',
  task_cancelled:'任务已取消',
  verification_woken:'已重新唤醒独立验收',
  use_run_cancel_endpoint:'请使用「取消执行」停止整个运行',
  manual_recovery_request:'已手动发起恢复请求',
  human_review_reverify:'人工复核后重新验收',
  human_review_collect_evidence:'人工复核后补充证据',
  human_review_revise_output:'人工复核后修订成果',
  human_review_retry_step:'人工复核后重新执行此步骤',
  human_review_cancelled:'人工复核后取消任务',
  external_effect_already_recorded:'该步骤已有外部操作记录，不可直接重新执行；请先核实执行结果或重新验收',
  'Missing confirmed external action receipt; human review required before retrying':'缺少已核实的外部写入回执，需人工确认后再决定重新执行或取消',
  'No authorized read-only capabilities available to collect missing evidence':'该步骤没有可用的只读补证能力，需人工确认处理方式',
};
const issueCodeLabels={
  missing_evidence:'缺少关键证据',
  stale_evidence:'证据已过期或非当前轮次',
  incomplete_output:'成果内容不完整',
  quality_insufficient:'成果质量未达标',
  effect_unknown:'外部操作结果待核实',
  access_required:'需要补充访问权限或授权',
  provider_unavailable:'执行环境或模型暂不可用',
  goal_conflict:'与目标约束或定义冲突',
  budget_exhausted:'目标预算已达上限',
};
const recoveryModeLabels={
  reverify:'重新验收',
  collect_evidence:'补充证据',
  revise_output:'修订成果',
  retry_step:'重新执行此步骤',
  reconcile_effect:'核实外部结果',
  wait_environment:'等待环境恢复',
  human_review:'待人工复核',
};
const browserStatusLabels={
  CONTENT_READY:'内容已就绪',
  PARTIAL_CONTENT:'内容仅部分加载',
  LOGIN_REQUIRED:'需要登录',
  EMPTY_CONFIRMED:'已确认页面为空',
  TAB_NOT_FOUND:'未找到目标标签页',
  LOAD_TIMEOUT:'页面加载超时',
};
const displayStatusLabels={
  active_running:'执行中',
  auto_recovering:'自动修复中',
  verifying:'验收中',
  pending_action:'待处理',
  paused:'已暂停',
  accepted:'已验收',
  failed:'失败',
  cancelled:'已取消',
};
const blockerLabels={
  dependencies:'等待上游成果',
  execution_stopping:'等待实际停止',
  effect_unverified:'外部回执待核实',
  approval:'等待审批',
  authorization:'等待目标授权恢复',
  authorization_missing:'等待目标授权生效',
  capability:'等待可用 Skill / MCP 能力',
  provider:'等待模型执行环境恢复',
  budget:'目标预算已达上限',
  human_review:'待人工复核',
};
export function issueCodeText(code){
  return Object.hasOwn(issueCodeLabels,code)?issueCodeLabels[code]:(code??'');
}
export function recoveryModeText(mode){
  return Object.hasOwn(recoveryModeLabels,mode)?recoveryModeLabels[mode]:(mode??'');
}
export function browserStatusText(status){
  return Object.hasOwn(browserStatusLabels,status)?browserStatusLabels[status]:(status??'');
}
export function displayStatusText(code){
  return Object.hasOwn(displayStatusLabels,code)?displayStatusLabels[code]:(code??'');
}
export function blockerText(blocker){
  return Object.hasOwn(blockerLabels,blocker)?blockerLabels[blocker]:(blocker??'');
}
export function goalReasonText(code){
  if(typeof code==='string'&&code.startsWith('acceptance_not_verified:'))return '独立验收未通过：'+code.slice('acceptance_not_verified:'.length).trim();
  if(Object.hasOwn(outputReasons,code))return outputReasons[code];
  if(Object.hasOwn(issueCodeLabels,code))return issueCodeLabels[code];
  if(Object.hasOwn(recoveryModeLabels,code))return recoveryModeLabels[code];
  if(Object.hasOwn(browserStatusLabels,code))return browserStatusLabels[code];
  if(Object.hasOwn(displayStatusLabels,code))return displayStatusLabels[code];
  if(Object.hasOwn(blockerLabels,code))return blockerLabels[code];
  return code??'';
}
const diagnosticLabels={queued:'等待诊断',running:'正在检查',backoff:'冷却后重试',complete:'诊断已结束',exhausted:'自主诊断已达限额'};
const incidentLayerLabels={model:'模型',mcp:'工具适配器',skill:'技能',environment:'运行环境',harness:'调度内核',unknown:'未知层'};
const labels={observed:'待诊断',investigating:'诊断中',reproduced:'已复现',mitigated:'已缓解',verifying:'核实恢复',resolved:'已解决',blocked:'条件不足',closed_unresolved:'未解决关闭',active:'全局可用',candidate:'候选',retired:'已退役',quarantined:'隔离',promote:'本模型启用',retain:'本模型保留',retire:'本模型不再绑定',quarantine:'本模型禁用',insufficient:'证据不足'};
export function incidentLayerText(layer){
  return Object.hasOwn(incidentLayerLabels,layer)?incidentLayerLabels[layer]:(layer??'');
}
export function incidentStateText(state){
  return Object.hasOwn(labels,state)?labels[state]:(state??'');
}
export function scheduleText(g){
  if(g.kind!=='recurring')return '';
  const formatted=(g.triggerSpec??[]).filter(t=>t.kind!=='manual').map(t=>{
    if(t.kind==='interval'){
      const minutes=t.intervalMs/60000;
      if(minutes>=1440&&minutes%1440===0)return '每 '+minutes/1440+' 天';
      if(minutes>=60&&minutes%60===0)return '每 '+minutes/60+' 小时';
      return '每 '+Math.round(minutes)+' 分钟';
    }
    return t.kind==='daily'?'每天 '+t.scheduleLocalTime+' ('+t.scheduleTimeZone+')':t.eventType==='goal.run.succeeded'?'上游目标完成后联动':'事件触发';
  });
  const at=(g.nextDue??[]).filter(t=>t.at!==null).map(t=>t.at).sort((a,b)=>a-b)[0];
  return (formatted.join(' · ')||'手动触发')+(g.state==='active'&&at?' · 下次 '+new Date(at).toLocaleString():'')+(g.pendingSchedule?' · 新计划将在本次结束后生效':'');
}
export function renderGrowth(snapshot,esc,chip){
  const skills=snapshot.skills??[],incidents=snapshot.incidents??[];
  const unique=new Map(incidents.map(i=>[i.id,i]));
  document.getElementById('growth-list').innerHTML='<h2>能力评估</h2>'+(skills.length?skills.map(s=>`<article class="card"><div class="card-head"><strong>${esc(s.id)}</strong><span class="chip">${esc(s.currentProfile?.usable===false&&['promote','retain'].includes(s.currentProfile.decision)?'当前条件待复核':labels[s.currentProfile?.decision]??labels[s.state]??s.state)}</span></div><p class="meta">${esc(s.version.slice(0,12))} · ${esc(s.currentProfile?.reason??s.reviewReason??'尚无独立复评记录')}</p><p>${esc(s.provides.join(' · '))}</p>${s.currentProfile?.at?'<p class="meta">本模型最近复评 '+esc(new Date(s.currentProfile.at).toLocaleString())+'</p>':''}</article>`).join(''):'<p class="muted">暂无独立 Skill 评估记录。</p>')+'<h2>故障与恢复</h2>'+(Array.from(unique.values()).map(i=>`<article class="card"><div class="card-head"><strong>${esc(goalReasonText(i.evidence.code))}</strong><span class="chip">${esc(labels[i.state]??i.state)}</span></div><p class="meta">来源：${esc(incidentLayerText(i.suspectedLayer))} · ${i.confirmedLayer?'已核实 '+esc(incidentLayerText(i.confirmedLayer)):'尚未归因'} · 观察 ${i.count} 次 · 影响 ${i.affectedTaskIds?.length??1} 项任务</p>${i.diagnostic?'<p class="meta">自主诊断：'+esc(diagnosticLabels[i.diagnostic.state]??i.diagnostic.state)+' · '+esc(i.diagnostic.checks)+'/'+esc(i.diagnostic.maxChecks)+' 次</p>':''}<details><summary>具体原因与证据</summary><pre>${esc(i.evidence.detail)}</pre>${i.reproduction?'<p>独立复现：'+esc(i.reproduction.evidenceRef)+'</p>':''}${i.resolutionRef?'<p>处理证据：'+esc(i.resolutionRef)+'</p>':''}${i.issueDraft?'<p>本地 Issue 草稿（未提交）：</p><pre>'+esc(i.issueDraft.title)+'\n'+esc(i.issueDraft.body)+'</pre>':''}</details></article>`).join('')||'<p class="muted">暂无故障记录。</p>');
}
export function renderWork(snapshot,esc,chip,btn){
  const card=w=>`<article class="card worker-card"><div class="card-head"><span class="worker-avatar" aria-hidden="true">${esc((w.title||'W').slice(0,1))}</span><strong>${esc(w.title)}</strong>${chip(w.state==='eligible'&&!w.capabilities.length?'能力暂不可用':w.state)}</div><p class="meta">${w.lifecycle==='temporary'?'临时协作者':'长期工位'} · ${esc(w.role)}</p><progress value="${w.occupied}" max="${w.capacity}"></progress><p>${w.occupied}/${w.capacity} 工位占用</p><details><summary>已登记能力（${w.capabilities.length}）</summary><p>${esc(w.capabilities.join(' · '))}</p>${w.state==='eligible'?btn('下线并回收','worker-retire',w.id,w.revision):''}</details></article>`;
  const permanent=snapshot.workers.filter(w=>w.lifecycle==='permanent'),temps=snapshot.workers.filter(w=>w.lifecycle==='temporary');
  document.getElementById('worker-list').innerHTML=(permanent.map(card).join('')||'<p class="muted">暂无长期工位。请检查已配置模型及能力池。</p>')+(temps.length?`<details class="card temporary-group"><summary>临时协作者（${temps.length}）</summary><div class="worker-grid">${temps.map(card).join('')}</div></details>`:'');
}
export function bindMemory(api,esc,message){
  const form=requiredControl('memory-search',HTMLFormElement),results=document.getElementById('memory-results');let query='',busy=false;
  async function search(){
    if(!query)return;
    const data=await api('/memory?query='+encodeURIComponent(query));
    results.innerHTML='<h2>原始对话</h2>'+((data.local??[]).map(m=>`<article class="card"><p class="meta">${m.role==='user'?'你':'Kith'} · ${esc(new Date(m.at).toLocaleString())}</p><pre>${esc(m.text)}</pre></article>`).join('')||'<p class="muted">没有匹配的原始对话。</p>')+'<h2>长期记忆</h2>'+(!data.remote?.available?'<p class="muted">长期记忆引擎未配置或数据集尚未核实；原始对话仍可查询。</p>':((data.remote.items??[]).map(m=>`<article class="card"><p class="meta">${esc(m.kind)} · ${esc(m.basis)} · ${esc(m.occurredAt)}</p><p>${esc(m.text)}</p>${m.targetKind==='memory'&&m.kind!=='constraint'&&Number.isSafeInteger(m.revision)?`<details><summary>纠正或删除这条提炼记忆</summary><form class="memory-correction" data-id="${esc(m.id)}" data-revision="${m.revision}"><label>正确内容<textarea name="value" maxlength="4000" required rows="3"></textarea></label><button type="submit">保存更正</button></form><button type="button" data-memory-forget="${esc(m.id)}" data-revision="${m.revision}">删除提炼记忆</button><p class="meta">不会删除原始对话；历史仍可查询。</p></details>`:''}</article>`).join('')||'<p class="muted">没有匹配的长期记忆。</p>'));
  }
  form.addEventListener('submit',async e=>{e.preventDefault();query=String(new FormData(form).get('query')).trim();if(!query)return;try{await search();}catch(error){message(error.message);}});
  async function mutate(action,id,revision,value){
    if(busy)return;busy=true;
    try{
      const result=await api('/memory/'+action,{id,revision,operationId:crypto.randomUUID(),...(value!==undefined?{value}:{})});
      message(result.state==='confirmed'?'已核实记忆变更':result.state==='conflict'?'记忆有新版本，请核对后再修改':result.state==='uncertain'?'变更结果待核实，请刷新查询，不要重复提交':'记忆引擎暂不可用，未确认变更');
      await search();
    }catch(error){message(error.message);}finally{busy=false;}
  }
  results.addEventListener('submit',e=>{if(!(e.target instanceof Element))return;const f=e.target.closest('.memory-correction');if(!(f instanceof HTMLFormElement))return;e.preventDefault();const value=String(new FormData(f).get('value')).trim();if(value)void mutate('correct',f.dataset.id,Number(f.dataset.revision),value);});
  results.addEventListener('click',e=>{if(!(e.target instanceof Element))return;const b=e.target.closest('[data-memory-forget]');if(!(b instanceof HTMLButtonElement))return;if(window.confirm('删除此条提炼记忆？原始对话仍将保留。'))void mutate('forget',b.dataset.memoryForget,Number(b.dataset.revision));});
}
