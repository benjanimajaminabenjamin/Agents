// Work that starts by itself: saved goals on a schedule, a morning brief, and check-ins during the day.
import { newId } from './db.js';
import { nextTime } from './clock.js';

export const GOALS = {
  brief: `Prepare my brief for today. Look through every connected app that could hold something for me: email, calendar, messages, tasks, code, payments. Cover what has arrived or changed since the last brief, or the last 24 hours.

Write:
1. "Needs you": at most 5 items, most important first. For each, one line saying what it is and why it matters now, with a link if there is one.
2. "Today": what is on the calendar, if a calendar is connected.
Leave out newsletters, routine notices and anything already handled. If nothing needs me, say so in one line. If an app could not be read, name it at the end.

When you could do one of the items for me, also call suggest_task for it.`,
  check: `Check my connected apps for anything new in the last few hours that needs me before tomorrow morning: something urgent, a deadline, a reply someone is waiting for, a failed payment, a changed meeting.

Do not repeat anything in the earlier briefs or suggestions below. If nothing qualifies, reply with exactly: Nothing new
Otherwise list only those items, one line each with why it cannot wait, and call suggest_task for anything you could do for me.`,
};

export function openRoutines({ db, engine, gateway, event, changed, log, zone }) {
  let timer, closed = false;
  const live = run => db.get(`SELECT 1 FROM runs WHERE id=? AND status NOT IN('done','failed','stopped')`, run ?? '');

  function fire(r) {
    const a = db.get('SELECT * FROM agents WHERE id=?', r.agent);
    if (!a || live(r.run)) return null; // the last one is still going, so skip this turn
    const agent = { ...a, web: !!a.web, computer: !!a.computer, browser: !!a.browser, keys: JSON.parse(a.keys) };
    const run = engine.start({ agent, goal: r.kind === 'goal' ? r.goal : GOALS[r.kind], mode: r.mode, budget: r.mode === a.mode ? a.budget : null, kind: r.kind, routine: r.id });
    db.update('routines', r.id, { run });
    return run;
  }
  function tick() {
    clearTimeout(timer);
    if (closed) return;
    try {
      if (!db.setting('paused', false) && gateway.modelSecret()) for (const r of db.all('SELECT * FROM routines WHERE enabled=1 AND next<=? ORDER BY next', Date.now())) {
        db.update('routines', r.id, { next: nextTime(JSON.parse(r.at), zone()) }); // first, so a crash cannot start it twice
        fire(r); // one that came due while the app was off runs once, now
      }
    } catch (e) { log(e); }
    const { at } = db.get('SELECT min(next) at FROM routines WHERE enabled=1');
    timer = setTimeout(tick, Math.min(30_000, Math.max(1000, (at ?? Infinity) - Date.now()))); timer.unref();
  }
  return {
    tick,
    save(id, r) {
      const row = { ...r, at: JSON.stringify(r.at), next: nextTime(r.at, zone()) };
      if (id) db.update('routines', id, row); else db.insert('routines', { id: id = newId(), ...row, created: Date.now() });
      changed(); tick(); return { id };
    },
    /** After a time zone change. */
    reschedule() { for (const r of db.all('SELECT id,at FROM routines')) db.update('routines', r.id, { next: nextTime(JSON.parse(r.at), zone()) }); tick(); },
    now: r => fire(r),
    close() { closed = true; clearTimeout(timer); },
  };
}
