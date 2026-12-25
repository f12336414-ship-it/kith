import { approvalCards, bindApprovalCards } from './approval-cards.js';
import { escapeHtml as esc } from './markdown.js';
import { option, current, change, ruleCard, reviewRows, allowAllSummary } from './permission-editor.js';

const url = '/api/approval-policy';
const historyTab = '决策记录';
const allowAllTab = '全部放行';
const asTarget = ({ scopeId = '', platform, account } = {}) => ({ scopeId, platform, account });
const platforms = ['cnblogs', 'csdn', 'juejin', 'x', 'douyin', 'email', 'huggingface'];
const labels = { cnblogs: '博客园', csdn: 'CSDN', juejin: '掘金', x: 'X', douyin: '抖音', email: '邮件', huggingface: 'Hugging Face' };

export async function renderApprovalSettings(root, { api, showToast, emails = [], focus }) {
  root.innerHTML = '<div class="field-hint" role="status">正在读取权限策略…</div>';
  try {
    const [data, { workstreams }] = await Promise.all([api(url), api('/api/workstreams')]);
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
    const groups = [...new Set(Object.values(rules).map(r => r.group)), historyTab];
    let group = saved.allowAll ? allowAllTab : (rules[selected]?.group || groups[0]);
    let pageSize = 25;
    let preview, generation = 0, pending = [];
    root.innerHTML = `<form class="permission-center">
      <div data-pending hidden></div>
      <div class="perm-mode" role="group" aria-label="权限模式">
        <button type="button" data-mode="custom" aria-pressed="false">
          <strong>按规则细分</strong><span>按范围、平台和账号分别控制审批与通知</span>
        </button>
        <button type="button" data-mode="allowAll" aria-pressed="false">
          <strong>全部允许放行</strong><span>所有可授权操作直接放行，仅保留系统安全红线</span>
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
          <button type="button" data-undo class="btn" hidden>恢复上次保存前的规则</button>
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
      const inbox = $('[data-pending]');
      inbox.hidden = !pending.length;
      inbox.innerHTML = '<strong>待我审批 · 全部范围</strong>' + approvalCards(pending);
      if (dirty()) inbox.querySelectorAll('[data-grant] option[value="scope"]').forEach(el => el.disabled = true);
      bindApprovalCards(inbox, pending, { api, showToast, async onResolved(grant) {
        if (grant === 'scope') {
          undo = saved;
          saved = (await api(url)).policy;
          draft = structuredClone(saved);
        }
        await refresh();
      }, locate(detail) {
        if (draft.allowAll) {
          group = allowAllTab;
          void refresh();
          return;
        }
        target = asTarget(detail);
        selected = detail.rule;
        group = rules[selected].group;
        void refresh();
      } });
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
      const tabs = allowAll ? [allowAllTab, historyTab] : groups.filter(g => g === historyTab || available.some(([,r]) => r.group === g));
      if (!tabs.includes(group)) group = tabs[0];
      $('.perm-tabs').innerHTML = tabs.map(g => `<button type="button" data-tab="${esc(g)}" aria-pressed="${group === g}">${esc(g)}${g === historyTab ? ' · ' + preview.rows.length : ''}</button>`).join('');
      if (group === historyTab) {
        $('[data-body]').innerHTML = `<div class="perm-tip"><p>显示当前范围的近期决策。历史估算仅供参考，不参与授权建议。</p>
          <button type="button" class="btn btn-sm" data-reload>刷新</button></div>` + reviewRows(preview,rules,scopes,pageSize,allowAll);
      } else if (allowAll) {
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
        const [result, inbox] = await Promise.all([api(url + '/preview', { method: 'POST',
          body: JSON.stringify({ policy: draft, selection: target, previous: saved }) }), api('/api/approvals')]);
        if (seq !== generation) return;
        pending = inbox.approvals;
        preview = result;
        $('[data-body]').inert = false;
        form.setAttribute('aria-busy', 'false');
        paint();
      } catch (error) {
        if (seq !== generation) return;
        status.textContent = error.message;
        $('[data-impact]').textContent = '预览未完成，无法保存。';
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
      pageSize = 25;
      void refresh();
    };
    form.onclick = e => {
      const btn = e.target.closest('button[type=button]');
      if (!btn || !preview || btn.closest('[data-pending]')) return;
      const fields = btn.dataset;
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
        pageSize = 25;
        void refresh();
        return;
      }
      if ('tab' in fields || 'more' in fields) {
        if (form.getAttribute('aria-busy') === 'true') return;
        if (fields.tab) group = fields.tab;
        else pageSize += 25;
        selected = undefined;
        paint();
        return;
      }
      if ('reset' in fields) draft = structuredClone(saved);
      if ('undo' in fields) draft = structuredClone(undo);
      if ('suggest' in fields || 'locate' in fields) {
        const item = 'suggest' in fields ? preview.suggestions[fields.suggest] : preview.rows[fields.locate];
        selected = item.rule;
        group = rules[selected].group;
        target = asTarget(item.target || item);
        if ('suggest' in fields) change(draft, target, 'rules', selected, 'allow');
      }
      void refresh();
    };
    form.onsubmit = async e => {
      e.preventDefault();
      if (save.disabled) return;
      if (preview.total.expanded && !window.confirm('历史回放中有 ' + preview.total.expanded + ' 条操作会新增自动执行。确认保存这些规则？')) return;
      else if (!preview.total.expanded && !saved.allowAll && draft.allowAll &&
        !window.confirm('开启「全部允许放行」后，除系统保护红线外，所有可授权操作将自动执行且不再弹窗确认。确认保存？')) return;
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
        save.disabled = false;
      } finally { form.inert = false; }
    };
    await refresh();
  } catch (error) {
    root.textContent = '读取权限策略失败。' + error.message;
  }
}
