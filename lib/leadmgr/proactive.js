'use strict';
// ---------------------------------------------------------------------------
// The rules that make Lali chase instead of wait. Pure functions: no I/O.
//
//   Working time    SLAs only count minutes inside working hours on workdays
//                   (New York). A lead that lands at 22:00 starts its clock at
//                   09:00 the next workday.
//   Speed-to-lead   a new lead with no logged contact attempt: nudge the rep at
//                   5 working minutes, tell leadership at 30.
//   Ladder          a question Lali asked that the rep hasn't answered:
//                   reminder at 2 working hours, second reminder at 4, then
//                   leadership hears about it at 8.
//   Buying signals  the lead called or texted us: if nobody answers within 15
//                   working minutes, Lali pings again; at 60, leadership.
//   No-show         appointment missed: same-day rebook check, then day 1, 3, 7.
//   Closing         offer sent and not enrolled: day 1, 3, 7 and 14 after it.
//   Scorecard       per rep, per day: speed, contact, appointments, shows,
//                   offers, enrollments, responsiveness.
// ---------------------------------------------------------------------------
const TZ = 'America/New_York';
const MIN = 60 * 1000;
const DAY = 864e5;

// Building a formatter is slow and workMinutes() needs up to 1,440 per lead: keep one per time zone.
const formatters = new Map();
function formatterFor(tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hour: '2-digit', minute: '2-digit', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour12: false });
    formatters.set(tz, f);
  }
  return f;
}

function nyHm(t, tz = TZ) {
  const f = formatterFor(tz || TZ);
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return {
    day: `${p.year}-${p.month}-${p.day}`,
    hm: `${String(Number(p.hour) % 24).padStart(2, '0')}:${p.minute}`,
    dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday),
  };
}

/** Inside working hours on a workday, in the rep's time zone (New York by default)? */
function inHours(t, cfg, tz) {
  const p = nyHm(t, tz);
  const h = cfg.hours || { open: '09:00', close: '19:00' };
  return (cfg.workdays || [1, 2, 3, 4, 5]).includes(p.dow) && p.hm >= h.open && p.hm < h.close;
}

/** Working minutes between two times, in 5-minute steps, capped at 5 calendar days. */
function workMinutes(from, to, cfg, tz) {
  const a = typeof from === 'number' ? from : Date.parse(from);
  const b = typeof to === 'number' ? to : Date.parse(to);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0;
  const end = Math.min(b, a + 5 * DAY);
  const step = 5 * MIN;
  let n = 0;
  for (let t = a; t < end; t += step) if (inHours(t, cfg, tz)) n += Math.min(step, end - t);
  return Math.round(n / MIN);
}

const P = (cfg) => ({
  speedNudge: 5, speedEscalate: 30,
  ladder: [120, 240, 480],
  signalNudge: 15, signalEscalate: 60,
  recoveryDays: [0, 1, 3, 7],
  closeDays: [1, 3, 7, 14],
  ...(cfg.proactive || {}),
});

/** Speed-to-lead state for a new lead: 'ok' | 'nudge' | 'escalate' | null (already handled). */
function speedStep(row, t, cfg, tz) {
  const s = row.speed;
  if (!s || s.contactedAt) return null;
  const p = P(cfg);
  const m = workMinutes(s.assignedAt, t, cfg, tz);
  if (m >= p.speedEscalate && !s.escalated) return 'escalate';
  if (m >= p.speedNudge && !s.nudged) return 'nudge';
  return 'ok';
}

/** Ladder level due now for an unanswered question (1, 2 or 3), or 0. */
function ladderStep(row, t, cfg, tz) {
  if (!row.lastAskedAt || ['won', 'lost', 'done'].includes(row.status)) return 0;
  const answered = (row.log || []).some((e) => (e.who === 'rep' || e.who === 'leader') && e.at >= row.lastAskedAt);
  if (answered) return 0;
  const lad = row.ladder && row.ladder.askedAt === row.lastAskedAt ? row.ladder : { askedAt: row.lastAskedAt, level: 0 };
  const m = workMinutes(row.lastAskedAt, t, cfg, tz);
  const steps = P(cfg).ladder;
  let due = 0;
  steps.forEach((mins, i) => { if (m >= mins) due = i + 1; });
  return due > lad.level ? due : 0;
}

/** Buying-signal step for an inbound touch that nobody answered yet. */
function signalStep(sig, t, cfg, tz) {
  if (!sig || sig.answeredAt) return null;
  const p = P(cfg);
  const m = workMinutes(sig.at, t, cfg, tz);
  if (m >= p.signalEscalate && !sig.escalated) return 'escalate';
  if (m >= p.signalNudge && !sig.nudged) return 'nudge';
  return null;
}

/** Which recovery step is due after a no-show (index into recoveryDays), or -1. */
function recoveryStep(rec, t, cfg, tz) {
  if (!rec || rec.stopped) return -1;
  const days = P(cfg).recoveryDays;
  const start = Date.parse(rec.at);
  const last = Math.max(-1, ...(rec.done || []));
  let pick = -1;
  days.forEach((d, i) => {
    if (i <= last) return;
    // Day 0: three hours after the no-show. Later days: that day, from 10:00 New York.
    const due = i === 0 ? start + 3 * 3600 * 1000 : start + d * DAY;
    if (t >= due && (i === 0 || nyHm(t, tz).hm >= '10:00')) pick = i;
  });
  return pick;
}

/** Days since the offer, and which closing milestone is due (or null). */
function closeStep(offerDay, today, chased, cfg) {
  if (!offerDay) return null;
  const d = Math.round((Date.parse(today + 'T12:00:00Z') - Date.parse(String(offerDay).slice(0, 10) + 'T12:00:00Z')) / DAY);
  if (!Number.isFinite(d) || d < 1) return null;
  const due = P(cfg).closeDays.filter((x) => x <= d && !(chased || []).includes(x));
  return due.length ? { days: d, milestone: due[due.length - 1] } : null;
}

function median(xs) {
  const a = xs.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}

/** One rep's day in numbers, from Lali's own log plus the AC records. */
function scorecard({ rows, records, rep, day, dayOf, cfg }) {
  const mine = rows.filter((d) => d.repKey === rep.key);
  const ev = (type) => mine.flatMap((d) => (d.log || []).filter((e) => e.type === type && dayOf(e.at) === day).map((e) => ({ ...e, dealId: d.id })));
  const fresh = ev('new');
  const contacted = ev('contacted');
  const mins = contacted.map((e) => Number(e.mins));
  const within = mins.filter((m) => m <= P(cfg).speedNudge).length;
  const notYet = mine.filter((d) => d.speed && !d.speed.contactedAt && dayOf(d.speed.assignedAt) === day).length;
  const asked = mine.filter((d) => (d.log || []).some((e) => e.who === 'lali' && ['ask', 'nudge'].includes(e.type) && dayOf(e.at) === day));
  const answered = asked.filter((d) => (d.log || []).some((e) => (e.who === 'rep' || e.who === 'leader') && dayOf(e.at) === day));
  const held = ev('held').length; const noShow = ev('no_show').length;
  const owned = (records || []).filter((r) => String(r.ownerId) === String(rep.acUserId) && (rep.regions || ['USA']).includes(r.region));
  const offers = owned.filter((r) => r.offerSentDate && String(r.offerSentDate).slice(0, 10) === day).length;
  const won = owned.filter((r) => r.bucket === 'Won' && r.wonDate && String(r.wonDate).slice(0, 10) === day).length;
  const signals = ev('signal');
  const sigAnswered = ev('signal_answered').map((e) => Number(e.mins));
  return {
    rep: rep.name,
    newLeads: fresh.length,
    contacted: contacted.length,
    within5: within,
    medianMinutes: median(mins),
    notContacted: notYet,
    asked: asked.length,
    answered: answered.length,
    apptsSet: ev('appt_set').length,
    held, noShow,
    showRate: held + noShow ? Math.round((100 * held) / (held + noShow)) : null,
    offers, won,
    signals: signals.length,
    signalMedian: median(sigAnswered),
    escalations: ev('escalated').length,
  };
}

function scorecardText(cards, day) {
  const lines = [`*📊 Admissions scorecard · ${day}*`];
  for (const c of cards) {
    const speed = c.newLeads
      ? `${c.contacted}/${c.newLeads} new leads contacted${c.medianMinutes != null ? `, median ${c.medianMinutes} min` : ''}, ${c.within5} within 5 min${c.notContacted ? ` · ⚠️ ${c.notContacted} not contacted yet` : ''}`
      : 'no new leads';
    lines.push('', `*${c.rep}*`,
      `   ⚡ Speed: ${speed}`,
      `   📅 Appointments: ${c.apptsSet} set · ${c.held} held · ${c.noShow} no-show${c.showRate != null ? ` (show rate ${c.showRate}%)` : ''}`,
      `   💰 Offers sent: ${c.offers} · 🎓 Enrolled: ${c.won}`,
      `   💬 Answered ${c.answered}/${c.asked} of my questions${c.signals ? ` · ${c.signals} lead${c.signals > 1 ? 's' : ''} reached out${c.signalMedian != null ? `, answered in a median ${c.signalMedian} min` : ''}` : ''}${c.escalations ? ` · 🚩 ${c.escalations} escalated` : ''}`);
  }
  return lines.join('\n');
}

module.exports = { inHours, workMinutes, speedStep, ladderStep, signalStep, recoveryStep, closeStep, scorecard, scorecardText, median, nyHm, defaults: P };
