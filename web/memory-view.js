import { escapeHtml as esc } from './markdown.js';
import { initDocuments } from './memory-documents.js';
import { initLibrary, searchResults } from './memory-library.js';

const $ = id => document.getElementById(id);
const post = (api,path,body) => api('/api/memory/'+path,{method:'POST',body:JSON.stringify(body)});
const makeOperationId = () => `ui-forget-${typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`}`;

function formatStamp(value) {
  const stamp = new Date(value);
  return Number.isFinite(+stamp) ? stamp.toLocaleString('zh-CN',{hourCycle:'h23'}) : '';
}

function historyRow({hash,message,date}) {
  return `<article data-hash="${esc(hash)}">
    <div class="mem-entry-text"><strong>${esc(message)}</strong>
      <small>${esc(hash.slice(0,7))} · ${formatStamp(date)}</small>
    </div>
    <div class="mem-actions">
      <button type="button" class="btn btn-sm" data-diff>查看变更</button>
      <button type="button" class="btn btn-sm" data-revert>撤销</button>
    </div>
  </article>`;
}

function timelineRow(ev) {
  const rawBody = typeof ev.body === 'string' ? ev.body.trim() : '';
  const summary = rawBody.length > 160 ? rawBody.slice(0, 160) + '…' : (rawBody || '（无正文）');
  const meta = [ev.actor, formatStamp(ev.occurredAt), ev.seq != null ? `seq ${ev.seq}` : ''].filter(Boolean).join(' · ');
  return `<article data-event-id="${esc(ev.eventId)}">
    <span class="mem-tag">${esc(ev.kind || 'event')}</span>
    <div class="mem-entry-text"><strong>${esc(summary)}</strong>
      <small>${esc(meta)}</small>
    </div>
    <div class="mem-actions">
      <button type="button" class="btn btn-sm" data-source>查看原文</button>
      <button type="button" class="btn btn-sm" data-forget-event>遗忘</button>
    </div>
  </article>`;
}

function formatSourcePreview(data, targetKind, targetId) {
  if (data?.event) {
    const ev = data.event;
    const head = [
      `事件: ${ev.eventId || targetId}`,
      ev.kind && `类型: ${ev.kind}`,
      ev.actor && `来源: ${ev.actor}`,
      ev.occurredAt && `时间: ${formatStamp(ev.occurredAt) || ev.occurredAt}`,
    ].filter(Boolean).join('\n');
    const tail = data.nextOffset != null ? `\n\n[内容已截断，nextOffset=${data.nextOffset}]` : '';
    return { title: `事件原文 · ${ev.kind || targetId}`, body: `${head}\n\n${ev.body ?? ''}${tail}` };
  }
  if (data?.memory) {
    const mem = data.memory;
    const head = [
      `记忆: ${mem.memoryId || targetId}`,
      mem.revision != null && `修订: v${mem.revision}`,
      mem.kind && `类型: ${mem.kind}`,
      mem.basis && `依据: ${mem.basis}`,
      mem.status && `状态: ${mem.status}`,
    ].filter(Boolean).join('\n');
    const val = typeof mem.value === 'string' ? mem.value : JSON.stringify(mem.value ?? '', null, 2);
    return { title: `记忆原文 · ${mem.kind || targetId}`, body: `${head}\n\n${val}` };
  }
  if (typeof data?.content === 'string') {
    return { title: `${targetKind === 'event' ? '事件' : '记忆'}原文 · ${targetId}`, body: data.content };
  }
  return { title: `${targetKind === 'event' ? '事件' : '记忆'}原文 · ${targetId}`, body: JSON.stringify(data, null, 2) };
}

function highlight(text,query) {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return esc(text);
  return esc(text.slice(0,at)) + '<mark>' + esc(text.slice(at,at+query.length)) + '</mark>' + esc(text.slice(at+query.length));
}

function resultRow(item,index,query) {
  const action = item.doc || item.lesson || item.skill || item.sourceKind;
  const tag = action ? 'button' : 'div';
  return `<${tag} class="mem-hit" ${action ? `type="button" data-hit="${index}"` : ''}>
    <span class="mem-tag">${esc(item.type)}</span>
    <span class="mem-entry-text"><strong>${highlight(item.title,query)}</strong><small>${highlight(item.snippet,query)}</small></span>
    ${action ? '<span class="mem-caret"></span>' : ''}
  </${tag}>`;
}

export function initMemoryView({ api, workBody, showToast, openPreview }) {
  const view = $('view-memory'), modal = $('mem-dialog'), results = $('mem-results');
  const search = $('mem-search-form'), query = $('mem-query'), forget = $('mem-forget-form');
  const note = $('mem-dialog-note');
  let names = new Map(), snapshot, v2Health = null, version = 0, dialogVersion = 0, timer, matches = [];
  let timelineCursor = null, timelineCount = 0;
  const docs = initDocuments({api,workBody,showToast,refresh});
  const library = initLibrary({api,refresh,showToast,openPreview});

  async function paint() {
    if (!snapshot) return;
    const localConstraintCount = Array.isArray(snapshot.localConstraints) ? snapshot.localConstraints.length : 0;
    let countsText = `${snapshot.projects.length+2} 份文档 · ${snapshot.lessons.length} 条经验 · ${snapshot.skills.length} 项技能`;
    if (localConstraintCount > 0) countsText += ` · ${localConstraintCount} 条本地约束`;
    const countsEl = $('mem-counts');
    let tooltip = '';
    if (v2Health && !v2Health.offline && v2Health.enabled !== false && (v2Health.subsystems || v2Health.daemon)) {
      const sub = v2Health.subsystems;
      if (sub) {
        const syncLabel = sub.sync?.ok ? '正常' : '异常';
        const readLabel = sub.mcpRead?.ok ? (sub.mcpRead.degraded ? '降级' : '正常') : '异常';
        const semLabel = sub.semantic?.ok ? '正常' : (sub.semantic?.status === 'disabled' ? '关闭' : '降级');
        countsText += ` · 同步 ${syncLabel} · 网关读 ${readLabel} · 语义 ${semLabel}`;
        if (v2Health.degraded) countsText += '（已降级）';
        const seq = sub.sync?.committedSeq ?? v2Health.daemon?.committedSeq ?? 0;
        const lag = sub.semantic?.indexLagSeq ?? v2Health.daemon?.indexLagSeq ?? 0;
        countsText += ` · seq ${seq} · 延迟 ${lag}`;
        if ((sub.sync?.pending ?? v2Health.outbox?.pending ?? 0) > 0) {
          countsText += ` · 待同步 ${sub.sync?.pending ?? v2Health.outbox.pending}`;
        }
        const tipParts = [
          `同步: ${syncLabel}${sub.sync?.lastSuccessAt ? ' @ ' + formatStamp(sub.sync.lastSuccessAt) : ''}${sub.sync?.lastError ? ' (' + sub.sync.lastError + ')' : ''}`,
          `网关读: ${readLabel}${sub.mcpRead?.roles?.supervisor?.lastSuccessAt ? ' @ ' + formatStamp(sub.mcpRead.roles.supervisor.lastSuccessAt) : ''}${sub.mcpRead?.roles?.supervisor?.lastError ? ' (' + sub.mcpRead.roles.supervisor.lastError + ')' : ''}`,
          `语义: ${semLabel} (${sub.semantic?.status || 'unknown'})${sub.semantic?.lastSuccessAt ? ' @ ' + formatStamp(sub.semantic.lastSuccessAt) : ''}${sub.semantic?.lastError ? ' (' + sub.semantic.lastError + ')' : ''}`,
        ];
        tooltip = tipParts.join('\n');
      } else {
        const label = v2Health.ok ? '独立记忆在线' : '独立记忆异常';
        const seq = v2Health.daemon.committedSeq ?? 0;
        const lag = v2Health.daemon.indexLagSeq ?? 0;
        countsText += ` · ${label} · seq ${seq} · 延迟 ${lag}`;
        if (v2Health.outbox?.pending > 0) countsText += ` · 待同步 ${v2Health.outbox.pending}`;
      }
    } else if (v2Health?.offline) {
      countsText += ' · 独立记忆离线';
      tooltip = v2Health.error || '独立记忆服务离线';
    }
    countsEl.textContent = countsText;
    if (tooltip) countsEl.title = tooltip;
    else countsEl.removeAttribute?.('title');
    library.update(snapshot,names);
    await docs.update(snapshot,names);
  }
  async function refresh() {
    if (!view.classList.contains('active')) return;
    const ticket = ++version;
    const [data, health, constraintsRes] = await Promise.all([
      api('/api/memory'),
      api('/api/memory/v2/health').catch(err => (err?.status === 503 ? null : { offline: true, error: err?.message })),
      api('/api/memory/local-constraints').catch(() => ({ constraints: [] })),
    ]);
    if (version !== ticket) return;
    v2Health = health;
    const localConstraints = Array.isArray(constraintsRes?.constraints) ? constraintsRes.constraints : [];
    snapshot = {...data, lessons:data.lessons.filter(item=>!item.supersededBy), localConstraints};
    await paint();
  }
  function report(text, warning = false) {
    note.textContent = text;
    note.hidden = !text;
    note.classList.toggle('mem-warning',warning);
  }
  function open(mode,title) {
    ++dialogVersion;
    clearTimeout(timer);
    timelineCursor = null;
    timelineCount = 0;
    results.replaceChildren();
    results.hidden = mode==='forget';
    modal.dataset.mode = mode;
    $('mem-dialog-title').textContent = title;
    search.hidden = mode!=='search';
    forget.hidden = mode!=='forget';
    report('');
    modal.showModal();
  }
  modal.onclose = () => {
    if (modal.open) return;
    ++dialogVersion;
    clearTimeout(timer);
  };
  $('mem-close').onclick = () => modal.close();

  async function openSource(targetKind, targetId) {
    const qs = new URLSearchParams({ targetKind, targetId }).toString();
    const data = await api('/api/memory/v2/source?' + qs);
    const preview = formatSourcePreview(data, targetKind, targetId);
    openPreview(preview.title, preview.body);
  }

  async function loadTimelinePage(append, ticket) {
    const params = new URLSearchParams({ limit: '30' });
    if (append && timelineCursor) params.set('cursor', timelineCursor);
    const res = await api('/api/memory/v2/timeline?' + params.toString());
    if (ticket !== dialogVersion) return;
    const events = Array.isArray(res?.events) ? res.events : [];
    timelineCursor = res?.nextCursor || null;
    timelineCount += events.length;
    results.querySelector('[data-timeline-more-wrap]')?.remove();
    const html = events.map(timelineRow).join('');
    if (append) results.insertAdjacentHTML('beforeend', html);
    else results.innerHTML = html;
    if (timelineCursor) {
      results.insertAdjacentHTML('beforeend', '<div data-timeline-more-wrap style="padding:14px 0;text-align:center"><button type="button" class="btn btn-sm" data-timeline-more>加载更多</button></div>');
    }
    report(timelineCount ? `已加载 ${timelineCount} 条事件${timelineCursor ? '，可继续加载更多。' : '。'}` : '暂无时间线事件。');
  }

  function queueSearch(delay) {
    clearTimeout(timer);
    const ticket = ++dialogVersion;
    const q = query.value.trim();
    results.replaceChildren();
    if (!q) return report('可按文档内容、项目名称、经验或技能名称查找。');
    report('正在查找…');
    timer = setTimeout(async () => {
      try {
        const hits = await api('/api/memory/search?q='+encodeURIComponent(q));
        if (ticket !== dialogVersion) return;
        matches = searchResults(q,hits,snapshot,names);
        report(matches.length ? `找到 ${matches.length} 条结果` : '没有匹配项，试试其他关键词。');
        results.innerHTML = matches.map((item,i)=>resultRow(item,i,q)).join('');
      } catch (err) {
        if (ticket===dialogVersion) report(err.message,true);
      }
    },delay);
  }
  $('mem-search').onclick = () => {
    if (!snapshot) return showToast('请等待文档目录载入');
    open('search','搜索共同记忆');
    query.focus();
    query.select();
    queueSearch(0);
  };
  query.oninput = () => queueSearch(200);
  search.onsubmit = e => { e.preventDefault(); queueSearch(0); };
  document.addEventListener('keydown',e => {
    if (e.key!=='/' || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
    if (!view.classList.contains('active') || e.target.closest('input,textarea,select,[contenteditable]')) return;
    e.preventDefault();
    $('mem-search').click();
  });

  $('mem-timeline').onclick = async () => {
    open('timeline', '记忆时间线');
    const ticket = dialogVersion;
    report('正在读取时间线…');
    try {
      await loadTimelinePage(false, ticket);
    } catch (err) {
      if (ticket !== dialogVersion) return;
      report(err?.status === 503 ? '独立记忆服务未启用。' : err.message, true);
    }
  };

  let syncing = false;
  $('mem-sync').onclick = async () => {
    if (syncing) return;
    syncing = true;
    const btn = $('mem-sync');
    btn.disabled = true;
    try {
      const res = await post(api, 'v2/sync-now', {});
      const pending = res?.outbox?.pending;
      showToast(typeof pending === 'number' ? `已触发记忆同步（待同步 ${pending} 条）` : '已触发记忆同步');
      await refresh();
    } catch (err) {
      showToast(err?.status === 503 ? '独立记忆服务未启用' : `同步失败：${err.message}`);
    } finally {
      syncing = false;
      btn.disabled = false;
    }
  };

  $('mem-history').onclick = async () => {
    open('history','修改历史');
    const ticket = dialogVersion;
    report('正在读取历史…');
    try {
      const {history} = await api('/api/memory/history');
      if (ticket!==dialogVersion) return;
      report(history.length ? '最近的工作区变更。撤销会生成一条反向修改记录。' : '暂无修改记录。');
      results.innerHTML = history.map(historyRow).join('');
    } catch (err) {
      if (ticket===dialogVersion) report(err.message,true);
    }
  };

  let writing = false;
  async function change(question,send,success) {
    if (writing) return;
    if (docs.dirty()) return report('有未保存的文档，请先保存或取消编辑。',true);
    if (!confirm(question)) return;
    writing = true;
    const ticket = dialogVersion;
    const action = modal.querySelectorAll('[type="submit"], [data-revert]');
    action.forEach(b=>b.disabled = true);
    try {
      const result = await send();
      const message = success(result);
      if (ticket===dialogVersion) modal.close();
      showToast(message);
    } catch (err) {
      if (ticket===dialogVersion) report(err.message,true);
      else showToast(err.message);
      return;
    } finally {
      action.forEach(b=>b.disabled = false);
      writing = false;
    }
    await refresh();
  }

  results.onclick = async e => {
    const button = e.target.closest('button');
    if (!button || button.disabled) return;
    const ticket = dialogVersion;
    if (button.hasAttribute('data-timeline-more')) {
      button.disabled = true;
      try {
        await loadTimelinePage(true, ticket);
      } catch (err) {
        if (ticket === dialogVersion) report(err.message, true);
        button.disabled = false;
      }
      return;
    }
    if (button.dataset.hit != null) {
      const hit = matches[button.dataset.hit];
      if (hit.sourceKind && hit.sourceId) {
        button.disabled = true;
        try {
          await openSource(hit.sourceKind, hit.sourceId);
        } catch (err) {
          if (ticket === dialogVersion) report(err?.status === 503 ? '独立记忆服务未启用。' : err.message, true);
          else showToast(`读取原文失败：${err.message}`);
        } finally {
          button.disabled = false;
        }
        return;
      }
      modal.close();
      $('mem-nav-toggle').setAttribute('aria-expanded','false');
      if (hit.doc) return docs.openDocument(hit.doc);
      if (hit.skill) return library.showSkill(hit.skill);
      if (!$('mem-editor').hidden) return openPreview(hit.title,hit.snippet);
      if ($('mem-expand').getAttribute('aria-pressed')==='true') $('mem-expand').click();
      return library.showLesson(hit.lesson);
    }
    const eventRow = button.closest('[data-event-id]');
    if (eventRow) {
      const eventId = eventRow.dataset.eventId;
      if (button.hasAttribute('data-source')) {
        button.disabled = true;
        try {
          await openSource('event', eventId);
        } catch (err) {
          if (ticket === dialogVersion) report(err.message, true);
        } finally {
          button.disabled = false;
        }
      } else if (button.hasAttribute('data-forget-event')) {
        if (!confirm(`确认遗忘事件「${eventId.slice(0, 16)}」？此操作会写入墓碑记录。`)) return;
        button.disabled = true;
        try {
          await post(api, 'v2/forget', {
            targetKind: 'event',
            targetId: eventId,
            operationId: makeOperationId(),
            reason: 'web ui timeline forget',
          });
          if (ticket === dialogVersion) {
            eventRow.remove();
            timelineCount = Math.max(0, timelineCount - 1);
            report(timelineCount ? `已遗忘事件，当前剩余 ${timelineCount} 条。` : '暂无时间线事件。');
          }
          showToast('已遗忘该事件');
          await refresh();
        } catch (err) {
          if (ticket === dialogVersion) report(err.message, true);
          else showToast(`遗忘失败：${err.message}`);
          button.disabled = false;
        }
      }
      return;
    }
    const hash = button.closest('[data-hash]')?.dataset.hash;
    if (!hash) return;
    if (button.hasAttribute('data-diff')) {
      button.disabled = true;
      try {
        const {diff} = await api('/api/memory/diff?hash='+encodeURIComponent(hash));
        if (ticket===dialogVersion) openPreview('记忆变更 '+hash.slice(0,7),diff || '无文本差异');
      } catch (err) {
        if (ticket===dialogVersion) report(err.message,true);
      } finally { button.disabled = false; }
    } else if (button.hasAttribute('data-revert')) {
      await change(`撤销 ${hash.slice(0,7)} 这次提交的全部变更？可能涉及多份文件。`,()=>post(api,'revert',{hash}), result=>{
        if (!result.ok) throw new Error('未能撤销这次提交，请核对最新变更。');
        return '已撤销选中的提交';
      });
    }
  };
  $('mem-forget').onclick = () => {
    open('forget','遗忘话题');
    forget.reset();
    $('mem-topic').focus();
  };
  forget.onsubmit = async e => {
    e.preventDefault();
    const topic = $('mem-topic').value.trim();
    if (!topic) return report('请输入关键词。',true);
    await change(`确认遗忘「${topic}」匹配的共识行和经验？`,
      ()=>post(api,'forget',{topic}), result=>`已移除 ${result.removedCount} 处匹配内容`);
  };
  return {
    refresh,
    setScopes(scopes) {
      const updated = new Map(scopes.filter(s=>s.scopeId.startsWith('ws:')).map(s=>[s.scopeId,s.title]));
      if (updated.size===names.size && [...updated].every(([id,label])=>names.get(id)===label)) return;
      names = updated;
      if (view.classList.contains('active')) void paint();
    },
  };
}
