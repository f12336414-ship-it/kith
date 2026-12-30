import test from 'node:test';
import assert from 'node:assert/strict';
import {
  goalReasonText,
  incidentLayerText,
  incidentStateText,
  issueCodeText,
  recoveryModeText,
  browserStatusText,
  displayStatusText,
  blockerText,
} from '../web/goal-user-panels.js';
test('Goal result blockers distinguish missing artifacts, invalid return format, connectivity and budget',()=>{
  assert.match(goalReasonText('declared_output_uncommitted'),/成果没有完整保存.+不会重复执行/);
  assert.match(goalReasonText('goal_verifier_output_invalid'),/验收模型已回复.+返回格式无效/);
  assert.match(goalReasonText('goal_plan_output_invalid'),/规划模型已回复.+没有开始执行/);
  assert.match(goalReasonText('goal_worker_output_invalid'),/成果格式无效/);
  assert.equal(goalReasonText('goal_provider_unavailable'),'等待模型执行环境恢复');
  assert.match(goalReasonText('goal_provider_quota_or_transient'),/配额不足|限流|网络异常/);
  assert.equal(goalReasonText('goal_budget_exhausted'),'目标预算已达上限');
  assert.equal(goalReasonText(undefined),'');
});
test('All recovery issue codes, modes, browser statuses, blockers, and display statuses have readable Chinese labels',()=>{
  const issueCodes=[
    'missing_evidence',
    'stale_evidence',
    'incomplete_output',
    'quality_insufficient',
    'effect_unknown',
    'access_required',
    'provider_unavailable',
    'goal_conflict',
    'budget_exhausted',
  ];
  for(const code of issueCodes){
    const label=issueCodeText(code);
    assert.notEqual(label,code,`issue code ${code} leaked raw enum`);
    assert.match(label,/[\u4e00-\u9fff]/);
    assert.equal(goalReasonText(code),label);
  }
  const modes=[
    'reverify',
    'collect_evidence',
    'revise_output',
    'retry_step',
    'reconcile_effect',
    'wait_environment',
    'human_review',
  ];
  for(const mode of modes){
    const label=recoveryModeText(mode);
    assert.notEqual(label,mode,`recovery mode ${mode} leaked raw enum`);
    assert.match(label,/[\u4e00-\u9fff]/);
    assert.equal(goalReasonText(mode),label);
  }
  const browserStatuses=[
    'CONTENT_READY',
    'PARTIAL_CONTENT',
    'LOGIN_REQUIRED',
    'EMPTY_CONFIRMED',
    'TAB_NOT_FOUND',
    'LOAD_TIMEOUT',
  ];
  for(const status of browserStatuses){
    const label=browserStatusText(status);
    assert.notEqual(label,status,`browser status ${status} leaked raw enum`);
    assert.match(label,/[\u4e00-\u9fff]/);
    assert.equal(goalReasonText(status),label);
  }
  assert.equal(blockerText('human_review'),'待人工复核');
  assert.equal(goalReasonText('human_review'),'待人工复核');
  const displayStatuses=[
    'active_running',
    'auto_recovering',
    'verifying',
    'pending_action',
    'paused',
    'accepted',
    'failed',
    'cancelled',
  ];
  for(const code of displayStatuses){
    const label=displayStatusText(code);
    assert.notEqual(label,code,`display status ${code} leaked raw enum`);
    assert.match(label,/[\u4e00-\u9fff]/);
    assert.equal(goalReasonText(code),label);
  }
  const recoveryReasons=[
    'invalid_request',
    'duplicate_request',
    'runtime_stopped',
    'stale_or_invalid_task_state',
    'stale_attempt',
    'verification_not_blocked',
    'effect_unknown_requires_reconciliation',
    'unsupported_recovery_mode',
    'recovery_rounds_exhausted',
    'attempt_limit_reached',
    'no_read_only_capabilities',
    'task_not_recoverable',
    'task_not_found',
    'human_review_handler_unavailable',
    'reconcile_handler_unavailable',
    'recovery_handler_unavailable',
    'reconcile_rejected',
    'reconcile_requested',
    'reverify_queued',
    'recovery_dispatched',
    'task_cancelled',
    'verification_woken',
    'use_run_cancel_endpoint',
    'manual_recovery_request',
    'human_review_reverify',
    'human_review_collect_evidence',
    'human_review_revise_output',
    'human_review_retry_step',
    'human_review_cancelled',
    'external_effect_already_recorded',
    'managed_adapter_invocation_failed',
    'navigation_scope_blocked',
    'page_navigation_failed',
  ];
  for(const code of recoveryReasons){
    const label=goalReasonText(code);
    assert.notEqual(label,code,`recovery reason ${code} leaked raw enum`);
    assert.match(label,/[\u4e00-\u9fff]/);
  }
  assert.equal(incidentLayerText('mcp'),'工具适配器');
  assert.equal(incidentStateText('blocked'),'条件不足');
});
