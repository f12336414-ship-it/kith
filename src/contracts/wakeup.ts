// A wakeup is an instant. Reject host-local and calendar-normalized dates.
export function wakeInstant(raw: string): string {
  const instant = Date.parse(raw);
  if (typeof raw !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(raw) ||
      !Number.isFinite(instant) || new Date(raw.slice(0, 10)).toISOString().slice(0, 10) !== raw.slice(0, 10)) {
    throw new Error('唤醒时间无效，请使用包含时区的 ISO 日期时间');
  }
  return new Date(instant).toISOString();
}
