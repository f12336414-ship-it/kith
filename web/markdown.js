export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderMarkdown(raw) {
  const src = String(raw ?? '');
  const blocks = [];
  const withPlaceholders = src.replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = blocks.length;
    blocks.push(
      `<div class="code-wrap"><div class="code-head"><span>${escapeHtml(lang || 'text')}</span><button type="button" class="btn-copy" data-copy-idx="${idx}">复制</button></div><pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre></div>`
    );
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  const lines = escapeHtml(withPlaceholders).split(/\r?\n/);
  const out = [];
  let inList = false;
  for (const line of lines) {
    if (line.includes('\u0000CODEBLOCK_')) {
      if (inList) { out.push('</ul>'); inList = false; }
      out.push(line.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, i) => blocks[Number(i)] || ''));
      continue;
    }
    const h = /^(#{1,3})\s+(.+)$/.exec(line);
    if (h) {
      if (inList) { out.push('</ul>'); inList = false; }
      out.push(`<h${h[1].length + 2}>${inlineFmt(h[2])}</h${h[1].length + 2}>`);
      continue;
    }
    const li = /^[-*]\s+(.+)$/.exec(line);
    if (li) {
      if (!inList) { out.push('<ul>'); inList = true; }
      out.push(`<li>${inlineFmt(li[1])}</li>`);
      continue;
    }
    if (inList) { out.push('</ul>'); inList = false; }
    out.push(line.trim() === '' ? '<br/>' : `<p>${inlineFmt(line)}</p>`);
  }
  if (inList) out.push('</ul>');
  return out.join('');
}

function inlineFmt(text) {
  return text
    .replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}
