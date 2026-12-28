import { escapeHtml } from './markdown.js';

export function approvalCards(approvals) {
  return approvals.map((a) => {
    const detail = a.explanation;
    const why = detail ? `<div class="perm-why"><b>${escapeHtml(detail.label||'本次操作')}</b>
      <span>${escapeHtml(detail.impact||'需要你明确决定是否执行。')}</span></div>` : '';
    const review = detail?.mailReview;
    const terms = review ? '<div class="perm-why"><b>为这个目标执行：' + escapeHtml(review.goal || '发送邮件') + '</b><small>授权记录 ' + escapeHtml(review.id) + ' · 版本 ' + escapeHtml(String(review.version)) + '</small>'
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

          </div>
          ${why}
          ${terms}
          ${metaHtml}
          ${showDetails ? `<details class="approval-details" open><summary>${detail?.rule === 'mail' ? '核对实际发件箱、所有收件人及完整邮件草稿' : '查看这一次的具体操作'}</summary><pre class="approval-cmd">${escapeHtml(rawCmd)}</pre><small>${escapeHtml([a.toolName,detail?.scopeId,detail?.platform,detail?.account,a.taskId].filter(Boolean).join(' · '))}</small></details>` : ''}
        </div>
        <div class="row-actions approval-actions">
          <button type="button" class="btn btn-sm btn-primary" data-ok="${escapeHtml(a.id)}">仅同意本次</button>
          <button type="button" class="btn btn-sm btn-danger" data-no="${escapeHtml(a.id)}">拒绝</button>
        </div>
      </div>
    `;
  }).join('');
}

export function bindApprovalCards(bar,approvals,{api,showToast,onResolved}){
  bar.querySelectorAll('[data-ok],[data-no]').forEach(b=>b.addEventListener('click',async()=>{
    const id=b.dataset.ok||b.dataset.no;
    const buttons=b.parentElement.querySelectorAll('button');
    if(b.disabled)return;
    for(const button of buttons)button.disabled=true;
    try{
      const decision=b.dataset.ok?'approved':'denied';
      const result=await api('/api/approvals/'+encodeURIComponent(id)+'/resolve',{method:'POST',body:JSON.stringify({decision,grant:'once'})});
      showToast(result?.status!==decision?'该请求已被处理':decision==='approved'?'已同意本次请求':'已拒绝该操作');
      await onResolved?.();
    }catch(err){showToast(err.message);}
    finally{for(const button of buttons)button.disabled=false;}
  }));
}
