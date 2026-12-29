import { ICONS } from './icons.js';
import { escapeHtml } from './markdown.js';

export const MEDIA_SITE_TEMPLATES = [
  { group: '代码托管', id: 'github', name: 'GitHub', url: 'https://github.com/', authMode: 'token', secretPrefix: 'GITHUB', note: '推荐配置 Personal Access Token 或网页登录' },
  { group: '代码托管', id: 'gitee', name: 'Gitee', url: 'https://gitee.com/', authMode: 'token', secretPrefix: 'GITEE', note: '推荐配置私人令牌 (Token) 或网页登录' },
  { group: '代码托管', id: 'gitlab', name: 'GitLab', url: 'https://gitlab.com/', authMode: 'token', secretPrefix: 'GITLAB', note: '代码仓库与 CI 平台' },

  { group: '技术 / 图文媒体', id: 'csdn', name: 'CSDN', url: 'https://mp.csdn.net/', authMode: 'browser', secretPrefix: 'CSDN', note: '创作者中心，建议专用浏览器扫码登录' },
  { group: '技术 / 图文媒体', id: 'zhihu', name: '知乎', url: 'https://www.zhihu.com/creator', authMode: 'browser', secretPrefix: 'ZHIHU', note: '知乎创作中心' },
  { group: '技术 / 图文媒体', id: 'juejin', name: '掘金', url: 'https://juejin.cn/creator/home', authMode: 'browser', secretPrefix: 'JUEJIN', note: '掘金创作者中心' },
  { group: '技术 / 图文媒体', id: 'wechat_mp', name: '微信公众号', url: 'https://mp.weixin.qq.com/', authMode: 'browser', secretPrefix: 'WECHAT_MP', note: '公众号后台（微信扫码）' },
  { group: '技术 / 图文媒体', id: 'xhs', name: '小红书', url: 'https://creator.xiaohongshu.com/', authMode: 'browser', secretPrefix: 'XHS', note: '小红书创作服务平台' },
  { group: '技术 / 图文媒体', id: 'toutiao', name: '今日头条', url: 'https://mp.toutiao.com/', authMode: 'browser', secretPrefix: 'TOUTIAO', note: '头条号创作平台' },
  { group: '技术 / 图文媒体', id: 'cnblogs', name: '博客园', url: 'https://i.cnblogs.com/', authMode: 'browser', secretPrefix: 'CNBLOGS', note: '博客园管理后台' },
  { group: '技术 / 图文媒体', id: 'segmentfault', name: '思否', url: 'https://segmentfault.com/', authMode: 'browser', secretPrefix: 'SEGMENTFAULT', note: 'SegmentFault 技术社区' },
  { group: '技术 / 图文媒体', id: 'jianshu', name: '简书', url: 'https://www.jianshu.com/', authMode: 'browser', secretPrefix: 'JIANSHU', note: '简书创作平台' },
  { group: '技术 / 图文媒体', id: 'medium', name: 'Medium', url: 'https://medium.com/', authMode: 'browser', secretPrefix: 'MEDIUM', note: 'Medium 博客平台' },
  { group: '技术 / 图文媒体', id: 'substack', name: 'Substack', url: 'https://substack.com/', authMode: 'browser', secretPrefix: 'SUBSTACK', note: 'Newsletter 出版平台' },

  { group: '社交 / 视频媒体', id: 'x', name: 'X', url: 'https://x.com/', authMode: 'browser', secretPrefix: 'X', note: '建议专用浏览器登录（需要可用网络代理）' },
  { group: '社交 / 视频媒体', id: 'bilibili', name: 'B站', url: 'https://member.bilibili.com/', authMode: 'browser', secretPrefix: 'BILIBILI', note: '哔哩哔哩创作中心' },
  { group: '社交 / 视频媒体', id: 'douyin', name: '抖音创作者', url: 'https://creator.douyin.com/', authMode: 'browser', secretPrefix: 'DOUYIN', note: '抖音创作者服务平台' },
  { group: '社交 / 视频媒体', id: 'kuaishou', name: '快手创作者', url: 'https://cp.kuaishou.com/', authMode: 'browser', secretPrefix: 'KUAISHOU', note: '快手创作者服务平台' },
  { group: '社交 / 视频媒体', id: 'youtube', name: 'YouTube Studio', url: 'https://studio.youtube.com/', authMode: 'browser', secretPrefix: 'YOUTUBE', note: 'YouTube 工作室' },
  { group: '社交 / 视频媒体', id: 'reddit', name: 'Reddit', url: 'https://www.reddit.com/', authMode: 'browser', secretPrefix: 'REDDIT', note: 'Reddit 社区平台' },
];

function formatShortTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function wireEyeToggle(input, btn) {
  if (!input || !btn) return;
  btn.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.setAttribute('aria-pressed', String(show));
    btn.setAttribute('aria-label', show ? '隐藏密钥' : '显示密钥');
    btn.innerHTML = show ? ICONS.eyeOff : ICONS.eye;
  });
}

function derivePrefix(name, rawUrl) {
  const slug = name.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
  if (slug) return slug;
  try {
    const host = new URL(rawUrl).hostname.replace(/^www\./, '').split('.')[0] || 'SITE';
    return host.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 24) || 'SITE';
  } catch {
    return 'SITE';
  }
}

function canonicalSiteKey(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'cnblogs' || s.includes('博客园')) return 'cnblogs';
  if (s === 'csdn') return 'csdn';
  if (s === 'juejin' || s.includes('掘金')) return 'juejin';
  if (s === 'x' || s === 'twitter') return 'x';
  if (s === 'douyin' || s.includes('抖音')) return 'douyin';
  if (s.includes('github')) return 'github';
  if (s.includes('gitee')) return 'gitee';
  return s;
}

function siteMatchesName(site, candidate) {
  const a = canonicalSiteKey(site.name);
  const b = canonicalSiteKey(candidate);
  const id = canonicalSiteKey(site.id);
  const prefix = canonicalSiteKey(site.secretPrefix);
  return Boolean(b && (a === b || id === b || prefix === b || a.includes(b) || b.includes(a)));
}

let stopSiteLoginWatch = null;

function clearSiteLoginWatch() {
  if (typeof stopSiteLoginWatch === 'function') {
    stopSiteLoginWatch();
    stopSiteLoginWatch = null;
  }
}

function startSiteLoginWatch(site, pane, api, refresh, showToast) {
  clearSiteLoginWatch();
  let stopped = false;
  let inFlight = false;
  let attempts = 0;
  const maxAttempts = 20;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    window.removeEventListener('focus', onReturn);
    document.removeEventListener('visibilitychange', onVisibility);
    if (stopSiteLoginWatch === stop) stopSiteLoginWatch = null;
  };

  const check = async () => {
    if (stopped || inFlight) return;
    if (!pane.isConnected) { stop(); return; }
    if (attempts >= maxAttempts) { stop(); return; }
    attempts += 1;
    inFlight = true;
    try {
      const res = await api('/api/sites/verify-browser', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ensureBrowser: false }),
      });
      if (stopped || !pane.isConnected) { stop(); return; }
      const item = res?.items?.find((i) => i.id === site.id);
      if (item?.loggedIn) {
        stop();
        await refresh();
        showToast(`${site.name} 登录已确认`);
      } else if (attempts >= maxAttempts) {
        stop();
      }
    } catch {
      if (attempts >= maxAttempts) stop();
    } finally {
      inFlight = false;
    }
  };

  const onReturn = () => { void check(); };
  const onVisibility = () => { if (!document.hidden) void check(); };
  const timer = setInterval(() => { void check(); }, 3000);
  window.addEventListener('focus', onReturn);
  document.addEventListener('visibilitychange', onVisibility);
  stopSiteLoginWatch = stop;
}

export function renderSitesPane(pane, settings, secrets, { api, showToast, refresh, onOpenLogin, loginRequests = [], workstreams = [], features }) {
  clearSiteLoginWatch();
  const sites = Array.isArray(settings.sites) ? settings.sites : [];
  const secMap = Object.fromEntries((secrets || []).map((s) => [s.key, s]));
  const existingOrigins = new Set(sites.map((s) => { try { return new URL(s.url).origin; } catch { return ''; } }).filter(Boolean));
  const existingIds = new Set(sites.map((s) => s.id));

  const siteSyncInfo = (s) => {
    let origin = '';
    try { origin = new URL(s.url).origin; } catch {}
    const pendingReq = loginRequests.find((r) => {
      try { if (origin && new URL(r.url).origin === origin) return true; } catch {}
      return (s.secretPrefix && r.secretPrefix === s.secretPrefix) || siteMatchesName(s, r.site);
    }) || null;
    const blockedWs = workstreams.filter((w) => {
      if (w.status !== 'active') return false;
      if (w.waitFor?.toLowerCase().startsWith('login') && siteMatchesName(s, w.waitFor.replace(/^login:?/i, ''))) return true;
      return w.diagnosis?.code === 'login_required' && (w.diagnosis.platforms || []).some((p) => siteMatchesName(s, p));
    });
    return { pendingReq, blockedWs };
  };

  const siteStatus = (s, { pendingReq, blockedWs }) => {
    const hasTok = secMap[`${s.secretPrefix}_TOKEN`]?.configured;
    const hasCookie = secMap[`${s.secretPrefix}_COOKIE`]?.configured;
    const hasPwd = secMap[`${s.secretPrefix}_PASSWORD`]?.configured;
    if (pendingReq || blockedWs.length > 0) {
      const wsNames = blockedWs.map((w) => w.title).join('、');
      const alertReason = pendingReq?.reason || blockedWs[0]?.diagnosis?.cause || blockedWs[0]?.waitReason || '关联工位正在等待重新登录';
      return {
        cls: 'badge-danger', icon: ICONS.alert, text: '需重新登录', needAction: true,
        credTag: hasPwd ? '已存账密' : '',
        alert: wsNames ? `等待恢复工位：${wsNames} · ${alertReason}` : alertReason,
      };
    }
    const verifiedBadge = !features || features.sitesVerify;
    if (s.authMode === 'token') {
      if (hasTok) return { cls: 'badge-ok', icon: ICONS.check, text: '已存 Token' };
      if (hasCookie) return { cls: 'badge-ok', icon: ICONS.check, text: '已存 Cookie' };
      if (s.lastVerifiedAt) return { cls: verifiedBadge ? 'badge-ok' : 'badge-warn', icon: verifiedBadge ? ICONS.check : ICONS.alert, text: `已登录 · ${formatShortTime(s.lastVerifiedAt)}` };
      return { cls: 'badge-warn', icon: ICONS.alert, text: '待配置 / 登录', needAction: true };
    }
    if (hasCookie) return { cls: 'badge-ok', icon: ICONS.check, text: '已存 Cookie' };
    if (s.lastVerifiedAt) {
      return { cls: verifiedBadge ? 'badge-ok' : 'badge-warn', icon: verifiedBadge ? ICONS.check : ICONS.alert, text: verifiedBadge ? `已登录 · ${formatShortTime(s.lastVerifiedAt)}` : `浏览器历史核实 · ${formatShortTime(s.lastVerifiedAt)}`, credTag: hasPwd ? '已存账密' : '' };
    }
    return {
      cls: 'badge-warn', icon: ICONS.alert, text: '待浏览器登录', needAction: true,
      credTag: hasPwd ? '已存账密，需浏览器登录' : '',
    };
  };

  const groups = ['代码托管', '技术 / 图文媒体', '社交 / 视频媒体'];
  const templateHtml = groups.map((g) => {
    const items = MEDIA_SITE_TEMPLATES.filter((t) => t.group === g);
    return `
      <div class="site-template-group">
        <span class="field-hint">${escapeHtml(g)}</span>
        <div class="site-template-chips">
          ${items.map((t) => {
            let tOrigin = '';
            try { tOrigin = new URL(t.url).origin; } catch {}
            const added = existingIds.has(t.id) || (tOrigin && existingOrigins.has(tOrigin));
            return `<button type="button" class="chip-btn" data-tpl-id="${escapeHtml(t.id)}" ${added ? 'disabled' : ''}>${added ? '✓ ' : '+ '}${escapeHtml(t.name)}</button>`;
          }).join('')}
        </div>
      </div>
    `;
  }).join('');

  const needsLoginCount = sites.filter((s) => siteStatus(s, siteSyncInfo(s)).needAction).length;
  const summaryText = needsLoginCount > 0 ? `共 ${sites.length} 个站点 · 待处理 ${needsLoginCount} 个` : `共 ${sites.length} 个站点`;

  pane.innerHTML = `
    <div class="site-card-head">
      <span class="field-hint">${escapeHtml(summaryText)}</span>
      <button type="button" id="btn-verify-browser-sites" class="btn btn-sm">刷新登录状态</button>
    </div>
    <div class="site-list">
      ${sites.length === 0 ? '<p class="muted small">尚未配置站点，可从下方模板或自定义表单添加。</p>' : sites.map((s, idx) => {
        const sync = siteSyncInfo(s);
        const st = siteStatus(s, sync);
        const panelId = `site-cred-panel-${idx}`;
        const tokId = `site-tok-${idx}`;
        const usrId = `site-usr-${idx}`;
        const pwdId = `site-pwd-${idx}`;
        const ckId = `site-ck-${idx}`;
        return `
          <div class="site-card" data-site-id="${escapeHtml(s.id)}">
            <div class="site-card-head">
              <div class="row-actions">
                <strong>${escapeHtml(s.name)}</strong>
                <span class="badge-pill">${s.authMode === 'token' ? 'Token 优先' : '浏览器登录'}</span>
                <span class="badge-pill ${st.cls}">${st.icon}<span>${escapeHtml(st.text)}</span></span>
                ${st.credTag ? `<span class="badge-pill">${escapeHtml(st.credTag)}</span>` : ''}
              </div>
              <div class="row-actions">
                <button type="button" class="btn btn-sm ${features.loginRequests ? 'btn-primary' : ''}" data-site-open="${escapeHtml(s.id)}">${sync.pendingReq || sync.blockedWs.length ? '立即处理登录' : '打开 / 登录'}</button>
                <button type="button" class="btn btn-sm" aria-expanded="false" aria-controls="${panelId}" data-site-cred-btn="${panelId}">配 Token / 凭据</button>
                <button type="button" class="btn btn-sm btn-danger" data-site-del="${escapeHtml(s.id)}">删除</button>
              </div>
            </div>
            <div class="site-url">${escapeHtml(s.url)}</div>
            ${st.alert ? `<div class="field-hint" style="color:#f87171">${escapeHtml(st.alert)}</div>` : ''}
            ${s.note ? `<div class="field-hint">${escapeHtml(s.note)}</div>` : ''}
            <div id="${panelId}" class="hidden">
              <form class="site-inline-form stack-form" method="POST" action="/api/secrets" aria-label="配置 ${escapeHtml(s.name)} 凭据">
                ${s.authMode === 'token' ? `
                  <div class="field">
                    <label for="${tokId}">Personal Access Token / 令牌</label>
                    <div class="pw-wrap">
                      <input id="${tokId}" name="token" type="password" autocomplete="new-password" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="留空保留已存 (${escapeHtml(s.secretPrefix)}_TOKEN)" />
                      <button type="button" class="icon-btn" data-eye-for="${tokId}" aria-pressed="false" aria-label="显示密钥">${ICONS.eye}</button>
                    </div>
                  </div>
                ` : ''}
                <div class="field">
                  <label for="${usrId}">账号 / 邮箱</label>
                  <input id="${usrId}" name="username" type="text" autocomplete="username" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="可选 (${escapeHtml(s.secretPrefix)}_USERNAME)" />
                </div>
                <div class="field">
                  <label for="${pwdId}">密码</label>
                  <div class="pw-wrap">
                    <input id="${pwdId}" name="password" type="password" autocomplete="current-password" placeholder="可选 (${escapeHtml(s.secretPrefix)}_PASSWORD)" />
                    <button type="button" class="icon-btn" data-eye-for="${pwdId}" aria-pressed="false" aria-label="显示密钥">${ICONS.eye}</button>
                  </div>
                </div>
                <div class="field">
                  <label for="${ckId}">Cookie 字符串（可选）</label>
                  <textarea id="${ckId}" name="cookie" rows="2" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="可选 (${escapeHtml(s.secretPrefix)}_COOKIE)"></textarea>
                </div>
                <div class="row-actions">
                  <button type="submit" class="btn btn-sm btn-primary">保存凭据</button>
                  <button type="button" class="btn btn-sm" data-close-cred="${panelId}">收起</button>
                </div>
              </form>
            </div>
          </div>
        `;
      }).join('')}
    </div>

    <details class="group-details" open>
      <summary>媒体与常用平台快捷扩展（${MEDIA_SITE_TEMPLATES.length} 个）</summary>
      <div class="stack-form">
        <div class="row-actions">
          <button type="button" id="btn-add-all-media" class="btn btn-sm">一键补齐全部媒体</button>
          <span class="field-hint">点击单个平台按钮会先填入下方表单，或点一键补齐全部。</span>
        </div>
        ${templateHtml}
      </div>
    </details>

    <form id="add-site-form" class="stack-form" method="POST" action="/api/settings" aria-labelledby="add-site-legend">
      <fieldset class="group">
        <legend id="add-site-legend">添加或扩展网站</legend>
        <div class="field">
          <label for="site-new-name">网站名称</label>
          <input id="site-new-name" name="name" type="text" required enterkeyhint="next" placeholder="例如: 知乎" />
        </div>
        <div class="field">
          <label for="site-new-url">网站 / 登录链接</label>
          <input id="site-new-url" name="url" type="url" required autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="next" placeholder="https://www.zhihu.com/creator" />
        </div>
        <div class="field">
          <span class="field-hint">认证方式</span>
          <div class="site-radio-row">
            <label><input type="radio" name="authMode" value="browser" checked /> 浏览器登录（扫码 / 短信 / Cookie）</label>
            <label><input type="radio" name="authMode" value="token" /> Token 优先</label>
          </div>
        </div>
        <div class="field">
          <label for="site-new-prefix">密钥前缀（可选）</label>
          <input id="site-new-prefix" name="secretPrefix" type="text" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="done" placeholder="例如: ZHIHU（留空自动生成）" />
        </div>
        <div>
          <button type="submit" id="btn-add-site" class="btn btn-primary">添加到绑定列表</button>
        </div>
      </fieldset>
    </form>
  `;

  if(features){
    const note=document.createElement('p');note.className='candidate-feature-note';note.textContent='点击「打开 / 登录」会在本机专用浏览器中打开站点供扫码或账号登录；登录完成后状态会自动刷新，也可手动点击「刷新登录状态」。';
    pane.prepend(note);
    if(!features.loginRequests&&!features.sitesOpen)pane.querySelectorAll('[data-site-open]').forEach(b=>{b.disabled=true;b.title='登录执行尚未接入已验证 Goal 沙箱';});
    const verify=pane.querySelector('#btn-verify-browser-sites');verify.textContent='刷新登录状态';if(!features.sitesVerify)verify.disabled=true;
  }
  pane.querySelectorAll('[data-eye-for]').forEach((btn) => {
    wireEyeToggle(pane.querySelector(`#${btn.dataset.eyeFor}`), btn);
  });

  pane.querySelectorAll('[data-site-cred-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const panel = pane.querySelector(`#${btn.dataset.siteCredBtn}`);
      const opening = panel.classList.contains('hidden');
      panel.classList.toggle('hidden', !opening);
      btn.setAttribute('aria-expanded', String(opening));
    });
  });

  pane.querySelectorAll('[data-close-cred]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.closeCred;
      pane.querySelector(`#${id}`)?.classList.add('hidden');
      pane.querySelector(`[data-site-cred-btn="${id}"]`)?.setAttribute('aria-expanded', 'false');
    });
  });

  pane.querySelectorAll('.site-inline-form').forEach((form, idx) => {
    const s = sites[idx];
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const sub = form.querySelector('button[type="submit"]');
      sub.disabled = true;
      sub.textContent = '保存中...';
      try {
        const pairs = [
          ['TOKEN', form.querySelector('[name="token"]')?.value.trim()],
          ['USERNAME', form.querySelector('[name="username"]')?.value.trim()],
          ['PASSWORD', form.querySelector('[name="password"]')?.value],
          ['COOKIE', form.querySelector('[name="cookie"]')?.value.trim()],
        ];
        let count = 0;
        for (const [suf, val] of pairs) {
          if (val) {
            await api('/api/secrets', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ key: `${s.secretPrefix}_${suf}`, value: val }),
            });
            count += 1;
          }
        }
        showToast(count > 0 ? `已保存 ${s.name} 的 ${count} 项凭据` : '未填写新凭据');
        await refresh();
      } finally {
        sub.disabled = false;
        sub.textContent = '保存凭据';
      }
    });
  });

  pane.querySelectorAll('[data-site-open]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const s = sites.find((item) => item.id === btn.dataset.siteOpen);
      if (!s) return;
      if (features && features.sitesOpen && !features.loginRequests) {
        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = '打开中...';
        try {
          const res = await api('/api/sites/open', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ siteId: s.id }),
          });
          const alreadyLoggedIn = Boolean(res.verifyReport?.items?.find((i) => i.id === s.id)?.loggedIn);
          if (alreadyLoggedIn) {
            await refresh();
            showToast(`${s.name} 已在专用浏览器登录，状态已同步`);
          } else {
            showToast(res.message || '已在专用浏览器打开登录页，登录完成后状态会自动刷新');
            startSiteLoginWatch(s, pane, api, refresh, showToast);
          }
        } catch (err) {
          showToast(`打开失败：${err.message}`);
        } finally {
          btn.disabled = false;
          btn.textContent = origText;
        }
        return;
      }
      if (!features.loginRequests) return;
      const sync = siteSyncInfo(s);
      if (sync.pendingReq) {
        onOpenLogin?.(sync.pendingReq);
        return;
      }
      showToast('登录执行尚未接入已验证 Goal 沙箱');
    });
  });

  pane.querySelector('#btn-verify-browser-sites')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = '检测中...';
    try {
      const res = await api('/api/sites/verify-browser', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ensureBrowser: !features }),
      });
      await refresh();
      if(res.browserRunning&&res.loginStateVerified===false)showToast('专用浏览器已就绪，登录状态暂未核实；原登录记录保留。');
      else if (!res.browserRunning) showToast('专用浏览器未运行，请先点击对应站点的「打开 / 登录」');
      else if (res.needsLogin?.length) showToast(`检测完成，以下站点待登录：${res.needsLogin.join('、')}`);
      else showToast('检测完成，全部浏览器站点已登录');
    } catch (err) {
      showToast(`检测失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '刷新登录状态';
    }
  });

  pane.querySelectorAll('[data-site-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.siteDel;
      const next = sites.filter((s) => s.id !== id);
      await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sites: next }),
      });
      showToast('已移除站点绑定');
      await refresh();
    });
  });

  pane.querySelectorAll('[data-tpl-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tpl = MEDIA_SITE_TEMPLATES.find((t) => t.id === btn.dataset.tplId);
      if (!tpl) return;
      pane.querySelector('#site-new-name').value = tpl.name;
      pane.querySelector('#site-new-url').value = tpl.url;
      pane.querySelector('#site-new-prefix').value = tpl.secretPrefix;
      const radio = pane.querySelector(`#add-site-form input[name="authMode"][value="${tpl.authMode}"]`);
      if (radio) radio.checked = true;
      pane.querySelector('#site-new-name').focus();
    });
  });

  pane.querySelector('#btn-add-all-media')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      const next = [...sites];
      let added = 0;
      for (const tpl of MEDIA_SITE_TEMPLATES) {
        const tOrigin = new URL(tpl.url).origin;
        const dup = next.some((s) => s.id === tpl.id || (() => { try { return new URL(s.url).origin === tOrigin; } catch { return false; } })());
        if (!dup) {
          next.push({ id: tpl.id, name: tpl.name, url: tpl.url, authMode: tpl.authMode, secretPrefix: tpl.secretPrefix, note: tpl.note });
          added += 1;
        }
      }
      if (added === 0) {
        showToast('全部预设媒体平台已在列表中');
        return;
      }
      await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sites: next }),
      });
      showToast(`已补齐 ${added} 个媒体平台`);
      await refresh();
    } finally {
      btn.disabled = false;
    }
  });

  pane.querySelector('#add-site-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const btn = pane.querySelector('#btn-add-site');
    const name = pane.querySelector('#site-new-name').value.trim();
    const url = pane.querySelector('#site-new-url').value.trim();
    const authMode = form.querySelector('input[name="authMode"]:checked')?.value === 'token' ? 'token' : 'browser';
    const rawPrefix = pane.querySelector('#site-new-prefix').value.trim();
    let parsed;
    try {
      parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('bad protocol');
    } catch {
      showToast('请输入有效的 http/https 网址');
      pane.querySelector('#site-new-url').focus();
      return;
    }
    if (sites.some((s) => s.name.toLowerCase() === name.toLowerCase() || (() => { try { return new URL(s.url).origin === parsed.origin; } catch { return false; } })())) {
      showToast('该站点名称或网址已在绑定列表中');
      return;
    }
    btn.disabled = true;
    btn.textContent = '添加中...';
    try {
      const secretPrefix = rawPrefix ? rawPrefix.toUpperCase().replace(/[^A-Z0-9_]+/g, '_').slice(0, 24) : derivePrefix(name, parsed.toString());
      const tplMatch = MEDIA_SITE_TEMPLATES.find((t) => { try { return new URL(t.url).origin === parsed.origin; } catch { return false; } });
      const slug = value => String(value).toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 56);
      const baseId = slug(tplMatch?.id || '') || slug(name) || slug(parsed.hostname.replace(/^www\./, '').split('.')[0]) || 'site';
      let id = baseId;
      for (let n = 2; sites.some(s => s.id === id); n++) id = `${baseId}_${n}`;
      const next = [...sites, { id, name, url: parsed.toString(), authMode, secretPrefix, ...(tplMatch?.note ? { note: tplMatch.note } : {}) }];
      await api('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sites: next }),
      });
      showToast(`已添加站点「${name}」`);
      await refresh();
    } catch (err) {
      showToast(`添加站点失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '添加到绑定列表';
    }
  });
}
