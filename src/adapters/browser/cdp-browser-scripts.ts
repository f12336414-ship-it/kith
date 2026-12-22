const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'textarea',
  'select',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="textbox"]',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export function buildGetStateScript(maxElements: number): string {
  const limit = Math.max(1, Math.min(200, Math.round(maxElements)));
  return `(() => {
    for (const prev of document.querySelectorAll('[data-kith-idx]')) {
      prev.removeAttribute('data-kith-idx');
    }
    const nodes = document.querySelectorAll(${JSON.stringify(INTERACTIVE_SELECTOR)});
    const elements = [];
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    let idx = 0;
    for (const el of nodes) {
      if (idx >= ${limit}) break;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      el.setAttribute('data-kith-idx', String(idx));
      const tag = el.tagName.toLowerCase();
      const rawType = (el.getAttribute('type') || '').toLowerCase();
      const isPassword = tag === 'input' && rawType === 'password';
      const rawText = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title')
        || el.getAttribute('placeholder') || el.getAttribute('alt') || '').replace(/\\s+/g, ' ').trim();
      const rawHref = el.getAttribute('href') || '';
      const rawValue = 'value' in el && el.value !== undefined && el.value !== null ? String(el.value) : '';
      elements.push({
        index: idx,
        tag,
        ...(el.getAttribute('role') ? { role: el.getAttribute('role') } : {}),
        ...(rawType ? { type: rawType } : {}),
        ...(rawText ? { text: rawText.slice(0, 100) } : {}),
        ...(rawHref ? { href: (el.href || rawHref).slice(0, 200) } : {}),
        ...(rawValue ? { value: isPassword ? '***' : rawValue.slice(0, 120) } : {}),
        ...(el.getAttribute('placeholder') ? { placeholder: el.getAttribute('placeholder').slice(0, 100) } : {}),
        ...(el.disabled || el.getAttribute('aria-disabled') === 'true' ? { disabled: true } : {}),
        inViewport: rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw,
      });
      idx += 1;
    }
    return {
      url: location.href,
      title: document.title || '',
      scroll: {
        x: Math.round(window.scrollX || 0),
        y: Math.round(window.scrollY || 0),
        width: Math.round(document.documentElement.scrollWidth || 0),
        height: Math.round(document.documentElement.scrollHeight || 0),
        viewportWidth: Math.round(vw),
        viewportHeight: Math.round(vh),
      },
      elements,
    };
  })()`;
}

export function buildExtractScript(
  selector: string | undefined,
  includeLinks: boolean,
  maxChars: number,
  maxLinks: number
): string {
  const charLimit = Math.max(100, Math.min(40_000, Math.round(maxChars)));
  const linkLimit = Math.max(0, Math.min(200, Math.round(maxLinks)));
  return `(() => {
    const sel = ${JSON.stringify(selector ?? '')};
    const root = sel ? document.querySelector(sel) : (document.body || document.documentElement);
    if (!root) {
      return {
        url: location.href,
        title: document.title || '',
        selectorMatched: false,
        text: '',
        totalChars: 0,
        truncated: false,
        links: [],
      };
    }
    const raw = (root.innerText || root.textContent || '')
      .replace(/\\r\\n?/g, '\\n')
      .replace(/\\n{3,}/g, '\\n\\n')
      .trim();
    const totalChars = raw.length;
    const truncated = totalChars > ${charLimit};
    const text = truncated ? raw.slice(0, ${charLimit}) : raw;
    const links = [];
    if (${includeLinks ? 'true' : 'false'} && ${linkLimit} > 0) {
      const seen = new Set();
      for (const a of root.querySelectorAll('a[href]')) {
        if (links.length >= ${linkLimit}) break;
        const href = String(a.href || '').trim();
        if (!/^https?:\\/\\//i.test(href) || seen.has(href)) continue;
        seen.add(href);
        const linkText = (a.innerText || a.getAttribute('aria-label') || a.getAttribute('title') || '')
          .replace(/\\s+/g, ' ').trim().slice(0, 120);
        links.push({ text: linkText, href: href.slice(0, 300) });
      }
    }
    return {
      url: location.href,
      title: document.title || '',
      selectorMatched: true,
      text,
      totalChars,
      truncated,
      links,
    };
  })()`;
}

export function buildResolveElementScript(
  index?: number,
  selector?: string,
  focus = false,
  clear = false
): string {
  const query = index !== undefined ? `[data-kith-idx="${Math.floor(index)}"]` : (selector ?? '');
  return `(() => {
    const query = ${JSON.stringify(query)};
    if (!query) return { found: false, error: 'Either index or selector is required.' };
    const el = document.querySelector(query);
    if (!el) return { found: false, error: 'Element not found: ' + query };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return { found: false, error: 'Element has zero visible size: ' + query };
    }
    if (${focus ? 'true' : 'false'} && typeof el.focus === 'function') el.focus();
    const tag = el.tagName.toLowerCase();
    const isInput = tag === 'input' || tag === 'textarea';
    const isEditable = isInput || el.isContentEditable;
    let clearedViaDom = false;
    if (${clear ? 'true' : 'false'}) {
      if (isInput) {
        const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, '');
        else el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        clearedViaDom = true;
      } else if (el.isContentEditable) {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel?.removeAllRanges();
        sel?.addRange(range);
        if (typeof document.execCommand === 'function') {
          document.execCommand('delete', false);
          clearedViaDom = true;
        }
      }
    }
    return {
      found: true,
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      tag,
      isInput,
      isEditable,
      clearedViaDom,
    };
  })()`;
}

export function buildSelectOptionScript(
  index: number | undefined,
  selector: string | undefined,
  value?: string,
  label?: string
): string {
  const query = index !== undefined ? `[data-kith-idx="${Math.floor(index)}"]` : (selector ?? '');
  return `(() => {
    const query = ${JSON.stringify(query)};
    const el = query ? document.querySelector(query) : null;
    if (!el || el.tagName.toLowerCase() !== 'select') {
      return { ok: false, error: 'Select element not found: ' + query };
    }
    const wantValue = ${JSON.stringify(value ?? null)};
    const wantLabel = ${JSON.stringify(label ?? null)};
    const opts = Array.from(el.options || []);
    const matchIdx = opts.findIndex((o) =>
      (wantValue !== null && o.value === wantValue) ||
      (wantLabel !== null && (o.textContent || '').trim() === wantLabel.trim())
    );
    if (matchIdx < 0) {
      return { ok: false, error: 'Option not found in select element.' };
    }
    el.selectedIndex = matchIdx;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const chosen = opts[matchIdx];
    return { ok: true, value: chosen.value, label: (chosen.textContent || '').trim() };
  })()`;
}

export function buildScrollScript(
  direction: 'up' | 'down' | 'top' | 'bottom',
  amount: number,
  selector?: string
): string {
  const px = Math.max(50, Math.min(10_000, Math.round(amount)));
  return `(() => {
    const sel = ${JSON.stringify(selector ?? '')};
    const dir = ${JSON.stringify(direction)};
    const target = sel ? document.querySelector(sel) : null;
    if (sel && !target) throw new Error('Scroll container not found: ' + sel);
    if (target) {
      if (dir === 'top') target.scrollTop = 0;
      else if (dir === 'bottom') target.scrollTop = target.scrollHeight;
      else target.scrollTop += dir === 'up' ? -${px} : ${px};
      return {
        scrollY: Math.round(target.scrollTop),
        scrollHeight: Math.round(target.scrollHeight),
        clientHeight: Math.round(target.clientHeight),
        atBottom: target.scrollTop + target.clientHeight >= target.scrollHeight - 2,
      };
    }
    if (dir === 'top') window.scrollTo(0, 0);
    else if (dir === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight);
    else window.scrollBy(0, dir === 'up' ? -${px} : ${px});
    const scrollY = Math.round(window.scrollY || document.documentElement.scrollTop || 0);
    const scrollHeight = Math.round(document.documentElement.scrollHeight || 0);
    const clientHeight = Math.round(window.innerHeight || document.documentElement.clientHeight || 0);
    return { scrollY, scrollHeight, clientHeight, atBottom: scrollY + clientHeight >= scrollHeight - 2 };
  })()`;
}

export function buildCheckConditionScript(selector?: string, text?: string): string {
  return `(() => {
    const sel = ${JSON.stringify(selector ?? '')};
    const needle = ${JSON.stringify(text ?? '')};
    let ok = true;
    if (sel) {
      const el = document.querySelector(sel);
      if (!el) ok = false;
      else {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        ok = rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      }
    }
    if (ok && needle) {
      ok = String(document.body?.innerText || '').includes(needle);
    }
    return ok;
  })()`;
}

export function buildWrapEvalScript(expression: string): string {
  return `(async () => {
    const __kithVal = await (async () => (
${expression}
    ))();
    if (__kithVal === undefined) return { type: 'undefined', value: null };
    if (__kithVal === null || typeof __kithVal === 'boolean' || typeof __kithVal === 'number' || typeof __kithVal === 'string') {
      const text = typeof __kithVal === 'string' && __kithVal.length > 12000 ? __kithVal.slice(0, 12000) : __kithVal;
      return { type: typeof __kithVal, value: text };
    }
    let serialized;
    try { serialized = JSON.stringify(__kithVal); } catch { serialized = String(__kithVal); }
    if (typeof serialized !== 'string') serialized = String(__kithVal);
    if (serialized.length > 12000) {
      return { type: 'json_truncated', value: serialized.slice(0, 12000), truncated: true };
    }
    try { return { type: 'json', value: JSON.parse(serialized) }; } catch { return { type: 'string', value: serialized }; }
  })()`;
}
