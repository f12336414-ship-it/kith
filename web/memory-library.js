import { escapeHtml as esc } from './markdown.js';
import { ICONS } from './icons.js';
import { documents } from './memory-documents.js';

const $ = id => document.getElementById(id);
const scopeLabel = (scope,names) => names.get(scope) || (scope === 'general' ? '通用' : scope);
const statuses = new Map([['trial','试用中'],['verified','已验证'],['retired','已停用']]);

function lessonRow(item,names) {
  const status = statuses.get(item.status) || '未标记';
  const tone = item.status==='verified' ? 'ok' : item.status==='trial' ? 'warn' : 'muted';
  return `<details class="mem-lesson" data-lesson="${esc(item.id)}">
    <summary>
      <span class="mem-tag mem-${tone}">${status}</span>
      <span class="mem-entry-text"><strong>${esc(item.summary)}</strong>
        <small>${esc(scopeLabel(item.scope,names))}${item.pinned?' · 已固定':''}</small>
      </span>
      <small>命中 ${Number(item.hitCount)||0} 次</small>
      <span class="mem-caret"></span>
    </summary>
    <div class="mem-lesson-body"><p>${esc(item.detail)}</p>
      ${item.avoidWhen ? `<p>不适用情况 · ${esc(item.avoidWhen)}</p>` : ''}
      <button type="button" class="btn btn-sm" data-remove>移除这条经验</button>
    </div>
  </details>`;
}

function skillRow(skill) {
  return `<button type="button" data-skill="${esc(skill.id)}" class="mem-skill">
    ${ICONS.plug}<span class="mem-entry-text"><strong>${esc(skill.name)}</strong>
    <small>${esc(skill.description)}</small></span><span class="mem-caret"></span>
  </button>`;
}

function formatConstraintTime(value) {
  const stamp = new Date(value);
  return Number.isFinite(+stamp) ? stamp.toLocaleString('zh-CN', { hourCycle: 'h23' }) : (value || '');
}

function constraintRow(item, names) {
  const isForbid = item.effect === 'forbid';
  const effectLabel = isForbid ? '禁止 (forbid)' : '需确认 (ask)';
  const tone = isForbid ? 'danger' : 'warn';
  const scopeText = names.get(item.scopeKey) ? `${names.get(item.scopeKey)} (${item.scopeKey})` : (item.scopeKey === 'global' ? '全局 (global)' : item.scopeKey);
  const meta = [`范围: ${scopeText}`, `动作: ${item.actionKey}`, `生效: ${formatConstraintTime(item.createdAt)}`].join(' · ');
  return `<article class="mem-constraint" data-constraint-id="${esc(item.id)}">
    <span class="mem-tag mem-${tone}">${esc(effectLabel)}</span>
    <div class="mem-entry-text">
      <strong>${esc(item.sourceText)}</strong>
      <small>${esc(meta)}</small>
    </div>
    <div class="mem-actions">
      <button type="button" class="btn btn-sm" data-revoke-constraint="${esc(item.id)}">撤销</button>
    </div>
  </article>`;
}

export function initLibrary({ api, refresh, showToast, openPreview }) {
  const list = $('mem-entries'), scope = $('mem-scope');
  const buttons = document.querySelectorAll('[data-library]');
  let category = 'lessons', snapshot, names;

  function render(preserve = false) {
    if (!snapshot) return;
    const opened = new Set(preserve ? [...list.querySelectorAll('details[open]')].map(row=>row.dataset.lesson) : []);
    for (const button of buttons) button.setAttribute('aria-pressed',String(button.dataset.library===category));
    scope.hidden = category !== 'lessons';
    const top = preserve ? list.scrollTop : 0;
    const entries = category === 'skills' ? snapshot.skills.map(skillRow)
      : category === 'constraints' ? (snapshot.localConstraints ?? []).map(c => constraintRow(c, names))
      : snapshot.lessons.filter(l=> !scope.value || l.scope===scope.value).map(l=>lessonRow(l,names));
    const emptyMsg = category === 'lessons' ? '暂无经验记录'
      : category === 'skills' ? '还没有技能，可在「动态与成长」中新增。'
      : '暂无生效中的本地执行约束。';
    list.innerHTML = entries.join('') || `<p class="mem-empty">${emptyMsg}</p>`;
    for (const row of list.querySelectorAll('details')) row.open = opened.has(row.dataset.lesson);
    list.scrollTop = top;
  }

  async function showSkill(id) {
    const {skill} = await api('/api/skills?id='+encodeURIComponent(id));
    openPreview(skill.name,skill.content);
  }
  for (const button of buttons) button.onclick = () => { category = button.dataset.library; render(); };
  scope.onchange = () => render();
  list.onclick = async e => {
    const button = e.target.closest('button');
    if (!button || button.disabled) return;
    if (button.dataset.skill) return showSkill(button.dataset.skill);
    if (button.dataset.revokeConstraint) {
      const id = button.dataset.revokeConstraint;
      const item = (snapshot.localConstraints ?? []).find(c => c.id === id);
      if (!item || !confirm(`确认撤销本地执行约束「${item.sourceText}」？撤销将记录审计日志并使旧审批票据失效。`)) return;
      button.disabled = true;
      try {
        await api('/api/memory/local-constraints/' + encodeURIComponent(id) + '/revoke', {
          method: 'POST',
          body: JSON.stringify({ reason: 'web ui revoke' }),
        });
        showToast('已撤销本地执行约束');
        await refresh();
      } catch (err) {
        showToast(`撤销失败：${err.message}`);
        button.disabled = false;
      }
      return;
    }
    if (!button.hasAttribute('data-remove')) return;
    const id = button.closest('[data-lesson]').dataset.lesson;
    const entry = snapshot.lessons.find(l=>l.id===id);
    if (!entry || !confirm(`确认移除「${entry.summary}」这条经验？`)) return;
    button.disabled = true;
    try {
      const result = await api('/api/lessons/'+encodeURIComponent(id),{method:'DELETE'});
      showToast(result.deleted ? '已移除该条经验' : '未能移除，经验可能已变化');
      await refresh();
    } finally { button.disabled = false; }
  };

  return {
    update(data,labels) {
      snapshot = data;
      names = labels;
      $('mem-lessons-count').textContent = snapshot.lessons.length;
      $('mem-skills-count').textContent = snapshot.skills.length;
      const constraintsCountEl = $('mem-constraints-count');
      if (constraintsCountEl) constraintsCountEl.textContent = (snapshot.localConstraints ?? []).length;
      const current = scope.value;
      const groups = [...new Set(snapshot.lessons.map(l=>l.scope))];
      scope.replaceChildren(new Option('全部范围',''),...groups.map(s=>new Option(scopeLabel(s,names),s)));
      if (groups.includes(current)) scope.value = current;
      render(true);
    },
    showSkill,
    showLesson(id) {
      category = 'lessons';
      scope.value = '';
      render();
      const row = [...list.querySelectorAll('details')].find(el=>el.dataset.lesson===id);
      if (!row) return showToast('这条经验已变化，请重新搜索');
      row.open = true;
      row.querySelector('summary').focus({preventScroll:true});
      row.scrollIntoView({block:'nearest'});
    },
  };
}

// Resolve paths against the current directory. Index hits alone never choose a write target.
export function searchResults(query, hits, snapshot, names) {
  const q = query.toLowerCase();
  const match = (...fields) => fields.some(field => field?.toLowerCase().includes(q));
  const docs = documents(snapshot,names);
  const results = [];
  const paths = new Map(docs.map(d=>[(d.slug?'memory/projects/':'memory/')+d.file,d]));
  const found = new Set();
  for (const hit of hits.memories) {
    if (hit.path?.startsWith('memory:') && hit.path.slice(7).trim()) {
      const id = hit.path.slice(7).trim();
      results.push({ type: '记忆', sourceKind: 'memory', sourceId: id, title: hit.title || id, snippet: hit.snippet });
      continue;
    }
    if (hit.path?.startsWith('event:') && hit.path.slice(6).trim()) {
      const id = hit.path.slice(6).trim();
      results.push({ type: '事件', sourceKind: 'event', sourceId: id, title: hit.title || id, snippet: hit.snippet });
      continue;
    }
    const doc = paths.get(hit.path);
    if (doc) found.add(doc.id);
    results.push({type:'文档', doc:doc?.id, title:doc?.title || hit.path, snippet:hit.snippet});
  }
  for (const doc of docs) {
    if (!found.has(doc.id) && match(doc.title,doc.file,doc.content)) {
      results.push({type:'文档', doc:doc.id, title:doc.title, snippet:doc.file});
    }
  }
  const matchingIds = new Set(hits.lessons.map(item=>item.id));
  for (const lesson of snapshot.lessons) {
    if (lesson.supersededBy || lesson.status==='retired') continue;
    if (!matchingIds.has(lesson.id) && !match(scopeLabel(lesson.scope,names),lesson.summary,lesson.detail)) continue;
    results.push({type:'经验', lesson:lesson.id, title:lesson.summary, snippet:lesson.detail});
  }
  for (const skill of snapshot.skills) {
    if (match(skill.name,skill.description,skill.scope,skill.id)) {
      results.push({type:'技能', skill:skill.id, title:skill.name, snippet:skill.description});
    }
  }
  return results;
}
