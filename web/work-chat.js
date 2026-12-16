import { escapeHtml, renderMarkdown } from './markdown.js';
import { RUN_STATUS_LABELS } from './work-view-model.js';

function createRequestId() {
  return globalThis.crypto?.randomUUID?.() ?? `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function workChatText(text) {
  return String(text ?? '')
    .replace(/\r?\n?```kith-next\r?\n[\s\S]*?\r?\n```\s*$/, '')
    .replace(/^[ \t]+(?=[*-] )/gm, '')
    .replace(/!?\[([^\]\n]*)\]\(file:\/\/[^)\n]*(?:\)|$)/gi, '$1')
    .replace(/file:\/\/[^\s`<>()]+\/([^\s`<>()/]+)/gi, '$1').trimEnd();
}

export function renderWorkMessage(m, time) {
  const user = m.role === 'user';
  const match = m.role === 'system' && /^\[后台任务回执 ([\w-]+) \| (done|failed|cancelled|needs_human_check)\]( |\n\n)([\s\S]*)$/.exec(m.content);
  const receipt = match && m.id === 'task-receipt-' + match[1] ? match : null;
  const failed = receipt && receipt[2] !== 'done';
  const label = user ? '老板' : receipt ? '工位回执 · ' + (RUN_STATUS_LABELS[receipt[2]] || receipt[2]) : m.role === 'assistant' ? '打工人回复' : '系统消息';
  let text = receipt ? receipt[4] : m.content;
  const short = receipt && receipt[3] === ' ' && text.length === 600 && !m.artifactPath;
  if (receipt && failed && text === 'Task tool budget exhausted.') text = '工具调用额度已用完，本次任务已停止。';
  if (!user && m.artifactPath) text = text.replace(/\n+\[Full output offloaded to [^\n]+\]$/, '');
  if (short) text = text.replace(/\[([^\]\n]+)\]\([^)]*$/, '$1').trimEnd() + '…';
  const body = user ? `<div class="work-chat-text">${escapeHtml(text)}</div>`
    : `<div class="md-body">${renderMarkdown(workChatText(text))}</div>`;
  const attachment = m.artifactPath
    ? `<div class="row-actions"><button type="button" class="btn btn-sm" data-insp-art="${escapeHtml(m.artifactPath)}" data-insp-chat>查看完整内容</button></div>` : '';
  return `<div class="drawer-chat-msg role-${escapeHtml(m.role)}${failed ? ' receipt-failed' : ''}">
    <div class="drawer-chat-meta"><strong>${label}</strong><span>${escapeHtml(time)}</span></div>
    ${body}
    ${short ? '<div class="field-hint">历史回执仅保存了摘要，末尾可能不完整。</div>' : ''}
    ${attachment}
  </div>`;
}

// Each request owns its original workstream even if the inspector switches while waiting.
export function createWorkChat({ api, showToast, refresh, render }) {
  const drafts = new Map();
  const pending = new Map();

  async function send(slug, text, _messages) {
    if (!text || pending.has(slug)) return;
    const requestId = createRequestId();
    pending.set(slug, { text, requestId });
    drafts.delete(slug);
    render();
    try {
      await api('/api/chat/send', { method: 'POST', body: JSON.stringify({ text, scopeId: 'ws:' + slug, requestId }) });
    } catch (error) {
      drafts.set(slug, text);
      showToast('发送出错，已保留原文。请核对聊天后再重试。' + error.message);
    } finally {
      pending.delete(slug);
    }
    try { await refresh(slug); }
    catch { showToast('刷新聊天失败，请点击刷新核对结果。'); }
    render();
  }

  function pendingHtml(slug, messages) {
    const turn = pending.get(slug);
    if (!turn) return '';
    const saved = (messages || []).some(m => m.id === turn.requestId);
    return (saved ? '' : renderWorkMessage({ role: 'user', content: turn.text }, '发送中'))
      + '<div role="status" class="field-hint">正在等待工位回复…</div>';
  }

  function syncForm(root, ws, messages) {
    let form = root.querySelector('#work-inspector-chat-form');
    if (!ws || form?.dataset.slug !== ws.slug) {
      form?.remove();
      if (!ws) return;
      form = document.createElement('form');
      form.id = 'work-inspector-chat-form';
      form.className = 'drawer-chat-foot';
      form.dataset.slug = ws.slug;
      form.innerHTML = '<textarea id="work-inspector-chat-input" rows="2" aria-label="工位消息"></textarea><button type="submit" class="btn btn-primary btn-sm">发送</button>';
      root.append(form);
      const input = form.querySelector('textarea');
      input.addEventListener('input', () => drafts.set(ws.slug, input.value));
      input.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          form.requestSubmit();
        }
      });
    }
    const input = form.querySelector('textarea');
    const busy = pending.has(ws.slug);
    const draft = drafts.get(ws.slug) || '';
    if (input.value !== draft) input.value = draft;
    input.placeholder = '给「' + ws.title + '」发消息，Shift + Enter 换行';
    input.readOnly = busy;
    const btn = form.querySelector('button');
    btn.disabled = busy;
    btn.textContent = busy ? '等待回复' : '发送';
    form.onsubmit = e => {
      e.preventDefault();
      void send(ws.slug, input.value.trim(), messages);
    };
  }
  function focusInput(root) {
    const input = root.querySelector('#work-inspector-chat-input');
    input?.focus();
    input?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  return {
    syncForm,
    pendingHtml,
    focusInput,
    sendQuick: (slug, text, messages) => send(slug, String(text || '').trim(), messages || []),
  };
}
