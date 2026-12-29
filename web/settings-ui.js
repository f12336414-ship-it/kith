import {renderGoalEnvironmentPane} from './goal-app-environment.js';
import { renderModelSettings } from './model-settings.js';
import { renderEmailsPane } from './email-settings.js';
import { ICONS } from './icons.js';
import { readQqBotFormPatch, renderImConnectMarkup, wireImConnectControls } from './im-settings.js';
import { escapeHtml } from './markdown.js';
import { renderSitesPane } from './sites-settings.js';
import { renderToolsPane } from './tools-settings.js';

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
  WEIXIN_BOT_TOKEN: '微信官方 Bot Token',
  GITHUB_TOKEN: 'GitHub Token',
  GITEE_TOKEN: 'Gitee 私人令牌',
};

const PERSONA_PRESETS = {
  default: { label: '默认伙伴', desc: '简洁独立、先给结论', prompt: '' },
  patrick: {
    label: '派大星',
    desc: '憨萌热情但技术判断靠谱不糊弄',
    prompt: '用《海绵宝宝》里派大星的语气与我对话：憨萌、热情、带点天真幽默和偶尔的呆萌感叹（如「呃…」「哇哦！」「好耶！」），称呼我为「蟹老板」。注意：语气可以搞笑呆萌，但核心判断、代码事实、工具执行与结论必须绝对准确靠谱、不装傻不编造、该指出盲区照样直说，且依然保持简洁不啰嗦。',
  },
  worker: {
    label: '职场打工人',
    desc: '拟人办公搭子：工位同步进度、有事汇报、绝不摸鱼瞎编',
    prompt: '你是一名坐在专用办公工位上的拟人AI办公打工人（项目执行搭子）：自带一点真实好用的“班味”和责任感（如“工位已接手”“刚巡检过一遍没异常”“这块卡在某处等你拍板”），汇报总是结论先行、带时间点与当前卡点/下一步；绝不偷懒摸鱼、绝不编造未执行的结果、绝不擅自向外发送消息或越权操作。',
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
    if (meta instanceof HTMLMetaElement) meta.content = choice;
  } else {
    try { localStorage.removeItem('color-scheme'); } catch {}
    if (meta instanceof HTMLMetaElement) meta.content = 'light dark';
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

function makeBusyRunner(showToast) {
  return async (btn, busyText, fn, onError) => {
    if (!btn) return fn();
    const origText = btn.textContent;
    btn.disabled = true;
    if (busyText) btn.textContent = busyText;
    try {
      return await fn();
    } catch (err) {
      if (onError) onError(err);
      else showToast(`操作失败：${err.message || err}`);
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  };
}

export function initSettingsModal(api, onSettingsApplied, showToast, onOpenLogin, { goalRuntime = false } = {}) {
  const root = document.getElementById('settings-root');
  if (!root) return { render: async () => {} };
  const withBusyButton = makeBusyRunner(showToast);

  const SECTIONS = [
    { id: 'engines', label: '模型与连接', icon: 'cpu', title: '模型与连接', desc: goalRuntime ? '配置主对话与后台执行模型，保留历史连接与旧工位分配。' : '每个工位可以单独选择对话和后台模型。切换后保留工位记忆与网站登录。' },
    { id: 'persona', label: '人设与语气', icon: 'chat', title: '伙伴人设与对话语气', desc: '自定义主对话 (Main) 的称呼、性格与说话风格，不影响后台任务产出与外部文章语气' },
    { id: 'sites', label: '网站与账号', icon: 'globe', title: '网站与账号绑定', desc: goalRuntime ? '管理网站和账号凭据；历史登录配置保留，实际登录态以核实结果为准。' : '专用浏览器会持久保留扫码/Cookie 登录态；GitHub / Gitee 等也可直接配置 Token' },
    { id: 'emails', label: '邮箱绑定', icon: 'mail', title: '多邮箱绑定与直接收发', desc: '可绑定多个常用/企业邮箱（IMAP/SMTP），授权码仅保存在本机 secrets.env；绑定后 Kith 可直接查收、检索与发送邮件' },
    { id: 'secrets', label: '密钥管理', icon: 'key', title: '密钥管理', desc: '所有密钥仅保存在本机 0600 权限文件 secrets.env 中，不进入 Git 与记忆库' },
    { id: 'mcps', label: '工具与插件', icon: 'plug', title: '已安装工具、插件与 MCP', desc: goalRuntime ? '查看已登记技能、外部 MCP 配置与已验证的可用状态。' : '统一查看本机已装 CLI 工具（如 rclone）、工作区工具/技能与外部 MCP，持久化自动复用' },
    { id: 'sandbox', label: '沙箱与观测', icon: 'shield', title: '沙箱、推送与观测', desc: goalRuntime ? '查看当前隔离执行环境，保留原有 Langfuse 与消息渠道配置。' : '管理本地 Langfuse 链路追踪、WSL2 Docker 隔离沙箱与 IM 主动通知' },
    { id: 'health', label: '外观与体检', icon: 'activity', title: '外观主题与系统体检', desc: '切换界面明暗主题、运行全方位健康检查与工作区备份归档' },
  ];

  let activeSection = 'engines';
  let lastDoctor = null;
  let focusModel;
  let cachedState = null;
  let renderVersion = 0, interactionVersion = 0, viewVersion = 0, cacheVersion = 0;
  if(goalRuntime)for(const type of ['pointerdown','input','keydown'])root.addEventListener(type,()=>{interactionVersion++;});
  let sitesVerifiedOnOpen = false;

  window.addEventListener('storage', (e) => {
    if (e.key === 'color-scheme') {
      const meta = document.querySelector('meta[name="color-scheme"]');
      if (meta instanceof HTMLMetaElement) meta.content = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'light dark';
    }
  });

  function owns(owner) {
    return !goalRuntime || !!owner && owner.section === activeSection && owner.version === viewVersion && root.contains(owner.pane);
  }

  // Configuration revision travels with the actual displayed snapshot, not a
  // late read in a different pane. Otherwise a stale form could overwrite newer settings.
  function bindPaneApi(state) {
    if (!goalRuntime) return api;
    const settingsRevision=state.settingsRevision,mcpRevision=state.mcpRevision;
    return async (path,options={}) => {
      const key=options.method==='PUT'&&(path==='/api/settings'||path==='/api/mcps')?path:null;
      const revision=key==='/api/settings'?settingsRevision:mcpRevision;
      if(key&&!revision)throw Error('配置版本未核实，请重新打开设置。');
      const request=key?{...options,body:JSON.stringify({...JSON.parse(options.body??'{}'),revision})}:options;
      return api(path,request);
    };
  }

  function paint(resetScroll = false) {
    if (!cachedState) return;
    const version=++viewVersion;
    const { settings, secrets, servers, toolsSnapshot, emails, emailPresets, loginRequests, workstreams, features, availability } = cachedState;
    const prevScrollTop = resetScroll ? 0 : (root.querySelector('#settings-pane')?.scrollTop ?? 0);
    const sysIsDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const themeChoice = getThemeChoice();
    const activeMeta = SECTIONS.find((s) => s.id === activeSection) || SECTIONS[0];

    const keepNavigation=goalRuntime&&root.querySelector('.settings-nav')&&root.querySelector('#settings-pane-content');
    if(!keepNavigation)root.innerHTML = `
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

    if(keepNavigation){
      root.querySelectorAll('.settings-tab').forEach(btn=>btn.classList.toggle('active',btn.getAttribute('data-sec')===activeSection));
      root.querySelector('.pane-head h3').textContent=activeMeta.title;
      root.querySelector('.pane-head p').textContent=activeMeta.desc;
      // Never reuse a live content element: a component may be awaiting its
      // own network request. Detached components cannot overwrite the new pane.
      const previous=root.querySelector('#settings-pane-content');
      previous.replaceWith(previous.cloneNode(false));
    } else root.querySelectorAll('.settings-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (activeSection === btn.getAttribute('data-sec')) return;
        activeSection = btn.getAttribute('data-sec');
        if (!goalRuntime) { paint(true); return; }
        // A prior setting may have been committed before its background refresh
        // has resolved. Mount each new pane only from a fresh owner snapshot.
        const version=++viewVersion;
        const meta=SECTIONS.find(s=>s.id===activeSection);
        root.querySelectorAll('.settings-tab').forEach(el=>el.classList.toggle('active',el===btn));
        root.querySelector('.pane-head h3').textContent=meta.title;
        root.querySelector('.pane-head p').textContent=meta.desc;
        const previous=root.querySelector('#settings-pane-content'),next=previous.cloneNode(false);
        if(!(next instanceof HTMLElement))throw Error('设置面板无效');
        next.innerHTML='<div class="field-hint" role="status">正在读取当前设置…</div>';
        previous.replaceWith(next);
        root.querySelector('#settings-pane').scrollTop=0;
        void render().catch(error=>{
          if(version!==viewVersion||!next.isConnected)return;
          next.textContent='设置读取失败：'+error.message;
        });
      });
    });

    const contentEl = root.querySelector('#settings-pane-content');
    const owner={section:activeSection,pane:contentEl,version};
    const paneApi=bindPaneApi(cachedState);
    if (activeSection === 'engines') {
      void renderModelSettings(contentEl, { api:paneApi, showToast, onSettingsApplied, withBusyButton, settings, features }, focusModel);
      focusModel = undefined;
    }
    if (activeSection === 'persona') renderPersonaPane(contentEl, settings, owner, paneApi);
    if (activeSection === 'sites') {
      renderSitesPane(contentEl, settings, secrets, {
        api:paneApi, showToast, refresh: async () => { await render(undefined,undefined,owner); await onSettingsApplied?.(); },
        onOpenLogin, loginRequests, workstreams, features,
      });
      if (!sitesVerifiedOnOpen && (!goalRuntime || features.loginRequests)) {
        sitesVerifiedOnOpen = true;
        void api('/api/sites/verify-browser', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ensureBrowser: false }),
        }).then(async (res) => {
          if (!res?.browserRunning || !root.isConnected || activeSection !== 'sites' || !owns(owner)) return;
          const [lr, ws] = await Promise.all([api('/api/login-requests').catch(() => null), api('/api/workstreams').catch(() => null)]);
          if (!cachedState || !owns(owner)) return;
          if (res.settings) cachedState.settings = res.settings;
          if (lr?.requests) cachedState.loginRequests = lr.requests;
          if (ws?.workstreams) cachedState.workstreams = ws.workstreams;
          paint(false);
          void onSettingsApplied?.();
        }).catch(() => undefined);
      }
    }
    if (activeSection === 'emails' && cachedState.emailError) contentEl.textContent='邮箱配置读取失败：'+cachedState.emailError;
    else if (activeSection === 'emails') renderEmailsPane(contentEl, emails, emailPresets, settings, { api:paneApi, showToast, features, refresh: async () => { await render(undefined,undefined,owner); await onSettingsApplied?.(); } });
    if (activeSection === 'secrets') renderSecretsPane(contentEl, secrets, owner);
    if (activeSection === 'mcps') {
      renderToolsPane(contentEl, {
        servers,
        toolsSnapshot, features, availability,
        api:paneApi,
        showToast,
        refresh:()=>render(undefined,undefined,owner),
        onRefreshTools: async () => {
          const result = await api('/api/tools?refresh=1').catch(() => null);
          if(!owns(owner))return;
          if(result)cachedState.toolsSnapshot=result;
          paint(false);
        },
      });
    }
    if (activeSection === 'sandbox') {
      if (goalRuntime) renderGoalEnvironmentPane(contentEl, settings, features, {api:paneApi,showToast,withBusyButton,onSettingsApplied,render:()=>render(undefined,undefined,owner)});
      else renderSandboxPane(contentEl, settings, secrets);
    }
    if (activeSection === 'health') renderHealthPane(contentEl, themeChoice, sysIsDark, features, owner);

    const paneEl = root.querySelector('#settings-pane');
    if (paneEl) paneEl.scrollTop = prevScrollTop;
  }

  async function render(initialSection, modelFocus, source) {
    const seq = ++renderVersion, interactionAtStart=interactionVersion;
    // Opening settings supersedes older views; callbacks from a retired pane
    // may refresh the cache but must never win ownership of a newly opened view.
    if (!goalRuntime || !source) focusModel = modelFocus;
    if (typeof initialSection === 'string' && SECTIONS.some((s) => s.id === initialSection)) {
      if(goalRuntime)viewVersion++;
      activeSection = initialSection;
      sitesVerifiedOnOpen = false;
    } else if (initialSection !== undefined) {
      if(goalRuntime)viewVersion++;
      sitesVerifiedOnOpen = false;
    }
    const requestedView=viewVersion;
    const settingsRes=await api('/api/settings');
    const {settings}=settingsRes;
    const features=goalRuntime?(settingsRes.features??{}):undefined;
    const [{ secrets }, mcpRes, toolsSnapshot, emailRes, loginRes, wsRes] = await Promise.all([
      api('/api/secrets'),
      api('/api/mcps'),
      api('/api/tools').catch(() => null),
      api('/api/emails').catch(error => goalRuntime?{error:error.message}:{accounts: [], presets: []}),
      goalRuntime&&!features.loginRequests?Promise.resolve({}):api('/api/login-requests').catch(() => ({ requests: [] })),
      goalRuntime&&!features.legacyAssignments?Promise.resolve({}):api('/api/workstreams').catch(() => ({ workstreams: [] })),
    ]);
    if (!goalRuntime && seq !== renderVersion) return;
    if(!goalRuntime || seq>=cacheVersion){
      cacheVersion=seq;
      cachedState = {settings,secrets,servers:mcpRes.servers,availability:mcpRes.availability,features,toolsSnapshot,
        settingsRevision:settingsRes.revision,mcpRevision:mcpRes.revision,
        emailError:emailRes.error,emails:emailRes.accounts||[],emailPresets:emailRes.presets||[],
        loginRequests:loginRes.requests||[],workstreams:wsRes.workstreams||[]};
    }
    // Background reads from previous panes can finish at any time. The newer
    // pane's node, form and focus remain intact, even when returning to same tab.
    if(goalRuntime&&(requestedView!==viewVersion||source&&(!owns(source)||interactionVersion!==interactionAtStart)))return;
    paint(false);
  }

  function renderPersonaPane(pane, settings, owner, paneApi=api) {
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
      await paneApi('/api/settings', {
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
      await render(undefined,undefined,owner);
      await onSettingsApplied?.();
    });
  }

  function renderSecretsPane(pane, secrets, owner) {
    const emailLabelByKey = Object.fromEntries(
      (cachedState?.emails || []).map((e) => [e.secretKey, `邮箱授权码 (${e.label} · ${e.email})`])
    );
    const rows = secrets.map((s) => `
      <div class="kv-row">
        <div class="kv-meta">
          <strong>${escapeHtml(SECRET_LABELS[s.key] || emailLabelByKey[s.key] || s.key)}</strong>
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
      await render(undefined,undefined,owner);
    });

    pane.querySelectorAll('[data-del-sec]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/api/secrets/${encodeURIComponent(b.dataset.delSec)}`, { method: 'DELETE' });
      showToast('密钥已清除');
      await render(undefined,undefined,owner);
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
        ${renderImConnectMarkup(settings, secMap)}

        <fieldset class="group">
          <legend>其他推送 (飞书 / Telegram)</legend>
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

    async function saveObsAndSandbox(section = 'all') {
      const read = (id) => pane.querySelector(id);
      const diff = (previous, next) => Object.fromEntries(Object.entries(next).filter(([key, value]) => previous[key] !== value));
      const patch = {};
      if (section !== 'qq') {
        const pubVal = read('#set-lf-pub').value.trim();
        const secVal = read('#set-lf-sec').value.trim();
        const observability = diff(obs, {
          langfuseEnabled: read('#set-lf-enabled').checked,
          langfuseBaseUrl: read('#set-lf-url').value.trim() || 'http://127.0.0.1:3001',
        });
        if (pubVal) await api('/api/secrets', { method: 'PUT', body: JSON.stringify({ key: obs.langfusePublicKeySecretName, value: pubVal }) });
        if (secVal) await api('/api/secrets', { method: 'PUT', body: JSON.stringify({ key: obs.langfuseSecretKeySecretName, value: secVal }) });
        if (Object.keys(observability).length) patch.observability = observability;
      }
      if (section !== 'observability') {
        const qqPatch = readQqBotFormPatch(pane, qq);
        const im = section === 'all' ? diff(settings.im, {
          feishuEnabled: read('#set-im-feishu').checked,
          telegramEnabled: read('#set-im-tg').checked,
          telegramChatId: read('#set-im-tg-chat').value.trim(),
        }) : {};
        if (qqPatch.secretValue) await api('/api/secrets', { method: 'PUT', body: JSON.stringify({ key: qqPatch.secretKey, value: qqPatch.secretValue }) });
        if (Object.keys(qqPatch.qqBot).length) im.qqBot = qqPatch.qqBot;
        if (Object.keys(im).length) patch.im = im;
      }
      if (section === 'all') {
        const sandbox = diff(settings.sandbox, { image: read('#set-sbx-img').value.trim() || 'local/debian:13' });
        if (Object.keys(sandbox).length) patch.sandbox = sandbox;
      }
      if (Object.keys(patch).length) await api('/api/settings', { method: 'PUT', body: JSON.stringify(patch) });
    }

    wireImConnectControls(pane, {
      api,
      wirePasswordToggle,
      saveAll: () => saveObsAndSandbox('qq'),
      showToast,
      onConnected: () => render(),
    });

    pane.querySelector('#btn-test-lf').addEventListener('click', async (ev) => {
      const box = pane.querySelector('#lf-probe-result');
      await withBusyButton(ev.currentTarget, '测试中...', async () => {
        await saveObsAndSandbox('observability');
        const r = await api('/api/observability/test', { method: 'POST' });
        box.innerHTML = `<div class="status-banner ${r.ok ? 'ok' : 'err'}"><span>${r.ok ? ICONS.check : ICONS.alert}</span><div><strong>${r.ok ? 'Langfuse 已连通' : 'Langfuse 未通过'} (${r.latencyMs}ms)</strong><div>${escapeHtml(r.detail)}</div>${r.actionHint ? `<div class="field-hint">${escapeHtml(r.actionHint)}</div>` : ''}</div></div>`;
      }, (err) => {
        box.innerHTML = `<div class="status-banner err"><span>${ICONS.alert}</span><div><strong>Langfuse 测试失败</strong><div>${escapeHtml(err.message)}</div></div></div>`;
      });
    });

    pane.querySelector('#sbx-im-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await saveObsAndSandbox();
      showToast('沙箱、推送与 Langfuse 设置已保存');
      await render();
    });
  }

  function renderHealthPane(pane, themeChoice, sysIsDark, features, owner) {
    const docHtml = lastDoctor
      ? lastDoctor.checks.map((c) => `
          <div class="status-banner ${c.ok ? 'ok' : 'err'}">
            <span>${c.ok ? ICONS.check : ICONS.alert}</span>
            <div><strong>${escapeHtml(c.label)}</strong><div>${escapeHtml(c.detail)}</div>${c.actionHint ? `<div class="field-hint">${escapeHtml(c.actionHint)}</div>` : ''}</div>
          </div>
        `).join('') + `<div class="field-hint">数据库体积: ${((lastDoctor.dbStats?.dbSizeBytes??0) / 1024).toFixed(1)} KB · 对话 ${lastDoctor.dbStats?.messageCount??"未核实"} 条 · 任务 ${lastDoctor.dbStats?.taskCount??"未核实"} 个 · 经验 ${lastDoctor.dbStats?.lessonCount??"未核实"} 条</div>`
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

    if(goalRuntime){
      if(!features.backup){const link=pane.querySelector('a[href="/api/backup/export"]');if(link){const text=document.createElement('span');text.className='field-hint';text.textContent='备份导出尚未接入 Goal 控制面，历史备份保留。';link.replaceWith(text);}}
      for(const [id,allowed] of [['btn-run-doctor',features.health],['btn-maint',features.maintenance],['btn-archive',features.archive]]){const btn=pane.querySelector('#'+id);if(!allowed){btn.disabled=true;btn.title='尚未接入新 Goal 控制面';}}
    }
    pane.querySelectorAll('input[name="theme"]').forEach((r) => {
      r.addEventListener('change', () => {
        applyThemeChoice(r.value);
        showToast('外观主题已更新');
      });
    });

    pane.querySelector('#btn-run-doctor').addEventListener('click', async (ev) => {
      await withBusyButton(ev.currentTarget, '体检中...', async () => {
        lastDoctor = await api('/api/doctor');
        await render(undefined,undefined,owner);
      });
    });

    pane.querySelector('#btn-maint').addEventListener('click', async (ev) => {
      await withBusyButton(ev.currentTarget, '整理中...', async () => {
        await api('/api/maintenance', { method: 'POST' });
        showToast('SQLite WAL 瘦身与索引优化完成');
      });
    });

    pane.querySelector('#btn-archive').addEventListener('click', async (ev) => {
      await withBusyButton(ev.currentTarget, '归档中...', async () => {
        const res = await api('/api/archive', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        showToast(`归档完成：迁移 ${res.archivedMessages} 条对话、${res.archivedTasks} 个任务`);
      });
    });
  }

  const dialog=document.getElementById('settings-dialog');
  if(goalRuntime)dialog?.addEventListener('close',()=>{viewVersion++;});
  return {
    render,
    refreshIfOpen: () => { if (dialog instanceof HTMLDialogElement && dialog.open) void render(undefined,undefined,goalRuntime?{section:activeSection,pane:root.querySelector('#settings-pane-content'),version:viewVersion}:undefined); },
  };
}
