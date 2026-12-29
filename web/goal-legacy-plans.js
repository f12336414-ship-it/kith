import {escapeHtml as esc} from './markdown.js';

// Display immutable migration evidence, never enable an original subscription,
// mint a grant or infer an execution result from its old setting.
/**
 * @typedef {{name?:string|null,event_type?:string|null,schedule_local_time?:string|null,schedule_time_zone?:string|null,interval_sec?:number|null}} SourceFields
 * @typedef {{id:string,disposition:string,reason:string,details?:SourceFields|null}} TriggerRecord
 * @typedef {{sourceTable?:string,unmappedTriggerCount?:number|null,metadata?:{triggerCoverage?:readonly TriggerRecord[]}|null}} WorkHistory
 */
const reasons={
  event_source_filter_and_cursor_unverified:'事件来源、筛选条件和读取位置尚未核实。',
  monitor_adapter_not_verified:'原监控方式没有已核实的执行适配。',
  legacy_wait_or_embedded_monitor_requires_review:'原监控脚本或等待条件需要核实。',
  owner_missing:'找不到原计划所属的目标。',owner_was_manual_only:'原工位只允许手动触发。',
  original_status_requires_review:'原计划状态需要核实。',goal_trigger_limit:'原计划数超过可承载上限。',
  invalid_target_or_due_time:'原目标内容或执行时间无效。',invalid_local_schedule:'原本地时间配置不完整。',
  invalid_time_zone:'原计划时区无效。',unsupported_interval:'原执行间隔不受支持。',
};
/** @param {WorkHistory|null|undefined} data */
export function legacyReviewBlock(data){
  if(data?.sourceTable!=='workstreams'||data.unmappedTriggerCount===0)return '';
  const count=data.unmappedTriggerCount;
  return typeof count==='number'&&Number.isSafeInteger(count)&&count>0
    ?'有 '+count+' 条旧触发规则未转换，不能据此恢复整个目标。原记录保留，不会重放。'
    :'这份旧记录没有完整的触发核对清单，不能直接恢复整个目标。';
}
/** @param {WorkHistory} data */
export function legacyPlanMarkup(data){
  if(!data.metadata)return '';
  const coverage=data.metadata.triggerCoverage;
  let summary='';
  if(data.sourceTable==='workstreams'){
    const registered=Array.isArray(coverage)&&Number.isSafeInteger(data.unmappedTriggerCount);
    const descriptions=registered?coverage.map(row=>{
      const d=row.details??{},label=d.name||d.event_type||row.id;
      let status;
      if(row.disposition==='mapped'&&row.reason==='daily')status='已转换：每天 '+(d.schedule_local_time??'')+'（'+(d.schedule_time_zone??'')+'）。';
      else if(row.disposition==='mapped'&&row.reason==='interval')status='已转换：每 '+d.interval_sec+' 秒。';
      else if(row.disposition==='mapped')status='已转换为目标计划。';
      else if(row.disposition==='inactive')status='原已停用，未启用。';
      else if(row.disposition==='untranslated')status='未转换：'+(Object.hasOwn(reasons,row.reason)?reasons[row.reason]:'原规则尚未核实。');
      else status='转换状态待核实。';
      return '<li><strong>'+esc(label)+'</strong> · '+esc(status)+'</li>';
    }).join(''):'';
    summary='<section data-legacy-trigger-summary><h3>原触发计划</h3>'+
      (descriptions?'<ul>'+descriptions+'</ul>':registered?'<p class="meta">原记录没有登记自动触发规则。</p>':'<p class="meta">这份旧记录没有完整的触发核对清单。</p>')+
      (descriptions?'<p class="meta">此处是迁移时的记录，不是当前授权或执行回执。'+(coverage?.length===64?'此处最多显示 64 条。':'')+'</p>':'')+'</section>';
  }
  return summary+'<details><summary>查看原始配置（只读）</summary><pre>'+esc(JSON.stringify(data.metadata,null,2))+'</pre></details>';
}
