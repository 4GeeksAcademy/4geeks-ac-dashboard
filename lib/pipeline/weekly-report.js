'use strict';
// ---------------------------------------------------------------------------
// Weekly lead quality & behavior report (USA, Spain, LATAM).
//
// Not volume or sources (Adriana's report covers those): what happens to a lead
// AFTER it enters 4Geeks, week by week and month by month.
//
// Every Monday at WEEKLY_REPORT_HOUR (default 8:00 New York) the Hub builds the
// report for the week that just ended (Mon–Sun, New York days) and:
//   1. saves it (Postgres blob store), so it can be opened later at
//      Intelligence → Weekly report (behind the Hub login) and next
//      week's report can say what changed;
//   2. posts a short summary to #lali-requests through the same n8n workflow
//      as the morning briefing (MORNING_BRIEF_WEBHOOK_URL, verified by the Hub);
//   3. emails the summary + link through Brevo (BREVO_API_KEY) to
//      WEEKLY_REPORT_EMAILS (default Marcelo and Valentina).
//
// What it measures, per market, over the leads created in the 13 weeks up to
// the end of that week:
//   Weekly groups   each week's leads and where they are today (enrolled = Won
//                   in AC, open, lost with / without a reason)
//   Score → enroll  lib/pipeline/scores.js (enrolled = matched to Enrollments)
//   Where stuck     the same action lists as the Intelligence page
//   Behavior        enrolled vs open medians and objections (lib/pipeline/intel.js)
//   Lost reasons    what reps recorded when closing a deal
//   Spain activity  Ringover calls and offers by quality (sales-activity.js)
// The findings ("Fix" / "Leave as is") come from fixed rules over these numbers,
// written out in plain words; no AI writes them, so they never claim more than
// the data shows.
//
// Env: WEEKLY_REPORT_HOUR (8), WEEKLY_REPORT_EMAILS (comma list),
// WEEKLY_REPORT_SENDER (support@4geeks.com), WEEKLY_REPORT_OFF=1,
// WEEKLY_REPORT_SEND_ON_BOOT=YYYY-MM-DD[-suffix] (test send of that week, once).
// ---------------------------------------------------------------------------
const zlib = require('zlib');
const fetch = require('node-fetch');
const C = require('./classify');
const { qualityOf, createdDay, nyDay } = require('./morning-brief');

const TZ = 'America/New_York';
const DAY = 864e5;
const WEEKS = 13;
const REGIONS = ['USA', 'Spain', 'LATAM'];
const FLAG = { USA: '🇺🇸', Spain: '🇪🇸', LATAM: '🌎' };
const JUNK_SCORES = ['Invalid Traffic', 'Fake Contact Details', 'Duplicate', 'Invalid / Spam'];
const RE_ENGAGE = /timing|not now|later|price|precio|financ|money|dinero|schedule|horario|busy|tiempo|no response|no contesta|sin respuesta/i;
const PAY_TERMS = /\$\s?\d|€\s?\d|\bdue\b|deposit|registration fee|first (monthly )?payment|pago|matr[ií]cula/i;
const DEFAULT_EMAILS = 'mricigliano@4geeksacademy.com,vancieta@4geeksacademy.com';

const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10);
const dow = (d) => new Date(d + 'T12:00:00Z').getUTCDay(); // 0 Sunday
const mondayOf = (d) => addDays(d, -((dow(d) + 6) % 7));
const nyHour = (t) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(new Date(t))) % 24;
const daysBetween = (a, b) => (a && b ? Math.round((Date.parse(String(b).slice(0, 10) + 'T12:00:00Z') - Date.parse(String(a).slice(0, 10) + 'T12:00:00Z')) / DAY) : null);
const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
const median = (a) => { const v = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y); if (!v.length) return null; const m = Math.floor(v.length / 2); return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
const lostBucket = (r) => r.bucket === 'Lost - Classified' || r.bucket === 'Lost - Unclassified';

// Spain qualifies by pipeline stage. "Got an offer" = the Hub's Spain quality rule
// (soft / strong feedback, active follow-up, won, or an offer date), super soft excluded.
function spainOffer(r) {
  const s = String(r.stage || '');
  if (/super\s+soft/i.test(s)) return false;
  return C.isWon(r) || /^\s*won\b/i.test(s) || /strong\s+feedback|soft\s+feedback|seguimiento/i.test(s) || !!r.offerSentDate;
}
// Never got past the first contact stages.
const spainNotReached = (r) => /^\s*(to contact|hot leads|leads ece)/i.test(String(r.stage || ''));
const parseTime = (v) => { if (!v) return NaN; const s = String(v); return Date.parse(s.includes('T') || /Z$|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T')); };

// Spain: offers by campaign (last 4 weeks of leads) and minutes to the first touch.
function spainFunnel({ rows, week, weekEnd, intel }) {
  const from4 = addDays(week, -21);
  const recent = rows.filter((x) => x.d >= from4 && x.d <= weekEnd).map((x) => x.r);
  const by = {};
  for (const r of recent) {
    const k = String(r.campaign || '').trim() || '(no campaign)';
    const b = by[k] || (by[k] = { campaign: k, leads: 0, offers: 0, notReached: 0, won: 0 });
    b.leads++;
    if (spainOffer(r)) b.offers++;
    if (spainNotReached(r)) b.notReached++;
    if (C.isWon(r)) b.won++;
  }
  const campaigns = Object.values(by).map((b) => ({ ...b, offerPct: pct(b.offers, b.leads), notReachedPct: pct(b.notReached, b.leads) }))
    .sort((a, b) => b.leads - a.leads).slice(0, 12);
  const total = recent.length;
  const offers = recent.filter(spainOffer).length;
  const notReached = recent.filter(spainNotReached).length;

  // Minutes from the deal's creation to the first person-made note, task or email in AC.
  const touch = (list) => {
    if (!intel || !intel.firstTouchAt) return null;
    const mins = []; let read = 0; let untouched = 0;
    for (const r of list) {
      if (intel.hasRead && !intel.hasRead(r.id)) continue;
      read++;
      const c = parseTime(r.createdAt); const f = parseTime(intel.firstTouchAt(r.id));
      if (!Number.isFinite(c)) continue;
      if (!Number.isFinite(f)) { untouched++; continue; }
      mins.push(Math.max(0, Math.round((f - c) / 60000)));
    }
    const within = (m) => pct(mins.filter((x) => x <= m).length, read);
    return { leads: list.length, read, touched: mins.length, untouched, medianMinutes: median(mins), within5: within(5), within60: within(60), within1440: within(1440) };
  };
  const wk = rows.filter((x) => x.d >= week && x.d <= weekEnd).map((x) => x.r);
  const pw = rows.filter((x) => x.d >= addDays(week, -7) && x.d < week).map((x) => x.r);
  return { from: from4, to: weekEnd, total, offers, offerPct: pct(offers, total), notReached, notReachedPct: pct(notReached, total), campaigns, firstTouch: { week: touch(wk), prev: touch(pw) } };
}
const fmtMin = (m) => (m == null ? '—' : m < 60 ? `${Math.round(m)} min` : m < 2880 ? `${Math.round(m / 6) / 10} h` : `${Math.round(m / 144) / 10} days`);

// The Intelligence page's action lists (public/pipeline.js classifyRec), as of `today`.
function actionList(r, sum, today) {
  const age = daysBetween(r.date, today);
  const score = r.admissionsScore || '';
  if (C.isOpen(r)) {
    if (JUNK_SCORES.includes(score) || /^bad$|very bad/i.test(score)) return 'cleanUp';
    const g = C.stageGroup(r.stage);
    if (r.offerSentDate || g === 'f4' || g === 'f5' || PAY_TERMS.test(r.feedback || '')) return 'readyToClose';
    if (!r.assignTo) return 'unassigned';
    if (sum && sum.ballInCourt === 'rep') return 'waitingOnUs';
    if (age != null && age <= 7) return 'newToContact';
    if (['Very Good', 'Good'].includes(score)) return 'qualifiedNoOffer';
    if (age != null && age > 21) return 'goingCold';
    return 'needsQualification';
  }
  if (C.isWon(r)) return null;
  if (r.bucket === 'Lost - Unclassified') return daysBetween(r.lostDate || r.date, today) <= 60 ? 'lostNoReason' : null;
  if (r.bucket === 'Lost - Classified') {
    const recent = daysBetween(r.lostDate || r.date, today) <= 90;
    const promising = !JUNK_SCORES.includes(score) && !/bad/i.test(score);
    return recent && promising && (r.reasons || []).some((x) => RE_ENGAGE.test(x)) ? 'reEngage' : null;
  }
  return null;
}
const LIST_LABEL = {
  readyToClose: 'Ready to close (offer or payment terms sent)',
  waitingOnUs: 'Waiting on a reply from us',
  unassigned: 'No rep assigned',
  newToContact: 'New this week, no offer yet',
  qualifiedNoOffer: 'Good / Very Good, 7+ days, no offer yet',
  goingCold: 'Going cold (21+ days, not qualified)',
  needsQualification: 'Needs qualification (8–21 days)',
  cleanUp: 'Scored Bad / junk but still open',
  reEngage: 'Lost for timing, price or financing (worth re-contacting)',
  lostNoReason: 'Lost without a reason (last 60 days)',
};
const OBJ_LABEL = { price: 'Price', financing: 'Financing', timing: 'Timing', schedule: 'Schedule', job: 'Job', family: 'Family', outcomes_doubt: 'Doubts about outcomes', program_fit: 'Program fit', competitor: 'Competitor', ghosting: 'Ghosting', not_interested: 'Not interested', other: 'Other' };

function createWeeklyReport({ store, getRecords, getEnrollments = () => null, scores = null, intel = null, spainActivity = null, callClaude = null, env = process.env, log = console, fetchImpl = fetch, now = () => Date.now() }) {
  const hour = Number(env.WEEKLY_REPORT_HOUR || 8);
  const hookUrl = env.MORNING_BRIEF_WEBHOOK_URL || '';
  const hubKey = env.HUB_N8N_KEY || env.ADS_SYNC_KEY || '';
  // marketing.4geeksacademy.com has no DNS record yet (Dec 2026), so links default to the Railway address.
  const hubUrl = (env.PUBLIC_URL || 'https://4geeks-ac-dashboard-production.up.railway.app').replace(/\/$/, '');
  const emails = String(env.WEEKLY_REPORT_EMAILS || DEFAULT_EMAILS).split(',').map((s) => s.trim()).filter(Boolean);
  const sender = env.WEEKLY_REPORT_SENDER || 'support@4geeks.com';
  const brevoKey = env.BREVO_API_KEY || '';
  const status = { slack: !!(hookUrl && hubKey), email: !!(brevoKey && emails.length), off: env.WEEKLY_REPORT_OFF === '1', lastSent: null, lastError: null };

  // The week that ended most recently (Monday of it), for a New York day.
  const lastWeekOf = (day) => addDays(mondayOf(day), -7);

  async function build(week = lastWeekOf(nyDay(now()))) {
    week = mondayOf(week);
    const weekEnd = addDays(week, 6);
    const from = addDays(week, -7 * (WEEKS - 1));
    const today = nyDay(now()) < addDays(weekEnd, 1) ? nyDay(now()) : addDays(weekEnd, 1);
    const weeks = [...Array(WEEKS)].map((_, i) => addDays(from, 7 * i));
    const all = (getRecords() || []).map((r) => ({ r, d: createdDay(r) })).filter((x) => x.d && x.d >= from && x.d <= weekEnd);
    const enr = ((getEnrollments && getEnrollments()) || {}).rows || [];
    const out = { week, weekEnd, from, today, generatedAt: new Date(now()).toISOString(), regions: {} };

    for (const region of REGIONS) {
      const rows = all.filter((x) => x.r.region === region);
      const recs = rows.map((x) => x.r);
      // 1. Weekly groups: where each week's leads are today.
      const cohorts = weeks.map((w) => ({ week: w, leads: 0, enrolled: 0, open: 0, lost: 0, lostNoReason: 0 }));
      for (const { r, d } of rows) {
        const c = cohorts[Math.floor(daysBetween(from, d) / 7)];
        if (!c) continue;
        c.leads++;
        if (C.isWon(r)) c.enrolled++;
        else if (C.isOpen(r)) c.open++;
        else { c.lost++; if (r.bucket === 'Lost - Unclassified') c.lostNoReason++; }
      }
      const old = cohorts.slice(0, Math.max(0, WEEKS - 8)); // groups 8+ weeks old
      const oldLeads = old.reduce((a, c) => a + c.leads, 0);
      const oldOpen = old.reduce((a, c) => a + c.open, 0);
      const thisWeek = cohorts[cohorts.length - 1];
      const prev4 = cohorts.slice(-5, -1);
      const avg4 = prev4.length ? prev4.reduce((a, c) => a + c.leads, 0) / prev4.length : 0;
      // New leads' quality this week (same rule as the morning briefing, Spain by stage).
      const quality = { veryGood: 0, good: 0, bad: 0, junk: 0, noFeedback: 0, notScored: 0, other: 0 };
      rows.filter((x) => x.d >= week).forEach(({ r }) => { quality[qualityOf(r)]++; });

      // 2. Score → real enrollment.
      let score = null;
      if (scores) { try { score = scores.report(recs); } catch (e) { log.warn('[weekly-report] score report failed:', e.message); } }
      const byScore = Object.fromEntries(((score && score.scores) || []).map((s) => [s.score, s]));

      // 3. Where open leads are stuck (action lists) + per rep.
      const lists = {}; const repLists = {};
      for (const r of recs) {
        const k = actionList(r, intel ? intel.leadSummary(r.id) : null, today);
        if (!k) continue;
        lists[k] = (lists[k] || 0) + 1;
        const rep = r.assignTo || 'Unassigned';
        (repLists[k] || (repLists[k] = {}))[rep] = (repLists[k][rep] || 0) + 1;
      }
      const topReps = (k) => Object.entries(repLists[k] || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([rep, n]) => ({ rep, n }));

      // 4. Behavior from the conversations (AC notes, read by the Hub).
      let ins = null;
      if (intel) { try { ins = intel.insights(region, recs.map((r) => r.id)); } catch (e) { log.warn('[weekly-report] insights failed:', e.message); } }

      // 5. Lost reasons.
      const reasons = {}; let lostWithReason = 0;
      recs.filter((r) => r.bucket === 'Lost - Classified').forEach((r) => { lostWithReason++; (r.reasons || []).forEach((x) => { reasons[x] = (reasons[x] || 0) + 1; }); });
      const lostReasons = Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([reason, n]) => ({ reason, n, pct: pct(n, lostWithReason) }));

      // 6. Enrollments this week (Enrollments section, not dropped).
      const enrolledThisWeek = enr.filter((e) => e.region === region && e.status !== 'dropped' && String(e.converted || '').slice(0, 10) >= week && String(e.converted || '').slice(0, 10) <= weekEnd).length;

      out.regions[region] = {
        leads: recs.length,
        cohorts,
        oldOpenPct: pct(oldOpen, oldLeads), oldLeads, oldOpen,
        closedCount: recs.filter(lostBucket).length,
        thisWeek: { leads: thisWeek.leads, avg4: Math.round(avg4), changePct: avg4 ? Math.round(100 * (thisWeek.leads / avg4 - 1)) : null, quality },
        enrolledThisWeek,
        scores: ((score && score.scores) || []).map((s) => ({ score: s.score, leads: s.total, enrolled: s.enrolled, open: s.open, lost: s.lost, rate: s.rate == null ? null : pct(s.enrolled, s.total), medianDays: s.medianDaysToEnroll })),
        byMonth: ((score && score.cohorts) || []).map((c) => ({ month: c.month, veryGood: c.byScore['Very Good'] || null, good: c.byScore.Good || null })),
        vg: byScore['Very Good'] || null,
        good: byScore.Good || null,
        notScored: byScore['Not scored'] ? byScore['Not scored'].total : 0,
        hygiene: (score && score.hygiene) || null,
        moves: score && score.moves ? { tracked: score.moves.enrolled.tracked, up: score.moves.enrolled.up, same: score.moves.enrolled.same } : null,
        lists, listReps: Object.fromEntries(Object.keys(lists).map((k) => [k, topReps(k)])),
        insights: ins ? {
          objectionsOpen: ins.objectionsOpen || {}, objectionsWon: ins.objectionsWon || {}, compare: ins.compare || null,
          reps: (ins.reps || []).slice(0, 6), waitingOnUs: (ins.ballInCourt || {}).rep || 0,
          quiet8: ((ins.silence || {})['8-14'] || 0) + ((ins.silence || {})['15-30'] || 0) + ((ins.silence || {})['30+'] || 0),
          openQualified: (ins.qualified || {}).open || 0,
        } : null,
        lostReasons, lostWithReason,
      };
    }

    // Spain: offers by campaign and time to first touch.
    try { out.spainFunnel = spainFunnel({ rows: all.filter((x) => x.r.region === 'Spain'), week, weekEnd, intel }); } catch (e) { log.warn('[weekly-report] Spain funnel failed:', e.message); }

    // Spain calls and offers (Ringover), this week and the one before.
    if (spainActivity) {
      const one = async (a, b) => { const r = await spainActivity({ from: a, to: b }); const t = r.total || {}; const c = t.calls || {}; return { calls: c.emitidas || 0, answered: c.descuelgues || 0, pickup: c.tasaDescuelgue == null ? null : Math.round(c.tasaDescuelgue * 1000) / 10, active: c.activas || 0, offers: t.offers || {}, offersTotal: t.offersTotal || 0, won: t.ventas || 0, enrollments: t.matriculas || 0 }; };
      try { out.spainActivity = { week: await one(week, weekEnd), prev: await one(addDays(week, -7), addDays(week, -1)) }; } catch (e) { log.warn('[weekly-report] Spain activity failed:', e.message); }
    }

    const prev = await load(addDays(week, -7));
    out.findings = findings(out, prev);
    out.prevWeek = prev ? prev.week : null;
    return out;
  }

  // ---- Fixed rules → plain-language findings ----
  function findings(rep, prev) {
    const fix = []; const keep = []; const notes = {}; const ask = [];
    const p = (region) => (prev && prev.regions && prev.regions[region]) || null;
    const was = (now_, before, unit = '') => (before == null || now_ == null || before === now_ ? '' : ` (last week ${before}${unit})`);
    for (const region of REGIONS) {
      const m = rep.regions[region]; const pm = p(region); const n = (notes[region] = []);
      if (!m || !m.leads) { n.push('No leads in this period.'); continue; }
      // Leads that are never closed.
      if (m.oldOpenPct != null && m.oldLeads >= 30) {
        if (m.oldOpenPct >= 50) {
          n.push(`${m.oldOpenPct}% of the leads that came in 8 or more weeks ago are still open${was(m.oldOpenPct, pm && pm.oldOpenPct, '%')}. Those leads were never followed up to an answer or never closed.`);
          fix.push({ region, text: `Close or move the old open leads: ${m.oldOpen} leads from 8+ weeks ago are still open. Close each with a reason, so each week's numbers become real.` });
        } else if (m.oldOpenPct <= 15) {
          n.push(m.oldOpen ? `Old leads get closed: only ${m.oldOpenPct}% of leads from 8+ weeks ago are still open.` : 'Old leads get closed: none of the leads from 8+ weeks ago are still open.');
          keep.push({ region, text: `Closing leads quickly, with a reason. Each week's numbers in ${region} can be trusted.` });
        }
      }
      // The score as an early signal.
      const vg = m.vg; const gd = m.good;
      if (vg && vg.total >= 10) {
        const rate = pct(vg.enrolled, vg.total);
        if (vg.open === 0 && vg.lost === 0 && vg.enrolled === vg.total) {
          n.push(`"Very Good" is given only once a student enrolls (${vg.enrolled} of ${vg.total}), so the score can't flag good leads early.`);
          fix.push({ region, text: 'Score leads when they are qualified, not when they enroll, so "Very Good" warns us before the sale.' });
        } else {
          n.push(`Very Good leads enroll at ${rate}% (${vg.enrolled} of ${vg.total})${vg.open ? `; ${vg.open} are still open` : ''}.`);
          if (vg.open >= 10 && rate >= 10) fix.push({ region, text: `Work the ${vg.open} open Very Good leads first: ${rate}% of Very Good leads enroll${vg.medianDaysToEnroll != null ? `, a median of ${vg.medianDaysToEnroll} ${vg.medianDaysToEnroll === 1 ? 'day' : 'days'} after coming in` : ''}.` });
          if (rate >= 15 && vg.total >= 30) keep.push({ region, text: `The Very Good qualification: ${rate}% of those leads enroll. It's the clearest early signal.` });
        }
      }
      if (gd && gd.total >= 50) {
        const rate = pct(gd.enrolled, gd.total);
        if (rate < 3) {
          n.push(`Good leads rarely enroll: ${gd.enrolled} of ${gd.total} (${rate}%).`);
          fix.push({ region, text: `Review what counts as "Good" (${rate}% enroll). Good leads are also sent to Google Ads and Meta as a quality signal.` });
        }
      }
      if (m.notScored && m.leads && m.notScored / m.leads > 0.6) n.push(`${m.notScored} of ${m.leads} leads have no score, so quality here can only be read from pipeline stages.`);
      // Where they are stuck.
      const L = m.lists;
      if ((L.waitingOnUs || 0) >= 20) {
        const r0 = (m.listReps.waitingOnUs || [])[0];
        fix.push({ region, text: `Reply to the ${L.waitingOnUs} leads waiting on us${was(L.waitingOnUs, pm && pm.lists && pm.lists.waitingOnUs)}${r0 ? ` (${r0.n} with ${r0.rep})` : ''}. They asked something and got no answer.` });
      }
      if ((L.cleanUp || 0) >= 50) fix.push({ region, text: `Close the ${L.cleanUp} open leads scored Bad or junk, each with a reason.` });
      if ((L.qualifiedNoOffer || 0) >= 20) fix.push({ region, text: `Send the offer to the ${L.qualifiedNoOffer} Good / Very Good leads that have waited 7+ days without one.` });
      if ((L.reEngage || 0) >= 30) fix.push({ region, text: `Re-contact the ${L.reEngage} leads lost for timing, price or financing in the last 90 days.` });
      // One rep holding most qualified leads.
      const reps = (m.insights && m.insights.reps) || [];
      const totalQ = reps.reduce((a, r) => a + r.openQualified, 0);
      if (reps[0] && totalQ >= 40 && reps[0].openQualified / totalQ >= 0.5 && reps[0].quiet7 / reps[0].openQualified >= 0.5) {
        n.push(`${reps[0].rep} holds ${reps[0].openQualified} of ${totalQ} open qualified leads, and ${reps[0].quiet7} of them have had no touch in 7+ days.`);
        fix.push({ region, text: `Rebalance ${reps[0].rep}'s queue: too many qualified leads for one person to follow up.` });
      }
      // Lost reasons.
      const lr = Object.fromEntries(m.lostReasons.map((x) => [x.reason.toLowerCase(), x]));
      const noAnswer = Object.values(lr).find((x) => /answer|contesta/i.test(x.reason));
      if (noAnswer && noAnswer.pct >= 50) n.push(`${noAnswer.pct}% of lost deals never answered the phone or email.`);
      const afterOffer = Object.values(lr).find((x) => /after offer/i.test(x.reason));
      if (afterOffer && afterOffer.pct >= 5) {
        n.push(`${afterOffer.n} deals were lost as "missing after offer" (${afterOffer.pct}% of lost deals).`);
        fix.push({ region, text: `Follow up offers before they go silent: ${afterOffer.n} deals were lost after receiving one.` });
      }
      const dup = Object.values(lr).find((x) => /duplicat/i.test(x.reason));
      if (dup && dup.pct >= 8) fix.push({ region, text: `Stop duplicate deals at the source: ${dup.n} lost deals were duplicates (${dup.pct}%).` });
      if (m.closedCount < 0.1 * m.leads && m.leads >= 100) n.push(`Only ${m.closedCount} of ${m.leads} deals were closed as lost, so loss reasons say little here.`);
      // Speed to first touch.
      const cmp = m.insights && m.insights.compare;
      if (cmp && cmp.won && cmp.won.n >= 5 && cmp.won.firstTouchHours != null && cmp.won.firstTouchHours <= 24) keep.push({ region, text: `Fast first touch on the leads that enroll (median ${Math.round(cmp.won.firstTouchHours)} hours).` });
      // Volume change: not this report's subject, only worth a question.
      if (m.thisWeek.changePct != null && m.thisWeek.avg4 >= 20 && Math.abs(m.thisWeek.changePct) >= 40) ask.push({ region, text: `${m.thisWeek.leads} new leads this week vs a 4-week average of ${m.thisWeek.avg4} (${m.thisWeek.changePct > 0 ? '+' : ''}${m.thisWeek.changePct}%). Worth asking what changed.` });
      // Data.
      if (m.hygiene && m.hygiene.enrolledNotWonInAC) fix.push({ region, text: `Mark ${m.hygiene.enrolledNotWonInAC} enrolled ${m.hygiene.enrolledNotWonInAC === 1 ? 'student' : 'students'} as Won in ActiveCampaign.` });
    }
    const s = rep.spainActivity;
    if (s && s.week) {
      const w = s.week; const pw = s.prev;
      if (w.pickup != null && w.pickup >= 50 && w.calls >= 100) keep.push({ region: 'Spain', text: `The call rhythm: ${w.calls} calls this week, ${w.pickup}% picked up.` });
      const strong = (w.offers || {}).strong || 0;
      if (w.offersTotal >= 10 && strong / w.offersTotal < 0.2) (notes.Spain || []).push(`${w.offersTotal} offers this week${pw ? ` (last week ${pw.offersTotal})` : ''}, ${strong ? `only ${strong}` : 'none'} to strong-feedback leads.`);
    }
    const sf = rep.spainFunnel;
    if (sf) {
      const ft = sf.firstTouch && sf.firstTouch.week;
      if (ft && ft.read >= 10) {
        const was = sf.firstTouch.prev && sf.firstTouch.prev.read >= 10 ? ` (last week ${fmtMin(sf.firstTouch.prev.medianMinutes)})` : '';
        (notes.Spain || []).unshift(`First touch: median ${fmtMin(ft.medianMinutes)}${was}; ${ft.within5 ?? 0}% within 5 minutes, ${ft.untouched} not touched yet.`);
        if ((ft.within5 ?? 0) < 50) fix.push({ region: 'Spain', text: `Call new leads within 5 minutes: only ${ft.within5 ?? 0}% got a first touch that fast this week (median ${fmtMin(ft.medianMinutes)}).` });
        else keep.push({ region: 'Spain', text: `Speed to lead: ${ft.within5}% of new leads touched within 5 minutes.` });
      }
      if (sf.total >= 50 && sf.notReachedPct >= 40) fix.push({ region: 'Spain', text: `${sf.notReachedPct}% of the last 4 weeks' leads never got past "To Contact" or "HOT LEADS". Work them before buying more leads.` });
      const weak = sf.campaigns.filter((c) => c.campaign !== '(no campaign)' && c.leads >= 30 && (c.offerPct ?? 0) < 10);
      weak.slice(0, 2).forEach((c) => fix.push({ region: 'Spain', text: `Review campaign ${c.campaign}: ${c.leads} leads in 4 weeks, only ${c.offerPct ?? 0}% reached an offer.` }));
    }
    return { notes, fix, keep, ask };
  }

  // ---- Storage ----
  async function save(rep) {
    if (!store) return;
    await store.putBlob(`weekly-report-${rep.week}`, zlib.gzipSync(Buffer.from(JSON.stringify(rep))), { week: rep.week, generatedAt: rep.generatedAt });
    let idx = [];
    try { const b = await store.getBlob('weekly-report-index'); if (b && b.data) idx = JSON.parse(b.data.toString('utf8')); } catch (e) { /* first one */ }
    if (!idx.includes(rep.week)) idx.push(rep.week);
    idx.sort();
    await store.putBlob('weekly-report-index', Buffer.from(JSON.stringify(idx)), { n: idx.length });
  }
  async function load(week) {
    if (!store) return null;
    try { const b = await store.getBlob(`weekly-report-${week}`); return b && b.data ? JSON.parse(zlib.gunzipSync(b.data).toString('utf8')) : null; } catch (e) { return null; }
  }
  async function weeks() {
    if (!store) return [];
    try { const b = await store.getBlob('weekly-report-index'); return b && b.data ? JSON.parse(b.data.toString('utf8')) : []; } catch (e) { return []; }
  }

  // ---- Delivery ----
  // The report lives in the Hub: Intelligence → Weekly report.
  const link = (week) => `${hubUrl}/?view=recommendations&tab=weekly&week=${week}`;
  const fmtWeek = (w) => { const f = (d) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(new Date(d + 'T12:00:00Z')); return `${f(w)} – ${f(addDays(w, 6))}`; };

  function slackText(rep) {
    const F = rep.findings;
    const lines = [`*Weekly lead quality & behavior · week of ${fmtWeek(rep.week)}*`, '_What happens to leads after they come in (not volume or sources)._'];
    for (const region of REGIONS) {
      const m = rep.regions[region]; if (!m) continue;
      lines.push('', `${FLAG[region]} *${region}*`);
      (F.notes[region] || []).slice(0, 3).forEach((t) => lines.push(`      • ${t}`));
    }
    // The top fixes of each market (rules run in order of weight), so no market is crowded out.
    const top = (arr, n) => REGIONS.flatMap((r) => arr.filter((x) => x.region === r).slice(0, n));
    if (F.fix.length) { lines.push('', '*Fix this week*'); top(F.fix, 3).forEach((x) => lines.push(`      • ${FLAG[x.region] || ''} ${x.text}`)); }
    if (F.keep.length) { lines.push('', '*Leave as is*'); top(F.keep, 2).forEach((x) => lines.push(`      • ${FLAG[x.region] || ''} ${x.text}`)); }
    lines.push('', `<${link(rep.week)}|Open the full report> _(Marketing Hub login)_`);
    return lines.join('\n');
  }

  let pending = null;
  async function postSlack(rep) {
    if (!status.slack) throw new Error('MORNING_BRIEF_WEBHOOK_URL / hub key not set');
    pending = `weekly-${rep.week}`;
    try {
      const res = await fetchImpl(hookUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-key': hubKey }, body: JSON.stringify({ day: pending, kind: 'weekly', text: slackText(rep) }) });
      if (!res.ok) throw new Error(`n8n answered ${res.status}`);
    } finally { setTimeout(() => { pending = null; }, 120000).unref(); }
  }
  const isPending = (day) => !!pending && pending === day;

  async function sendEmail(rep) {
    if (!status.email) throw new Error('BREVO_API_KEY or WEEKLY_REPORT_EMAILS not set');
    const res = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': brevoKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: '4Geeks Marketing Hub', email: sender },
        to: emails.map((email) => ({ email })),
        subject: `Lead quality & behavior · week of ${fmtWeek(rep.week)}`,
        htmlContent: emailHtml(rep),
        tags: ['weekly-lead-report'],
      }),
    });
    if (!res.ok) throw new Error(`Brevo answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }

  async function send(week, { slack = true, email = true } = {}) {
    const rep = await build(week);
    await save(rep);
    const errors = [];
    if (slack) { try { await postSlack(rep); } catch (e) { errors.push(`Slack: ${e.message}`); } }
    if (email) { try { await sendEmail(rep); } catch (e) { errors.push(`Email: ${e.message}`); } }
    status.lastSent = { week: rep.week, at: new Date(now()).toISOString(), errors };
    status.lastError = errors.length ? errors.join(' · ') : null;
    try { if (store) await store.putBlob('weekly-report-last', Buffer.from(JSON.stringify(status.lastSent)), status.lastSent); } catch (e) { /* best effort */ }
    log.log(`[weekly-report] week ${rep.week} saved${errors.length ? `; ${errors.join(' · ')}` : ', posted and emailed'}`);
    return { week: rep.week, link: link(rep.week), errors };
  }

  function start() {
    if (status.off) { log.log('[weekly-report] off (WEEKLY_REPORT_OFF=1)'); return; }
    log.log(`[weekly-report] on, Mondays ${hour}:00 New York (Slack ${status.slack ? 'on' : 'off'}, email ${status.email ? `to ${emails.length}` : 'off'})`);
    (async () => { try { const b = store && await store.getBlob('weekly-report-last'); if (b && b.data) status.lastSent = JSON.parse(b.data.toString('utf8')); } catch (e) { /* none yet */ } })();
    const bootRaw = String(env.WEEKLY_REPORT_SEND_ON_BOOT || '').trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(bootRaw)) {
      const tryBoot = async () => {
        if (!getRecords()) return setTimeout(tryBoot, 60 * 1000).unref();
        const mark = `weekly-report-boot-${bootRaw}`;
        try {
          if (store && await store.getBlob(mark)) return;
          await send(bootRaw.slice(0, 10));
          if (store) await store.putBlob(mark, Buffer.from(new Date(now()).toISOString()), {});
        } catch (e) { log.warn('[weekly-report] test send failed:', e.message); }
      };
      setTimeout(tryBoot, 120 * 1000).unref(); // after the score snapshots and enrollments have loaded
    }
    setInterval(async () => {
      const t = now(); const day = nyDay(t);
      if (dow(day) !== 1 || nyHour(t) !== hour || pending) return;
      const week = lastWeekOf(day);
      if (status.lastSent && status.lastSent.week === week) return;
      if (!getRecords()) return; // data still loading: next minute
      try { await send(week); } catch (e) { status.lastError = e.message; log.warn('[weekly-report] failed:', e.message); }
    }, 60 * 1000).unref();
  }

  // ---- Questions about a report ----
  // The leads behind the lists a reader is likely to ask about, as they are NOW
  // (the report itself is the saved snapshot of the week).
  const shortName = (n) => { const p = String(n || '').trim().split(/\s+/).filter(Boolean); return p.length ? [p[0], ...p.slice(1).map((x) => x[0] + '.')].join(' ') : null; };
  function leadsNow() {
    const today = nyDay(now());
    const out = {};
    for (const region of REGIONS) {
      const rows = [];
      for (const r of (getRecords() || [])) {
        if (r.region !== region || !C.isOpen(r)) continue;
        const sum = intel ? intel.leadSummary(r.id) : null;
        const list = actionList(r, sum, today);
        const vg = r.admissionsScore === 'Very Good';
        if (!vg && !['waitingOnUs', 'readyToClose', 'qualifiedNoOffer'].includes(list)) continue;
        rows.push({
          id: r.id, name: shortName(r.name), rep: r.assignTo || null, score: r.admissionsScore || null, stage: r.stage || null,
          daysOld: daysBetween(r.date, today), list, offerSent: r.offerSentDate || null, course: r.course || null,
          ballInCourt: sum ? sum.ballInCourt : null, intent: sum ? sum.intent : null, objections: sum ? sum.objections : [],
          daysSinceLastTouch: sum && sum.metrics ? sum.metrics.daysSinceLastTouch : null,
          next: sum && sum.next ? sum.next.type : null, summary: sum && sum.summary ? String(sum.summary).slice(0, 220) : null,
        });
      }
      const rank = { readyToClose: 0, waitingOnUs: 1, qualifiedNoOffer: 2 };
      out[region] = rows.sort((a, b) => ((b.score === 'Very Good') - (a.score === 'Very Good')) || ((rank[a.list] ?? 3) - (rank[b.list] ?? 3)) || ((b.intent || 0) - (a.intent || 0))).slice(0, 60);
    }
    return out;
  }

  const ASK_SYSTEM = `You answer questions from the 4Geeks team about their weekly "Lead quality & behavior" report (USA, Spain, LATAM).
You get the saved report as JSON (regions, weekly cohorts, score vs enrollment, action lists, objections, lost reasons, Spain calls, and the findings it printed) and, separately, a list of open leads as they are right now.
Rules:
- Answer only from that data. Every number you give must come from it. If the data does not answer the question, say so plainly and say what would answer it.
- Say when a number is from the saved week and when it is from the current leads list.
- Name leads by their short name and id, and their rep. Never invent a lead, a reason or a cause; when you explain a "why", say it is a reading of the numbers.
- Answer in the language of the question. Be brief and concrete: lead with the answer, then the few numbers behind it. Plain text with short dashes for lists, no tables, no headings.
- Definitions: "enrolled" in score tables = matched to the Enrollments section; in weekly cohorts = Won stage in ActiveCampaign. Spain qualifies leads by pipeline stage, not by score.
- spainFunnel: Spain leads of the last 4 weeks by campaign (campaign ids as stored in AC), with how many reached an offer and how many never got past To Contact / HOT LEADS, plus minutes from deal creation to the first note, task or email a person wrote in AC (calls without a note are not seen).`;

  async function ask({ week, question, history = [] }) {
    if (!callClaude) throw Object.assign(new Error('AI is not configured on the server'), { status: 500 });
    const q = String(question || '').trim().slice(0, 1000);
    if (!q) throw Object.assign(new Error('Write a question'), { status: 400 });
    const saved = await load(week);
    const rep = saved || (getRecords() ? await build(week) : null);
    if (!rep) throw Object.assign(new Error('Data still loading'), { status: 503 });
    const data = { report: rep, openLeadsNow: { asOf: nyDay(now()), note: 'Open leads that are Very Good, ready to close, waiting on us, or Good/Very Good without an offer; top 60 per market.', byRegion: leadsNow() } };
    const turns = (Array.isArray(history) ? history : []).slice(-6)
      .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && h.content)
      .map((h) => ({ role: h.role, content: String(h.content).slice(0, 4000) }));
    const messages = [{ role: 'user', content: `DATA (JSON):\n${JSON.stringify(data)}` }, { role: 'assistant', content: 'I have the report and the current leads. What would you like to know?' }, ...turns, { role: 'user', content: q }];
    const out = await callClaude({ system: ASK_SYSTEM, messages, maxTokens: 6000, raw: true });
    const answer = String((out && typeof out === 'object' ? out.text : out) || '').trim();
    if (!answer) {
      const why = out && out.stopReason ? ` (${out.stopReason})` : '';
      log.warn(`[weekly-report] empty answer${why} for: ${q.slice(0, 120)}`);
      throw Object.assign(new Error(`No answer came back${why}. Try asking it another way.`), { status: 502 });
    }
    return { week: rep.week, saved: !!saved, answer };
  }

  return { start, build, save, load, weeks, send, ask, leadsNow, slackText, emailHtml: (r) => emailHtml(r), pageHtml: (r) => pageHtml(r), isPending, lastWeekOf, status: () => ({ ...status, hour, tz: TZ, emails }) };

  // ---- HTML ----
  function emailHtml(rep) {
    const F = rep.findings;
    const li = (arr) => arr.map((x) => `<li style="margin:0 0 6px">${x.region ? `<b>${esc(x.region)}:</b> ` : ''}${esc(x.text)}</li>`).join('');
    const regions = REGIONS.map((region) => `<h3 style="margin:18px 0 6px;font-size:15px;color:#0E1B2C">${esc(region)}</h3><ul style="margin:0;padding-left:18px;color:#333;font-size:14px;line-height:1.5">${(F.notes[region] || []).map((t) => `<li style="margin:0 0 5px">${esc(t)}</li>`).join('')}</ul>`).join('');
    return `<!doctype html><html><body style="margin:0;background:#F5F7FA;font-family:Inter,Arial,sans-serif;color:#0B0B0F">
<div style="max-width:640px;margin:0 auto;padding:24px">
<div style="background:#fff;border:1px solid #E3E8EF;border-radius:12px;padding:24px">
<div style="display:inline-block;background:#F5B93E;color:#0B0B0F;font-weight:800;font-size:11px;letter-spacing:.1em;text-transform:uppercase;border-radius:999px;padding:4px 10px">Weekly report</div>
<h1 style="font-size:22px;margin:12px 0 4px">Lead quality &amp; behavior</h1>
<p style="margin:0 0 4px;color:#555;font-size:13px">Week of ${esc(fmtWeek(rep.week))} · USA, Spain and LATAM · what happens to leads after they come in.</p>
${regions}
${F.fix.length ? `<h3 style="margin:22px 0 6px;font-size:15px">Fix this week</h3><ul style="margin:0;padding-left:18px;font-size:14px;line-height:1.5;border-left:3px solid #F5B93E">${li(F.fix)}</ul>` : ''}
${F.keep.length ? `<h3 style="margin:18px 0 6px;font-size:15px">Leave as is</h3><ul style="margin:0;padding-left:18px;font-size:14px;line-height:1.5">${li(F.keep)}</ul>` : ''}
${F.ask.length ? `<h3 style="margin:18px 0 6px;font-size:15px">Worth asking</h3><ul style="margin:0;padding-left:18px;font-size:14px;line-height:1.5">${li(F.ask)}</ul>` : ''}
<p style="margin:24px 0 0"><a href="${esc(link(rep.week))}" style="display:inline-block;background:#2381FF;color:#fff;text-decoration:none;font-weight:700;padding:10px 16px;border-radius:8px">Open the full report</a></p>
<p style="margin:10px 0 0;color:#8A93A0;font-size:12px">Opens in the Marketing Hub (login required). Leads created in the 13 weeks up to ${esc(rep.weekEnd)}, as of ${esc(rep.today)}.</p>
</div></div></body></html>`;
  }

  function pageHtml(rep) {
    const F = rep.findings;
    const num = (v) => (v == null ? '—' : typeof v === 'number' ? v.toLocaleString('en-US') : esc(v));
    const pc = (v) => (v == null ? '—' : `${v}%`);
    const cohortSvg = (cs) => {
      const W = 520, H = 170, l = 30, b = 22, bw = (W - l) / cs.length;
      let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Each week's leads by status today">`;
      [0, 50, 100].forEach((y) => { const yy = (H - b) - (H - b - 6) * y / 100; s += `<line x1="${l}" x2="${W}" y1="${yy}" y2="${yy}" stroke="#E3E8EF"/><text x="${l - 4}" y="${yy + 3}" text-anchor="end" font-size="9" fill="#8A93A0">${y}%</text>`; });
      cs.forEach((c, i) => {
        const x = l + i * bw + 2; const w = bw - 4; let acc = 0;
        [['enrolled', '#2381FF'], ['open', '#F5B93E'], ['lost', '#C9D1DC']].forEach(([k, col]) => {
          const v = c.leads ? (100 * c[k]) / c.leads : 0; const y0 = (H - b) - (H - b - 6) * acc / 100; const y1 = (H - b) - (H - b - 6) * (acc + v) / 100;
          if (v > 0) s += `<rect x="${x}" y="${y1}" width="${w}" height="${y0 - y1}" fill="${col}"><title>${esc(c.week)}: ${c.leads} leads · ${c.enrolled} enrolled · ${c.open} open · ${c.lost} lost</title></rect>`;
          acc += v;
        });
        if (i % 3 === 0) s += `<text x="${x + w / 2}" y="${H - 6}" text-anchor="middle" font-size="9" fill="#8A93A0">${esc(c.week.slice(5))}</text>`;
      });
      return s + '</svg>';
    };
    const bars = (rows) => { const max = Math.max(1, ...rows.map((r) => r.n)); return rows.map((r) => `<div class="bar"><span>${esc(r.label)}</span><i style="width:${Math.max(2, (70 * r.n) / max)}%"></i><b>${num(r.n)}</b></div>`).join('') || '<p class="muted">Nothing recorded.</p>'; };
    const region = (name) => {
      const m = rep.regions[name]; if (!m) return '';
      const ins = m.insights; const cmp = ins && ins.compare;
      const obj = ins ? Object.entries(ins.objectionsOpen).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => ({ label: `${OBJ_LABEL[k] || k}${ins.objectionsWon[k] ? ` (also raised by ${ins.objectionsWon[k]} enrolled)` : ''}`, n })) : [];
      const listRows = Object.keys(LIST_LABEL).filter((k) => m.lists[k]).map((k) => `<tr><td>${esc(LIST_LABEL[k])}</td><td>${num(m.lists[k])}</td><td class="muted">${(m.listReps[k] || []).map((x) => `${esc(x.rep)} ${x.n}`).join(' · ')}</td></tr>`).join('');
      const q = m.thisWeek.quality;
      return `<section class="card" id="${esc(name.toLowerCase())}">
<h2>${esc(name)}</h2>
<ul class="notes">${(F.notes[name] || []).map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
<div class="kpis">
<div><b>${num(m.thisWeek.leads)}</b><span>new leads this week (4-wk avg ${num(m.thisWeek.avg4)})</span></div>
<div><b>${num(q.veryGood + q.good)}</b><span>of them Good / Very Good so far</span></div>
<div><b>${num(m.enrolledThisWeek)}</b><span>enrollments this week</span></div>
<div><b>${pc(m.oldOpenPct)}</b><span>of leads 8+ weeks old still open</span></div>
</div>
<h3>Each week's leads, followed to today</h3>
<p class="muted">Blue enrolled (Won in AC) · yellow still open · grey lost. Older weeks should be mostly closed.</p>
${cohortSvg(m.cohorts)}
<h3>Does the score predict enrollment?</h3>
<p class="muted">Enrolled = matched to the Enrollments section, not just the Won stage.</p>
<div class="tw"><table><thead><tr><th>Score</th><th>Leads</th><th>Enrolled</th><th>%</th><th>Still open</th><th>Lost</th><th>Median days to enroll</th></tr></thead><tbody>
${m.scores.map((s) => `<tr><td>${esc(s.score)}</td><td>${num(s.leads)}</td><td>${num(s.enrolled)}</td><td>${pc(s.rate)}</td><td>${num(s.open)}</td><td>${num(s.lost)}</td><td>${num(s.medianDays)}</td></tr>`).join('')}
</tbody></table></div>
${m.byMonth.length ? `<p class="muted" style="margin-top:8px">By month the lead came in (enrolled / leads): ${m.byMonth.map((c) => `${esc(c.month)} · VG ${c.veryGood ? `${c.veryGood.enrolled}/${c.veryGood.total}` : '—'} · Good ${c.good ? `${c.good.enrolled}/${c.good.total}` : '—'}`).join(' &nbsp;|&nbsp; ')}</p>` : ''}
<h3>Where open leads are stuck</h3>
<div class="tw"><table><thead><tr><th>List</th><th>Leads</th><th>Top reps</th></tr></thead><tbody>${listRows || '<tr><td colspan="3" class="muted">Nothing here.</td></tr>'}</tbody></table></div>
${cmp ? `<h3>What enrolled leads did differently (medians)</h3>
<div class="tw"><table><thead><tr><th></th><th>Enrolled (${num(cmp.won.n)})</th><th>Still open (${num(cmp.open.n)})</th></tr></thead><tbody>
<tr><td>Hours to first touch</td><td>${num(cmp.won.firstTouchHours == null ? null : Math.round(cmp.won.firstTouchHours))}</td><td>${num(cmp.open.firstTouchHours == null ? null : Math.round(cmp.open.firstTouchHours))}</td></tr>
<tr><td>Touches</td><td>${num(cmp.won.touches)}</td><td>${num(cmp.open.touches)}</td></tr>
<tr><td>Notes written</td><td>${num(cmp.won.notes)}</td><td>${num(cmp.open.notes)}</td></tr>
<tr><td>Days since last touch</td><td>—</td><td>${num(cmp.open.daysSinceLastTouch)}</td></tr>
</tbody></table></div>` : ''}
<div class="two">
<div><h3>Why open qualified leads stop (AC notes)</h3>${bars(obj)}</div>
<div><h3>Why deals were lost</h3>${bars(m.lostReasons.map((x) => ({ label: `${x.reason} (${x.pct}%)`, n: x.n })))}</div>
</div>
${ins && ins.reps.length ? `<h3>Qualified leads per rep</h3><div class="tw"><table><thead><tr><th>Rep</th><th>Open qualified</th><th>Waiting on us</th><th>No touch 7+ days</th></tr></thead><tbody>${ins.reps.map((r) => `<tr><td>${esc(r.rep)}</td><td>${num(r.openQualified)}</td><td>${num(r.waitingOnUs)}</td><td>${num(r.quiet7)}</td></tr>`).join('')}</tbody></table></div>` : ''}
</section>`;
    };
    const sa = rep.spainActivity;
    const spain = sa ? `<section class="card"><h2>Spain calls and offers</h2><div class="tw"><table><thead><tr><th></th><th>This week</th><th>Last week</th></tr></thead><tbody>
<tr><td>Calls made</td><td>${num(sa.week.calls)}</td><td>${num(sa.prev.calls)}</td></tr>
<tr><td>Picked up</td><td>${pc(sa.week.pickup)}</td><td>${pc(sa.prev.pickup)}</td></tr>
<tr><td>Active conversations (&gt;15 s)</td><td>${num(sa.week.active)}</td><td>${num(sa.prev.active)}</td></tr>
<tr><td>Offers (strong / soft / super soft)</td><td>${num(sa.week.offersTotal)} (${num(sa.week.offers.strong || 0)} / ${num(sa.week.offers.soft || 0)} / ${num(sa.week.offers.supersoft || 0)})</td><td>${num(sa.prev.offersTotal)} (${num(sa.prev.offers.strong || 0)} / ${num(sa.prev.offers.soft || 0)} / ${num(sa.prev.offers.supersoft || 0)})</td></tr>
<tr><td>Won in AC</td><td>${num(sa.week.won)}</td><td>${num(sa.prev.won)}</td></tr>
</tbody></table></div></section>` : '';
    const sf = rep.spainFunnel;
    const ftRow = (label, k, f) => `<tr><td>${label}</td><td>${f(sf.firstTouch.week && sf.firstTouch.week[k])}</td><td>${f(sf.firstTouch.prev && sf.firstTouch.prev[k])}</td></tr>`;
    const spainFunnelHtml = sf ? `<section class="card" id="spain-funnel"><h2>Spain: offers by campaign and time to first touch</h2>
<p class="muted">Leads created ${esc(sf.from)} – ${esc(sf.to)} (4 weeks). "Offer" = soft / strong feedback, active follow-up, won or an offer date (super soft does not count). "Not reached" = still or last in "To Contact", "HOT LEADS" or "Leads ECE".</p>
<div class="kpis">
<div><b>${num(sf.total)}</b><span>leads in 4 weeks</span></div>
<div><b>${pc(sf.offerPct)}</b><span>reached an offer (${num(sf.offers)})</span></div>
<div><b>${pc(sf.notReachedPct)}</b><span>never got past the first contact stages</span></div>
</div>
<h3>By campaign</h3>
<div class="tw"><table><thead><tr><th>Campaign</th><th>Leads</th><th>Offer</th><th>% offer</th><th>% not reached</th><th>Won</th></tr></thead><tbody>
${sf.campaigns.map((c) => `<tr><td>${esc(c.campaign)}</td><td>${num(c.leads)}</td><td>${num(c.offers)}</td><td>${pc(c.offerPct)}</td><td>${pc(c.notReachedPct)}</td><td>${num(c.won)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No leads.</td></tr>'}
</tbody></table></div>
${sf.firstTouch.week ? `<h3>Time to first touch</h3>
<p class="muted">From the deal's creation in AC to the first note, task or email a person wrote there. Calls that leave no note in AC are not seen, and only leads the Hub has read are counted.</p>
<div class="tw"><table><thead><tr><th></th><th>This week's leads</th><th>Last week's leads</th></tr></thead><tbody>
${ftRow('Leads read by the Hub', 'read', num)}
${ftRow('Median time to first touch', 'medianMinutes', fmtMin)}
${ftRow('Touched within 5 minutes', 'within5', pc)}
${ftRow('Touched within 1 hour', 'within60', pc)}
${ftRow('Touched within 24 hours', 'within1440', pc)}
${ftRow('Not touched yet', 'untouched', num)}
</tbody></table></div>` : ''}
</section>` : '';
    const li = (arr) => arr.map((x) => `<li><b>${esc(x.region)}:</b> ${esc(x.text)}</li>`).join('');
    return `<style>
.wr{max-width:1080px;margin:0 auto;padding:28px 20px 60px;font-family:Inter,system-ui,sans-serif;color:#0B0B0F;line-height:1.45}
.wr .tag{display:inline-block;background:#F5B93E;color:#0B0B0F;font-weight:800;font-size:11px;letter-spacing:.1em;text-transform:uppercase;border-radius:999px;padding:4px 10px}
.wr h1{font-size:28px;margin:10px 0 4px}.wr h2{font-size:20px;margin:0 0 10px;color:#0E1B2C}.wr h3{font-size:14px;margin:18px 0 6px}
.wr .muted{color:#6B7684;font-size:12.5px;margin:2px 0 6px}
.wr .card{background:#fff;border:1px solid #E3E8EF;border-radius:14px;padding:20px;margin:16px 0}
.wr .actions{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px}
.wr .fix{border-left:4px solid #F5B93E}.wr .keep{border-left:4px solid #2381FF}
.wr ul{padding-left:18px;margin:6px 0}.wr li{margin:0 0 6px}
.wr .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin:12px 0}
.wr .kpis div{background:#EFF6FF;border-radius:10px;padding:10px 12px}.wr .kpis b{display:block;font-size:22px;color:#0E1B2C}.wr .kpis span{font-size:12px;color:#4A5563}
.wr .tw{overflow-x:auto}.wr table{border-collapse:collapse;width:100%;font-size:13px;font-variant-numeric:tabular-nums}
.wr th,.wr td{text-align:right;padding:6px 8px;border-bottom:1px solid #EEF1F5}.wr th:first-child,.wr td:first-child{text-align:left}.wr th{background:#EFF6FF;font-size:12px}
.wr .two{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:18px}
.wr .bar{display:grid;grid-template-columns:minmax(120px,1.3fr) 1fr auto;gap:8px;align-items:center;font-size:12.5px;margin:4px 0}
.wr .bar i{display:block;height:10px;background:#2381FF;border-radius:3px}.wr .bar b{font-variant-numeric:tabular-nums}
.wr nav a{margin-right:12px;color:#2381FF;text-decoration:none;font-weight:600;font-size:13px}
.wr details{font-size:12.5px;color:#4A5563}
</style>
<div class="wr">
<span class="tag">Weekly report</span>
<h1>Lead quality &amp; behavior</h1>
<p class="muted">Week of ${esc(fmtWeek(rep.week))} · leads created in the 13 weeks up to ${esc(rep.weekEnd)}, followed to ${esc(rep.today)}. Complements the report on volume, spend and sources.</p>
<nav>${REGIONS.map((r) => `<a href="#${r.toLowerCase()}">${r}</a>`).join('')}<a href="#actions">Fix / leave as is</a></nav>
<div class="actions" id="actions">
<section class="card fix"><h2>Fix this week</h2><ul>${li(F.fix) || '<li>Nothing urgent this week.</li>'}</ul></section>
<section class="card keep"><h2>Leave as is</h2><ul>${li(F.keep) || '<li>—</li>'}</ul>${F.ask.length ? `<h3>Worth asking</h3><ul>${li(F.ask)}</ul>` : ''}</section>
</div>
${REGIONS.map(region).join('')}
${spainFunnelHtml}
${spain}
<details class="card"><summary><b>How to read this report</b></summary><ul>
<li>Weekly groups: deals created each week (New York time) and where they are today. "Enrolled" there is the Won stage in ActiveCampaign.</li>
<li>Score tables: "Enrolled" is matched to the Enrollments section (USA attribution sheet, Spain/LATAM won deals), so the two can differ.</li>
<li>Score history is only kept since Oct 23, 2026. Spain qualifies leads by pipeline stage (strong / soft / super soft), so its score section says little.</li>
<li>Objections, first touch and touches come from the Hub's reading of AC notes; only conversations the Hub has read are counted.</li>
<li>The findings come from fixed rules over these numbers (for example: 50%+ of 8-week-old leads still open, fewer than 3% of Good leads enrolling). No AI writes them.</li>
</ul></details>
</div>`;
  }
}

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

module.exports = { createWeeklyReport, actionList, mondayOf };
