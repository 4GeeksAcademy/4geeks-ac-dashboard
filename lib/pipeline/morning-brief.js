'use strict';
// ---------------------------------------------------------------------------
// Morning briefing (all markets): every day at 07:00 New York the Hub posts
// YESTERDAY's numbers for USA, Spain and LATAM to MORNING_BRIEF_WEBHOOK_URL
// (n8n "Morning leads briefing → Slack"), once per day.
//
// Per market, for yesterday (a New York calendar day):
//   Leads        deals created that day (duplicates "DUP -" left out, counted apart)
//   Quality      the same rule the Google/Meta sync uses (ads-sync qualify):
//                Very Good / Good from the rep's Admission Code Test Score, and in
//                Spain also from the stage (Strong feedback or Won = Very Good,
//                offer sent / Soft feedback = Good, Super soft never qualifies).
//                The rest by their score: Bad, Junk, No Feedback, not scored yet.
//                It is the quality those leads have NOW (07:00), so many of
//                yesterday's leads are still "not scored yet".
//   Strong fb.   Spain only: offers sent that day by feedback stage (Strong / Soft /
//                Super soft), from the Spain sales-activity report (Madrid day).
//   Enrollments  the Enrollments section's rows converted that day (not dropped).
//   Ad spend     from 4Geeks Center (the same source as the Ads page): that day's
//                spend and the month-to-date spend (1st of that day's month → that
//                day), in the market's currency (Spain EUR, USA/LATAM USD), plus
//                cost per lead and per Good/Very Good lead for the day.
// Plus the 7-day daily average of leads, for context.
//
// Env: MORNING_BRIEF_WEBHOOK_URL (on/off), MORNING_BRIEF_HOUR (default 7, New York),
// MORNING_BRIEF_SEND_ON_BOOT=YYYY-MM-DD[-suffix] (test send of that day, once).
// ---------------------------------------------------------------------------
const fetch = require('node-fetch');
const { qualify } = require('./ads-sync');

const TZ = 'America/New_York';
const DAY = 864e5;
const REGIONS = [
  { key: 'USA', label: '🇺🇸 *USA*' },
  { key: 'Spain', label: '🇪🇸 *Spain*' },
  { key: 'LATAM', label: '🌎 *LATAM*' },
];
const JUNK = ['Invalid Traffic', 'Fake Contact Details', 'Duplicate', 'Invalid / Spam'];

const nyDay = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
const nyHour = (t) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(new Date(t))) % 24;
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10);
// The New York day a deal was created: its exact creation time when known, else its date.
function createdDay(r) {
  const t = r.createdAt ? Date.parse(String(r.createdAt).includes('T') || /[+-]\d\d:?\d\d$|Z$/.test(String(r.createdAt)) ? r.createdAt : String(r.createdAt).replace(' ', 'T')) : NaN;
  if (Number.isFinite(t)) return nyDay(t);
  return /^\d{4}-\d{2}-\d{2}/.test(String(r.date || '')) ? String(r.date).slice(0, 10) : null;
}
const isDup = (r) => /DUP\s*-/i.test(r.title || r.dealTitle || '');

// One lead -> its quality bucket right now.
function qualityOf(r) {
  const q = qualify(r);
  if (q) return q.tier === 'very_good' ? 'veryGood' : 'good';
  const s = String(r.admissionsScore || '').trim();
  if (!s) return 'notScored';
  if (s === 'Bad') return 'bad';
  if (JUNK.includes(s)) return 'junk';
  if (s === 'No Feedback') return 'noFeedback';
  return 'other';
}
const CURRENCY = { USA: 'USD', Spain: 'EUR', LATAM: 'USD' };
const blank = () => ({ leads: 0, dups: 0, veryGood: 0, good: 0, bad: 0, junk: 0, noFeedback: 0, notScored: 0, other: 0, enrollments: [], avg7: 0 });

function createMorningBrief({ store, getRecords, getEnrollments, spainOffers = null, adSpend = null, env = process.env, log = console, fetchImpl = fetch, now = () => Date.now() }) {
  const url = env.MORNING_BRIEF_WEBHOOK_URL || '';
  const key = env.HUB_N8N_KEY || env.ADS_SYNC_KEY || '';
  const hour = Number(env.MORNING_BRIEF_HOUR || 7);
  const EUR_USD = Number(env.USD_PER_EUR || 1.08);
  const hubUrl = env.PUBLIC_URL || 'https://marketing.4geeksacademy.com';
  const status = { configured: !!(url && key), lastBrief: null, lastError: null };

  // The numbers for one New York day.
  async function report(day) {
    const records = getRecords() || [];
    const week = new Set([...Array(7)].map((_, i) => addDays(day, -i)));
    const by = Object.fromEntries(REGIONS.map((x) => [x.key, blank()]));
    for (const r of records) {
      const m = by[r.region]; if (!m) continue;
      const d = createdDay(r); if (!d) continue;
      if (week.has(d) && !isDup(r)) m.avg7 += 1 / 7;
      if (d !== day) continue;
      if (isDup(r)) { m.dups++; continue; }
      m.leads++; m[qualityOf(r)]++;
    }
    const rows = (((getEnrollments && getEnrollments()) || {}).rows || []);
    for (const e of rows) {
      const m = by[e.region];
      if (!m || e.status === 'dropped' || String(e.converted || '').slice(0, 10) !== day) continue;
      m.enrollments.push({ name: e.name || null, program: e.program || null, rep: e.assignTo || e.owner || null });
    }
    let offers = null;
    if (spainOffers) { try { offers = await spainOffers(day); } catch (e) { log.warn('[morning-brief] Spain offers not read:', e.message); } }
    // adSpend(region, from, to) -> { currency, total, daily: [{ date, spend }] } (4Geeks Center).
    const monthStart = day.slice(0, 8) + '01';
    await Promise.all(REGIONS.map(async ({ key: k }) => {
      if (!adSpend) return;
      try {
        const a = await adSpend(k, monthStart, day);
        const d = (a.daily || []).find((x) => String(x.date || '').slice(0, 10) === day);
        by[k].spend = { currency: a.currency || CURRENCY[k], day: d ? Number(d.spend) || 0 : null, month: Number(a.total) || 0 };
      } catch (e) { by[k].spend = { error: e.message }; log.warn(`[morning-brief] ${k} ad spend not read:`, e.message); }
    }));
    const total = blank();
    for (const m of Object.values(by)) for (const k of Object.keys(total)) if (k === 'spend') continue; else if (k === 'enrollments') total.enrollments.push(...m.enrollments); else total[k] += m[k];
    return { day, tz: TZ, regions: by, total, spainOffers: offers };
  }

  const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');
  const longDay = (d) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' }).format(new Date(d + 'T12:00:00Z'));
  const money = (n, cur) => new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD', maximumFractionDigits: 0 }).format(n || 0);
  const monthName = (d) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long' }).format(new Date(d + 'T12:00:00Z'));
  function qualityLine(m) {
    const parts = [];
    if (m.veryGood) parts.push(`${m.veryGood} Very Good`);
    if (m.good) parts.push(`${m.good} Good`);
    if (m.noFeedback) parts.push(`${m.noFeedback} No feedback`);
    if (m.bad) parts.push(`${m.bad} Bad`);
    if (m.junk) parts.push(`${m.junk} Junk`);
    if (m.other) parts.push(`${m.other} other`);
    if (m.notScored) parts.push(`${m.notScored} not scored yet`);
    return parts.join(' · ') || '—';
  }

  function text(rep) {
    const lines = [`*Leads yesterday · ${longDay(rep.day)}* _(New York day)_`];
    for (const { key: k, label } of REGIONS) {
      const m = rep.regions[k];
      const q = m.veryGood + m.good;
      lines.push('');
      lines.push(`${label} — *${m.leads} ${m.leads === 1 ? 'lead' : 'leads'}* (7-day avg ${m.avg7 < 10 ? m.avg7.toFixed(1) : m.avg7.toFixed(0)})${m.dups ? ` · ${m.dups} duplicates left out` : ''}`);
      lines.push(`      ✅ Good / Very Good: *${q}* (${pct(q, m.leads)})`);
      lines.push(`      📊 Quality: ${qualityLine(m)}`);
      if (k === 'Spain' && rep.spainOffers) {
        const o = rep.spainOffers;
        lines.push(`      💪 Offers sent: *Strong feedback ${o.strong}* · Soft ${o.soft} · Super soft ${o.supersoft}`);
      }
      if (m.spend) {
        const s = m.spend;
        if (s.error) lines.push('      💸 Ad spend: not available (4Geeks Center did not answer)');
        else {
          const per = s.day && m.leads ? ` · ${money(s.day / m.leads, s.currency)}/lead` : '';
          const perQ = s.day && q ? ` · ${money(s.day / q, s.currency)}/Good+` : '';
          lines.push(`      💸 Ad spend: *${s.day == null ? '—' : money(s.day, s.currency)}* yesterday${per}${perQ} · *${money(s.month, s.currency)}* so far in ${monthName(rep.day)}`);
        }
      }
      lines.push(`      🎓 Enrollments: *${m.enrollments.length}*`);
      m.enrollments.forEach((e) => lines.push(`            • ${e.name || 'Unnamed'}${e.program ? ` · ${e.program}` : ''}${e.rep ? ` · ${e.rep}` : ''}`));
    }
    const t = rep.total; const tq = t.veryGood + t.good;
    lines.push('');
    lines.push(`*Total:* ${t.leads} leads · ${tq} Good/Very Good (${pct(tq, t.leads)}) · ${t.enrollments.length} ${t.enrollments.length === 1 ? 'enrollment' : 'enrollments'}`);
    const usd = REGIONS.map(({ key: k }) => rep.regions[k].spend).filter((s) => s && !s.error);
    if (usd.length) {
      const sum = (f) => usd.reduce((a, s) => a + (s.currency === 'EUR' ? (s[f] || 0) * EUR_USD : (s[f] || 0)), 0);
      lines.push(`*Ad spend (all, in USD):* ${money(sum('day'), 'USD')} yesterday · ${money(sum('month'), 'USD')} so far in ${monthName(rep.day)}${usd.some((s) => s.currency === 'EUR') ? ` _(EUR at ${EUR_USD})_` : ''}`);
    }
    if (t.notScored) lines.push(`_${t.notScored} of yesterday's leads ${t.notScored === 1 ? 'is' : 'are'} not scored yet; quality is as of this morning._`);
    lines.push(`<${hubUrl}/|Open the Marketing Hub>`);
    return lines.join('\n');
  }

  let pending = null;
  async function brief(day = addDays(nyDay(now()), -1), { send = true } = {}) {
    const rep = await report(day);
    const body = text(rep);
    if (!send) return { day, text: body, report: rep };
    if (!status.configured) throw Object.assign(new Error('MORNING_BRIEF_WEBHOOK_URL is not set'), { status: 400 });
    pending = day;
    try {
      const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-key': key }, body: JSON.stringify({ day, kind: 'morning', text: body }) });
      if (!res.ok) throw new Error(`n8n answered ${res.status}`);
    } finally { setTimeout(() => { pending = null; }, 120000).unref(); }
    status.lastBrief = { day, at: new Date(now()).toISOString() }; status.lastError = null;
    try { if (store) await store.putBlob('morning-brief-last', Buffer.from(JSON.stringify(status.lastBrief)), status.lastBrief); } catch (e) { /* best effort */ }
    log.log(`[morning-brief] briefing for ${day} sent`);
    return { day, text: body, sent: true };
  }
  const isPending = (day) => !!pending && pending === day;

  function start() {
    if (!status.configured) { log.log('[morning-brief] off (set MORNING_BRIEF_WEBHOOK_URL)'); return; }
    log.log(`[morning-brief] on, ${hour}:00 New York, yesterday's leads for USA/Spain/LATAM`);
    (async () => { try { const b = store && await store.getBlob('morning-brief-last'); if (b && b.data) status.lastBrief = JSON.parse(b.data.toString('utf8')); } catch (e) { /* none yet */ } })();
    const bootRaw = String(env.MORNING_BRIEF_SEND_ON_BOOT || '').trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(bootRaw)) {
      const tryBoot = async () => {
        if (!getRecords()) return setTimeout(tryBoot, 60 * 1000).unref();
        const mark = `morning-brief-boot-${bootRaw}`;
        try {
          if (store && await store.getBlob(mark)) return;
          await brief(bootRaw.slice(0, 10));
          if (store) await store.putBlob(mark, Buffer.from(new Date(now()).toISOString()), {});
        } catch (e) { log.warn('[morning-brief] test send failed:', e.message); }
      };
      setTimeout(tryBoot, 60 * 1000).unref();
    }
    setInterval(async () => {
      const t = now(); const day = addDays(nyDay(t), -1);
      if (nyHour(t) !== hour || (status.lastBrief && status.lastBrief.day === day) || pending) return;
      if (!getRecords()) return; // data still loading: next minute
      try { await brief(day); } catch (e) { status.lastError = e.message; log.warn('[morning-brief] failed:', e.message); }
    }, 60 * 1000).unref();
  }

  return { start, report, text, brief, isPending, status: () => ({ ...status, hour, tz: TZ }) };
}

module.exports = { createMorningBrief, qualityOf, createdDay, nyDay };
