// Schedules in the person's own time zone, correct across daylight saving changes.
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], HOUR = 3_600_000;
export const HOURS = [1, 2, 3, 4, 6, 8, 12];

export const validZone = tz => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return typeof tz === 'string' && tz.length < 60; } catch { return false; } };

function local(ts, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' }).formatToParts(ts).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, day: DAYS.indexOf(p.weekday) };
}
/** The moment a wall clock in tz shows this time. A time skipped by daylight saving lands an hour later. */
function instant(y, m, d, h, min, tz) {
  const want = Date.UTC(y, m - 1, d, h, min);
  let ts = want;
  const off = () => { const l = local(ts, tz); return want - Date.UTC(l.y, l.m - 1, l.d, l.h, l.min); };
  for (let i = 0; i < 2; i++) ts += off();
  return off() > 0 ? ts + HOUR : ts;
}
export const startOfDay = (tz, now = Date.now()) => { const l = local(now, tz); return instant(l.y, l.m, l.d, 0, 0, tz); };

/** when: { every: 'hours', n, day?: true (daytime only) } or { every: 'day' | 'weekdays' | 'week' | 'month', at: 'HH:MM', on } */
export function nextTime(when, tz, from = Date.now()) {
  if (when.every === 'hours') {
    let ts = from - (from % 60_000) + 60_000;
    ts += ((60 - local(ts, tz).min) % 60) * 60_000;
    for (;; ts += HOUR) { const { h } = local(ts, tz); if (h % when.n === 0 && (!when.day || (h >= 7 && h < 21))) return ts; }
  }
  const [h, min] = when.at.split(':').map(Number), today = local(from, tz);
  for (let i = 0; i < 64; i++) {
    const date = new Date(Date.UTC(today.y, today.m - 1, today.d + i)), [y, m, d, day] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCDay()];
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    if (when.every === 'weekdays' ? day % 6 === 0 : when.every === 'week' ? day !== when.on : when.every === 'month' ? d !== Math.min(when.on, last) : false) continue;
    const ts = instant(y, m, d, h, min, tz);
    if (ts > from) return ts;
  }
}
