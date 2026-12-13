// datetime-local has no zone. Convert at the UI boundary and preserve untouched precision.
export function localWakeValue(iso) {
  if (!iso) return '';
  const instant = new Date(iso);
  return new Date(instant.getTime() - instant.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}

export function wakeChange(original, current, now = Date.now()) {
  if (original === current) return undefined;
  if (!current) return null;
  const date = new Date(current);
  if (!Number.isFinite(+date) || +date <= now || localWakeValue(date).slice(0, current.length) !== current) {
    throw new Error('请选择有效的未来时间');
  }
  return date.toISOString();
}
