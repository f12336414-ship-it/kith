import { escapeHtml as esc } from './markdown.js';
import { initDocuments } from './memory-documents.js';
import { initLibrary, searchResults } from './memory-library.js';

const $ = id => document.getElementById(id);
const post = (api,path,body) => api('/api/memory/'+path,{method:'POST',body:JSON.stringify(body)});

function historyRow({hash,message,date}) {
  const stamp = new Date(date);
  const time = Number.isFinite(+stamp) ? stamp.toLocaleString('zh-CN',{hourCycle:'h23'}) : '';
  return `<article data-hash="${esc(hash)}">
    <div class="mem-entry-text"><strong>${esc(message)}</strong>
      <small>${esc(hash.slice(0,7))} · ${time}</small>
    </div>
    <div class="mem-actions">
      <button type="button" class="btn btn-sm" data-diff>查看变更</button>
      <button type="button" class="btn btn-sm" data-revert>撤销</button>
    </div>
  </article>`;
}

function highlight(text,query) {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return esc(text);
  return esc(text.slice(0,at)) + '<mark>' + esc(text.slice(at,at+query.length)) + '</mark>' + esc(text.slice(at+query.length));
}

function resultRow(item,index,query) {
  const action = item.doc || item.lesson || item.skill;
  const tag = action ? 'button' : 'div';
  return `<${tag} class="mem-hit" ${action ? `type="button" data-hit="${index}"` : ''}>
    <span class="mem-tag">${item.type}</span>
    <span class="mem-entry-text"><strong>${highlight(item.title,query)}</strong><small>${highlight(item.snippet,query)}</small></span>
    ${action ? '<span class="mem-caret"></span>' : ''}
  </${tag}>`;
}

export function initMemoryView({ api, workBody, showToast, openPreview }) {
  const view = $('view-memory'), modal = $('mem-dialog'), results = $('mem-results');
  const search = $('mem-search-form'), query = $('mem-query'), forget = $('mem-forget-form');
  const note = $('mem-dialog-note');
  let names = new Map(), snapshot, version = 0, dialogVersion = 0, timer, matches = [];
  const docs = initDocuments({api,workBody,showToast,refresh});
  const library = initLibrary({api,refresh,showToast,openPreview});

  async function paint() {
    if (!snapshot) return;
    $('mem-counts').textContent = `${snapshot.projects.length+2} 份文档 · ${snapshot.lessons.length} 条经验 · ${snapshot.skills.length} 项技能`;
    library.update(snapshot,names);
    await docs.update(snapshot,names);
  }
  async function refresh() {
    if (!view.classList.contains('active')) return;
    const ticket = ++version;
    const data = await api('/api/memory');
    if (version !== ticket) return;
    snapshot = {...data, lessons:data.lessons.filter(item=>!item.supersededBy)};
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
    if (!button) return;
    if (button.dataset.hit != null) {
      const hit = matches[button.dataset.hit];
      modal.close();
      $('mem-nav-toggle').setAttribute('aria-expanded','false');
      if (hit.doc) return docs.openDocument(hit.doc);
      if (hit.skill) return library.showSkill(hit.skill);
      if (!$('mem-editor').hidden) return openPreview(hit.title,hit.snippet);
      if ($('mem-expand').getAttribute('aria-pressed')==='true') $('mem-expand').click();
      return library.showLesson(hit.lesson);
    }
    const hash = button.closest('[data-hash]').dataset.hash;
    const ticket = dialogVersion;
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
