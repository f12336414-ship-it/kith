import { escapeHtml as esc } from './markdown.js';

export const names = {
  ask: '每次确认', allow: '自动执行', deny: '禁止执行', redirect: '自动换方案',
  inbox: '仅留待办', digest: '汇总提醒', push: '立即推送',
  once: '仅本次同意', task: '任务内同意', scope: '范围内同意', approved: '已同意',
  denied: '已拒绝', expired: '已过期', pending: '待处理',
};
export const option = (v, label, active) =>
  `<option value="${esc(v)}" ${v === active ? 'selected' : ''}>${esc(label)}</option>`;
const matches = (t, s) => t.scopeId === s.scopeId && t.platform === s.platform && t.account === s.account;

export function current(policy, target) {
  const { scopeId, platform } = target;
  if (platform) return policy.targets?.find(t => matches(t, target)) ?? {};
  const rules = scopeId ? policy.scopes[scopeId] : policy.defaults;
  return { rules, notifications: policy.notifications?.[scopeId] };
}

export function change(policy, target, field, key, value) {
  const { scopeId, platform, account } = target;
  const previous = current(policy, target);
  const values = { ...previous[field] };
  if (value) values[key] = value;
  else delete values[key];
  const assign = (obj, name, v) => {
    if (Object.keys(v).length) obj[name] = v;
    else delete obj[name];
  };
  if (platform) {
    const list = policy.targets ??= [];
    const entry = list.find(t => matches(t, target)) ?? { scopeId, platform, account, rules: {} };
    if (field === 'rules') entry.rules = values;
    else assign(entry, field, values);
    if (Object.keys(entry.rules).length || entry.notifications) {
      if (!list.includes(entry)) list.push(entry);
    } else policy.targets = list.filter(t => !matches(t, target));
    if (!policy.targets.length) delete policy.targets;
  } else if (field === 'notifications') {
    assign(policy.notifications ??= {}, scopeId, values);
    if (!Object.keys(policy.notifications).length) delete policy.notifications;
  } else if (scopeId) assign(policy.scopes, scopeId, values);
  else policy.defaults = values;
}

export function ruleCard(key, spec, effective, override, highlight) {
  const { decision, source, notification, notificationSource, choices } = effective;
  if (key === 'mail') {
    const active = override.notifications?.mail ?? '';
    return `<article class="perm-row" data-key="mail"><div><strong>邮件审批提醒</strong><p>执行权限在权限中心的“业务委托 / 暂停与限制”管理；此处只选择未通过业务委托自动执行时的提醒方式。</p></div>
      <label>通知方式<select data-field="notifications" data-rule="mail">${option('', '继承 · ' + names[notification], active)}${['push','inbox','digest'].map(v => option(v, names[v], active)).join('')}</select></label></article>`;
  }
  const selector = (field, options, result, label, from) => {
    const conditional = field === 'rules' && effective.conditional;
    const active = override[field]?.[key] ?? '';
    const values = ['', ...new Set([...options, ...(active ? [active] : [])])];
    return `<label><span>${label}</span><select data-field="${field}" data-rule="${key}" aria-label="${esc(spec.label + label)}">
      ${values.map(value => option(value, value ? names[value] : active ? '恢复继承' : conditional ? '继承 · 按账号' : '继承 · ' + names[result], active)).join('')}
      </select><small>${conditional ? '全授权 · 账号明确时自动' : esc(from)}${active && result !== active ? ' · 实际' + names[result] : ''}</small></label>`;
  };
  return `<article class="perm-row ${highlight ? 'perm-selected' : ''}" data-key="${key}">
    <div><strong><i class="perm-dot perm-${decision}"></i>${esc(spec.label)}</strong><p>${esc(spec.impact)}</p></div>
    ${choices.length > 1 ? selector('rules', choices, decision, '执行方式', source) : '<span class="perm-fixed">固定禁止</span>'}
    ${decision === 'ask' ? selector('notifications', ['push','inbox','digest'], notification, '通知方式', notificationSource)
      : '<small>无需审批</small>'}
  </article>`;
}

export function allowAllSummary(active) {
  return `<section class="perm-all-card">
    <div class="perm-all-head"><strong><i class="perm-dot perm-allow"></i>全部允许放行</strong><span>${active ? '已生效' : '保存后生效'}</span></div>
    <p>未迁移且可自动放行的普通工具操作（命令脚本、文件、记忆、技能、沙箱、安装、预算、桌面控制与平台外发等）将可能直接执行，原有普通规则中的禁止与每次确认（deny/ask）也会被覆盖。受控邮件只认业务委托或具体的单次批准；独立本地执行禁令仍有效。</p>
    <p class="perm-all-redline"><strong>系统保护红线始终生效：</strong>敏感凭据与密钥（.env / .ssh / kith.db 等）、本机管理与浏览器调试端口、Watchdog、跨工位档案直写、主对话 L0 只读以及探索/只读/外包任务隔离仍会强制拦截。</p>
    <small>随时可切回「按规则细分」，你之前保存的细分规则会被保留。</small>
  </section>`;
}

export function reviewRows(data, rules, scopes, pageSize, allowAll = false) {
  const targetName = t => [scopes.get(t.scopeId) || t.scopeId, t.platform, t.account].filter(Boolean).join(' / ');
  const tips = data.suggestions.map(({ target, rule, approved }, index) =>
    `<div class="perm-tip"><div>${esc(targetName(target))} · ${esc(rules[rule].label)}<p>已同意 ${approved} 次，未见拒绝。可将这条规则设为自动执行。</p></div>
      <button type="button" class="btn btn-sm" data-suggest="${index}">加入草稿</button></div>`).join('');
  const records = data.rows.slice(0, pageSize).map((row, i) => {
    const { rule, decision, source, notification, before, after, estimated } = row;
    const result = names[row.outcome] || (row.approvalId ? '待处理' : '');
    const explain = r => names[r.decision] + (r.decision === 'ask' ? ' · ' + names[r.notification] : '');
    return `<details class="perm-record">
      <summary><time>${esc(new Date(row.time).toLocaleString('zh-CN',{hour12:false}))}</time>
        <strong>${esc(rules[rule]?.label || rule)}</strong><span>${esc(names[decision])} ${esc(result)}</span></summary>
      <div>${esc(targetName(row))} · ${esc(source)}${estimated ? '（缺少当时的工作目录与工具类型）' : ''}</div>
      <p>${esc(row.reason)}${decision === 'ask' ? ' · ' + names[notification] : ''}</p>
      <p>命中规则 · ${row.rules.map(k => esc(rules[k]?.label || k)).join('、')}</p>
      ${row.observedOnly ? '<p>受控邮件：这是当时的真实裁决，不参与旧规则回放。</p>' : `<p>现行 ${explain(before)} → 草稿 ${explain(after)}（${esc(after.source)}）</p>`}
      <small>${esc([row.taskId, row.approvalId].filter(Boolean).join(' · '))}</small>
      ${allowAll || row.observedOnly ? '' : `<button type="button" class="btn btn-sm" data-locate="${i}">定位规则</button>`}
    </details>`;
  }).join('');
  return tips + (records || '<p>当前范围还没有可回放的操作。</p>') +
    (data.rows.length > pageSize ? '<button class="btn" type="button" data-more>显示更多记录</button>' : '');
}
