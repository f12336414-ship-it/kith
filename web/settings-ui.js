import { ICONS } from './icons.js';
import { escapeHtml } from './markdown.js';
import { renderSitesPane } from './sites-settings.js';

const SECRET_LABELS = {
  GEMINI_API_KEY: 'Gemini API Key',
  OPENAI_API_KEY: 'OpenAI API Key',
  ANTHROPIC_API_KEY: 'Anthropic API Key',
  GOOGLE_API_KEY: 'Google API Key',
  FEISHU_WEBHOOK_URL: '飞书机器人 Webhook 地址',
  TELEGRAM_BOT_TOKEN: 'Telegram Bot Token',
  LANGFUSE_PUBLIC_KEY: 'Langfuse Public Key',
  LANGFUSE_SECRET_KEY: 'Langfuse Secret Key',
  LANGFUSE_UI_EMAIL: 'Langfuse 登录邮箱',
  LANGFUSE_UI_PASSWORD: 'Langfuse 登录密码',
  QQBOT_APP_SECRET: 'QQ 官方机器人 AppSecret',
  GITHUB_TOKEN: 'GitHub Token',
  GITEE_TOKEN: 'Gitee 私人令牌',
};

const ACP_KEY_BY_PRESET = {
  agy: 'GEMINI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  codex: 'OPENAI_API_KEY',
  claude: 'ANTHROPIC_API_KEY',
  opencode: 'OPENAI_API_KEY',
  custom: 'GEMINI_API_KEY',
};

const ACP_PRESETS = [
  { id: 'agy', label: 'agy (推荐 · Antigravity Google 账号 OAuth)' },
  { id: 'claude', label: 'claude (Claude 账号 / API Key)' },
  { id: 'codex', label: 'codex (OpenAI)' },
  { id: 'opencode', label: 'opencode' },
  { id: 'gemini', label: 'gemini (旧版 CLI · 仅 API Key / 企业号)' },
  { id: 'custom', label: 'custom (自定义 ACP 命令)' },
];

const MP_DEFAULTS = {
  google: { model: 'gemini-2.5-flash', key: 'GEMINI_API_KEY' },
  openai: { model: 'gpt-4o-mini', key: 'OPENAI_API_KEY' },
  anthropic: { model: 'claude-sonnet-4-5', key: 'ANTHROPIC_API_KEY' },
  'openai-compatible': { model: 'gpt-4o-mini', key: 'OPENAI_API_KEY' },
};

const PERSONA_PRESETS = {
  default: { label: '默认伙伴', desc: '简洁独立、先给结论', prompt: '' },
  patrick: {
    label: '派大星',
    desc: '憨萌热情但技术判断靠谱不糊弄',
    prompt: '用《海绵宝宝》里派大星的语气与我对话：憨萌、热情、带点天真幽默和偶尔的呆萌感叹（如「呃…」「哇哦！」「好耶！」），称呼我为「蟹老板」。注意：语气可以搞笑呆萌，但核心判断、代码事实、工具执行与结论必须绝对准确靠谱、不装傻不编造、该指出盲区照样直说，且依然保持简洁不啰嗦。',
  },
  concise: { label: '极简高效', desc: '零寒暄，直接结构化给结果', prompt: '极简高效对话风格：跳过一切寒暄与感叹，直接给出核心结论、步骤与验证结果。' },
  warm: { label: '温和鼓励', desc: '耐心友好、稳步推进', prompt: '温和鼓励的陪伴型伙伴口吻：耐心解释关键取舍并在卡点给出正向推进建议，依然不夸大未验证结果。' },
  custom: { label: '自定义', desc: '手写任意说话风格', prompt: null },
};

function getThemeChoice() {
  try {
    const v = localStorage.getItem('color-scheme');
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch { return 'system'; }
}

function applyThemeChoice(choice) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (choice === 'light' || choice === 'dark') {
    try { localStorage.setItem('color-scheme', choice); } catch {}
    if (meta) meta.content = choice;
  } else {
    try { localStorage.removeItem('color-scheme'); } catch {}
    if (meta) meta.content = 'light dark';
  }
}

function wirePasswordToggle(input, btn) {
  if (!input || !btn) return;
  btn.addEventListener('click', () => {
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    btn.setAttribute('aria-pressed', String(!showing));
    btn.setAttribute('aria-label', showing ? '显示密钥' : '隐藏密钥');
    btn.innerHTML = showing ? ICONS.eye : ICONS.eyeOff;
  });
}

export function initSettingsModal(api, onSettingsApplied, showToast, onOpenLogin) {
  const root = document.getElementById('settings-root');
  if (!root) return { render: async () => {} };

  const SECTIONS = [
    { id: 'engines', label: '授权与模型', icon: 'cpu', title: '授权与模型', desc: '配置主对话与后台任务的驱动方式、本地 CLI 授权或 API 网关' },
    { id: 'persona', label: '人设与语气', icon: 'chat', title: '伙伴人设与对话语气', desc: '自定义主对话 (Main) 的称呼、性格与说话风格，不影响后台任务产出与外部文章语气' },
    { id: 'sites', label: '网站与账号', icon: 'globe', title: '网站与账号绑定', desc: '专用浏览器会持久保留扫码/Cookie 登录态；GitHub / Gitee 等也可直接配置 Token' },
    { id: 'secrets', label: '密钥管理', icon: 'key', title: '密钥管理', desc: '所有密钥仅保存在本机 0600 权限文件 secrets.env 中，不进入 Git 与记忆库' },
    { id: 'mcps', label: '扩展工具', icon: 'plug', title: '扩展 MCP 工具', desc: '支持 HTTP 与本地 Stdio 两种 MCP；变更后自动热重载当前会话' },
    { id: 'sandbox', label: '沙箱与观测', icon: 'shield', title: '沙箱、推送与观测', desc: '管理本地 Langfuse 链路追踪、WSL2 Docker 隔离沙箱与 IM 主动通知' },
    { id: 'health', label: '外观与体检', icon: 'activity', title: '外观主题与系统体检', desc: '切换界面明暗主题、运行全方位健康检查与工作区备份归档' },
  ];

  let activeSection = 'engines';
  let lastDoctor = null;
  let lastProbe = null;
  let activeOAuthFlow = null;
  let cachedProfiles = [];
  let cachedState = null;

  window.addEventListener('storage', (e) => {
    if (e.key === 'color-scheme') {
      const meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.content = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'light dark';
    }
  });

  function paint(resetScroll = false) {
    if (!cachedState) return;
    const { settings, clis, secrets, authStatus, servers } = cachedState;
    const prevScrollTop = resetScroll ? 0 : (root.querySelector('#settings-pane')?.scrollTop ?? 0);
    const sysIsDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const themeChoice = getThemeChoice();
    const activeMeta = SECTIONS.find((s) => s.id === activeSection) || SECTIONS[0];

    root.innerHTML = `
      <nav class="settings-nav" aria-label="设置分类">
        ${SECTIONS.map((s) => `<button type="button" class="settings-tab ${activeSection === s.id ? 'active' : ''}" data-sec="${s.id}"><span class="nav-icon">${ICONS[s.icon] || ''}</span><span>${s.label}</span></button>`).join('')}
      </nav>
      <div class="settings-pane" id="settings-pane">
        <header class="pane-head">
          <h3>${escapeHtml(activeMeta.title)}</h3>
          <p>${escapeHtml(activeMeta.desc)}</p>
        </header>
        <div class="pane-content" id="settings-pane-content"></div>
      </div>
    `;

    root.querySelectorAll('.settings-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (activeSection === btn.dataset.sec) return;
        activeSection = btn.dataset.sec;
        paint(true);
      });
    });

    const contentEl = root.querySelector('#settings-pane-content');
    if (activeSection === 'engines') renderEnginesPane(contentEl, settings, clis, secrets, authStatus);
    if (activeSection === 'persona') renderPersonaPane(contentEl, settings);
    if (activeSection === 'sites') renderSitesPane(contentEl, settings, secrets, { api, showToast, refresh: async () => { await render(); await onSettingsApplied?.(); }, onOpenLogin });
    if (activeSection === 'secrets') renderSecretsPane(contentEl, secrets);
    if (activeSection === 'mcps') renderMcpsPane(contentEl, servers);
    if (activeSection === 'sandbox') renderSandboxPane(contentEl, settings, secrets);
    if (activeSection === 'health') renderHealthPane(contentEl, themeChoice, sysIsDark);

    const paneEl = root.querySelector('#settings-pane');
    if (paneEl) paneEl.scrollTop = prevScrollTop;
  }

  async function render(initialSection) {
    if (typeof initialSection === 'string' && SECTIONS.some((s) => s.id === initialSection)) {
      activeSection = initialSection;
    }
    const [{ settings, clis, authStatus, profiles }, { secrets }, { servers }] = await Promise.all([
      api('/api/settings'),
      api('/api/secrets'),
      api('/api/mcps'),
    ]);
    cachedProfiles = profiles || [];
    cachedState = { settings, clis, authStatus, secrets, servers };
    paint(false);
  }

  function renderPersonaPane(pane, settings) {
    const p = settings.persona || { assistantName: 'Kith', userName: '', tonePreset: 'default', stylePrompt: '' };
    pane.innerHTML = `
      <form id="persona-form" class="stack-form">
        <fieldset class="group">
          <legend>称呼设置</legend>
          <div class="field-row">
            <div class="field">
              <label for="set-persona-name">助手显示名称</label>
              <input id="set-persona-name" type="text" maxlength="40" value="${escapeHtml(p.assistantName || 'Kith')}" placeholder="例如: Kith" />
            </div>
            <div class="field">
              <label for="set-persona-user">怎么称呼你</label>
              <input id="set-persona-user" type="text" maxlength="40" value="${escapeHtml(p.userName || '')}" placeholder="例如: 蟹老板" />
            </div>
          </div>
        </fieldset>

        <fieldset class="group">
          <legend>对话语气预设</legend>
          <div class="radio-cards">
            ${Object.entries(PERSONA_PRESETS).map(([id, item]) => `
              <label class="radio-card">
                <input type="radio" name="personaPreset" value="${id}" ${p.tonePreset === id ? 'checked' : ''} />
                <div><strong>${escapeHtml(item.label)}</strong><div class="field-hint">${escapeHtml(item.desc)}</div></div>
              </label>
            `).join('')}
          </div>
          <div class="field">
            <label for="set-persona-style">语气与性格说明（注入主对话系统提示词）</label>
            <textarea id="set-persona-style" rows="4" maxlength="1200" placeholder="描述你想让主对话采用的语气、口头禅和约束...">${escapeHtml(p.stylePrompt || '')}</textarea>
            <span class="field-hint">仅改变主对话 (Main) 回复口吻；后台任务（如 CSDN 文章草稿、代码检查）仍保持严谨专业。</span>
          </div>
        </fieldset>

        <div class="row-actions">
          <button type="submit" class="btn btn-primary">保存人设并应用到主对话</button>
        </div>
      </form>
    `;

    const styleEl = pane.querySelector('#set-persona-style');
    pane.querySelectorAll('input[name="personaPreset"]').forEach((r) => {
      r.addEventListener('change', () => {
        const preset = PERSONA_PRESETS[r.value];
        if (preset && preset.prompt !== null) styleEl.value = preset.prompt;
      });
    });
    styleEl.addEventListener('input', () => {
      const customRadio = pane.querySelector('input[name="personaPreset"][value="custom"]');
      if (customRadio) customRadio.checked = true;
    });
    pane.querySelector('#persona-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const tonePreset = pane.querySelector('input[name="personaPreset"]:checked')?.value || 'default';
      await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          persona: {
            assistantName: pane.querySelector('#set-persona-name').value.trim() || 'Kith',
            userName: pane.querySelector('#set-persona-user').value.trim(),
            tonePreset,
            stylePrompt: styleEl.value.trim(),
          },
        }),
      });
      showToast('人设与语气已保存，下一条主对话即生效');
      await render();
      await onSettingsApplied?.();
    });
  }

  function renderEnginesPane(pane, settings, clis, secrets, authStatus) {
    const localAuth = authStatus?.localCliAuth || {};
    const secretMap = Object.fromEntries(secrets.map((s) => [s.key, s]));

    const cliPills = clis.map((c) => {
      const cliInfo = localAuth[c.name];
      let text = `${c.name}: ${c.available ? '已安装' : '未检测到'}`;
      if (c.available && cliInfo?.loggedIn) {
        text = cliInfo.account ? `${c.name} · 已登录 ${cliInfo.account}` : `${c.name} · 已登录`;
      }
      return `<span class="badge-pill ${c.available ? 'badge-ok' : ''}">${c.available ? ICONS.check : ICONS.alert} ${escapeHtml(text)}</span>`;
    }).join(' ');

    const authBanner = authStatus
      ? `<div class="status-banner ${authStatus.authorized ? 'ok' : 'err'}"><span>${authStatus.authorized ? ICONS.check : ICONS.alert}</span><div><strong>当前授权状态：${authStatus.authorized ? '已授权' : '未授权'}</strong><div>${escapeHtml(authStatus.summary)}</div>${authStatus.actionHint ? `<div class="field-hint">${escapeHtml(authStatus.actionHint)}</div>` : ''}</div></div>`
      : '';

    const probeBanner = lastProbe
      ? `<div class="status-banner ${lastProbe.ok ? 'ok' : 'err'}"><span>${lastProbe.ok ? ICONS.check : ICONS.alert}</span><div><strong>${escapeHtml(lastProbe.engine)} · ${lastProbe.ok ? '连接正常' : '连接未通过'} (${lastProbe.latencyMs}ms)</strong><div>${escapeHtml(lastProbe.detail)}</div>${lastProbe.actionHint ? `<div class="field-hint">${escapeHtml(lastProbe.actionHint)}</div>` : ''}</div></div>`
      : '';

    const initialAcpAuthMode =
      settings.acp.preset === 'agy'
        ? (settings.acp.authMethod === 'gemini-api-key' ? 'apikey' : 'oauth')
        : (settings.acp.authMethod === 'oauth-personal' ? 'oauth' : 'apikey');

    pane.innerHTML = `
      <form id="engine-form" class="stack-form">
        ${authBanner}

        <fieldset class="group">
          <legend>主对话驱动方式</legend>
          <div class="radio-cards">
            <label class="radio-card"><input type="radio" name="chatEngine" value="acp" ${settings.chatEngine === 'acp' ? 'checked' : ''} /><div><strong>本地 CLI 订阅 (ACP)</strong><div class="field-hint">直接使用本机 Gemini / Codex / Claude 登录额度或 Key</div></div></label>
            <label class="radio-card"><input type="radio" name="chatEngine" value="model-provider" ${settings.chatEngine === 'model-provider' ? 'checked' : ''} /><div><strong>API / 中转站</strong><div class="field-hint">使用 API Key 直连官方或自定义兼容端点</div></div></label>
          </div>
          <div class="field">
            <label for="set-task-engine">后台重活 (Task Lane) 引擎</label>
            <select id="set-task-engine" name="taskEngine">
              <option value="acp" ${settings.taskEngine === 'acp' ? 'selected' : ''}>本地 CLI (ACP) — 适合写代码与长任务</option>
              <option value="model-provider" ${settings.taskEngine === 'model-provider' ? 'selected' : ''}>API / 中转站 — 适合快速并行调用</option>
            </select>
          </div>
        </fieldset>

        <fieldset class="group" id="acp-section">
          <legend>本地 ACP CLI 授权设置</legend>
          <div class="cli-row">${cliPills}</div>
          <div class="field-row">
            <div class="field">
              <label for="set-acp-preset">默认 CLI</label>
              <select id="set-acp-preset" name="acpPreset">
                ${ACP_PRESETS.map((p) => `<option value="${p.id}" ${settings.acp.preset === p.id ? 'selected' : ''}>${escapeHtml(p.label)}</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="set-acp-model">首选模型（留空 = 按难度自动切换低/中/高思考档）</label>
              <input id="set-acp-model" type="text" list="acp-model-list" value="${escapeHtml(settings.acp.model || '')}" placeholder="自动按任务难度切换（或填系列名如 gemini-4-neon / 固定模型）" autocorrect="off" autocapitalize="none" spellcheck="false" />
              <datalist id="acp-model-list">
                <option value="gemini-4-neon-low">
                <option value="gemini-4-carbon-low">
                <option value="gemini-4-hydrogen-low">
                <option value="gemini-4-neon-high">
                <option value="claude-sonnet-5-5-low">
                <option value="claude-opus-5-5-medium">
              </datalist>
            </div>
          </div>

          <div id="acp-auth-modes" class="stack-form">
            <div class="radio-cards">
              <label class="radio-card"><input type="radio" name="acpAuthMode" value="oauth" ${initialAcpAuthMode === 'oauth' ? 'checked' : ''} /><div><strong>本机账号授权 (OAuth / CLI 登录)</strong><div class="field-hint">免填 Key，复用本机 CLI 登录状态</div></div></label>
              <label class="radio-card"><input type="radio" name="acpAuthMode" value="apikey" ${initialAcpAuthMode === 'apikey' ? 'checked' : ''} /><div><strong>API Key 授权</strong><div class="field-hint">直接粘贴密钥并安全写入本地 secrets.env</div></div></label>
            </div>

            <div id="acp-oauth-box" class="auth-mode-box"></div>

            <div id="acp-apikey-box" class="auth-mode-box">
              <div class="card-head">
                <strong id="acp-key-title">API Key 授权</strong>
                <span id="acp-key-badge" class="badge-pill"></span>
              </div>
              <div class="field">
                <label for="inline-acp-key">粘贴 API Key（留空则保留已保存密钥）</label>
                <div class="pw-wrap">
                  <input id="inline-acp-key" type="password" autocomplete="new-password" placeholder="粘贴对应 API Key..." />
                  <button type="button" id="btn-toggle-acp-pw" class="icon-btn" aria-pressed="false" aria-label="显示密钥">${ICONS.eye}</button>
                </div>
              </div>
            </div>
          </div>

          <div id="acp-custom-box" class="field hidden">
            <label for="set-acp-cmd">自定义启动命令（仅选 custom 时填写）</label>
            <input id="set-acp-cmd" type="text" value="${escapeHtml(settings.acp.customCommand || '')}" placeholder="例如: my-agent" autocorrect="off" autocapitalize="none" spellcheck="false" />
          </div>
        </fieldset>

        <fieldset class="group" id="api-section">
          <legend>API / 中转站授权设置</legend>
          <div class="field-row">
            <div class="field">
              <label for="set-mp-provider">服务商</label>
              <select id="set-mp-provider">
                <option value="google" ${settings.modelProvider.provider === 'google' ? 'selected' : ''}>Google Gemini</option>
                <option value="openai" ${settings.modelProvider.provider === 'openai' ? 'selected' : ''}>OpenAI</option>
                <option value="anthropic" ${settings.modelProvider.provider === 'anthropic' ? 'selected' : ''}>Anthropic Claude</option>
                <option value="openai-compatible" ${settings.modelProvider.provider === 'openai-compatible' ? 'selected' : ''}>OpenAI 兼容中转站 / Ollama</option>
              </select>
            </div>
            <div class="field">
              <label for="set-mp-model">模型名称 (Model ID)</label>
              <input id="set-mp-model" type="text" value="${escapeHtml(settings.modelProvider.model)}" autocorrect="off" autocapitalize="none" spellcheck="false" />
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label for="set-mp-base">接口地址 (Base URL，可选)</label>
              <input id="set-mp-base" type="url" value="${escapeHtml(settings.modelProvider.baseUrl || '')}" placeholder="默认官方地址" autocorrect="off" autocapitalize="none" spellcheck="false" />
            </div>
            <div class="field">
              <label for="set-mp-keyname">使用的密钥名称</label>
              <input id="set-mp-keyname" type="text" value="${escapeHtml(settings.modelProvider.apiKeySecretName)}" autocorrect="off" autocapitalize="none" spellcheck="false" />
            </div>
          </div>
          <div class="auth-mode-box">
            <div class="card-head">
              <strong>API Key 授权</strong>
              <span id="mp-key-badge" class="badge-pill"></span>
            </div>
            <div class="field">
              <label for="inline-mp-key">粘贴 API Key（留空则保留已保存密钥）</label>
              <div class="pw-wrap">
                <input id="inline-mp-key" type="password" autocomplete="new-password" placeholder="sk-... / AIza..." />
                <button type="button" id="btn-toggle-mp-pw" class="icon-btn" aria-pressed="false" aria-label="显示密钥">${ICONS.eye}</button>
              </div>
            </div>
          </div>
        </fieldset>

        <details class="group-details" ${settings.network?.proxyUrl ? 'open' : ''}>
          <summary>可选：网络代理（WSL2 / 受限网络访问官方 OAuth/API 时展开）</summary>
          <div class="field">
            <label for="set-proxy-url">HTTP / HTTPS 代理地址</label>
            <input id="set-proxy-url" type="url" value="${escapeHtml(settings.network?.proxyUrl || '')}" placeholder="例如 http://172.25.192.1:7897（使用国内可直连中转站可留空）" autocorrect="off" autocapitalize="none" spellcheck="false" />
            <span class="field-hint">如使用宿主机 Windows 代理，请先在代理软件内开启「允许局域网连接 (Allow LAN)」。</span>
          </div>
          <div class="row-actions">
            <button type="button" id="btn-probe-net" class="btn btn-sm">测试网络/代理连通性</button>
          </div>
          <div id="net-probe-result"></div>
        </details>

        ${probeBanner}
        <div class="row-actions">
          <button type="submit" id="btn-authorize-submit" class="btn btn-primary">保存并验证授权</button>
          <button type="button" id="btn-save-only" class="btn">仅保存设置</button>
          <button type="button" id="btn-test-task" class="btn">测试后台连接</button>
        </div>
      </form>
    `;

    wirePasswordToggle(pane.querySelector('#inline-acp-key'), pane.querySelector('#btn-toggle-acp-pw'));
    wirePasswordToggle(pane.querySelector('#inline-mp-key'), pane.querySelector('#btn-toggle-mp-pw'));

    const presetEl = pane.querySelector('#set-acp-preset');
    const mpProviderEl = pane.querySelector('#set-mp-provider');
    const mpModelEl = pane.querySelector('#set-mp-model');
    const mpKeyNameEl = pane.querySelector('#set-mp-keyname');

    function syncFormVisibility() {
      const chatEngine = pane.querySelector('input[name="chatEngine"]:checked')?.value || 'acp';
      pane.querySelector('#acp-section').classList.toggle('hidden', chatEngine !== 'acp');
      pane.querySelector('#api-section').classList.toggle('hidden', chatEngine !== 'model-provider');

      const preset = presetEl.value;
      const isCustom = preset === 'custom';
      pane.querySelector('#acp-auth-modes').classList.toggle('hidden', isCustom);
      pane.querySelector('#acp-custom-box').classList.toggle('hidden', !isCustom);

      const authMode = pane.querySelector('input[name="acpAuthMode"]:checked')?.value || 'apikey';
      pane.querySelector('#acp-oauth-box').classList.toggle('hidden', authMode !== 'oauth');
      pane.querySelector('#acp-apikey-box').classList.toggle('hidden', authMode !== 'apikey');

      const cliAuth = localAuth[preset];
      const oauthBox = pane.querySelector('#acp-oauth-box');
      renderOAuthBox(oauthBox, preset, cliAuth);

      const acpKeyName = ACP_KEY_BY_PRESET[preset] || 'GEMINI_API_KEY';
      const acpSec = secretMap[acpKeyName];
      pane.querySelector('#acp-key-title').textContent = `${acpKeyName} 授权`;
      const acpBadge = pane.querySelector('#acp-key-badge');
      acpBadge.className = `badge-pill ${acpSec?.configured ? 'badge-ok' : ''}`;
      acpBadge.textContent = acpSec?.configured ? `已保存 ${acpSec.masked}` : '未配置';

      const mpKeyName = mpKeyNameEl.value.trim() || 'GEMINI_API_KEY';
      const mpSec = secretMap[mpKeyName];
      const mpBadge = pane.querySelector('#mp-key-badge');
      mpBadge.className = `badge-pill ${mpSec?.configured ? 'badge-ok' : ''}`;
      mpBadge.textContent = mpSec?.configured ? `已保存 ${mpSec.masked}` : '未配置';
    }

    function renderOAuthBox(oauthBox, preset, cliAuth) {
      const supportsWebOAuth = preset === 'agy' || preset === 'claude' || preset === 'gemini';
      const legacyWarn = preset === 'gemini'
        ? `<div class="status-banner err"><span>${ICONS.alert}</span><div>Google 已永久停用旧版 gemini CLI 的个人账号 OAuth，请改选上方 <strong>agy (推荐)</strong> 进行 Google 账号登录，或使用右侧 API Key。</div></div>`
        : '';
      const profHtml = cachedProfiles.length
        ? cachedProfiles.map((p) => `
          <div class="profile-row ${p.active ? 'active' : ''}">
            <div class="profile-meta">
              <strong>${escapeHtml(p.label)}</strong>
              <span class="badge-pill ${p.loggedIn ? 'badge-ok' : ''}">${p.loggedIn ? (p.account ? `已授权 ${escapeHtml(p.account)}` : '已授权') : '未登录'}</span>
              ${p.active ? '<span class="badge-pill badge-ok">当前使用</span>' : ''}
            </div>
            <div class="row-actions">
              ${!p.active && p.loggedIn ? `<button type="button" class="btn btn-sm btn-primary" data-use-prof="${escapeHtml(p.id)}">切换使用</button>` : ''}
              ${supportsWebOAuth && !p.isSystem ? `<button type="button" class="btn btn-sm" data-reauth-prof="${escapeHtml(p.id)}" data-reauth-label="${escapeHtml(p.label)}">重新授权</button>` : ''}
              ${!p.isSystem ? `<button type="button" class="btn btn-sm btn-danger" data-del-prof="${escapeHtml(p.id)}">删除</button>` : ''}
            </div>
          </div>
        `).join('')
        : '';

      const flowForPreset = activeOAuthFlow && activeOAuthFlow.preset === preset ? activeOAuthFlow : null;
      let flowHtml = '';
      if (flowForPreset?.status === 'waiting_code' || flowForPreset?.status === 'exchanging') {
        flowHtml = `
          <div class="oauth-flow-box">
            <div class="card-head"><strong>浏览器选择账号并完成授权</strong><span class="badge-pill">${escapeHtml(flowForPreset.label)}</span></div>
            <div class="row-actions" style="flex-wrap:wrap">
              <a href="${escapeHtml(flowForPreset.authUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary">1. 打开授权链接选择账号</a>
              <button type="button" id="btn-copy-oauth-url" class="btn">复制授权链接</button>
              <button type="button" id="btn-cancel-oauth" class="btn">取消</button>
            </div>
            <div class="oauth-url-preview" title="${escapeHtml(flowForPreset.authUrl)}">${escapeHtml(flowForPreset.authUrl)}</div>
            <div class="field">
              <label for="oauth-code-input">2. 登录完成后，粘贴页面返回的授权码（或完整回调链接）</label>
              <input id="oauth-code-input" type="text" placeholder="粘贴授权码..." autocorrect="off" autocapitalize="none" spellcheck="false" />
              <div class="row-actions">
                <button type="button" id="btn-submit-oauth-code" class="btn btn-primary">${flowForPreset.status === 'exchanging' ? '换取 Token 中...' : '换取 Token 并启用'}</button>
              </div>
            </div>
          </div>
        `;
      } else if (flowForPreset?.detail) {
        flowHtml = `<div class="status-banner ${flowForPreset.status === 'succeeded' ? 'ok' : 'err'}"><span>${flowForPreset.status === 'succeeded' ? ICONS.check : ICONS.alert}</span><div>${escapeHtml(flowForPreset.detail)}</div></div>`;
      }

      const addAccountHtml = supportsWebOAuth
        ? `
          <div class="row-actions" style="justify-content: space-between; align-items: center;">
            <span class="field-hint">无需预设账号名，授权成功后会根据返回的 Token 自动识别并保存独立账号。</span>
            <button type="button" id="btn-start-oauth" class="btn btn-primary">获取授权链接</button>
          </div>
          ${flowHtml}
        `
        : `<div class="field-hint">当前 CLI 请先在终端运行 <code class="inline-code-cmd">${escapeHtml(cliAuth?.loginCmd || preset)}</code> 登录，或改选 API Key 授权。</div>`;

      oauthBox.innerHTML = `${legacyWarn}<div class="profile-list">${profHtml}</div>${addAccountHtml}`;

      oauthBox.querySelectorAll('[data-use-prof]').forEach((b) => b.addEventListener('click', async () => {
        await api('/api/auth/profiles/select', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset, profileId: b.dataset.useProf }),
        });
        showToast('已切换当前授权账号');
        await onSettingsApplied();
        await render();
      }));

      oauthBox.querySelectorAll('[data-del-prof]').forEach((b) => b.addEventListener('click', async () => {
        const res = await api(`/api/auth/profiles/${encodeURIComponent(preset)}/${encodeURIComponent(b.dataset.delProf)}`, { method: 'DELETE' });
        cachedProfiles = res.profiles || [];
        showToast('已删除该账号配置');
        await onSettingsApplied();
        await render();
      }));

      oauthBox.querySelectorAll('[data-reauth-prof]').forEach((b) => b.addEventListener('click', async (ev) => {
        ev.currentTarget.disabled = true;
        try {
          const proxyUrl = pane.querySelector('#set-proxy-url')?.value.trim() || '';
          const res = await api('/api/auth/oauth/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ preset, profileId: b.dataset.reauthProf, label: b.dataset.reauthLabel, proxyUrl }),
          });
          activeOAuthFlow = res.flow;
          renderOAuthBox(oauthBox, preset, cliAuth);
        } finally {
          ev.currentTarget.disabled = false;
        }
      }));

      oauthBox.querySelector('#btn-start-oauth')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        const proxyUrl = pane.querySelector('#set-proxy-url')?.value.trim() || '';
        btn.disabled = true;
        btn.textContent = '生成授权链接...';
        try {
          const res = await api('/api/auth/oauth/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ preset, proxyUrl }),
          });
          activeOAuthFlow = res.flow;
          renderOAuthBox(oauthBox, preset, cliAuth);
        } finally {
          btn.disabled = false;
        }
      });

      oauthBox.querySelector('#btn-copy-oauth-url')?.addEventListener('click', () => {
        navigator.clipboard?.writeText(flowForPreset?.authUrl || '');
        showToast('授权链接已复制');
      });

      oauthBox.querySelector('#btn-cancel-oauth')?.addEventListener('click', async () => {
        if (flowForPreset?.flowId) await api(`/api/auth/oauth/${encodeURIComponent(flowForPreset.flowId)}/cancel`, { method: 'POST' });
        activeOAuthFlow = null;
        renderOAuthBox(oauthBox, preset, cliAuth);
      });

      const codeInput = oauthBox.querySelector('#oauth-code-input');
      const submitBtn = oauthBox.querySelector('#btn-submit-oauth-code');
      codeInput?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); submitBtn?.click(); }
      });
      submitBtn?.addEventListener('click', async () => {
        const code = codeInput?.value.trim() || '';
        if (!code) return showToast('请先粘贴授权码');
        submitBtn.disabled = true;
        submitBtn.textContent = '换取 Token 中...';
        try {
          const res = await api(`/api/auth/oauth/${encodeURIComponent(flowForPreset.flowId)}/code`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code }),
          });
          activeOAuthFlow = res.flow;
          if (res.flow?.status === 'succeeded') {
            showToast(res.flow.detail || '授权成功');
            await onSettingsApplied();
            await render();
          } else {
            renderOAuthBox(oauthBox, preset, cliAuth);
          }
        } catch (err) {
          showToast(err.message);
          submitBtn.disabled = false;
          submitBtn.textContent = '换取 Token 并启用';
        }
      });
    }

    mpProviderEl.addEventListener('change', () => {
      const next = MP_DEFAULTS[mpProviderEl.value];
      if (!next) return;
      const defaultModels = new Set(Object.values(MP_DEFAULTS).map((d) => d.model));
      const defaultKeys = new Set(Object.values(MP_DEFAULTS).map((d) => d.key));
      if (!mpModelEl.value.trim() || defaultModels.has(mpModelEl.value.trim())) mpModelEl.value = next.model;
      if (!mpKeyNameEl.value.trim() || defaultKeys.has(mpKeyNameEl.value.trim())) mpKeyNameEl.value = next.key;
      syncFormVisibility();
    });

    mpKeyNameEl.addEventListener('input', syncFormVisibility);
    presetEl.addEventListener('change', async () => {
      const res = await api(`/api/auth/profiles?preset=${encodeURIComponent(presetEl.value)}`);
      cachedProfiles = res.profiles || [];
      syncFormVisibility();
    });
    pane.querySelectorAll('input[name="chatEngine"], input[name="acpAuthMode"]').forEach((r) => {
      r.addEventListener('change', syncFormVisibility);
    });
    syncFormVisibility();

    function collectPayload(overrideProfileId) {
      const chatEngine = pane.querySelector('input[name="chatEngine"]:checked').value;
      const preset = presetEl.value;
      const acpAuthMode = pane.querySelector('input[name="acpAuthMode"]:checked')?.value || 'apikey';
      const authMethod =
        preset === 'agy'
          ? (acpAuthMode === 'apikey' ? 'gemini-api-key' : '')
          : (preset === 'gemini' && acpAuthMode === 'oauth' ? 'oauth-personal' : '');
      const activeProf = overrideProfileId || cachedProfiles.find((p) => p.active)?.id;
      const acpKeyVal = pane.querySelector('#inline-acp-key').value.trim();
      const mpKeyName = mpKeyNameEl.value.trim() || 'GEMINI_API_KEY';
      const mpKeyVal = pane.querySelector('#inline-mp-key').value.trim();

      let apiKey;
      if (chatEngine === 'acp' && acpAuthMode === 'apikey' && acpKeyVal) {
        apiKey = { key: ACP_KEY_BY_PRESET[preset] || 'GEMINI_API_KEY', value: acpKeyVal };
      } else if (chatEngine === 'model-provider' && mpKeyVal) {
        apiKey = { key: mpKeyName, value: mpKeyVal };
      }

      return {
        chatEngine,
        taskEngine: pane.querySelector('#set-task-engine').value,
        acp: {
          preset,
          model: pane.querySelector('#set-acp-model')?.value.trim() || undefined,
          authMethod,
          profileId: activeProf || settings.acp.profileId || 'default',
          customCommand: pane.querySelector('#set-acp-cmd').value.trim() || undefined,
        },
        modelProvider: {
          provider: mpProviderEl.value,
          model: mpModelEl.value.trim(),
          baseUrl: pane.querySelector('#set-mp-base').value.trim(),
          apiKeySecretName: mpKeyName,
        },
        network: {
          proxyUrl: pane.querySelector('#set-proxy-url').value.trim(),
        },
        apiKey,
      };
    }

    pane.querySelector('#btn-probe-net')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const box = pane.querySelector('#net-probe-result');
      const proxyUrl = pane.querySelector('#set-proxy-url')?.value.trim() || '';
      btn.disabled = true;
      btn.textContent = '探测中...';
      try {
        const r = await api('/api/network/probe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ proxyUrl }),
        });
        box.innerHTML = `<div class="status-banner ${r.ok ? 'ok' : 'err'}"><span>${r.ok ? ICONS.check : ICONS.alert}</span><div><strong>${r.ok ? '网络连通正常' : '网络未连通'} (${r.latencyMs}ms)</strong><div>${escapeHtml(r.detail)}</div>${r.actionHint ? `<div class="field-hint">${escapeHtml(r.actionHint)}</div>` : ''}</div></div>`;
      } finally {
        btn.disabled = false;
        btn.textContent = '测试网络/代理连通性';
      }
    });

    pane.querySelector('#engine-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = pane.querySelector('#btn-authorize-submit');
      submitBtn.disabled = true;
      submitBtn.textContent = '验证授权中...';
      try {
        let resolvedProfileId;
        const pendingCode = pane.querySelector('#oauth-code-input')?.value.trim();
        if (activeOAuthFlow?.status === 'waiting_code' && pendingCode) {
          const codeRes = await api(`/api/auth/oauth/${encodeURIComponent(activeOAuthFlow.flowId)}/code`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: pendingCode }),
          });
          activeOAuthFlow = codeRes.flow;
          if (codeRes.flow?.status !== 'succeeded') {
            showToast(codeRes.flow?.detail || '授权码换取 Token 失败');
            await render();
            return;
          }
          resolvedProfileId = codeRes.flow.profileId;
        }
        const res = await api('/api/auth/authorize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(collectPayload(resolvedProfileId)),
        });
        lastProbe = res.test;
        showToast(res.test?.ok ? '授权验证通过，已连接成功' : '设置已保存，但连接验证未通过');
        await onSettingsApplied();
        await render();
      } finally {
        submitBtn.disabled = false;
      }
    });

    pane.querySelector('#btn-save-only').addEventListener('click', async () => {
      const payload = collectPayload();
      if (payload.apiKey) {
        await api('/api/secrets', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload.apiKey) });
      }
      await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatEngine: payload.chatEngine,
          taskEngine: payload.taskEngine,
          acp: payload.acp,
          modelProvider: payload.modelProvider,
          network: payload.network,
        }),
      });
      showToast('设置已保存并热生效');
      await onSettingsApplied();
      await render();
    });

    pane.querySelector('#btn-test-task').addEventListener('click', async (ev) => {
      ev.currentTarget.disabled = true;
      ev.currentTarget.textContent = '测试中...';
      try {
        lastProbe = await api('/api/engine/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target: 'task' }),
        });
        await render();
      } finally {
        ev.currentTarget.disabled = false;
      }
    });
  }

  function renderSecretsPane(pane, secrets) {
    const rows = secrets.map((s) => `
      <div class="kv-row">
        <div class="kv-meta">
          <strong>${escapeHtml(SECRET_LABELS[s.key] || s.key)}</strong>
          <code>${escapeHtml(s.key)}</code>
        </div>
        <div class="row-actions">
          <span class="badge-pill ${s.configured ? 'badge-ok' : ''}">${s.configured ? `已保存 ${escapeHtml(s.masked)}` : '未设置'}</span>
          ${s.configured ? `<button type="button" class="btn btn-sm btn-danger" data-del-sec="${escapeHtml(s.key)}">清除</button>` : ''}
        </div>
      </div>
    `).join('');

    pane.innerHTML = `
      <div class="kv-list">${rows}</div>
      <form id="secret-form" class="card">
        <div class="card-head"><strong>添加或更新密钥</strong></div>
        <div class="field">
          <label for="sec-key">密钥名称</label>
          <input id="sec-key" name="key" type="text" list="sec-key-list" placeholder="如 GEMINI_API_KEY" required autocorrect="off" autocapitalize="none" spellcheck="false" />
          <datalist id="sec-key-list">${Object.keys(SECRET_LABELS).map((k) => `<option value="${k}">`).join('')}</datalist>
        </div>
        <div class="field">
          <label for="sec-val">密钥值</label>
          <div class="pw-wrap">
            <input id="sec-val" name="value" type="password" autocomplete="new-password" placeholder="粘贴 API Key..." required />
            <button type="button" id="btn-toggle-pw" class="icon-btn" aria-pressed="false" aria-label="显示密钥">${ICONS.eye}</button>
          </div>
        </div>
        <button type="submit" class="btn btn-primary">保存密钥</button>
      </form>
    `;

    const pwInput = pane.querySelector('#sec-val');
    wirePasswordToggle(pwInput, pane.querySelector('#btn-toggle-pw'));

    pane.querySelector('#secret-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await api('/api/secrets', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: pane.querySelector('#sec-key').value.trim(), value: pwInput.value.trim() }),
      });
      showToast('密钥已安全保存并重置连接');
      await onSettingsApplied();
      await render();
    });

    pane.querySelectorAll('[data-del-sec]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/api/secrets/${encodeURIComponent(b.dataset.delSec)}`, { method: 'DELETE' });
      showToast('密钥已清除');
      await render();
    }));
  }

  function renderMcpsPane(pane, servers) {
    const listHtml = servers.length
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
      : '<div class="card"><p class="muted">暂未连接外部工具。接入 browser-use、Playwright、GitHub 等 MCP 后即可直接调用。</p></div>';

    pane.innerHTML = `
      ${listHtml}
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

    const trEl = pane.querySelector('#mcp-transport');
    const syncMcpType = () => {
      const isHttp = trEl.value === 'http';
      pane.querySelector('#mcp-http-box').classList.toggle('hidden', !isHttp);
      pane.querySelector('#mcp-stdio-box').classList.toggle('hidden', isHttp);
    };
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
      showToast('已添加外部 MCP 并热重载');
      await render();
    });

    pane.querySelectorAll('[data-toggle-mcp]').forEach((b) => b.addEventListener('click', async () => {
      const idx = Number(b.dataset.toggleMcp);
      servers[idx].enabled = !servers[idx].enabled;
      await api('/api/mcps', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ servers }) });
      await render();
    }));

    pane.querySelectorAll('[data-del-mcp]').forEach((b) => b.addEventListener('click', async () => {
      servers.splice(Number(b.dataset.delMcp), 1);
      await api('/api/mcps', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ servers }) });
      await render();
    }));
  }

  function renderSandboxPane(pane, settings, secrets) {
    const obs = settings.observability || {
      langfuseEnabled: false,
      langfuseBaseUrl: 'http://127.0.0.1:3001',
      langfusePublicKeySecretName: 'LANGFUSE_PUBLIC_KEY',
      langfuseSecretKeySecretName: 'LANGFUSE_SECRET_KEY',
    };
    const secMap = Object.fromEntries((secrets || []).map((s) => [s.key, s]));
    const pubSec = secMap[obs.langfusePublicKeySecretName];
    const secSec = secMap[obs.langfuseSecretKeySecretName];
    const lfUrl = escapeHtml(obs.langfuseBaseUrl || 'http://127.0.0.1:3001');
    const qq = settings.im.qqBot || {
      enabled: false,
      mode: 'websocket',
      appId: '',
      appSecretName: 'QQBOT_APP_SECRET',
      sandbox: false,
      allowedOpenIds: [],
      allowGroupAt: false,
      notifyEnabled: true,
    };
    const qqSec = secMap[qq.appSecretName || 'QQBOT_APP_SECRET'];

    pane.innerHTML = `
      <form id="sbx-im-form" class="stack-form">
        <fieldset class="group">
          <legend>本地 Langfuse 全链路观测</legend>
          <div class="card-head">
            <label class="check-row"><input id="set-lf-enabled" type="checkbox" ${obs.langfuseEnabled ? 'checked' : ''} /> <span>启用本地 Langfuse Trace / Span / Generation 上报</span></label>
            <a href="/api/observability/open" target="_blank" rel="noopener noreferrer" class="trace-link">打开 Langfuse ↗</a>
          </div>
          <div class="field">
            <label for="set-lf-url">Langfuse 地址</label>
            <input id="set-lf-url" type="url" value="${lfUrl}" placeholder="http://127.0.0.1:3001" autocorrect="off" autocapitalize="none" spellcheck="false" />
          </div>
          <div class="field-row">
            <div class="field">
              <label for="set-lf-pub">Public Key <span class="badge-pill ${pubSec?.configured ? 'badge-ok' : ''}">${pubSec?.configured ? `已保存 ${escapeHtml(pubSec.masked)}` : '未配置'}</span></label>
              <div class="pw-wrap">
                <input id="set-lf-pub" type="password" autocomplete="new-password" placeholder="pk-lf-...（留空保留已存）" />
                <button type="button" id="btn-toggle-lf-pub" class="icon-btn" aria-pressed="false" aria-label="显示密钥">${ICONS.eye}</button>
              </div>
            </div>
            <div class="field">
              <label for="set-lf-sec">Secret Key <span class="badge-pill ${secSec?.configured ? 'badge-ok' : ''}">${secSec?.configured ? `已保存 ${escapeHtml(secSec.masked)}` : '未配置'}</span></label>
              <div class="pw-wrap">
                <input id="set-lf-sec" type="password" autocomplete="new-password" placeholder="sk-lf-...（留空保留已存）" />
                <button type="button" id="btn-toggle-lf-sec" class="icon-btn" aria-pressed="false" aria-label="显示密钥">${ICONS.eye}</button>
              </div>
            </div>
          </div>
          <div class="row-actions">
            <button type="button" id="btn-test-lf" class="btn btn-sm">保存并测试 Langfuse 连接</button>
          </div>
          <div id="lf-probe-result"></div>
        </fieldset>

        <fieldset class="group">
          <legend>Docker 容器隔离沙箱</legend>
          <div class="field">
            <label for="set-sbx-img">沙箱基础镜像</label>
            <input id="set-sbx-img" type="text" value="${escapeHtml(settings.sandbox.image)}" autocorrect="off" autocapitalize="none" spellcheck="false" />
            <span class="field-hint">不可信脚本与测试会在只读、断网的容器内运行，不接触宿主机。</span>
          </div>
        </fieldset>
        <fieldset class="group">
          <legend>QQ 官方 Bot（双向对话与提醒）</legend>
          <div class="card-head">
            <label class="check-row"><input id="set-qq-enabled" type="checkbox" ${qq.enabled ? 'checked' : ''} /> <span>启用 QQBot 双向对话（复用同一主合伙人会话）</span></label>
            <span id="qq-status-pill" class="badge-pill">检查中...</span>
          </div>
          <div class="field-row">
            <div class="field">
              <label for="set-qq-mode">接入模式</label>
              <select id="set-qq-mode">
                <option value="websocket" ${qq.mode !== 'webhook' ? 'selected' : ''}>WebSocket 长连接（推荐，免公网域名）</option>
                <option value="webhook" ${qq.mode === 'webhook' ? 'selected' : ''}>Webhook HTTPS 回调</option>
              </select>
              <span class="field-hint">Webhook 回调路径: <code>/api/channels/qqbot/webhook</code></span>
            </div>
            <div class="field">
              <label for="set-qq-appid">AppID</label>
              <input id="set-qq-appid" type="text" value="${escapeHtml(qq.appId || '')}" placeholder="QQ 开放平台机器人 AppID" autocorrect="off" autocapitalize="none" spellcheck="false" />
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label for="set-qq-secret">AppSecret <span class="badge-pill ${qqSec?.configured ? 'badge-ok' : ''}">${qqSec?.configured ? `已保存 ${escapeHtml(qqSec.masked)}` : '未配置'}</span></label>
              <div class="pw-wrap">
                <input id="set-qq-secret" type="password" autocomplete="new-password" placeholder="留空保留已存 AppSecret" />
                <button type="button" id="btn-toggle-qq-sec" class="icon-btn" aria-pressed="false" aria-label="显示密钥">${ICONS.eye}</button>
              </div>
            </div>
            <div class="field">
              <label for="set-qq-allow">OpenID 白名单（逗号分隔）</label>
              <input id="set-qq-allow" type="text" value="${escapeHtml((qq.allowedOpenIds || []).join(', '))}" placeholder="留空默认拒绝；首次发消息会回复你的 OpenID" autocorrect="off" autocapitalize="none" spellcheck="false" />
            </div>
          </div>
          <div class="field-row">
            <label class="check-row"><input id="set-qq-sandbox" type="checkbox" ${qq.sandbox ? 'checked' : ''} /> <span>使用 QQ 沙箱环境（sandbox.api.sgroup.qq.com）</span></label>
            <label class="check-row"><input id="set-qq-group" type="checkbox" ${qq.allowGroupAt ? 'checked' : ''} /> <span>允许响应群聊 @机器人</span></label>
          </div>
          <label class="check-row"><input id="set-qq-notify" type="checkbox" ${qq.notifyEnabled !== false ? 'checked' : ''} /> <span>向 QQ 推送任务完成、审批与登录提醒</span></label>
          <div class="row-actions">
            <button type="button" id="btn-test-qq" class="btn btn-sm">保存并测试 QQBot 连接</button>
          </div>
          <div id="qq-probe-result"></div>
        </fieldset>

        <fieldset class="group">
          <legend>手机端与 IM 推送 (飞书 / Telegram)</legend>
          <label class="check-row"><input id="set-im-feishu" type="checkbox" ${settings.im.feishuEnabled ? 'checked' : ''} /> <span>启用飞书 Webhook 主动通知与审批提醒</span></label>
          <label class="check-row"><input id="set-im-tg" type="checkbox" ${settings.im.telegramEnabled ? 'checked' : ''} /> <span>启用 Telegram Bot 主动通知与审批提醒</span></label>
          <div class="field">
            <label for="set-im-tg-chat">Telegram Chat ID</label>
            <input id="set-im-tg-chat" type="text" value="${escapeHtml(settings.im.telegramChatId || '')}" placeholder="在 @userinfobot 获取的数字 ID" autocorrect="off" autocapitalize="none" spellcheck="false" />
          </div>
        </fieldset>
        <button type="submit" class="btn btn-primary">保存沙箱与观测设置</button>
      </form>
    `;

    wirePasswordToggle(pane.querySelector('#set-lf-pub'), pane.querySelector('#btn-toggle-lf-pub'));
    wirePasswordToggle(pane.querySelector('#set-lf-sec'), pane.querySelector('#btn-toggle-lf-sec'));
    wirePasswordToggle(pane.querySelector('#set-qq-secret'), pane.querySelector('#btn-toggle-qq-sec'));

    api('/api/channels/qqbot/status')
      .then((st) => {
        const pill = pane.querySelector('#qq-status-pill');
        if (!pill || !st) return;
        let text = '未启用';
        let ok = false;
        if (st.lastError) { text = '连接异常'; }
        else if (!st.enabled) { text = '未启用'; }
        else if (!st.configured) { text = '待配置'; }
        else if (st.mode === 'webhook') { text = 'Webhook 待命'; ok = true; }
        else if (st.connected) { text = '已连接'; ok = true; }
        else { text = '重连/等待中'; }
        pill.textContent = text;
        pill.className = `badge-pill ${ok ? 'badge-ok' : ''}`;
        if (st.lastBlockedOpenId) {
          const box = pane.querySelector('#qq-probe-result');
          if (box && !box.innerHTML.trim()) {
            box.innerHTML = `<div class="field-hint">最近拦截的未授权 OpenID: <code>${escapeHtml(st.lastBlockedOpenId)}</code>（可复制到上方白名单）</div>`;
          }
        }
      })
      .catch(() => {});

    async function saveObsAndSandbox() {
      const pubVal = pane.querySelector('#set-lf-pub').value.trim();
      const secVal = pane.querySelector('#set-lf-sec').value.trim();
      const qqSecVal = pane.querySelector('#set-qq-secret').value.trim();
      const qqSecKey = qq.appSecretName || 'QQBOT_APP_SECRET';
      if (pubVal) await api('/api/secrets', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: obs.langfusePublicKeySecretName, value: pubVal }) });
      if (secVal) await api('/api/secrets', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: obs.langfuseSecretKeySecretName, value: secVal }) });
      if (qqSecVal) await api('/api/secrets', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: qqSecKey, value: qqSecVal }) });
      const rawOpenIds = pane.querySelector('#set-qq-allow').value;
      const allowedOpenIds = rawOpenIds.split(/[\s,，]+/).map((s) => s.trim()).filter(Boolean);
      await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          observability: {
            ...obs,
            langfuseEnabled: pane.querySelector('#set-lf-enabled').checked,
            langfuseBaseUrl: pane.querySelector('#set-lf-url').value.trim() || 'http://127.0.0.1:3001',
          },
          sandbox: { ...settings.sandbox, image: pane.querySelector('#set-sbx-img').value.trim() || 'local/debian:13' },
          im: {
            ...settings.im,
            feishuEnabled: pane.querySelector('#set-im-feishu').checked,
            telegramEnabled: pane.querySelector('#set-im-tg').checked,
            telegramChatId: pane.querySelector('#set-im-tg-chat').value.trim(),
            qqBot: {
              ...qq,
              enabled: pane.querySelector('#set-qq-enabled').checked,
              mode: pane.querySelector('#set-qq-mode').value === 'webhook' ? 'webhook' : 'websocket',
              appId: pane.querySelector('#set-qq-appid').value.trim(),
              appSecretName: qqSecKey,
              sandbox: pane.querySelector('#set-qq-sandbox').checked,
              allowedOpenIds,
              allowGroupAt: pane.querySelector('#set-qq-group').checked,
              notifyEnabled: pane.querySelector('#set-qq-notify').checked,
            },
          },
        }),
      });
    }

    pane.querySelector('#btn-test-qq').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const box = pane.querySelector('#qq-probe-result');
      btn.disabled = true;
      btn.textContent = '测试中...';
      try {
        await saveObsAndSandbox();
        const r = await api('/api/channels/qqbot/test', { method: 'POST' });
        box.innerHTML = `<div class="status-banner ${r.ok ? 'ok' : 'err'}"><span>${r.ok ? ICONS.check : ICONS.alert}</span><div><strong>${r.ok ? 'QQBot 已连通' : 'QQBot 测试未通过'} (${r.latencyMs}ms)</strong><div>${escapeHtml(r.detail)}</div>${r.actionHint ? `<div class="field-hint">${escapeHtml(r.actionHint)}</div>` : ''}</div></div>`;
      } finally {
        btn.disabled = false;
        btn.textContent = '保存并测试 QQBot 连接';
      }
    });

    pane.querySelector('#btn-test-lf').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const box = pane.querySelector('#lf-probe-result');
      btn.disabled = true;
      btn.textContent = '测试中...';
      try {
        await saveObsAndSandbox();
        const r = await api('/api/observability/test', { method: 'POST' });
        box.innerHTML = `<div class="status-banner ${r.ok ? 'ok' : 'err'}"><span>${r.ok ? ICONS.check : ICONS.alert}</span><div><strong>${r.ok ? 'Langfuse 已连通' : 'Langfuse 未通过'} (${r.latencyMs}ms)</strong><div>${escapeHtml(r.detail)}</div>${r.actionHint ? `<div class="field-hint">${escapeHtml(r.actionHint)}</div>` : ''}</div></div>`;
      } finally {
        btn.disabled = false;
        btn.textContent = '保存并测试 Langfuse 连接';
      }
    });

    pane.querySelector('#sbx-im-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await saveObsAndSandbox();
      showToast('沙箱、推送与 Langfuse 设置已保存');
      await render();
    });
  }

  function renderHealthPane(pane, themeChoice, sysIsDark) {
    const docHtml = lastDoctor
      ? lastDoctor.checks.map((c) => `
          <div class="status-banner ${c.ok ? 'ok' : 'err'}">
            <span>${c.ok ? ICONS.check : ICONS.alert}</span>
            <div><strong>${escapeHtml(c.label)}</strong><div>${escapeHtml(c.detail)}</div>${c.actionHint ? `<div class="field-hint">${escapeHtml(c.actionHint)}</div>` : ''}</div>
          </div>
        `).join('') + `<div class="field-hint">数据库体积: ${(lastDoctor.dbStats.dbSizeBytes / 1024).toFixed(1)} KB · 对话 ${lastDoctor.dbStats.messageCount} 条 · 任务 ${lastDoctor.dbStats.taskCount} 个 · 经验 ${lastDoctor.dbStats.lessonCount} 条</div>`
      : '<p class="muted">点击“运行全面体检”查看引擎、Docker 沙箱、锁和数据库健康状态。</p>';

    pane.innerHTML = `
      <fieldset class="group">
        <legend>界面外观主题</legend>
        <div class="radio-cards-3">
          <label class="radio-card"><input type="radio" name="theme" value="system" ${themeChoice === 'system' ? 'checked' : ''} /><span>跟随系统 (${sysIsDark ? '当前深色' : '当前浅色'})</span></label>
          <label class="radio-card"><input type="radio" name="theme" value="light" ${themeChoice === 'light' ? 'checked' : ''} /><span>浅色纸张</span></label>
          <label class="radio-card"><input type="radio" name="theme" value="dark" ${themeChoice === 'dark' ? 'checked' : ''} /><span>深色护眼</span></label>
        </div>
      </fieldset>

      <fieldset class="group">
        <legend>系统体检 (Doctor)</legend>
        <div class="stack-list">${docHtml}</div>
        <div class="row-actions">
          <button type="button" id="btn-run-doctor" class="btn btn-primary">运行全面体检</button>
        </div>
      </fieldset>

      <fieldset class="group">
        <legend>数据维护与安全备份</legend>
        <p class="muted small">备份包包含你的所有记忆、经验、技能和设置，自动排除明文密钥与临时缓存。</p>
        <div class="row-actions">
          <a class="btn" href="/api/backup/export" download>${ICONS.download} 导出工作区备份 (.tar.gz)</a>
          <button type="button" id="btn-maint" class="btn">整理数据库碎片</button>
          <button type="button" id="btn-archive" class="btn">归档 90 天前记录</button>
        </div>
      </fieldset>
    `;

    pane.querySelectorAll('input[name="theme"]').forEach((r) => {
      r.addEventListener('change', () => {
        applyThemeChoice(r.value);
        showToast('外观主题已更新');
      });
    });

    pane.querySelector('#btn-run-doctor').addEventListener('click', async (ev) => {
      ev.currentTarget.disabled = true;
      ev.currentTarget.textContent = '体检中...';
      try {
        lastDoctor = await api('/api/doctor');
        await render();
      } finally {
        ev.currentTarget.disabled = false;
      }
    });

    pane.querySelector('#btn-maint').addEventListener('click', async () => {
      await api('/api/maintenance', { method: 'POST' });
      showToast('SQLite WAL 瘦身与索引优化完成');
    });

    pane.querySelector('#btn-archive').addEventListener('click', async () => {
      const res = await api('/api/archive', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      showToast(`归档完成：迁移 ${res.archivedMessages} 条对话、${res.archivedTasks} 个任务`);
    });
  }

  return { render };
}
