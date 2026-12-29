import {requiredControl} from './form-element.js';
export function initChatComposer({ api, showToast, appendPending, onStart, onComplete, onSettled }) {
  const input = requiredControl('chat-input',HTMLTextAreaElement);
  const form = requiredControl('chat-form',HTMLFormElement);
  const fileInput = requiredControl('chat-file-input',HTMLInputElement);
  const attachmentBox = requiredControl('composer-attachments',HTMLElement);
  const attachButton = requiredControl('btn-attach',HTMLButtonElement);
  const sendButton = requiredControl('btn-send',HTMLButtonElement);
  const drafts = new Map();
  let scopeId = 'main';
  let limitsRequest;

  function draftFor(id = scopeId) {
    if (!drafts.has(id)) drafts.set(id, { text: '', files: [], sending: false });
    return drafts.get(id);
  }

  function loadLimits() {
    limitsRequest ??= api('/api/chat/attachment-limits').then((limits) => {
      fileInput.accept = Object.values(limits.mediaTypes).flat().map((ext) => `.${ext}`).join(',');
      return limits;
    }).catch((err) => {
      limitsRequest = undefined;
      throw err;
    });
    return limitsRequest;
  }

  function fitInput() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(180, input.scrollHeight)}px`;
  }

  function render() {
    const draft = draftFor();
    input.disabled = draft.sending;
    attachButton.disabled = draft.sending;
    sendButton.disabled = draft.sending || draft.files.some((attachment) => !attachment.dataBase64);
    attachmentBox.replaceChildren();
    attachmentBox.classList.toggle('hidden', draft.files.length === 0);
    for (const att of draft.files) {
      const chip = document.createElement('div');
      chip.className = 'composer-att-chip';
      if (att.previewUrl) {
        const img = document.createElement('img');
        img.className = 'composer-att-thumb';
        img.src = att.previewUrl;
        img.alt = att.name;
        chip.appendChild(img);
      }
      const label = document.createElement('span');
      label.className = 'composer-att-name';
      label.textContent = att.name;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'composer-att-remove';
      rm.textContent = '×';
      rm.disabled = draft.sending;
      rm.setAttribute('aria-label', `移除附件 ${att.name}`);
      rm.addEventListener('click', () => {
        draft.files = draft.files.filter((item) => item !== att);
        render();
      });
      chip.append(label, rm);
      attachmentBox.appendChild(chip);
    }
  }

  async function addFiles(files) {
    const draft = draftFor();
    if (draft.sending) return;
    const limits = await loadLimits();
    if (draft.sending) return;
    const jobs = [];
    for (const file of files) {
      const ext = file.name.split('.').at(-1)?.toLowerCase();
      const mimeType = Object.hasOwn(limits.mediaTypes, file.type)
        ? file.type
        : Object.keys(limits.mediaTypes).find((type) => limits.mediaTypes[type].includes(ext));
      if (!mimeType || !file.size) {
        showToast(`无法添加 ${file.name}，文件为空或格式不受支持。`);
        continue;
      }
      if (draft.files.length >= limits.maxCount) {
        showToast(`每条消息最多可添加 ${limits.maxCount} 个附件。`);
        break;
      }
      if (file.size > limits.maxFileBytes || draft.files.reduce((sum, item) => sum + item.size, file.size) > limits.maxTotalBytes) {
        showToast(`附件过大。单个最多 ${limits.maxFileBytes / 1048576} MiB，总计最多 ${limits.maxTotalBytes / 1048576} MiB。`);
        continue;
      }
      const att = { name:file.name||'pasted-image',mimeType,size:file.size,dataBase64:'',previewUrl:'' };
      draft.files.push(att);
      jobs.push(new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => {
          const url = String(reader.result || '');
          const comma = url.indexOf(',');
          if (comma >= 0) att.dataBase64 = url.slice(comma + 1);
          if (att.dataBase64 && mimeType.startsWith('image/')) att.previewUrl = `data:${mimeType};base64,${att.dataBase64}`;
          resolve();
        };
        reader.onerror = reader.onabort = () => resolve();
        reader.readAsDataURL(file);
      }).then(() => {
        if (!att.dataBase64 && draft.files.includes(att)) {
          draft.files = draft.files.filter((item) => item !== att);
          showToast(`无法读取 ${att.name}。`);
        }
        if (draft === draftFor()) render();
      }));
    }
    if (draft === draftFor()) render();
    await Promise.all(jobs);
  }

  function enqueueFiles(files) {
    void addFiles([...files]).catch((err) => showToast(`无法添加附件：${err.message}`));
  }

  attachButton.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (event) => {
    enqueueFiles(fileInput.files??[]);
    fileInput.value = '';
  });
  input.addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files || [])];
    if (files.length === 0) {
      for (const item of event.clipboardData?.items || []) {
        const file = item.kind === 'file' && item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      event.preventDefault();
      enqueueFiles(files);
    }
  });
  form.addEventListener('dragover', (event) => { event.preventDefault(); form.classList.add('drag-over'); });
  form.addEventListener('dragleave', () => form.classList.remove('drag-over'));
  form.addEventListener('drop', (event) => {
    event.preventDefault();
    form.classList.remove('drag-over');
    if (event.dataTransfer?.files.length) enqueueFiles(event.dataTransfer.files);
  });
  input.addEventListener('input', () => {
    draftFor().text = input.value;
    fitInput();
  });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const destination = scopeId;
    const draft = draftFor(destination);
    draft.text = input.value;
    const text = draft.text.trim();
    if (draft.sending || draft.files.some((att) => !att.dataBase64) || (!text && draft.files.length === 0)) return;
    const prevText = draft.text;
    const prevFiles = draft.files;
    let cleared = false;
    draft.sending = true;
    render();
    let bubble;
    try {
      const limits = await loadLimits();
      const attachments = prevFiles.map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 }));
      const payload={text,scopeId:destination,...(attachments.length?{attachments}:{})},fingerprint=JSON.stringify(payload);
      if(draft.pendingPayload!==fingerprint){draft.pendingPayload=fingerprint;draft.requestId=globalThis.crypto?.randomUUID?.()??'req-'+Date.now()+'-'+Math.random().toString(36).slice(2,10);}
      const requestId=draft.requestId,body=JSON.stringify({...payload,requestId});
      if (new TextEncoder().encode(body).byteLength > limits.maxBodyBytes) throw new Error('消息和附件合计超过请求上限。');
      if (destination === scopeId) bubble = appendPending(text, prevFiles, requestId);
      onStart(destination);
      draft.text = '';
      draft.files = [];
      cleared = true;
      if (destination === scopeId) {
        input.value = '';
        fitInput();
        render();
      }
      await api('/api/chat/send', { method: 'POST', body });
      drafts.delete(destination);
      onComplete(destination);
    } catch (err) {
      if (cleared) {
        draft.text = prevText;
        draft.files = prevFiles;
        if (destination === scopeId) {
          input.value = prevText;
          fitInput();
        }
      }
      bubble?.remove();
      showToast(`未能发送：${err.message}`);
    } finally {
      draft.sending = false;
      if (destination === scopeId) render();
      onSettled(destination);
    }
  });

  void loadLimits().catch(() => undefined);
  return {
    select(nextScope) {
      draftFor().text = input.value;
      scopeId = nextScope;
      input.value = draftFor().text;
      fitInput();
      render();
    },
    isSending: (id) => Boolean(drafts.get(id)?.sending),
  };
}
