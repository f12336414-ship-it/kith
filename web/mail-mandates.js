import { escapeHtml as esc } from './markdown.js';
import { option } from './permission-editor.js';

const url = '/api/mail-mandates';
export const postPermission = (api, url, value) => api(url, { method: 'POST', body: JSON.stringify(value) });
const days = ['一','二','三','四','五','六','日'];
const hhmm = minute => String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
const minuteOf = time => { const [h, m] = time.split(':').map(Number); return h * 60 + m; };
const weekdayText = a => a.map(n => '周' + days[n - 1]).join('、');

export const mailScopes = workstreams => [['main', '主对话派单'], ...workstreams.filter(w => w.status === 'active' && w.slug !== 'discovery').map(w => ['ws:' + w.slug, w.title || w.slug])];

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

export async function renderMailMandates(root, { api, emails = [], workstreams = [], emailsError, openAdvanced = () => {} }) {
  const scopes = mailScopes(workstreams);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  root.innerHTML = `<article class="perm-callout"><strong>业务委托目前仅支持受控邮件</strong><p>这是长期委托，不是全权限。文件、浏览器、Shell、账号设置、其他外部发布仍遵守独立安全边界与高级规则，不能借邮件委托解锁。</p><button type="button" class="btn btn-sm" data-advanced-link>查看高级安全设置</button></article>
    <div class="perm-section-head"><div><h4>授权 Kith 代发邮件</h4><p>先设定发件账号、收件人、有效期与上限。实际任务仍受禁令、运行环境和硬边界约束。</p></div></div>
    <div data-list aria-live="polite">正在读取现有委托…</div>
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
      ${emails.length ? '' : emailsError ? '<p>邮箱配置无法读取，暂不可新建委托。</p>' : '<p>先在“邮箱绑定”中添加自己的账号。</p>'}
    </form><div data-preview aria-live="polite"></div></details>
    <p data-status role="status"></p>`;
  root.querySelector('[data-advanced-link]').onclick = () => openAdvanced();
  const form = root.querySelector('[data-create]'), list = root.querySelector('[data-list]');
  const preview = root.querySelector('[data-preview]'), status = root.querySelector('[data-status]');
  let revision = 0;
  const invalidate = () => { revision++; preview.replaceChildren(); };
  form.addEventListener('input', invalidate);
  form.addEventListener('change', invalidate);

  async function refresh() {
    const { mandates } = await api(url);
    if (!root.isConnected) return;
    list.innerHTML = mandates.map(m => {
      const expired = Date.parse(m.expiresAt) <= Date.now();
      const active = m.status === 'active' && !expired;
      return `<details class="perm-record perm-mandate"><summary><strong>${esc(m.sender)}</strong><span>${esc(m.scopeId)}</span><span class="perm-state ${active ? 'is-active' : ''}">${active ? '已签发' : m.status === 'revoked' ? '已撤销' : '已到期'}</span></summary>
        ${mailMandateSummary(m)}
        <div>委托 ID <code>${esc(m.id)}</code> · 版本 ${esc(m.version)}</div>
        ${active ? `<button type="button" class="btn btn-sm btn-danger" data-revoke="${esc(m.id)}">立即撤销委托</button>
          <form data-dispatch="${esc(m.id)}"><fieldset><legend>用此委托派单</legend>
            <p>只选择本次允许的目标。符合全部边界才可能直接发出；不要在任务描述中放密码。</p>
            ${m.recipients.map(a => `<label><input type="checkbox" name="target" value="${esc(a)}">${esc(a)}</label>`).join(' ')}
            <label>这封信要办什么事？<textarea name="objective" required maxlength="2000"></textarea></label>
            <button type="submit" class="btn">派发邮件任务</button>
          </fieldset></form>` : ''}
      </details>`;
    }).join('') || '<div class="perm-empty"><strong>还没有委托</strong><p>未覆盖的发信需要单次确认。你可以在下方创建第一份委托。</p></div>';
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
          const r = await postPermission(api, '/api/tasks', {kind:'agent-job',scopeId:m.scopeId,title:'委托邮件任务',sideEffect:true,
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
          await postPermission(api, url + '/' + encodeURIComponent(m.id) + '/revoke', { expectedVersion: m.version });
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
      const { previewId, spec } = await postPermission(api, url + '/preview', draft);
      if (seq !== revision || !root.isConnected) return;
      preview.innerHTML = `<article class="perm-tip"><div><strong>未签发：请核对以下权限</strong>${mailMandateSummary(spec)}
        <p>签发后，匹配此委托和任务授权的受控发信可不再逐次询问。修改任一条件必须重新预览。</p>
        <div class="row-actions"><button class="btn btn-primary" type="button" data-issue>确认并签发此委托</button><button class="btn" type="button" data-cancel-preview>取消预览</button></div></div></article>`;
      const btn = preview.querySelector('[data-issue]');
      preview.querySelector('[data-cancel-preview]').onclick = () => { invalidate(); status.textContent = '预览已取消，未签发任何委托。'; };
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await postPermission(api, url + '/issue', { previewId });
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
