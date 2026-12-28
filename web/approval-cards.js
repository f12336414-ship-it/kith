import { escapeHtml } from './markdown.js';

export function approvalCards(approvals) {
  return approvals.map((a) => {
    const detail = a.explanation;
    const target = detail && [detail.scopeId, detail.platform, detail.account].filter(Boolean).join(' / ');
    const why = detail ? `<div class="perm-why"><b>${escapeHtml(target)} · ${escapeHtml(detail.label)}</b>
      <span>${escapeHtml(detail.source)}要求确认 · ${escapeHtml(detail.impact)}</span>
      <button type="button" data-rule-link="${escapeHtml(a.id)}">${detail.rule === 'mail' ? '查看执行限制' : '查看高级规则'}</button></div>` : '';
    const review = detail?.mailReview;
    const terms = review ? '<div class="perm-why"><b>本次依据：邮件委托 ' + escapeHtml(review.id) + ' · v' + escapeHtml(String(review.version)) + '</b>'
      + (review.softCriteria.length ? '<div>逐条人工核对（不会自动判断）：</div><ul>' + review.softCriteria.map(c => '<li>' + escapeHtml(c) + '</li>').join('') + '</ul>' : '') + '</div>' : '';
    const m = /^\[([^\]]+)\]\s*(.*)$/.exec(a.title || '');
    const reason = m ? m[1] : '';
    const rawSummary = m ? m[2] : (a.title || a.toolName || '');
    const summary = rawSummary.replace(/\s+/g, ' ').trim();
    const shortSummary = summary.length > 72 ? `${summary.slice(0, 72)}…` : summary;
    let rawCmd = a.toolName || '';
    const metaTags = [];
    if (a.rawInputJson) {
      try {
        const parsed = JSON.parse(a.rawInputJson);
        if (parsed && typeof parsed === 'object') {
          rawCmd = JSON.stringify(parsed, null, 2);
          if (typeof parsed.workDir === 'string' && parsed.workDir) metaTags.push(`workDir: ${parsed.workDir}`);
          if (typeof parsed.cwd === 'string' && parsed.cwd) metaTags.push(`cwd: ${parsed.cwd}`);
          if (typeof parsed.path === 'string' && parsed.path) metaTags.push(`path: ${parsed.path}`);
          if (typeof parsed.file_path === 'string' && parsed.file_path) metaTags.push(`file: ${parsed.file_path}`);
          if (typeof parsed.allowNetwork === 'boolean') metaTags.push(`网络: ${parsed.allowNetwork ? '允许' : '关闭'}`);
        } else if (typeof parsed === 'string') {
          rawCmd = parsed;
        }
      } catch {}
    }
    const showDetails = Boolean(rawCmd && (rawCmd !== shortSummary || rawCmd.length > 72 || rawCmd.includes('\n') || metaTags.length > 0));
    const metaHtml = metaTags.length
      ? `<div class="field-hint">${metaTags.map((t) => escapeHtml(t)).join(' · ')}</div>`
      : '';
    return `
      <div class="approval-item">
        <div class="approval-main">
          <div class="approval-head">
            <strong>需要你确认：</strong>
            ${reason ? `<span class="badge-pill badge-warn">${escapeHtml(reason)}</span>` : ''}
            <span>${escapeHtml(shortSummary)}</span>
            <span class="field-hint">(${escapeHtml(a.taskId)})</span>
          </div>
          ${why}
          ${terms}
          ${metaHtml}
          ${showDetails ? `<details class="approval-details" ${detail?.rule === 'mail' ? 'open' : ''}><summary>${detail?.rule === 'mail' ? '核对实际发件箱、所有收件人及完整邮件草稿' : '查看操作参数（已脱敏）'}</summary><pre class="approval-cmd">${escapeHtml(rawCmd)}</pre></details>` : ''}
        </div>
        <div class="row-actions approval-actions">
          ${detail?.reusable ? `<select aria-label="授权有效范围" data-grant>
            <option value="once">仅本次</option>
            <option value="task">本任务内同类操作</option>
            <option value="scope">${detail.scopeId === 'main' ? '主对话派单' : '此工位'}以后同类操作</option>
          </select>` : ''}
          <button type="button" class="btn btn-sm btn-primary" data-ok="${escapeHtml(a.id)}">${detail?.reusable ? '同意' : '仅允许本次'}</button>
          <button type="button" class="btn btn-sm btn-danger" data-no="${escapeHtml(a.id)}">拒绝</button>
        </div>
      </div>
    `;
  }).join('');
}

export function bindApprovalCards(bar, approvals, {api, showToast, locate, onResolved}) {
  bar.querySelectorAll('[data-rule-link]').forEach(b => b.onclick = () => {
    const item = approvals.find(a => a.id === b.dataset.ruleLink);
    locate(item.explanation);
  });
  bar.querySelectorAll('[data-ok],[data-no]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.ok || b.dataset.no;
    const grant = b.dataset.ok ? b.parentElement.querySelector('[data-grant]')?.value || 'once' : 'once';
    if (grant === 'scope') {
      const d = approvals.find(a => a.id === id).explanation;
      const scope = [d.scopeId, d.platform, d.account].filter(Boolean).join(' / ');
      if (!window.confirm(`允许 ${scope} 今后自动执行“${d.label}”？可在权限中心撤销。`)) return;
    }
    b.disabled = true;
    try {
      const decision = b.dataset.ok ? 'approved' : 'denied';
      const result = await api(`/api/approvals/${encodeURIComponent(id)}/resolve`, {
        method: 'POST', body: JSON.stringify({ decision, grant }),
      });
      showToast(result?.status !== decision ? '该请求已被处理' : b.dataset.ok ? '已同意本次请求' : '已拒绝该操作');
      await onResolved(grant);
    } catch (error) { showToast(error.message); }
    finally { b.disabled = false; }
  }));
}
