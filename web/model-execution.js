import { escapeHtml } from './markdown.js';

const source = { default: '全局默认', workstream: '工位指定', once: '单次指定', worker: 'Worker 提供' };

export function modelExecutionLabel(run) {
  let pin = run.receipt?.execution;
  if (!pin && run.payloadJson) {
    try { pin = JSON.parse(run.payloadJson)._model; } catch { return ''; }
  }
  if (!pin?.name || !Object.hasOwn(source, pin.source)) return '';
  const label = [pin.name, pin.model || '自动', source[pin.source]].join(' · ');
  return `<div class="field-hint">${escapeHtml(label)}</div>`;
}
