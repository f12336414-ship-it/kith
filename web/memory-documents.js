import { escapeHtml as esc, renderMarkdown } from './markdown.js';
import { ICONS } from './icons.js';

const $ = id => document.getElementById(id);
const endpoint = doc => '/api/workstreams/' + encodeURIComponent(doc.slug);

export function documents(snapshot, names) {
  return [
    { id:'core', title:'核心共识', icon:'memory', file:'core.md', content:snapshot.coreRetired ? '' : snapshot.core, ...(snapshot.coreRetired ? { readOnly: true } : {}) },
    { id:'inbox', title:'灵感草稿箱', icon:'inbox', file:'inbox.md', content:snapshot.inbox, readOnly:true },
    ...snapshot.projects.map(file => {
      const slug = file.replace(/\.md$/i,'');
      return { id:'project:'+file, slug, file, title:names.get('ws:'+slug) || slug, icon:'file' };
    }),
  ];
}

export async function saveDocument(api, doc, text) {
  if (doc.readOnly) throw new Error('此文档只读');
  if (doc.id === 'core') {
    const { core } = await api('/api/memory');
    if (core !== doc.content) throw new Error('核心共识已更新，请先复制草稿，再取消编辑查看最新内容。');
    const result = await api('/api/memory/core', {
      method:'PUT', body:JSON.stringify({content:text, reason:'web ui edit'}),
    });
    if (!result.ok) throw new Error('保存失败，草稿已保留。');
  } else {
    if (!doc.slug || !doc.revision) throw new Error('缺少项目版本，请重新打开笔记。');
    await api(endpoint(doc), { method:'PATCH', body:JSON.stringify({revision:doc.revision,content:text}) });
  }
}

export function initDocuments({ api, workBody, showToast, refresh }) {
  const nav = $('mem-docs'), reading = $('mem-reading'), editor = $('mem-editor');
  const edit = $('mem-edit'), save = $('mem-save'), cancel = $('mem-cancel'), expand = $('mem-expand');
  const toggle = $('mem-nav-toggle'), status = $('mem-status');
  const drafts = new Map();
  let docs = [], active = 'core', loaded, version = 0, expanded = false;

  function renderDirectory() {
    const row = doc => `<button type="button" data-doc="${esc(doc.id)}" title="${esc(doc.title)}"
        aria-current="${active===doc.id}">
      ${ICONS[doc.icon]}<span>${esc(doc.title)}${doc.slug ? `<small>${esc(doc.file)}</small>` : ''}</span>
      ${drafts.has(doc.id) ? '<i aria-label="编辑中"></i>' : ''}
    </button>`;
    nav.innerHTML = `<h3>常用文档</h3>${docs.slice(0,2).map(row).join('')}
      <h3>项目笔记 <span>${docs.length-2}</span></h3>
      ${docs.slice(2).map(row).join('') || '<p class="mem-empty">暂无项目笔记</p>'}`;
  }

  function setStatus(text, warning = false) {
    status.textContent = text;
    status.hidden = !text;
    status.classList.toggle('mem-warning',warning);
  }

  function updateControls() {
    const draft = drafts.get(active);
    const text = draft?.text ?? loaded?.content ?? '';
    const file = draft?.base.file ?? loaded?.file;
    $('mem-meta').textContent = file
      ? `${file} · ${[...text].length.toLocaleString()} 字符${loaded?.readOnly ? ' · 只读' : ''}` : '';
    save.disabled = !draft || draft.busy || draft.text === draft.base.content || Boolean(draft.conflict);
    cancel.disabled = editor.readOnly = Boolean(draft?.busy);
    save.textContent = draft?.busy ? '正在保存…' : '保存修改';
    if (!draft) return;
    const warning = draft.error || draft.conflict;
    setStatus(warning || (draft.text !== draft.base.content ? '未保存 · 草稿仅保留在当前页面' : '支持 Markdown · Ctrl / ⌘ + S 保存'),Boolean(warning));
  }

  function render(doc) {
    const draft = drafts.get(active);
    const changed = reading.hidden || loaded?.id !== doc.id || loaded?.content !== doc.content;
    loaded = doc;
    $('mem-emblem').innerHTML = ICONS[doc.icon];
    $('mem-title').textContent = doc.title;
    $('mem-title').title = doc.title;
    $('mem-main').classList.toggle('mem-focused', expanded || Boolean(draft));
    expand.hidden = Boolean(draft);
    expand.setAttribute('aria-pressed',String(expanded));
    expand.title = expanded ? '收起正文' : '展开阅读';
    expand.setAttribute('aria-label',expand.title);
    expand.innerHTML = expanded ? ICONS.shrink : ICONS.expand;
    edit.hidden = Boolean(draft || doc.readOnly || doc.content == null);
    save.hidden = cancel.hidden = editor.hidden = !draft;
    reading.hidden = Boolean(draft);
    if (draft) {
      if (doc.content != null) {
        draft.conflict = doc.revision !== draft.base.revision || doc.content !== draft.base.content
          ? '原文已有变化，草稿已保留。请复制草稿后取消编辑，核对最新内容。' : '';
      }
      if (editor.value !== draft.text.replace(/\r\n?/g,'\n')) editor.value = draft.text;
    } else {
      setStatus('');
      if (changed) {
        reading.scrollTop = 0;
        reading.innerHTML = doc.content == null ? '正在读取…' : doc.content.trim() ? renderMarkdown(doc.content.trim()) :
          `<p class="mem-empty">${doc.readOnly ? (doc.id === 'core' ? '个人长期记忆已由独立记忆服务接管，本地 core.md 已停用。' : '暂无灵感草稿') : '暂无内容，点击编辑开始记录。'}</p>`;
      }
    }
    updateControls();
  }

  async function select(id) {
    const doc = docs.find(item => item.id === id);
    if (!doc) return;
    const ticket = ++version;
    active = id;
    renderDirectory();
    if (!doc.slug) return render(doc);
    if (loaded?.id !== id || loaded.content == null) render(doc);
    try {
      const { detail } = await api(endpoint(doc)+'/detail');
      if (ticket !== version) return;
      const ws = detail.workstream;
      render({ ...doc, content:workBody(ws), revision:ws.revision });
    } catch (err) {
      if (ticket !== version) return;
      if (drafts.has(id)) setStatus('读取失败，草稿已保留。'+err.message,true);
      else {
        render(doc);
        reading.textContent = '无法读取项目笔记。'+err.message;
      }
    }
  }

  toggle.onclick = () => toggle.setAttribute('aria-expanded',String(toggle.getAttribute('aria-expanded')!=='true'));
  nav.onclick = e => {
    const button = e.target.closest('[data-doc]');
    if (button) openDocument(button.dataset.doc);
  };
  function openDocument(id) {
    toggle.setAttribute('aria-expanded','false');
    void select(id);
    $('mem-title').focus({preventScroll:true});
    $('mem-main').scrollTop = 0;
  }
  expand.onclick = () => { expanded = !expanded; render(loaded); };
  edit.onclick = () => {
    drafts.set(active,{base:loaded,text:loaded.content});
    renderDirectory();
    render(loaded);
    editor.focus();
  };
  editor.oninput = () => {
    const draft = drafts.get(active);
    draft.text = editor.value;
    draft.error = '';
    updateControls();
  };
  editor.onkeydown = e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase()==='s') {
      e.preventDefault();
      save.click();
    }
  };
  cancel.onclick = () => {
    const draft = drafts.get(active);
    if (draft.text !== draft.base.content && !confirm('放弃这份文档未保存的修改？')) return;
    drafts.delete(active);
    render(loaded);
    void select(active);
  };
  save.onclick = async () => {
    const id = active, draft = drafts.get(id);
    if (!draft || save.disabled) return;
    draft.busy = true;
    updateControls();
    try {
      await saveDocument(api,draft.base,draft.text);
    } catch (err) {
      draft.busy = false;
      draft.error = err.message;
      if (active === id) updateControls();
      else showToast('文档保存失败，草稿已保留');
      return;
    }
    drafts.delete(id);
    if (active === id) {
      ++version;
      render({...draft.base,content:undefined});
    }
    renderDirectory();
    showToast('记忆已保存');
    await refresh();
  };
  function dirty() {
    return [...drafts.values()].some(d => d.busy || d.base.content !== d.text);
  }
  window.addEventListener('beforeunload',e => {
    if (dirty()) { e.preventDefault(); e.returnValue = true; }
  });
  return {
    dirty, openDocument,
    async update(snapshot,names) {
      docs = documents(snapshot,names);
      for (const [id,draft] of drafts) {
        if (docs.some(doc => doc.id === id)) continue;
        docs.push(draft.base);
        draft.conflict = '笔记已移除，请先复制并保留草稿。';
      }
      await select(docs.some(doc=>doc.id===active) ? active : 'core');
    },
  };
}
