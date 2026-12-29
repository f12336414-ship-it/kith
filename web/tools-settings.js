import { ICONS } from './icons.js';
import { escapeHtml } from './markdown.js';

export function renderToolsPane(pane, { servers, toolsSnapshot, api, showToast, refresh, onRefreshTools, features, availability }) {
  const cliTools = toolsSnapshot?.cliTools || [];
  const wsTools = toolsSnapshot?.workspaceTools || [];
  const skills = toolsSnapshot?.skills || [];

  const cliHtml = cliTools.length
    ? cliTools.map((t) => {
      const isUser = t.source === 'user-bin';
      const subParts = [t.version, t.detail, t.path].filter(Boolean);
      return `
        <div class="card"><div class="card-head">
          <div class="settings-card-main">
            <div class="row-actions">
              <strong>${escapeHtml(t.name)}</strong>
              <span class="badge-pill">${escapeHtml(t.category)}</span>
              <span class="badge-pill ${isUser ? 'badge-ok' : ''}">${isUser ? '~/.local/bin · 持久化' : '系统 PATH'}</span>
            </div>
            <div class="site-url">${escapeHtml(subParts.join(' · '))}</div>
          </div>
        </div></div>
      `;
    }).join('')
    : '<div class="card"><p class="muted">'+(features?.toolsInspect===false?'本机 CLI 执行版本尚未经过审核，暂不进行扫描。':'暂未扫描到已安装的常用 CLI 工具。')+'</p></div>';

  const mcpHtml = servers.length
    ? servers.map((m, i) => {
      const target = m.transport === 'stdio' ? `${m.command || ''} ${(m.args || []).join(' ')}`.trim() : (m.url || '');
      const lanes = (m.allowedLanes || ['task']).join(' / ');
      return `
        <div class="card"><div class="card-head">
          <div class="settings-card-main">
            <div class="row-actions">
              <strong>${escapeHtml(m.name)}</strong>
              <span class="badge-pill">${escapeHtml((m.transport || 'http').toUpperCase())}</span>
              <span class="badge-pill">${escapeHtml(lanes)}</span>
            </div>
            <div class="site-url">${escapeHtml(target)}</div>
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-sm" data-toggle-mcp="${i}">${m.enabled ? '已启用' : '已停用'}</button>
            <button type="button" class="btn btn-sm btn-danger" data-del-mcp="${i}" aria-label="删除">${ICONS.trash}</button>
          </div>
        </div></div>
      `;
    }).join('')
    : '<div class="card"><p class="muted">'+(features?'暂无 MCP 配置。新增配置后，需核实工具版本和目标授权。':'暂未连接外部 MCP。接入 browser-use、Playwright、GitHub 等后即可直接调用。')+'</p></div>';

  const wsChips = [
    ...wsTools.map((w) => `<span class="badge-pill">${escapeHtml(w.name)} (${escapeHtml(w.path)})</span>`),
    ...skills.map((s) => `<span class="badge-pill badge-ok">Skill: ${escapeHtml(s.name || s.id)}</span>`),
  ];
  const wsHtml = wsChips.length
    ? `<div class="card"><div class="row-actions" style="flex-wrap:wrap">${wsChips.join('')}</div></div>`
    : '<div class="card"><p class="muted">暂无工作区工具或已学技能。</p></div>';

  pane.innerHTML = `
    <div class="card-head">
      <div><strong>本机已安装 CLI 工具（持久化复用）</strong><div class="field-hint">新装到 ~/.local/bin 的命令行工具（如 rclone、gh）会持久保留并自动告知 Kith，无需重复下载。</div></div>
      <button type="button" id="btn-refresh-tools" class="btn btn-sm">刷新扫描</button>
    </div>
    ${cliHtml}
    <div class="card-head" style="margin-top:14px"><strong>工作区工具与已学技能 (L1/L2)</strong></div>
    ${wsHtml}
    <div class="card-head" style="margin-top:14px"><strong>外部 MCP 插件</strong></div>
    ${mcpHtml}
    <form id="mcp-form" class="card">
      <div class="card-head"><strong>添加外部 MCP 工具</strong></div>
      <div class="field-row">
        <div class="field"><label for="mcp-name">名称</label><input id="mcp-name" required placeholder="如 browser-use" autocorrect="off" autocapitalize="none" spellcheck="false" /></div>
        <div class="field"><label for="mcp-transport">传输方式</label><select id="mcp-transport"><option value="stdio">本地命令 (Stdio)</option><option value="http">HTTP 服务</option></select></div>
      </div>
      <div class="field hidden" id="mcp-http-box"><label for="mcp-url">服务地址</label><input id="mcp-url" type="url" placeholder="http://127.0.0.1:8931/mcp" autocorrect="off" autocapitalize="none" spellcheck="false" /></div>
      <div class="field-row" id="mcp-stdio-box">
        <div class="field"><label for="mcp-cmd">可执行命令</label><input id="mcp-cmd" placeholder="如 /home/fdl/.../browser-use" autocorrect="off" autocapitalize="none" spellcheck="false" /></div>
        <div class="field"><label for="mcp-args">参数（空格分隔）</label><input id="mcp-args" placeholder="如 --mcp" autocorrect="off" autocapitalize="none" spellcheck="false" /></div>
      </div>
      <button type="submit" class="btn btn-primary">添加工具</button>
    </form>
  `;

  if(features){
    const note=document.createElement('p');note.className='candidate-feature-note';note.textContent='配置与能力注册分离。新 MCP 只有经过验证并装配到 Worker 后才可被目标使用。';
    pane.prepend(note);
    if(!toolsSnapshot){const warning=document.createElement('p');warning.className='field-hint';warning.textContent='工具池读取失败，请重新打开设置核实。';pane.prepend(warning);}
    if(!features.toolsInspect){const btn=pane.querySelector('#btn-refresh-tools');btn.disabled=true;btn.title='未审核的本机 CLI 版本探测不执行';}
    (availability??[]).forEach(item=>{
      const index=servers.findIndex(server=>server.name===item.name);
      const row=pane.querySelector('[data-toggle-mcp="'+index+'"]')?.closest('.card');
      if(row){const status=document.createElement('p');status.className='field-hint';status.textContent=({'available':'已核实可用','offline':'离线','review_required':'待核实','unsupported':'未接入','disabled':'已停用'})[item.status]+(item.reason?' · '+item.reason:'');row.append(status);}
    });
  }
  pane.querySelector('#btn-refresh-tools')?.addEventListener('click', async () => {
    await onRefreshTools();
    showToast('已重新扫描本机与工作区工具');
  });

  const trEl = pane.querySelector('#mcp-transport');
  const syncMcpType = () => {
    const isHttp = trEl.value === 'http';
    pane.querySelector('#mcp-http-box').classList.toggle('hidden', !isHttp);
    pane.querySelector('#mcp-stdio-box').classList.toggle('hidden', isHttp);
  };
  if(features){trEl.value='http';const stdio=trEl.querySelector('option[value=stdio]');stdio.disabled=true;stdio.textContent='本地命令（需独立审核；暂不可新增）';}
  trEl.addEventListener('change', syncMcpType);
  syncMcpType();

  pane.querySelector('#mcp-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const transport = trEl.value;
    const entry = transport === 'http'
      ? { name: pane.querySelector('#mcp-name').value.trim(), transport: 'http', url: pane.querySelector('#mcp-url').value.trim(), allowedLanes: ['chat', 'task'], tags: [], riskLevel: 'medium', enabled: true }
      : { name: pane.querySelector('#mcp-name').value.trim(), transport: 'stdio', command: pane.querySelector('#mcp-cmd').value.trim(), args: pane.querySelector('#mcp-args').value.trim().split(/\s+/).filter(Boolean), allowedLanes: ['chat', 'task'], tags: [], riskLevel: 'medium', enabled: true };
    const next = [...servers, entry];
    await api('/api/mcps', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ servers: next }) });
    showToast(features?'已保存 MCP 配置；能力可用性以核实状态为准。':'已添加外部 MCP 并热重载');
    await refresh();
  });

  pane.querySelectorAll('[data-toggle-mcp]').forEach((b) => b.addEventListener('click', async () => {
    const idx = Number(b.dataset.toggleMcp);
    servers[idx].enabled = !servers[idx].enabled;
    await api('/api/mcps', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ servers }) });
    await refresh();
  }));

  pane.querySelectorAll('[data-del-mcp]').forEach((b) => b.addEventListener('click', async () => {
    servers.splice(Number(b.dataset.delMcp), 1);
    await api('/api/mcps', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ servers }) });
    await refresh();
  }));
}