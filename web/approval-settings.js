import { escapeHtml } from './markdown.js';

const fields = {
  shellRead: ['只读命令', '已验证的本机查询，例如查看时间、文件列表和磁盘空间。'],
  workspaceWrite: ['工作区写入', '工作区内的文件变更、记忆与技能保存。受保护目录另有固定限制。'],
  unverifiedShell: ['无法验证的脚本和命令', '自动换方案会拦截原命令，引导任务改用受控工具。每次确认只授权当前命令。'],
};
const names = { allow: '自动执行', ask: '每次确认', redirect: '自动换方案', deny: '直接拒绝' };
const url = '/api/approval-policy';

export async function renderApprovalSettings(root, { api, showToast, withBusyButton }) {
  root.innerHTML = '<div class="field-hint" role="status">正在读取审批权限…</div>';
  try {
    const [data, { workstreams }] = await Promise.all([api(url), api('/api/workstreams')]);
    const scopes = new Map([['', '全局默认'], ['main', '主对话派单']]);
    for (const ws of workstreams) scopes.set('ws:' + ws.slug, ws.title);
    for (const id of Object.keys(data.policy.scopes)) {
      if (!scopes.has(id)) scopes.set(id, id + '（未列出的工位）');
    }
    let saved = data.policy;
    let draft = structuredClone(saved);
    root.innerHTML = `
      <form class="stack-form">
        <fieldset class="group">
          <legend>适用范围</legend>
          <div class="field">
            <label for="approval-scope">选择全局或单独设置一个工位</label>
            <select id="approval-scope">${[...scopes].map(([id,title]) =>
              `<option value="${escapeHtml(id)}">${escapeHtml(title)}</option>`).join('')}</select>
            <span class="field-hint">单独设置的规则优先。选择“跟随全局”可恢复继承。</span>
          </div>
        </fieldset>
        <fieldset class="group"><legend>操作规则</legend><div class="stack-form" data-rules></div></fieldset>
        <div class="field-hint">危险操作、越界写入、沙箱执行、发送邮件和追加工具额度仍需确认。受保护的凭据禁止直接访问。</div>
        <div class="row-actions">
          <button type="submit" class="btn btn-primary">保存更改</button>
          <button type="button" class="btn" data-reset>撤销未保存的更改</button>
          <span class="field-hint" role="status"></span>
        </div>
      </form>`;
    const form = root.querySelector('form');
    const scope = form.querySelector('#approval-scope');
    const rules = form.querySelector('[data-rules]');
    const save = form.querySelector('[type=submit]');
    const reset = form.querySelector('[data-reset]');
    function refresh() {
      const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
      save.disabled = reset.disabled = !dirty;
      form.querySelector('[role=status]').textContent = dirty ? '有未保存的更改' : '';
    }
    function paint() {
      const current = scope.value ? draft.scopes[scope.value] ?? {} : draft.defaults;
      rules.innerHTML = Object.entries(fields).map(([key,[label,desc]]) => {
        const options = scope.value ? ['', ...data.choices[key]] : data.choices[key];
        return `<div class="field"><label for="approval-${key}">${label}</label>
          <select id="approval-${key}" name="${key}">${options.map(value =>
            `<option value="${value}"${(current[key] ?? '') === value ? ' selected' : ''}>${value ? names[value] : '跟随全局（' + names[draft.defaults[key]] + '）'}</option>`
          ).join('')}</select><span class="field-hint">${desc}</span></div>`;
      }).join('');
      refresh();
    }
    scope.onchange = paint;
    rules.onchange = ({ target }) => {
      const { name, value } = target;
      const id = scope.value;
      const current = id ? draft.scopes[id] ??= {} : draft.defaults;
      if (value) current[name] = value;
      else delete current[name];
      if (id && !Object.keys(current).length) delete draft.scopes[id];
      refresh();
    };
    reset.onclick = () => { draft = structuredClone(saved); paint(); };
    form.onsubmit = async event => {
      event.preventDefault();
      for (const el of form.elements) el.disabled = true;
      try {
        await withBusyButton(save, '正在保存…', async () => {
          const result = await api(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ previous: saved, policy: draft }) });
          saved = result.policy;
          draft = structuredClone(saved);
          showToast('审批权限已保存');
        });
      } finally {
        for (const el of form.elements) el.disabled = false;
        paint();
      }
    };
    paint();
  } catch (error) {
    root.textContent = '读取审批权限失败。' + error.message;
  }
}
