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

const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v)$/i;
const DOC_EXT_RE = /\.(?:md|markdown|txt|json|log|yaml|yml|csv)$/i;
const LEGACY_ART_EXT_RE = /\.(?:mp4|webm|mov|m4v|png|jpg|jpeg|webp|gif|md|markdown|txt|json|pdf|csv|log|yaml|yml|mp3|wav|m4a|ogg)$/i;

function decodeSafe(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function artifactRelFromUrl(url) {
  const m = /^\/api\/artifacts\?path=([^&\s"'<>]+)/.exec(url);
  return m ? decodeSafe(m[1]).replace(/\\/g, '/').replace(/^\/+/, '') : '';
}

function safeAttrText(htmlLabel) {
  return String(htmlLabel ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/"/g, '&quot;')
    .replace(/[<>]/g, '');
}

function inlineFmt(text) {
  const normalized = text.replace(
    /(!?\[[^\]]*\]\()file:\/\/\/[^)\s"'<>]*?\/workspace\/artifacts\/([^)\s"'<>]+)\)/gi,
    (full, prefix, rawRel) => {
      const rel = decodeSafe(rawRel).replace(/\\/g, '/').replace(/^\/+/, '');
      if (!rel || rel.includes('..') || !LEGACY_ART_EXT_RE.test(rel)) return full;
      return `${prefix}/api/artifacts?path=${encodeURIComponent('artifacts/' + rel)}&amp;raw=1)`;
    }
  );
  return normalized
    .replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(
      /!?\[([^\]]*)\]\((\/api\/artifacts\?path=[^)\s"'<>]+?(?:&amp;|&)raw=1)\)/g,
      (full, label, url) => {
        const rel = artifactRelFromUrl(url);
        const attrLabel = safeAttrText(label);
        if (VIDEO_EXT_RE.test(rel)) {
          const title = label || escapeHtml(rel.split('/').pop() || '视频');
          const attrTitle = attrLabel || escapeHtml(rel.split('/').pop() || '视频');
          return `<span class="md-video-wrap"><video class="md-inline-video" src="${url}" controls preload="metadata" playsinline></video><span class="md-media-bar"><span class="md-media-name">${title}</span><button type="button" class="btn-link" data-preview-video="${url}" data-preview-title="${attrTitle}">大屏播放</button><a href="${url}" target="_blank" rel="noopener noreferrer">新标签打开</a></span></span>`;
        }
        return full.startsWith('!')
          ? `<span class="md-img-wrap"><img class="md-inline-img" src="${url}" alt="${attrLabel}" loading="lazy" data-preview-src="${url}" data-preview-title="${attrLabel}" /></span>`
          : full;
      }
    )
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/api\/artifacts\?path=[^\s)]+)\)/g, (_full, label, url) => {
      const rel = artifactRelFromUrl(url);
      if (rel && DOC_EXT_RE.test(rel)) {
        const attrLabel = safeAttrText(label);
        return `<a class="md-art-link" href="${url}" data-artifact-preview="${encodeURIComponent(rel)}" data-preview-title="${attrLabel}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      }
      return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });
}
