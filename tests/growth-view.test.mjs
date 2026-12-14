import test from 'node:test';
import assert from 'node:assert/strict';
import { breakdown, calendarWeek, shares, stats, trend, usageTables } from '../web/growth-usage.js';
import { activityRequest, activityRow, timeline } from '../web/growth-feed.js';

test('growth uses seven local calendar days across a year boundary and fills gaps with zero', () => {
  const week = calendarWeek([
    { day:'2025-12-27', calls:99 },
    { day:'2025-12-29', calls:5, toolCalls:4 },
    { day:'2026-01-03', inputTokens:30, outputTokens:10, calls:2 },
  ], new Date(2026, 0, 3, 0, 10));
  assert.deepEqual(week.map(row => row.day), [
    '2025-12-28', '2025-12-29', '2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02', '2026-01-03',
  ]);
  assert.deepEqual(week.map(row => row.calls), [0,5,0,0,0,0,2]);
  const chart = trend(week,'tokens',6);
  assert.equal(chart.match(/data-day=/g).length,7);
  assert.match(chart,/data-day="6" aria-pressed="true"/);
  assert.match(chart,/7 天合计 <b>40<\/b> Token/);
  assert.match(chart,/<i style="height:25%"/);
  assert.match(trend(week,'calls',6), /7 天合计 <b>7<\/b> 次/);
  assert.match(trend(week,'tools',1), /7 天合计 <b>4<\/b> 次/);
});

test('growth handles zero use and computes averages per call independently of turns', () => {
  const week = calendarWeek();
  assert.doesNotMatch(stats({},week) + trend(week,'tokens',6) + usageTables({}), /NaN|Infinity|undefined/);
  assert.equal((trend(week,'tokens',6).match(/style="height:0%"/g) ?? []).length,7);
  assert.match(breakdown({},'lane'), /暂无 Token/);
  const cards = stats({totalCalls:2, totalTurns:4, totalToolCalls:5, totalDurationMs:120000},week);
  assert.match(cards, /平均每次调用 2.5 次工具/);
  assert.match(cards, /平均每次 1 分/);
});

test('model ranking includes the unlisted remainder and preserves small lane shares', () => {
  const usage = {
    totalInputTokens:9900, totalOutputTokens:100,
    byModel:[500,4000,2000,1000,1500].map((inputTokens,i) => ({ key:'m'+i, inputTokens })),
    byLane:[{ key:'chat',inputTokens:9999 }, { key:'task',outputTokens:1 }],
  };
  const models = shares(usage,'model');
  assert.deepEqual(models.map(row => row.name), ['m1','m2','m4','m3','其他']);
  assert.deepEqual(models.map(row => row.percent), [40,20,15,10,15]);
  assert.equal(shares(usage,'lane')[1].percent,0.01);
  assert.match(breakdown(usage,'lane'), /&lt;0.1%/);
});

test('model and billing detail escape names and distinguish missing call counts from zero', () => {
  const key = 'a'.repeat(160) + '"><img src=x>';
  const usage = { totalCalls:0, totalOutputTokens:5, byModel:[{key,outputTokens:5,calls:1}] };
  const html = usageTables(usage);
  assert.match(html,/data-label="调用">—/);
  assert.match(html,/data-label="调用">0/);
  for (const view of [html,breakdown(usage,'model')]) {
    assert.doesNotMatch(view,/<img/);
    assert.ok(view.includes('a'.repeat(160) + '&quot;&gt;&lt;img'));
  }
});

test('activity orders actionable rows first and routes feedback to exactly one reminder', () => {
  const topicKey = 'ws:blog-ops';
  const items = ['local','delivered','acked'].map((status,i) => ({
    id:'rem-'+i, topicKey, status, createdAt:'2026-01-0'+(i+1)+'T00:00:00Z',
  }));
  const runs = [{ id:'run/1', tier:'L3', status:'waiting_approval', createdAt:'2026-01-01T13:00:00+08:00' }];
  const rows = timeline(items,runs);
  assert.deepEqual(rows.map(r => r.data.id),['rem-1','run/1','rem-0','rem-2']);
  assert.deepEqual(activityRequest(rows[0],'ignored'),{
    path:'/api/proactive/ack', body:{topicKey,itemId:'rem-1',outcome:'ignored'},
  });
  assert.equal(activityRequest(rows[2],'acked').body.itemId,'rem-0');
  assert.equal(activityRequest(rows[3],'ignored'),undefined);
  assert.equal(activityRequest({...rows[0],data:{topicKey}},'acked'),undefined);
  assert.equal(activityRequest(rows[0],'approve'),undefined);
  assert.equal(activityRequest(rows[1],'acked'),undefined);
  assert.equal(activityRequest(rows[1],'approve').path,'/api/evolution/run%2F1/approve');
  assert.match(activityRow(rows[0],0),/data-desk="blog-ops"/);
  assert.doesNotMatch(activityRow(rows[3],3),/data-action=/);
});

test('activity preserves long details, escapes markup and only links a valid desk', () => {
  const body = 'x'.repeat(240) + '<script>demo</script>';
  const rows = timeline(
    [{status:'uncertain',title:'<img>',topicKey:'ws:a" onclick="test',body}],
    [{tier:'L1',summary:'L1 skill: <demo>',status:'applied',diffSummary:body}],
  );
  for (const html of rows.map(activityRow)) {
    assert.match(html,/<details>/);
    assert.ok(html.includes('x'.repeat(240) + '&lt;script&gt;'));
    assert.doesNotMatch(html,/<img|<script|<demo|data-desk=|onclick=/);
  }
  assert.match(activityRow(rows[1],1),/<strong>&lt;demo&gt;<\/strong>/);
});
