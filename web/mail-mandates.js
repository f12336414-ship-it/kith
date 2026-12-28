import { escapeHtml as esc } from './markdown.js';
import { option } from './permission-editor.js';

const url = '/api/mail-mandates';
const post = (api, url, value) => api(url, { method: 'POST', body: JSON.stringify(value) });
const days = ['一','二','三','四','五','六','日'];
const hhmm = minute => String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
const minuteOf = time => { const [h, m] = time.split(':').map(Number); return h * 60 + m; };
const weekdayText = a => a.map(n => '周' + days[n - 1]).join('、');

export function mailMandateSummary(s) {
  return `<dl class="mandate-summary">
    <dt>动作 / 范围</dt><dd>发送纯邮件（无附件） · ${esc(s.scopeId)}</dd>
    <dt>发件身份</dt><dd>${esc(s.sender)} · ${esc(s.accountId)}</dd>
    <dt>允许的目标地址</dt><dd>${s.recipients.map(esc).join('、')}（含抄送、密送和回复地址）</dd>
    <dt>时间与配额</dt><dd>${esc(weekdayText(s.weekdays))} ${hhmm(s.startMinute)}–${hhmm(s.endMinute)}（${esc(s.timeZone)}），每天最多 ${esc(s.dailyLimit)} 次</dd>
    <dt>到期</dt><dd>${esc(s.expiresAt)}（UTC）</dd>
    ${s.softCriteria?.length ? '<dt>需逐封确认的语义条件</dt><dd>' + s.softCriteria.map(esc).join('；') + '</dd>' : ''}
  </dl>`;
}

export async function renderMailMandates(root, { api, emails = [], workstreams = [] }) {
  const scopes = [['main', '主对话派单'], ...workstreams.filter(w => w.status === 'active' && w.slug !== 'discovery')
    .map(w => ['ws:' + w.slug, w.title || w.slug])];
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  root.innerHTML = `<div class="perm-tip">把“哪个账号，可以在什么时候，给谁发信”保存成可撤销委托。此处只涉及 Kith 受控邮件工具；不会发送测试邮件，也不会授权浏览器、Shell 或第三方邮箱工具。</div>
    <h4>发信限制（优先于委托）</h4><div data-restrictions aria-live="polite"></div>
    <details class="perm-record"><summary>添加发信限制</summary>
      <form data-restrict><div class="perm-filter">
        <label>范围<select name="scopeId">${[['global','全部工位和主对话'],...scopes].map(([id,n])=>option(id,n,'global')).join('')}</select></label>
        <label>发件账号<select name="accountId"><option value="">全部账号</option>${emails.map(a=>option(a.id,a.email,'')).join('')}</select></label>
        <label>执行限制<select name="effect"><option value="forbid">禁止发送</option><option value="ask">逐封确认</option></select></label>
      </div><button type="submit" class="btn btn-danger">立即生效</button></form>
    </details>
    <h4>待核验的邮件</h4><div data-unresolved aria-live="polite"></div><h4>现有委托</h4><div data-list aria-live="polite">正在读取…</div>
    <details class="perm-record"><summary>新建邮件委托</summary>
    <form data-create>
      <div class="perm-filter">
        <label>执行范围<select name="scopeId">${scopes.map(([id,n]) => option(id,n,'main')).join('')}</select></label>
        <label>发件账号<select name="accountId" required><option value="">请选择</option>${emails.map(a => option(a.id, a.email, '')).join('')}</select></label>
        <label>每日上限<input name="dailyLimit" type="number" value="1" min="1" required></label>
      </div>
      <label>目标地址（仅完整邮箱地址，多个用逗号或换行）<textarea name="recipients" required maxlength="12000"></textarea></label>
      <div class="perm-filter">
        <label>有效截止（浏览器本地时间）<input name="expiresAt" type="datetime-local" required></label>
        <label>每日开始<input name="start" type="time" value="08:00" required></label>
        <label>每日结束（不含）<input name="end" type="time" value="17:00" required></label>
        <label>规则时区<input name="timeZone" required maxlength="80" value="${esc(zone)}"></label>
      </div>
      <fieldset><legend>执行日</legend>${days.map((d,i) => `<label><input type="checkbox" name="day" value="${i+1}" ${i<5?'checked':''}>周${d}</label>`).join(' ')}</fieldset>
      <label>可选任务准则（每行一条；填写后须逐封确认）<textarea name="criteria" maxlength="3600"></textarea></label>
      <button type="submit" class="btn"${emails.length ? '' : ' disabled'}>预览委托</button>
      ${emails.length ? '' : '<p>先在“邮箱绑定”中添加自己的账号。</p>'}
    </form><div data-preview aria-live="polite"></div></details>
    <p data-status role="status"></p>`;
  const form = root.querySelector('[data-create]'), list = root.querySelector('[data-list]');
  const preview = root.querySelector('[data-preview]'), status = root.querySelector('[data-status]');
  let revision = 0;
  const invalidate = () => { revision++; preview.replaceChildren(); };
  form.addEventListener('input', invalidate);
  form.addEventListener('change', invalidate);

  const restrictionForm = root.querySelector('[data-restrict]');
  restrictionForm.onsubmit = async e => {
    e.preventDefault();
    const data = new FormData(restrictionForm), btn = restrictionForm.querySelector('button');
    btn.disabled = true;
    try {
      await post(api, url + '/restrictions', { scopeId: data.get('scopeId'), accountId: data.get('accountId') || undefined, effect: data.get('effect') });
      status.textContent = '限制已生效；适用的邮件委托也受此限制。';
      await refresh();
    } catch (err) { status.textContent = err.message; }
    finally { btn.disabled = false; }
  };

  async function refresh() {
    const { mandates, unresolved = [], restrictions = [] } = await api(url);
    const restricted = root.querySelector('[data-restrictions]');
    restricted.innerHTML = restrictions.map(r => `<article class="perm-record">
      <strong>${r.effect === 'forbid' ? '禁止发送' : '逐封确认'} · ${esc(r.scopeKey)}</strong>
      <p>${esc(r.sourceText)}</p><button type="button" class="btn btn-sm" data-lift="${esc(r.id)}">撤销此限制</button></article>`).join('') || '暂无显式邮件限制。';
    for (const btn of restricted.querySelectorAll('[data-lift]')) btn.onclick = async () => {
      const r = restrictions.find(item => item.id === btn.dataset.lift);
      if (!confirm('撤销这条执行限制？其适用范围内已有的邮件委托可能恢复自动执行：' + r.sourceText)) return;
      btn.disabled = true;
      try {
        await post(api, '/api/memory/local-constraints/' + encodeURIComponent(r.id) + '/revoke', { reason: '从邮件委托设置人工撤销' });
        status.textContent = '限制已撤销；其余限制仍生效。';
        await refresh();
      } catch (err) { status.textContent = err.message; btn.disabled = false; }
    };
    const checks = root.querySelector('[data-unresolved]');
    checks.innerHTML = unresolved.map(r => `<form class="perm-record" data-settle="${esc(r.id)}">
      <strong>${esc(r.account)} · ${esc(r.scopeId)}</strong>
      <p>状态不明：${esc(r.title || '（无主题）')} → ${esc(r.targetHint || '（目标未记录）')}。同一范围和账号的新发信暂停，不能因为没看到回复就判断未送达。</p>
      <label>核验结果<select required name="status"><option value="">请选择</option><option value="confirmed">已确认邮件被接收</option><option value="failed_safe">已确认未发出，可重新派单</option></select></label>
      <label>依据<input name="evidence" required maxlength="500" placeholder="例如：收件方提供的回执或服务商的明确拒收记录"></label>
      <button type="submit" class="btn">记录人工核验</button></form>`).join('') || '暂无待核验邮件。';
    for (const f of checks.querySelectorAll('[data-settle]')) f.onsubmit = async e => {
      e.preventDefault();
      const btn = f.querySelector('button'), data = new FormData(f);
      btn.disabled = true;
      try {
        await post(api, url + '/unresolved/' + encodeURIComponent(f.dataset.settle) + '/resolve',
          {status:data.get('status'), evidence:data.get('evidence')});
        status.textContent = '核验结果已记录，不会触发重发。';
        await refresh();
      } catch (err) {status.textContent=err.message;btn.disabled=false;}
    };
    list.innerHTML = mandates.map(m => {
      const expired = Date.parse(m.expiresAt) <= Date.now();
      const active = m.status === 'active' && !expired;
      return `<details class="perm-record"><summary>${esc(m.sender)} · ${esc(m.scopeId)} · ${active ? '生效中' : m.status === 'revoked' ? '已撤销' : '已到期'}</summary>
        ${mailMandateSummary(m)}
        <div>委托 ID <code>${esc(m.id)}</code> · 版本 ${esc(m.version)}</div>
        ${active ? `<button type="button" class="btn btn-sm btn-danger" data-revoke="${esc(m.id)}">立即撤销委托</button>
          <form data-dispatch="${esc(m.id)}"><fieldset><legend>用此委托派单</legend>
            <p>只选择本次允许的目标。授权范围内可能直接发送；不要在任务描述中放密码。</p>
            ${m.recipients.map(a => `<label><input type="checkbox" name="target" value="${esc(a)}">${esc(a)}</label>`).join(' ')}
            <label>这封信要办什么事？<textarea name="objective" required maxlength="2000"></textarea></label>
            <button type="submit" class="btn">派发邮件任务</button>
          </fieldset></form>` : ''}
      </details>`;
    }).join('') || '暂无邮件委托。未覆盖的发信需要单次确认。';
    for (const f of list.querySelectorAll('[data-dispatch]')) {
      const m = mandates.find(row => row.id === f.dataset.dispatch);
      let key = crypto.randomUUID();
      f.oninput = () => {key=crypto.randomUUID();};
      f.onsubmit = async e => {
        e.preventDefault();
        const data = new FormData(f), recipients = data.getAll('target');
        const objective = String(data.get('objective') ?? '').trim(), submit = f.querySelector('button');
        if (!recipients.length || !objective) {status.textContent='请选择本次目标并填写任务。';return;}
        submit.disabled = true;
        try {
          const r = await post(api, '/api/tasks', {kind:'agent-job',scopeId:m.scopeId,title:'委托邮件任务',sideEffect:true,
            idempotencyKey:'mail-ui:' + key,payload:{objective,mailRequest:{mandateId:m.id,recipients}}});
          status.textContent = '任务已派发：' + r.task.id + '。派单不等于已发送，请到任务页查看实际回执。';
          await refresh();
        } catch (err) {status.textContent=err.message+'；如请求超时请先核对任务列表。';submit.disabled=false;}
      };
    }
    for (const btn of list.querySelectorAll('[data-revoke]')) {
      btn.onclick = async () => {
        const m = mandates.find(row => row.id === btn.dataset.revoke);
        btn.disabled = true;
        try {
          await post(api, url + '/' + encodeURIComponent(m.id) + '/revoke', { expectedVersion: m.version });
          status.textContent = '已撤销。系统不会再依此委托开始发送；在途邮件的结果需核实。';
          await refresh();
        } catch (e) { status.textContent = e.message; btn.disabled = false; }
      };
    }
  }
  form.onsubmit = async e => {
    e.preventDefault();
    invalidate(); status.textContent = '';
    const seq = revision;
    const data = new FormData(form);
    const val = k => String(data.get(k) ?? '').trim();
    const end = new Date(val('expiresAt'));
    if (!Number.isFinite(end.getTime())) { status.textContent = '请选择有效截止时间。'; return; }
    const draft = {
      scopeId: val('scopeId'), accountId: val('accountId'), recipients: val('recipients').split(/[\s,，;；]+/).filter(Boolean),
      dailyLimit: Number(val('dailyLimit')), timeZone: val('timeZone'), weekdays: data.getAll('day').map(Number),
      startMinute: minuteOf(val('start')), endMinute: minuteOf(val('end')), expiresAt: end.toISOString(),
      softCriteria: val('criteria').split(/\n/).map(x => x.trim()).filter(Boolean),
    };
    try {
      const { previewId, spec } = await post(api, url + '/preview', draft);
      if (seq !== revision) return;
      preview.innerHTML = `<article class="perm-tip"><div><strong>未签发：请核对以下权限</strong>${mailMandateSummary(spec)}
        <p>签发后，匹配此委托和任务授权的受控发信可不再逐次询问。修改任一条件必须重新预览。</p>
        <button class="btn btn-primary" type="button" data-issue>确认并签发此委托</button></div></article>`;
      const btn = preview.querySelector('[data-issue]');
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await post(api, url + '/issue', { previewId });
          invalidate();
          form.reset();
          status.textContent = '委托已签发；尚未发送任何邮件。';
          await refresh();
        } catch (e) { invalidate(); status.textContent = e.message; }
      };
    } catch (e) { if (seq === revision) status.textContent = e.message; }
  };
  try { await refresh(); }
  catch (e) { list.textContent = '无法读取邮件委托：' + e.message; }
}
