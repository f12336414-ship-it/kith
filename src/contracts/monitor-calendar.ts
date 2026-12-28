/** A daily calendar trigger is a local wall-clock time in an IANA zone.
 * Nonexistent DST wall time is skipped; an ambiguous time fires once, at the earlier instant. */
export interface MonitorLocalSchedule { scheduleLocalTime: string; scheduleTimeZone: string }

export function parseMonitorLocalSchedule(localTime: unknown, timeZone: unknown): MonitorLocalSchedule {
  if (typeof localTime !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(localTime)) {
    throw new Error('Daily schedule requires HH:mm (00:00–23:59)');
  }
  if (typeof timeZone !== 'string' || !/^(?:UTC|[A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(timeZone)) {
    throw new Error('Daily schedule requires an IANA time zone');
  }
  try {
    const canonical = new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
    return { scheduleLocalTime: localTime, scheduleTimeZone: canonical };
  } catch { throw new Error('Daily schedule requires a valid IANA time zone'); }
}

const formatter = (timeZone: string) => new Intl.DateTimeFormat('en-CA', {
  calendar: 'iso8601', numberingSystem: 'latn', timeZone, year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function localParts(f: Intl.DateTimeFormat, instant: number): number[] {
  const parts = Object.fromEntries(f.formatToParts(new Date(instant)).map(p => [p.type,p.value]));
  return ['year','month','day','hour','minute','second'].map(k=>Number(parts[k]));
}

function localAsUtc(p: readonly number[]): number {
  return Date.UTC(p[0],p[1]-1,p[2],p[3],p[4],p[5]);
}

/** Convert one local date/time by verifying round-trip against offsets on either side
 * of nearby zone transitions. Never use the later repeated hour; never roll a missing time forward. */
function earliestLocalInstant(f: Intl.DateTimeFormat, localUtc: number): number | undefined {
  const offsets = new Set<number>();
  for (let hours=-48; hours<=48; hours+=6) {
    const instant=localUtc+hours*3_600_000;
    offsets.add(localAsUtc(localParts(f,instant))-instant);
  }
  return [...offsets].map(offset=>localUtc-offset)
    .filter(instant=>localAsUtc(localParts(f,instant))===localUtc)
    .sort((a,b)=>a-b)[0];
}

/** Return the first daily occurrence strictly after a supplied UTC instant.
 * Starting from now rather than the old due time coalesces a backlog of missed days. */
export function nextMonitorLocalOccurrence(schedule: MonitorLocalSchedule, afterMs: number): string {
  if (!Number.isFinite(afterMs)) throw new Error('Invalid daily schedule reference instant');
  const s=parseMonitorLocalSchedule(schedule.scheduleLocalTime,schedule.scheduleTimeZone);
  const f=formatter(s.scheduleTimeZone);
  const [year,month,day]=localParts(f,afterMs);
  const [hour,minute]=s.scheduleLocalTime.split(':').map(Number);
  const first=Date.UTC(year,month-1,day,hour,minute);
  for(let d=0;d<8;d++){
    const candidate=earliestLocalInstant(f,first+d*86_400_000);
    if(candidate!==undefined && candidate>afterMs) return new Date(candidate).toISOString();
  }
  throw new Error('Unable to resolve next daily calendar occurrence');
}
