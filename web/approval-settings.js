import { escapeHtml as esc } from './markdown.js';
import { option, current, change, ruleCard, allowAllSummary } from './permission-editor.js';

const url = '/api/approval-policy';
const allowAllTab = '全部放行';
const asTarget = ({ scopeId = '', platform, account } = {}) => ({ scopeId, platform, account });
const platforms = ['cnblogs', 'csdn', 'juejin', 'x', 'douyin', 'email', 'huggingface'];
const labels = { cnblogs: '博客园', csdn: 'CSDN', juejin: '掘金', x: 'X', douyin: '抖音', email: '邮件', huggingface: 'Hugging Face' };

export async function renderAdvancedSecurity(root, { api, showToast, emails = [], focus }) {
  root.innerHTML = '<div class="field-hint" role="status">正在读取权限策略…</div>';
  try {
    const [data, { workstreams }] = await Promise.all([api(url), api('/api/workstreams')]);
    if (!root.isConnected) return;
    const { rules } = data;
    let saved = data.policy;
    let draft = structuredClone(saved), undo;
    const scopes = new Map([['', '全局默认'], ['main', '主对话派单']]);
    for (const ws of workstreams) scopes.set('ws:' + ws.slug, ws.title);
    for (const id of [...Object.keys(saved.scopes), ...Object.keys(saved.notifications ?? {}),
      ...saved.targets?.map(t => t.scopeId) ?? [], focus?.scopeId]) {
      if (id && !scopes.has(id)) scopes.set(id, id);
    }
    let target = asTarget(focus);
    let selected = focus?.rule;
    const groups = [...new Set(Object.values(rules).map(r => r.group))];
    let group = saved.allowAll ? allowAllTab : (rules[selected]?.group || groups[0]);
    let preview, generation = 0;
    if (focus?.suggest && selected && selected !== 'mail' && rules[selected]?.choices.includes('allow') && !saved.allowAll) change(draft,target,'rules',selected,'allow');
    root.innerHTML = `<form class="permission-center">
      <article class="perm-callout perm-safety"><strong>高级安全设置 · 兼容尚未迁移的工具</strong><p>命令、文件、工作区、网络、沙箱、发布及其他底层动作仍受这些原有策略约束。系统强制保护始终存在。受控邮件的执行权只在业务委托和限制中管理；此页仅保留其审批提醒设置。</p></article>
      <div class="perm-mode" role="group" aria-label="权限模式">
        <button type="button" data-mode="custom" aria-pressed="false">
          <strong>按规则细分</strong><span>按范围、平台和账号分别控制审批与通知</span>
        </button>
        <button type="button" data-mode="allowAll" aria-pressed="false">
          <strong>全部允许放行（高级风险）</strong><span>旧工具自动执行；不授予邮件执行权</span>
        </button>
      </div>
      <div class="perm-filter">
        <label>适用范围<select id="approval-scope">${[...scopes].map(([id,name]) => option(id,name,target.scopeId)).join('')}</select></label>
        <label>平台<select id="approval-platform"></select></label>
        <label>账号<input id="approval-account" list="permission-accounts" maxlength="96" placeholder="全部账号" autocomplete="off"></label>
        <datalist id="permission-accounts"></datalist>
      </div>
      <p data-hint></p>
      <div class="perm-tabs" aria-label="权限分类"></div>
      <div data-body></div>
      <div class="perm-footer">
        <div data-impact></div>
        <div class="row-actions">
          <button type="submit" class="btn btn-primary" disabled>保存更改</button>
          <button type="button" data-reset class="btn" disabled>撤销草稿</button>
          <button type="button" data-undo class="btn" hidden>恢复上次保存前的规则</button><button type="button" data-refresh-policy class="btn" hidden>重新读取当前策略</button>
          <span role="status" aria-live="polite"></span>
        </div>
      </div>
    </form>`;
    const $ = query => root.querySelector(query);
    const form = $('form');
    const scope = $('#approval-scope'), platform = $('#approval-platform'), account = $('#approval-account');
    const status = $('[role=status]'), save = $('[type=submit]'), reset = $('[data-reset]');
    const dirty = () => JSON.stringify(saved) !== JSON.stringify(draft);

    function paint() {
      const { effective, total, targets } = preview;
      const allowAll = Boolean(draft.allowAll);
      $('[data-mode="allowAll"]').setAttribute('aria-pressed', String(allowAll));
      $('[data-mode="custom"]').setAttribute('aria-pressed', String(!allowAll));
      $('.perm-filter').hidden = allowAll;
      $('[data-hint]').hidden = allowAll;
      const all = new Set([...platforms, ...targets.map(t => t.platform), ...(target.platform ? [target.platform] : [])]);
      if (!scopes.has(target.scopeId)) {
        scopes.set(target.scopeId, target.scopeId);
        scope.add(new Option(target.scopeId, target.scopeId));
      }
      scope.value = target.scopeId;
      platform.innerHTML = option('', '全部平台', target.platform || '') +
        [...all].map(id => option(id, Object.hasOwn(labels,id) ? labels[id] : id, target.platform)).join('');
      platform.disabled = !target.scopeId;
      const accounts = targets.filter(t => t.platform === target.platform).map(t => t.account);
      if (target.platform === 'email') accounts.push(...emails.map(e => e.email));
      $('#permission-accounts').innerHTML = [...new Set(accounts.filter(Boolean))].map(a => option(a,a)).join('');
      account.value = target.account ?? '';
      account.disabled = !target.platform;
      $('[data-hint]').textContent = target.platform
        ? '仅展示能识别目标的操作。请使用台账中的账号标识，含 @ 的账号需保留 @。'
        : '账号优先于平台、工位和全局设置。仅留待办也会暂停，汇总提醒每 5 分钟合并未处理项。';
      const available = Object.entries(rules).filter(([key]) => effective[key].visible);
      const tabs = allowAll ? [allowAllTab] : groups.filter(g => available.some(([,r]) => r.group === g));
      if (!tabs.includes(group)) group = tabs[0];
      $('.perm-tabs').innerHTML = tabs.map(g => `<button type="button" data-tab="${esc(g)}" aria-pressed="${group === g}">${esc(g)}</button>`).join('');
      if (allowAll) {
        $('[data-body]').innerHTML = allowAllSummary(Boolean(saved.allowAll));
      } else {
        const specific = current(draft, target);
        $('[data-body]').innerHTML = available.filter(([, r]) => r.group === group)
          .map(([k,r]) => ruleCard(k,r,effective[k],specific,k === selected)).join('') +
          (group === '外发与回执' ? '<p>发布和回复规则在申请防重占位时生效，无法核验第三方浏览器里的每一次点击。</p>' : '');
      }
      $('[data-impact]').innerHTML = `<strong>全部范围回放 · ${total.reviewed} 条</strong>
        <span>待确认 ${total.before} → ${total.after}</span><span>立即推送 ${total.pushesBefore} → ${total.pushesAfter}</span>
        <span class="${total.expanded ? 'perm-warn' : ''}">新增自动执行 ${total.expanded}</span>
        <small>含 ${total.estimated} 条估算，另有 ${total.skipped} 条信息不足。只计算规则，不执行操作。</small>`;
      $('[data-undo]').hidden = !undo;
      save.disabled = reset.disabled = !dirty();
      status.textContent = dirty() ? '有未保存的修改' : '';
      if (selected) root.querySelector('.perm-selected')?.scrollIntoView({ block: 'nearest' });
    }

    async function refresh() {
      const seq = ++generation;
      form.setAttribute('aria-busy', 'true');
      save.disabled = true;
      $('[data-body]').inert = true;
      reset.disabled = !dirty();
      status.textContent = '正在回放…';
      try {
        const result = await api(url + '/preview', { method: 'POST',
          body: JSON.stringify({ policy: draft, selection: target, previous: saved }) });
        if (seq !== generation || !root.isConnected) return;
        preview = result;
        $('[data-body]').inert = false;
        form.setAttribute('aria-busy', 'false');
        $('[data-refresh-policy]').hidden = true;
        paint();
      } catch (error) {
        if (seq !== generation) return;
        status.textContent = error.message;
        $('[data-impact]').textContent = '预览未完成，无法保存。';
        form.setAttribute('aria-busy', 'false');
        $('[data-refresh-policy]').hidden = false;
      }
    }

    form.onchange = e => {
      const el = e.target;
      selected = undefined;
      if (el === scope) target = { scopeId: scope.value };
      else if (el === platform) target = { scopeId: scope.value, platform: platform.value || undefined };
      else if (el === account) target.account = account.value.trim().toLowerCase() || undefined;
      else if (el.dataset.rule && form.getAttribute('aria-busy') !== 'true') change(draft, target, el.dataset.field, el.dataset.rule, el.value);
      else return;
      void refresh();
    };
    form.onclick = e => {
      const btn = e.target.closest('button[type=button]');
      if (!btn) return;
      const fields = btn.dataset;
      if ('refreshPolicy' in fields) {
        if (dirty() && !confirm('丢弃未保存的草稿并读取当前策略？')) return;
        btn.disabled = true;
        void api(url).then(data => {
          if(!root.isConnected)return;
          saved=data.policy;draft=structuredClone(saved);undo=undefined;
          selected=undefined;return refresh();
        }).catch(error=>{status.textContent=error.message;}).finally(()=>{btn.disabled=false;});
        return;
      }
      if (!preview) return;
      if ('mode' in fields) {
        if (form.getAttribute('aria-busy') === 'true') return;
        const enable = fields.mode === 'allowAll';
        if (Boolean(draft.allowAll) === enable) return;
        if (enable) {
          draft.allowAll = true;
          target = { scopeId: '' };
          group = allowAllTab;
        } else {
          delete draft.allowAll;
          group = groups[0];
        }
        selected = undefined;
          void refresh();
        return;
      }
      if ('tab' in fields) {
        if (form.getAttribute('aria-busy') === 'true') return;
        group = fields.tab;
        selected = undefined;
        paint();
        return;
      }
      if ('reset' in fields) draft = structuredClone(saved);
      if ('undo' in fields) draft = structuredClone(undo);
      void refresh();
    };
    form.onsubmit = async e => {
      e.preventDefault();
      if (save.disabled) return;
      const impact = preview.total.expanded ? '历史回放中有 ' + preview.total.expanded + ' 条操作会新增自动执行。\n' : '';
      if (!saved.allowAll && draft.allowAll) {
        if (!window.confirm(impact + '开启「全部允许放行」将覆盖普通底层规则中已配置的禁止/每次确认（deny/ask），未迁移的可授权工具可能直接执行。受控邮件不受此模式授权；独立本地执行禁令及系统硬保护仍有效。确认保存？')) return;
      } else if (impact && !window.confirm(impact + '确认保存这些规则？')) return;
      form.inert = true;
      save.disabled = true;
      try {
        const result = await api(url, { method: 'PUT', body: JSON.stringify({ previous: saved, policy: draft }) });
        undo = saved;
        saved = result.policy;
        draft = structuredClone(saved);
        showToast('权限已保存，从下一次操作起生效');
        await refresh();
      } catch (error) {
        status.textContent = error.message;
        // Re-preview before retrying a write; a stale 409 can never be submitted as-is.
        save.disabled = true;
        $('[data-refresh-policy]').hidden = false;
      } finally { form.inert = false; }
    };
    await refresh();
    return {isDirty:dirty};
  } catch (error) {
    root.textContent = '读取权限策略失败。' + error.message;
  }
}
