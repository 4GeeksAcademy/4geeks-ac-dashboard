'use strict';
// ---------------------------------------------------------------------------
// Lali · Lead Manager.
//
// Each admissions rep has a private 1-1 channel with Lali (Marcelo and
// Valentina are members). Every working day, New York time:
//   08:30  brief to leadership: what we need from the team today
//   09:00  each rep gets their ranked leads, one thread per lead, each with
//          the one question Lali needs answered
//   all day  reps answer in the thread (no tagging). Lali replies, proposes
//          ActiveCampaign updates (saved only after a click), and schedules
//          the next check: a follow-up question, or a reminder 15 min before
//          an appointment and a "what happened?" 30 min after it.
//          Triggers: a new lead assigned (with Lali's first look), a JustCall call or
//          text logged on a lead in today's list, a deal won.
//   10:30  closing: offers sent and not enrolled get chased on day 1, 3, 7, 14
//   14:00  next steps: open Good+ leads with nothing on the calendar
//   17:30  check-in: threads still waiting on the rep
//   all day, proactive (working minutes, see proactive.js):
//          speed-to-lead (new lead not contacted: nudge at 5, leadership at 30),
//          reminder ladder for unanswered questions (2h, 4h, then leadership),
//          buying signals (lead called/texted and nobody answered in 15 min;
//          email clicks, and repeated opens the same day),
//          no-show recovery (same day, day 1, 3, 7),
//          reps' Google Calendars every 15 min (bookings, moves, cancellations)
//   18:30  scorecard per rep to leadership
//   18:30  recap to the team: done, not done, first thing tomorrow
//
// State lives in the Hub's pipeline store (Postgres on Railway):
//   lm-deal   one row per lead Lali is following (conversation log, current
//             thread, follow-up, appointment, status)
//   lm-thread Slack thread -> deal id
//   lm-prop   proposed ActiveCampaign writes waiting for a click
//   lm-meta   which scheduled jobs ran today, assignments already announced
// ---------------------------------------------------------------------------
const C = require('../pipeline/classify');
const A = require('./agenda');
const W = require('./writes');
const FL = require('./firstlook');
const P = require('./proactive');
const I18N = require('./i18n');
const { kindOf: calendarKind } = require('./calendar');
const O = require('./outreach');

const TZ = 'America/New_York';
const MIN = 60 * 1000;
const LOG_MAX = 60;
const DEBOUNCE_MS = 20 * 1000;

function nyParts(t) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false });
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { day: `${p.year}-${p.month}-${p.day}`, hm: `${String(Number(p.hour) % 24).padStart(2, '0')}:${p.minute}`, dow };
}
const nyClock = (iso) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
const nyWhen = (iso) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
const nyIso = (t) => {
  const p = nyParts(t);
  return `${p.day}T${p.hm} (New York)`;
};
const dayOf = (iso) => (iso ? nyParts(Date.parse(iso)).day : null);
const addMin = (hm, n) => { const [h, m] = hm.split(':').map(Number); const t = h * 60 + m + n; return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };

function createLeadManager({ cfg: cfgIn, store, slack, brain, client, intel, calendar = null, outreach = {}, getRecords, getLookups, patchRecord = () => {}, log = console, now = () => Date.now() }) {
  // A rep takes part once they have their channel with Lali. Before any channel
  // exists, shadow mode previews every rep in the leadership channel.
  const allReps = cfgIn.reps;
  const withChannel = allReps.filter((r) => r.channel);
  const cfg = { ...cfgIn, reps: withChannel.length || cfgIn.mode === 'live' ? withChannel : allReps };
  const deals = new Map(); // dealId -> row
  const threads = new Map(); // "channel:ts" -> dealId
  const props = new Map(); // proposal id -> row
  let meta = { runs: {}, seenAssigned: [], seededAssigned: false };
  const timers = new Map(); // dealId -> debounce timer
  const status = { loaded: false, lastTick: null, lastError: null, posted: 0 };
  const leaderNames = { U6MR8LG4Q: 'Marcelo', U03BZ0KHUF9: 'Valentina', ...(cfg.leaderNames || {}) };

  const repByKey = (k) => cfg.reps.find((r) => r.key === k) || null;
  const repByChannel = (ch) => cfg.reps.find((r) => r.channel && r.channel === ch) || null;
  const records = () => getRecords() || [];
  // Leads picked up by the fast new-lead check aren't in the cached records until the next refresh.
  const record = (id) => records().find((r) => String(r.id) === String(id)) || (deals.get(String(id)) || {}).mini || null;
  const mention = (rep) => (rep && rep.slackUserId && cfg.mode === 'live' ? `<@${rep.slackUserId}>` : rep ? `@${rep.name}` : '');
  const firstName = (id) => A.shortName((record(id) || {}).name).split(' ')[0];
  // Every lead Lali names in Slack: full name linked to the deal in AC (or name + email).
  const ref = (id) => A.leadRef(record(id) || { id }, cfg.acAppUrl);
  const refR = (r) => A.leadRef(r, cfg.acAppUrl);
  const inHours = (t = now()) => P.inHours(t, cfg);
  // Each rep works in their own time zone (Spain: Madrid, LATAM: Caracas); leadership in New York.
  const tzOf = (rep) => (rep && rep.tz) || TZ;
  const rowTz = (row) => tzOf(repByKey(row && row.repKey));
  const inRepHours = (row, t = now()) => P.inHours(t, cfg, rowTz(row));
  const awake = (rep, t = now()) => { const p = P.nyHm(t, tzOf(rep)); return cfg.workdays.includes(p.dow) && p.hm >= '07:00' && p.hm <= '21:00'; };
  const fmtIn = (iso, tz, opts) => new Intl.DateTimeFormat('en-US', { timeZone: tz, ...opts }).format(new Date(iso));
  const loc = (row) => ((repByKey(row && row.repKey) || {}).lang === 'es' ? 'es-ES' : 'en-US');
  const repClock = (row, iso) => new Intl.DateTimeFormat(loc(row), { timeZone: rowTz(row), hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  const tRep = (rep) => I18N.T(rep);
  const tRow = (row) => I18N.T(repByKey(row && row.repKey));
  const repWhen = (row, iso) => new Intl.DateTimeFormat(loc(row), { timeZone: rowTz(row), weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  const PX = P.defaults(cfg);
  // Timestamp of the next workday at "HH:MM" New York.
  function nextWorkdayAt(t, hm) {
    const today = nyParts(t).day;
    for (let i = 1; i <= 8; i++) {
      const day = nyParts(t + i * 864e5).day;
      if (day === today || !cfg.workdays.includes(new Date(day + 'T12:00:00Z').getUTCDay())) continue;
      for (const off of [5, 4]) { const x = Date.parse(`${day}T${hm}:00Z`) + off * 3600 * 1000; if (nyParts(x).hm === hm && nyParts(x).day === day) return x; }
    }
    return t + 864e5;
  }
  const summary = (id) => { try { return intel ? intel.leadSummary(id) : null; } catch (e) { return null; } };
  const nameOf = (userId) => { const rep = cfg.reps.find((r) => r.slackUserId === userId); return rep ? rep.name : leaderNames[userId] || 'someone'; };
  // Where a text or an email to this lead would come from and go to (null when not possible).
  const sendCfg = cfg.send || { on: false, perLeadPerDay: 2, leadHours: { open: '09:00', close: '20:00' } };
  function repEmail(rep) {
    if (!rep) return null;
    if (rep.email) return rep.email;
    const { usersById } = getLookups() || {};
    const u = usersById && usersById.get(String(rep.acUserId));
    return rep.calendarEmail || (u && u.email) || null;
  }
  function sendChannels(rep, r) {
    const sms = outreach.sms && rep && rep.smsFrom ? { from: rep.smsFrom, to: O.e164(r && r.phone, r && r.region) } : null;
    const from = outreach.email ? repEmail(rep) : null;
    const to = r && r.email && /@/.test(r.email) ? String(r.email).trim() : null;
    const email = from ? { from, fromName: rep.fullName || rep.name, to } : null;
    return { sms, email, canText: !!(sms && sms.to), canEmail: !!(email && email.to) };
  }

  // ---- persistence ----
  async function load() {
    try {
      (await store.all('lm-deal')).forEach((r) => deals.set(String(r.id), r));
      (await store.all('lm-thread')).forEach((r) => threads.set(r.id, String(r.dealId)));
      (await store.all('lm-prop')).forEach((r) => props.set(r.id, r));
      const m = await store.get('lm-meta', 'meta');
      if (m) meta = { runs: {}, seenAssigned: [], seededAssigned: false, ...m };
      status.loaded = true;
      // Messages that arrived just before a restart: answer them now.
      deals.forEach((row) => { if (row.pendingFrom) processDeal(row.id).catch((e) => log.warn('[leadmgr] resume:', e.message)); });
      log.log(`[leadmgr] loaded ${deals.size} leads, ${threads.size} threads, ${props.size} proposals (mode ${cfg.mode})`);
    } catch (e) { status.lastError = `load: ${e.message}`; log.error('[leadmgr] load failed:', e.message); }
  }
  const saveDeal = (row) => store.put('lm-deal', row.id, (({ id, updatedAt, ...rest }) => rest)(row)).catch((e) => log.warn('[leadmgr] save deal:', e.message));
  const saveMeta = () => store.put('lm-meta', 'meta', meta).catch((e) => log.warn('[leadmgr] save meta:', e.message));
  const saveProp = (p) => store.put('lm-prop', p.id, (({ id, updatedAt, ...rest }) => rest)(p)).catch((e) => log.warn('[leadmgr] save prop:', e.message));

  function dealRow(id, repKey) {
    const k = String(id);
    let row = deals.get(k);
    if (!row) { row = { id: k, repKey, log: [], status: 'waiting_rep' }; deals.set(k, row); }
    if (repKey) row.repKey = repKey;
    return row;
  }
  function addLog(row, who, text, type, extra) {
    row.log.push({ at: new Date(now()).toISOString(), who, text: String(text || '').slice(0, 1500), type, ...(extra || {}) });
    if (row.log.length > LOG_MAX) row.log = row.log.slice(-LOG_MAX);
  }

  // ---- posting (shadow mode reroutes everything a rep would get) ----
  function target(rep) {
    if (cfg.mode === 'live' && rep && rep.channel) return { channel: rep.channel, prefix: '' };
    return { channel: cfg.leadershipChannel, prefix: rep ? `_[shadow → ${rep.name}]_ ` : '' };
  }
  async function postToRep(rep, text, { thread_ts, blocks, channel } = {}) {
    const t = target(rep);
    const ch = channel || t.channel;
    if (!ch) throw new Error(`no channel for ${rep ? rep.name : 'leadership'}`);
    const res = await slack.post(ch, thread_ts ? text : t.prefix + text, { thread_ts, blocks });
    status.posted++;
    return { channel: ch, ts: res.ts };
  }
  async function postTo(channel, text) { if (!channel) return null; const res = await slack.post(channel, text); status.posted++; return { channel, ts: res.ts }; }

  // Ask in the lead's current thread (or open one).
  async function askInThread(row, text, type = 'ask') {
    const rep = repByKey(row.repKey);
    const r = record(row.id);
    let th = row.thread;
    if (!th) {
      if (!r) return null;
      th = await postToRep(rep, A.leadText({ r, sm: summary(r.id), days: A.daysSinceTouch(summary(r.id), now()) }, { acAppUrl: cfg.acAppUrl, t: tRep(rep) }));
      linkThread(row, th);
    }
    await postToRep(rep, text, { thread_ts: th.ts, channel: th.channel });
    addLog(row, 'lali', text, type);
    if (type === 'ask' || type === 'nudge') row.lastAskedAt = new Date(now()).toISOString();
    saveDeal(row);
    return th;
  }
  function linkThread(row, th) {
    row.thread = { channel: th.channel, ts: th.ts, day: nyParts(now()).day };
    const key = `${th.channel}:${th.ts}`;
    threads.set(key, row.id);
    store.put('lm-thread', key, { dealId: row.id }).catch(() => {});
  }

  // ---- lookups for writes ----
  let lostCache = { at: 0, list: [] };
  async function lostReasons() {
    if (now() - lostCache.at < 3600 * 1000 && lostCache.list.length) return lostCache.list;
    let list = [];
    try {
      const { DEAL_FIELD_MAP } = require('../config');
      const m = (await client.listDealCustomFieldMeta()).find((x) => String(x.id) === String(DEAL_FIELD_MAP.lostReason));
      const opts = m && (m.fieldOptions || m.options || m.field_options);
      if (Array.isArray(opts)) list = opts.map((o) => (typeof o === 'string' ? o : o.value || o.label || o.name)).filter(Boolean);
    } catch (e) { /* fall back */ }
    if (!list.length) { const s = new Set(); records().forEach((r) => (r.reasons || []).forEach((x) => s.add(x))); list = [...s]; }
    lostCache = { at: now(), list };
    return list;
  }
  function stagesFor(r) {
    const { stagesById } = getLookups();
    return [...stagesById.values()].filter((s) => String(s.group) === String(r.pipelineId))
      .sort((a, b) => Number(a.order || 0) - Number(b.order || 0)).map((s) => ({ id: String(s.id), title: s.title, group: String(s.group) }));
  }

  // =====================================================================
  // Check ActiveCampaign right before Lali says anything automatic
  // =====================================================================
  // The cached records refresh every 30 minutes and the AI read of each lead
  // once a day, so a nudge built only from them can contradict what the rep
  // just did in the CRM. Before an automatic message, re-read the deal
  // (open/won/lost, owner, stage) and its notes; if the story changed, refresh
  // the AI read too. Returns:
  //   go      false when the lead closed or moved to another rep (say nothing)
  //   why     'won' | 'lost' | 'reassigned' | null
  //   crmAt   time of the newest note a person logged after `since` (or null)
  // If ActiveCampaign can't be reached, Lali goes on with what it has.
  const HUMAN_NOTE = (n) => !/via (Lali|Marketing Hub)/i.test(n.note || '');
  async function verifyLead(id, rep, { since = null } = {}) {
    const out = { go: true, why: null, crmAt: null, changed: false };
    const r = record(id);
    if (client.getDeal) {
      let d = null;
      try { d = await client.getDeal(id); } catch (e) { log.warn(`[leadmgr] verify ${id}:`, e.message); }
      if (d) {
        const st = String(d.status);
        if (st === '1' || st === '2') return { ...out, go: false, why: st === '1' ? 'won' : 'lost' };
        if (rep && d.owner != null && String(d.owner) !== String(rep.acUserId)) return { ...out, go: false, why: 'reassigned' };
        if (r && d.stage != null && String(d.stage) !== String(r.stageId)) {
          const st2 = ((getLookups() || {}).stagesById || new Map()).get(String(d.stage));
          patchRecord(id, { stageId: String(d.stage), ...(st2 ? { stage: st2.title } : {}) });
          out.changed = true;
        }
      }
    }
    let notes = [];
    try {
      if (client.listDealNotes) notes.push(...(await client.listDealNotes(id) || []));
      if (r && r.contactId && client.listContactNotes) notes.push(...(await client.listContactNotes(r.contactId).catch(() => []) || []));
    } catch (e) { notes = []; }
    const human = notes.map((n) => ({ at: noteTime(n), note: C.stripHtml(n.note) })).filter((n) => n.at && HUMAN_NOTE(n)).map((n) => n.at).sort();
    const newest = human[human.length - 1] || null;
    if (since && newest && newest > since) out.crmAt = newest;
    const sm = summary(id);
    if (intel && (out.changed || (newest && (!sm || !sm.fetchedAt || newest > sm.fetchedAt)))) {
      try { if (intel.markStale) intel.markStale(id); if (intel.refreshOne) await intel.refreshOne(id); } catch (e) { log.warn(`[leadmgr] refresh ${id}:`, e.message); }
    }
    return out;
  }
  // Mark a row closed when the live check finds it won, lost or reassigned.
  function settleRow(row, v) {
    if (v.why === 'won' || v.why === 'lost') { row.status = v.why; row.followUp = null; row.appointment = null; addLog(row, 'system', `Closed ${v.why} (seen in ActiveCampaign)`, v.why === 'won' ? 'won' : 'lost'); }
    else if (v.why === 'reassigned') { row.status = 'done'; row.followUp = null; addLog(row, 'system', 'Reassigned in ActiveCampaign', 'reassigned'); }
    saveDeal(row);
  }
  const hoursAgo = (h) => new Date(now() - h * 3600 * 1000).toISOString();

  // =====================================================================
  // Morning list per rep (09:00)
  // =====================================================================
  function agendaFor(rep, { drop = null } = {}) {
    const today = nyParts(now()).day;
    const { list, more, total } = A.repLeads(records(), rep, summary, {
      now: now(), max: cfg.maxPerRep,
      // A lead the rep told us to leave until a later day doesn't get a morning question.
      skip: (r) => { if (drop && drop.has(String(r.id))) return true; const row = deals.get(String(r.id)); return !!(row && row.followUp && dayOf(row.followUp.at) > today && !(row.appointment && dayOf(row.appointment.at) === today)); },
    });
    const appts = [...deals.values()].filter((d) => d.repKey === rep.key && d.appointment && dayOf(d.appointment.at) === today)
      .map((d) => { const r = record(d.id); return `${ref(d.id)} ${repClock(d, d.appointment.at)}`; });
    const t = tRep(rep);
    const counts = { top: 0, push: 0, revive: 0 };
    list.forEach((x) => { counts[x.tier]++; });
    const header = [
      t.morningHeader(rep.name, list.length, total, more),
      t.tierCounts(counts, t.tiers),
      appts.length ? t.apptsToday(appts.join(', ')) : null,
      t.answerInThreads,
    ].filter(Boolean).join('\n');
    return { rep, header, list };
  }
  async function sendAgenda(rep) {
    // Re-read each candidate in AC first: drop closed or reassigned leads, and
    // refresh the AI read where the CRM moved, then build the list again.
    const drop = new Set(); const checked = new Set();
    for (let pass = 0; pass < 3; pass++) {
      const cands = agendaFor(rep, { drop }).list.filter((x) => !checked.has(String(x.r.id)));
      let dropped = 0;
      for (const x of cands) {
        checked.add(String(x.r.id));
        const v = await verifyLead(x.r.id, rep);
        if (!v.go) { drop.add(String(x.r.id)); dropped++; const row = deals.get(String(x.r.id)); if (row) settleRow(row, v); }
      }
      if (!dropped) break;
    }
    const a = agendaFor(rep, { drop });
    const t = tRep(rep);
    if (!a.list.length) { await postToRep(rep, t.morningEmpty(rep.name)); return a; }
    await postToRep(rep, a.header);
    const dot = { top: '🔴', push: '🟡', revive: '⚪' };
    for (const item of a.list) {
      const row = dealRow(item.r.id, rep.key);
      const text = `${dot[item.tier]} ${A.leadText(item, { acAppUrl: cfg.acAppUrl, t })}`;
      const th = await postToRep(rep, text);
      linkThread(row, th);
      row.lastNoteAt = new Date(now()).toISOString();
      row.status = 'waiting_rep';
      addLog(row, 'lali', A.questionFor(item, t), 'ask');
      row.lastAskedAt = new Date(now()).toISOString();
      saveDeal(row);
    }
    return a;
  }

  // =====================================================================
  // Leadership brief (08:30)
  // =====================================================================
  function prevWorkday(day) {
    let t = Date.parse(day + 'T12:00:00Z');
    for (let i = 0; i < 7; i++) { t -= 864e5; const d = new Date(t); if (cfg.workdays.includes(d.getUTCDay())) return d.toISOString().slice(0, 10); }
    return day;
  }
  function unanswered(rep, day) {
    return [...deals.values()].filter((d) => d.repKey === rep.key && d.lastAskedAt && dayOf(d.lastAskedAt) === day
      && !d.log.some((e) => (e.who === 'rep' || e.who === 'leader') && e.at >= d.lastAskedAt) && !['won', 'lost'].includes(d.status));
  }
  function savedOn(rep, day) {
    return [...deals.values()].filter((d) => d.repKey === rep.key).reduce((n, d) => n + d.log.filter((e) => e.type === 'saved' && dayOf(e.at) === day).length, 0);
  }
  function briefText() {
    const today = nyParts(now()).day;
    const yday = prevWorkday(today);
    const lines = [`*Lead Manager · what we need from the team today* (${today})`];
    for (const rep of cfg.reps) {
      const all = A.repLeads(records(), rep, summary, { now: now(), max: 1000 });
      const waiting = all.list.filter((x) => x.sm && x.sm.ballInCourt === 'rep');
      const stale = all.list.filter((x) => x.days != null && x.days > 7);
      const open = unanswered(rep, yday);
      const appts = [...deals.values()].filter((d) => d.repKey === rep.key && d.appointment && dayOf(d.appointment.at) === today);
      const names = (xs) => xs.slice(0, 5).map((x) => (x.r ? refR(x.r) : ref(x.id))).join(', ') + (xs.length > 5 ? ` +${xs.length - 5}` : '');
      lines.push('', `*${rep.name}* — ${all.total} Good+ leads open${appts.length ? ` · ${appts.length} appointment${appts.length > 1 ? 's' : ''} today` : ''}`);
      const asks = [];
      if (waiting.length) asks.push(`answer ${waiting.length} lead${waiting.length > 1 ? 's' : ''} waiting on us: ${names(waiting)}`);
      if (open.length) asks.push(`reply to ${open.length} question${open.length > 1 ? 's' : ''} left open yesterday: ${names(open)}`);
      if (stale.length) asks.push(`${stale.length} Good+ lead${stale.length > 1 ? 's' : ''} with no touch in 7+ days: ${names(stale)}`);
      lines.push(asks.length ? asks.map((a) => `   • ${a}`).join('\n') : '   • nothing overdue 🙌');
      const sc = P.scorecard({ rows: [...deals.values()], records: records(), rep, day: yday, dayOf, cfg });
      const speed = sc.newLeads ? ` · ${sc.contacted}/${sc.newLeads} new leads contacted${sc.medianMinutes != null ? ` (median ${sc.medianMinutes} min)` : ''}` : '';
      lines.push(`   _Yesterday: ${savedOn(rep, yday)} ActiveCampaign update${savedOn(rep, yday) === 1 ? '' : 's'} saved through Lali${speed} · ${sc.answered}/${sc.asked} questions answered${sc.escalations ? ` · 🚩 ${sc.escalations} escalated` : ''}._`);
    }
    lines.push('', `_Each rep gets their list at ${cfg.times.agenda}. I'll follow up with them during the day._`);
    return lines.join('\n');
  }

  // =====================================================================
  // Leadership: three short briefs a day, not a stream of alerts
  // =====================================================================
  // Escalations (no first contact, a lead who reached out and got no reply,
  // a rep who ignored two reminders) are queued, not posted one by one. The
  // 08:30, 13:00 and 18:30 briefs turn the queue and the day's numbers into
  // at most three actions. Midday is skipped when nothing is queued.
  async function escalate(type, row, detail = {}) {
    const q = meta.escalations || (meta.escalations = []);
    if (q.some((e) => e.type === type && e.dealId === String(row.id))) return;
    const r = record(row.id) || {};
    const rep = repByKey(row.repKey);
    q.push({ type, dealId: String(row.id), rep: rep ? rep.name : null, lead: A.fullName(r.name) || r.email || `Deal #${row.id}`, link: cfg.acAppUrl ? `${cfg.acAppUrl}/app/deals/${encodeURIComponent(row.id)}` : null, email: r.email || null, stage: r.stage || null, score: r.admissionsScore || null, thread: row.thread ? threadLink(row.thread) : null, queuedAt: new Date(now()).toISOString(), ...detail });
    if (q.length > 200) q.splice(0, q.length - 200);
    await saveMeta();
  }
  function leadershipData(kind) {
    const today = nyParts(now()).day;
    const yday = prevWorkday(today);
    const queued = (meta.escalations || []).filter((e) => { const row = deals.get(e.dealId); return !(row && ['won', 'lost', 'done'].includes(row.status)); });
    return {
      kind, today, nowNewYork: nyClock(new Date(now()).toISOString()),
      escalations: queued,
      reps: cfg.reps.map((rep) => {
        const all = A.repLeads(records(), rep, summary, { now: now(), max: 1000 });
        const pick = (x) => ({ name: A.fullName(x.r.name), email: x.r.email || null, link: cfg.acAppUrl ? `${cfg.acAppUrl}/app/deals/${encodeURIComponent(x.r.id)}` : null, stage: x.r.stage || null, score: x.r.admissionsScore || null, intent: x.sm ? x.sm.intent : null, daysSinceTouch: x.days, summary: x.sm && x.sm.summary ? String(x.sm.summary).slice(0, 200) : null });
        const waiting = all.list.filter((x) => x.sm && x.sm.ballInCourt === 'rep').sort((a, b) => ((b.sm.intent || 0) - (a.sm.intent || 0))).slice(0, 5).map(pick);
        const offers = records().filter((r) => r.bucket === 'Active / Other' && String(r.ownerId) === String(rep.acUserId) && (rep.regions || ['USA']).includes(r.region) && r.offerSentDate);
        const sc = (day) => { const c = P.scorecard({ rows: [...deals.values()], records: records(), rep, day, dayOf, cfg }); delete c.rep; return c; };
        return {
          rep: rep.name, region: (rep.regions || []).join('/'), timeZone: tzOf(rep),
          openGoodPlusLeads: all.total, waitingOnUs: all.list.filter((x) => x.sm && x.sm.ballInCourt === 'rep').length, topWaitingOnUs: waiting,
          noTouch7Days: all.list.filter((x) => x.days != null && x.days > 7).length,
          offersOutNotEnrolled: offers.length,
          appointmentsToday: [...deals.values()].filter((d) => d.repKey === rep.key && d.appointment && dayOf(d.appointment.at) === today).length,
          unansweredQuestions: unanswered(rep, kind === 'morning' ? yday : today).length,
          today: kind === 'morning' ? undefined : sc(today),
          yesterday: sc(yday),
        };
      }),
    };
  }
  function digestFallback(kind, data) {
    const title = { morning: `*Lead Manager · today's push* (${data.today})`, midday: '*Lead Manager · needs a leader before end of day*', evening: `*Lead Manager · end of day* (${data.today})` }[kind];
    const lines = [title];
    const label = { no_first_contact: 'new lead not contacted', lead_reached_out_no_reply: 'reached out, no reply', rep_ignored_two_reminders: 'no answer after 2 reminders' };
    const by = new Map(); data.escalations.forEach((e) => by.set(e.rep || '?', [...(by.get(e.rep || '?') || []), e]));
    for (const [rep, xs] of by) lines.push(`• *${rep}*: ${xs.slice(0, 3).map((e) => `${e.link ? `<${e.link}|${e.lead}>` : e.lead} (${label[e.type] || e.type})`).join(', ')}${xs.length > 3 ? ` +${xs.length - 3}` : ''}`);
    if (kind !== 'midday') for (const r of data.reps) {
      const c = kind === 'evening' ? r.today : r.yesterday;
      lines.push(`• *${r.rep}*: ${r.waitingOnUs} waiting on us · ${r.offersOutNotEnrolled} offers out · ${c.contacted}/${c.newLeads} new leads contacted${c.medianMinutes != null ? ` (median ${c.medianMinutes} min)` : ''} · ${c.won} enrolled`);
    }
    return lines.join('\n');
  }
  async function leadershipBrief(kind, { send = true } = {}) {
    const data = leadershipData(kind);
    if (kind === 'midday' && !data.escalations.length) return { skipped: 'nothing queued' };
    let text = null;
    if (brain && brain.leadershipBrief) {
      try { text = await brain.leadershipBrief({ kind, data }); } catch (e) { log.warn('[leadmgr] leadership brief:', e.message); }
    }
    if (!text) text = digestFallback(kind, data);
    if (send && cfg.leadershipChannel) {
      await postTo(cfg.leadershipChannel, text);
      const sent = new Set(data.escalations.map((e) => `${e.type}:${e.dealId}`));
      meta.escalations = (meta.escalations || []).filter((e) => !sent.has(`${e.type}:${e.dealId}`));
      await saveMeta();
    }
    return { text, escalations: data.escalations.length };
  }

  // =====================================================================
  // Check-in (17:30) and recap (18:30)
  // =====================================================================
  function checkinText(rep) {
    const today = nyParts(now()).day;
    const open = unanswered(rep, today);
    const t = tRep(rep);
    if (!open.length) return t.checkinDone(rep.name);
    return t.checkinOpen(rep.name, open.length)
      + open.map((d) => `• ${ref(d.id)}${d.thread ? ` — <${threadLink(d.thread)}|${t.openThread}>` : ''}`).join('\n');
  }
  function threadLink(th) { return `https://slack.com/app_redirect?channel=${th.channel}&message_ts=${th.ts}`; }

  function recapText() {
    const today = nyParts(now()).day;
    const tomorrowStart = Date.parse(today + 'T12:00:00Z') + 864e5;
    const tomorrow = nyParts(tomorrowStart).day;
    const lines = [`*Admissions recap · ${today}*`];
    for (const rep of cfg.reps) {
      const mine = [...deals.values()].filter((d) => d.repKey === rep.key);
      const asked = mine.filter((d) => d.log.some((e) => e.who === 'lali' && ['ask', 'nudge'].includes(e.type) && dayOf(e.at) === today));
      const answered = asked.filter((d) => d.log.some((e) => (e.who === 'rep' || e.who === 'leader') && dayOf(e.at) === today));
      const open = unanswered(rep, today);
      const won = mine.filter((d) => d.status === 'won' && d.log.some((e) => e.type === 'won' && dayOf(e.at) === today));
      const fresh = mine.filter((d) => d.log.some((e) => e.type === 'new' && dayOf(e.at) === today));
      const tmr = mine.filter((d) => (d.appointment && dayOf(d.appointment.at) === tomorrow) || (d.followUp && dayOf(d.followUp.at) === tomorrow));
      const n = (xs) => xs.map((d) => ref(d.id)).slice(0, 6).join(', ') + (xs.length > 6 ? ` +${xs.length - 6}` : '');
      lines.push('', `*${rep.name}*: ${answered.length}/${asked.length} leads updated · ${savedOn(rep, today)} saved to ActiveCampaign${fresh.length ? ` · ${fresh.length} new lead${fresh.length > 1 ? 's' : ''} assigned` : ''}${won.length ? ` · 🎉 ${won.length} enrolled (${n(won)})` : ''}`);
      if (open.length) lines.push(`   ⏳ Not done: ${n(open)}`);
      const first = [...open, ...tmr.filter((d) => !open.includes(d))];
      if (first.length) lines.push(`   ☀️ First thing tomorrow: ${n(first)}`);
    }
    return lines.join('\n');
  }

  // =====================================================================
  // Rep messages
  // =====================================================================
  async function inbound(evt) {
    const { channel, user, text, ts, thread_ts } = evt || {};
    if (!channel || !user || !text || cfg.mode === 'off') return { handled: false };
    const isLeadership = !!cfg.leadershipChannel && channel === cfg.leadershipChannel;
    const rep = repByChannel(channel);
    if (!rep && !isLeadership) return { handled: false };
    let dealId = thread_ts ? threads.get(`${channel}:${thread_ts}`) : null;
    // Outside a lead's thread in the leadership channel: a question for Lali.
    if (!dealId && isLeadership) {
      if (!cfg.leaders.includes(user)) return { handled: false };
      return askLali({ channel, user, text, ts, thread_ts, scope: cfg.reps });
    }
    // A follow-up inside one of Lali's answers in a rep channel.
    if (!dealId && rep && thread_ts && askThreads.has(`${channel}:${thread_ts}`)) {
      if (user !== rep.slackUserId && !cfg.leaders.includes(user)) return { handled: false };
      return askLali({ channel, user, text, ts, thread_ts, scope: [rep] });
    }
    if (!dealId && rep && !thread_ts) {
      // A message outside any thread: a command, or a lead named by first name.
      if (/^\s*(agenda|list|my leads|leads)\s*\??\s*$/i.test(text)) {
        const a = agendaFor(rep);
        await postToRep(rep, a.list.length ? `${tRep(rep).listNow}\n${a.list.map((x, i) =>  `${i + 1}. ${refR(x.r)} — ${x.r.admissionsScore || ''} · ${x.r.stage || ''}`).join('\n')}` : tRep(rep).listEmpty);
        return { handled: true };
      }
      const mine = [...deals.values()].filter((d) => d.repKey === rep.key && d.thread && !['won', 'lost'].includes(d.status));
      const hits = mine.filter((d) => { const first = A.shortName((record(d.id) || {}).name).split(' ')[0].toLowerCase(); return first.length > 2 && new RegExp(`\\b${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text); });
      if (!hits.length && (user === rep.slackUserId || cfg.leaders.includes(user))) {
        // No lead named: a general question ("what do I do first?").
        return askLali({ channel, user, text, ts, thread_ts: null, scope: [rep] });
      }
      if (hits.length !== 1) {
        await postToRep(rep, tRep(rep).whichLead, { thread_ts: ts, channel });
        return { handled: true };
      }
      dealId = hits[0].id;
    }
    if (!dealId) return { handled: false };
    const row = dealRow(dealId);
    const owner = repByKey(row.repKey);
    const who = owner && user === owner.slackUserId ? 'rep' : cfg.leaders.includes(user) ? 'leader' : null;
    if (!who) return { handled: false };
    addLog(row, who, text, 'answer');
    row.pendingFrom = row.pendingFrom || new Date(now()).toISOString();
    saveDeal(row);
    // Reps often send two or three messages in a row: wait for them to finish.
    clearTimeout(timers.get(dealId));
    timers.set(dealId, setTimeout(() => { timers.delete(dealId); processDeal(dealId).catch((e) => log.warn('[leadmgr] process:', e.message)); }, evt.immediate ? 0 : DEBOUNCE_MS));
    return { handled: true, dealId };
  }

  // ---- questions outside a lead's thread ----
  const askThreads = new Map(); // "channel:rootTs" -> [{ who, text }]
  function repSnapshot(rep) {
    const today = nyParts(now()).day;
    const all = A.repLeads(records(), rep, summary, { now: now(), max: 25 });
    const sc = P.scorecard({ rows: [...deals.values()], records: records(), rep, day: today, dayOf, cfg });
    return {
      rep: rep.name, region: (rep.regions || []).join('/'), timeZone: tzOf(rep), openGoodPlusLeads: all.total,
      questionsLaliAskedToday: sc.asked, answeredToday: sc.answered, unansweredToday: unanswered(rep, today).length,
      newLeadsToday: sc.newLeads, newLeadsContacted: sc.contacted, medianMinutesToContact: sc.medianMinutes,
      appointmentsSetToday: sc.apptsSet, held: sc.held, noShows: sc.noShow, offersSent: sc.offers, enrolled: sc.won, escalationsToday: sc.escalations,
      leads: all.list.map((x) => {
        const row = deals.get(String(x.r.id)) || {};
        return {
          name: A.fullName(x.r.name), email: x.r.email || null, link: cfg.acAppUrl ? `${cfg.acAppUrl}/app/deals/${encodeURIComponent(x.r.id)}` : null, stage: x.r.stage || null, score: x.r.admissionsScore || null, priority: x.tier,
          daysSinceTouch: x.days, ballWith: x.sm ? x.sm.ballInCourt : null, intent: x.sm ? x.sm.intent : null,
          summary: x.sm && x.sm.summary ? String(x.sm.summary).slice(0, 260) : null,
          suggested: x.sm && x.sm.next ? [x.sm.next.type, x.sm.next.when].filter(Boolean).join(' ') : null,
          followUp: row.followUp ? row.followUp.at : null, appointment: row.appointment ? row.appointment.at : null,
          leadReachedOut: row.signal && !row.signal.answeredAt ? row.signal.how || true : null,
        };
      }),
      moreLeadsNotListed: all.more,
    };
  }
  async function askLali({ channel, user, text, ts, thread_ts, scope }) {
    const root = thread_ts || ts;
    const key = `${channel}:${root}`;
    const history = askThreads.get(key) || [];
    const asker = nameOf(user);
    let reply;
    if (!brain.answer) reply = I18N.T(repByChannel(channel)).whichLead;
    else {
      try {
        const snapshot = { now: nyIso(now()), mode: cfg.mode, reps: scope.map(repSnapshot) };
        reply = await brain.answer({ question: text, snapshot, asker, history: history.slice(-10) });
      } catch (e) {
        log.warn('[leadmgr] ask failed:', e.message);
        reply = I18N.T(repByChannel(channel)).aiFailed;
      }
    }
    if (!reply) reply = I18N.T(repByChannel(channel)).aiFailed;
    await slack.post(channel, reply, { thread_ts: root });
    status.posted++;
    askThreads.set(key, [...history, { who: asker, text }, { who: 'Lali', text: reply }].slice(-20));
    if (askThreads.size > 500) askThreads.delete(askThreads.keys().next().value);
    return { handled: true, asked: true };
  }

  async function processDeal(dealId) {
    const row = deals.get(String(dealId));
    if (!row || !row.pendingFrom) return null;
    if (!getRecords()) { setTimeout(() => processDeal(dealId).catch(() => {}), MIN).unref(); return null; } // data still loading
    const since = row.pendingFrom;
    row.pendingFrom = null;
    const rep = repByKey(row.repKey);
    const r = record(dealId);
    const th = row.thread;
    if (!r) { if (th) await postToRep(rep, tRep(rep).leadGone, { thread_ts: th.ts, channel: th.channel }); return null; }
    const sm = summary(dealId);
    const message = row.log.filter((e) => e.at >= since && (e.who === 'rep' || e.who === 'leader')).map((e) => e.text).join('\n');
    const history = row.log.filter((e) => e.at < since).slice(-20);
    const stages = stagesFor(r);
    const scores = W.scoreValues(records());
    const lost = await lostReasons();
    const lead = {
      name: A.shortName(r.name), region: r.region, course: r.course || r.dealCourse || null, stage: r.stage, admissionsScore: r.admissionsScore || null,
      rep: rep && rep.name, repLanguage: rep && rep.lang === 'es' ? 'Spanish' : 'English', aiSummary: sm && sm.summary, stuckAt: sm && sm.stuckAt, waitingOn: sm && sm.ballInCourt, intent: sm && sm.intent,
      objections: sm && sm.objections, lastTouchDays: A.daysSinceTouch(sm, now()), appointment: row.appointment || null, followUp: row.followUp || null,
    };
    const ch = sendCfg.on ? sendChannels(rep, r) : { sms: null, email: null, canText: false, canEmail: false };
    Object.assign(lead, {
      canText: ch.canText, canEmail: ch.canEmail, leadLanguage: r.region === 'USA' ? 'English' : 'Spanish',
      repFirstName: rep && String(rep.fullName || rep.name).split(' ')[0], repFullName: rep && (rep.fullName || rep.name),
    });
    let out;
    try {
      out = await brain.interpret({ lead, history, message, nowIso: nyIso(now()), stages: stages.map((s) => s.title), scores, lostReasons: lost });
    } catch (e) {
      log.warn('[leadmgr] AI failed:', e.message);
      if (th) await postToRep(rep, tRep(rep).aiFailed, { thread_ts: th.ts, channel: th.channel });
      return null;
    }
    if (out.reply && th) { await postToRep(rep, out.reply, { thread_ts: th.ts, channel: th.channel }); addLog(row, 'lali', out.reply, 'reply'); }
    const ctx = { record: r, stages, scores, lostReasons: lost, sms: ch.sms, email: ch.email, leadName: A.shortName(r.name).split(' ')[0] };
    const items = []; const dropped = [];
    out.proposals.forEach((p) => { const v = W.validate(p, ctx); if (v.ok) items.push(v.item); else dropped.push(v.error); });
    if (dropped.length) log.log(`[leadmgr] deal ${dealId}: dropped proposals: ${dropped.join('; ')}`);
    const writes = items.filter((i) => !i.outbound);
    if (writes.length && th) await propose(row, writes);
    // Each text or email gets its own card with a Send button.
    if (th) for (const it of items.filter((i) => i.outbound)) await propose(row, [it], { outbound: true });
    if (out.contacted) markContacted(row, 'rep said so in the thread');
    if (out.outcome === 'held') addLog(row, 'system', 'Appointment held', 'held');
    if (out.outcome === 'no_show') {
      addLog(row, 'system', 'No-show', 'no_show');
      row.recovery = { at: new Date(now()).toISOString(), done: [] };
    }
    if (out.appointment) {
      const isNew = !row.appointment || row.appointment.at !== out.appointment.at;
      row.appointment = { ...out.appointment, reminded: false, checked: false }; row.followUp = null;
      if (isNew) addLog(row, 'system', `Appointment set: ${out.appointment.what || 'call'} ${repWhen(row, out.appointment.at)}`, 'appt_set');
      if (row.recovery) row.recovery.stopped = true; // rebooked
    } else if (out.followUp) row.followUp = { ...out.followUp, sent: false };
    row.status = out.status;
    // Every open lead leaves the conversation with a dated next step, even if the AI didn't set one.
    if (!row.appointment && !row.followUp && !['won', 'lost', 'done'].includes(row.status)) {
      row.followUp = { at: new Date(nextWorkdayAt(now(), '10:00')).toISOString(), question: tRep(rep).nextStepQ(refR(r)), sent: false, auto: true };
    }
    row.lastAnsweredAt = new Date(now()).toISOString();
    saveDeal(row);
    return { out, items, dropped };
  }

  async function propose(row, items, { outbound = false } = {}) {
    const rep = repByKey(row.repKey);
    const id = `p${now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const p = { id, dealId: row.id, repKey: row.repKey, items, outbound, status: 'pending', createdAt: new Date(now()).toISOString(), thread: row.thread };
    const t = tRep(rep);
    const title = outbound ? t.sendTitle : t.saveTitle;
    const lines = outbound ? items.map((it) => it.label) : items.map((it) => `• ${it.sensitive ? '⚠️ ' : ''}${it.label}`);
    const text = `*${title}*\n${lines.join('\n')}${items.some((it) => it.sensitive) ? `\n${t.sensitiveNote}` : ''}${outbound ? `\n${t.sendNote}` : ''}${cfg.mode === 'shadow' ? `\n${t.shadowNote}` : ''}`;
    const blocks = [
      { type: 'section', text: { type: 'mrkdwn', text: text.slice(0, 2900) } },
      { type: 'actions', elements: [
        { type: 'button', style: 'primary', text: { type: 'plain_text', text: outbound ? t.btnSend : t.btnSave }, action_id: 'lm_confirm', value: id },
        { type: 'button', text: { type: 'plain_text', text: outbound ? t.btnChange : t.btnReject }, action_id: 'lm_reject', value: id },
      ] },
    ];
    const msg = await postToRep(rep, `${title} ${items.map((i) => i.label).join(' · ')}`.slice(0, 300), { thread_ts: row.thread.ts, channel: row.thread.channel, blocks });
    p.message = msg;
    props.set(id, p);
    saveProp(p);
    return p;
  }

  // Why a confirmed text or email can't go out right now (null = send it).
  async function cantSend(row, item, t) {
    if (!sendCfg.on) return t.sendOff;
    if (cfg.mode !== 'live') return t.notSentShadow;
    const { open, close } = sendCfg.leadHours;
    const hm = P.nyHm(now(), rowTz(row)).hm;
    if (hm < open || hm >= close) return t.outsideHours(open, close);
    const today = dayOf(new Date(now()).toISOString());
    const n = (row.sent || []).filter((x) => dayOf(x.at) === today).length;
    if (n >= sendCfg.perLeadPerDay) return t.capReached(n);
    if (item.kind === 'sms') {
      const r = record(row.id);
      let notes = [];
      try {
        notes = [...(await client.listDealNotes(row.id) || [])];
        if (r && r.contactId && client.listContactNotes) notes.push(...(await client.listContactNotes(r.contactId).catch(() => []) || []));
      } catch (e) { /* no notes: JustCall still enforces its own opt-outs */ }
      if (O.optedOut(notes.map((x) => C.stripHtml(x.note || '')))) return t.optedOut;
    }
    return null;
  }

  // Button clicks (relayed by Lali).
  async function action({ actionId, value, user, channel, messageTs }) {
    const p = props.get(String(value));
    const done = (text) => slack.update(channel, messageTs, text, []).catch(() => {});
    if (!p) { await done(I18N.T(repByChannel(channel)).propGone); return { ok: false }; }
    if (p.status !== 'pending') return { ok: false, status: p.status };
    const rep = repByKey(p.repKey);
    const t = tRep(rep);
    if (!(rep && user === rep.slackUserId) && !cfg.leaders.includes(user)) {
      await slack.call('chat.postEphemeral', { channel, user, text: t.onlyOwner(rep && rep.name) }).catch(() => {});
      return { ok: false, forbidden: true };
    }
    if (now() - Date.parse(p.createdAt) > 72 * 3600 * 1000) { p.status = 'expired'; saveProp(p); await done(t.propExpired); return { ok: false }; }
    const row = dealRow(p.dealId);
    const who = nameOf(user);
    if (actionId === 'lm_reject') {
      p.status = 'rejected'; p.decidedBy = who; saveProp(p);
      addLog(row, 'system', `${who} rejected: ${p.items.map((i) => i.label).join(' · ')}`, 'rejected'); saveDeal(row);
      await done(p.outbound ? t.sendRejected(who) : t.propRejected(who));
      return { ok: true, rejected: true };
    }
    if (actionId !== 'lm_confirm') return { ok: false };
    p.status = 'applying'; saveProp(p);
    const r = record(p.dealId);
    const results = [];
    for (const item of p.items) {
      if (item.outbound) {
        const why = await cantSend(row, item, t);
        if (why) { results.push(`• ${item.label} — _${why}_`); continue; }
      } else if (cfg.mode !== 'live') { results.push(`• ${item.label} — _${t.notWritten}_`); continue; }
      if (!r) { results.push(`• ${item.label} — ❌ lead not in current data`); continue; }
      try {
        const { after } = await W.apply(item, { client, record: r, stamp: `— via Lali (confirmed by ${who})`, patchRecord, outreach });
        if (item.outbound) {
          row.sent = [...(row.sent || []), { at: new Date(now()).toISOString(), kind: item.kind }].slice(-50);
          markContacted(row, `${item.kind === 'sms' ? 'text' : 'email'} sent via Lali`);
          if (row.signal && !row.signal.answeredAt) row.signal.answeredAt = new Date(now()).toISOString();
        }
        await store.logAction({ dealId: p.dealId, type: `leadmgr_${item.kind}`, payload: { proposalId: p.id, item, before: item.before ?? null }, result: { after }, user: `${who} via Lali` }).catch(() => {});
        addLog(row, 'system', `Saved: ${item.label}`, 'saved');
        results.push(`• ${item.label} ✓`);
      } catch (e) {
        results.push(`• ${item.label} — ❌ ${e.message.slice(0, 120)}`);
        log.warn(`[leadmgr] write failed deal ${p.dealId}:`, e.message);
      }
    }
    if (intel && intel.markStale) intel.markStale(p.dealId);
    p.status = 'applied'; p.decidedBy = who; p.results = results; saveProp(p); saveDeal(row);
    await done(`${cfg.mode !== 'live' ? t.confirmedShadow(who) : p.outbound ? t.sentBy(who) : t.saved(who)}\n${results.join('\n')}`);
    return { ok: true, results };
  }

  // =====================================================================
  // Timed follow-ups, appointments and triggers
  // =====================================================================
  async function followUps() {
    const t = now();
    for (const row of deals.values()) {
      if (['won', 'lost'].includes(row.status)) continue;
      const n = ref(row.id);
      try {
        if (row.appointment) {
          const at = Date.parse(row.appointment.at);
          if (!row.appointment.reminded && t >= at - 15 * MIN && t < at) {
            row.appointment.reminded = true;
            const sm = summary(row.id);
            const t = tRow(row);
            await askInThread(row, t.apptReminder(row.appointment.what && (t.kinds[row.appointment.what] || row.appointment.what), n, repClock(row, row.appointment.at), sm && sm.summary), 'reminder');
          } else if (!row.appointment.checked && t >= at + 30 * MIN) {
            row.appointment.checked = true;
            const v = await verifyLead(row.id, repByKey(row.repKey), { since: row.appointment.at });
            // The rep already logged what happened (or the deal closed): don't ask.
            if (!v.go || v.crmAt) { if (!v.go) settleRow(row, v); else addLog(row, 'system', 'Appointment outcome logged in ActiveCampaign', 'crm_update'); row.appointment = null; saveDeal(row); continue; }
            const t = tRow(row);
            await askInThread(row, t.apptHappened(row.appointment.what && (t.kinds[row.appointment.what] || row.appointment.what), n), 'ask');
            row.appointment = null; saveDeal(row);
          }
        }
        if (row.followUp && !row.followUp.sent && t >= Date.parse(row.followUp.at)) {
          row.followUp.sent = true;
          const v = await verifyLead(row.id, repByKey(row.repKey), { since: hoursAgo(12) });
          if (!v.go) { settleRow(row, v); continue; }
          if (v.crmAt) { addLog(row, 'system', 'Follow-up skipped: rep updated ActiveCampaign', 'crm_update'); row.followUp = null; saveDeal(row); continue; }
          await askInThread(row, row.followUp.question || tRow(row).checkBack(n), 'ask');
          row.followUp = null; saveDeal(row);
        }
      } catch (e) { log.warn(`[leadmgr] follow-up ${row.id}:`, e.message); }
    }
  }

  // Every lead newly assigned to a rep (new deal, or reassigned to them), with
  // Lali's first look when the rep hasn't scored it yet. Keyed deal:owner, so a
  // reassignment counts as new for the new owner.
  const seenSet = () => new Set(meta.seenAssigned || []);
  function remember(seen) { meta.seenAssigned = [...seen].slice(-50000); }

  async function announceNew(rep, r, { reassigned = false } = {}) {
    const row = dealRow(r.id, rep.key);
    const t = tRep(rep);
    const scored = r.admissionsScore ? t.scored(r.admissionsScore) : FL.firstLookText(FL.firstLook(r, records(), { now: now() }), r.region, t);
    const where = [r.course || r.dealCourse, r.source && `${r.source}${r.medium ? ` / ${r.medium}` : ''}`, r.location].filter(Boolean).join(' · ');
    const link = cfg.acAppUrl && r.email ? ` · ${r.email}` : '';
    const sla = P.inHours(now(), cfg, tzOf(rep)) ? t.slaNow(PX.speedNudge) : t.slaLater((cfg.hours || {}).open || '09:00');
    const th = await postToRep(rep, `${t.newLead(refR(r))}${link}\n${where || '—'}\n${scored}\n${sla}`);
    linkThread(row, th);
    row.lastNoteAt = new Date(now()).toISOString();
    row.status = 'waiting_rep';
    // Speed-to-lead clock: from creation for a fresh lead, from now for a reassignment.
    const created = Date.parse(r.createdAt || '');
    const start = !reassigned && Number.isFinite(created) && now() - created < 6 * 3600 * 1000 ? created : now();
    row.speed = { assignedAt: new Date(start).toISOString(), contactedAt: null, nudged: false, escalated: false };
    addLog(row, 'lali', 'New lead assigned', 'new');
    row.lastAskedAt = new Date(now()).toISOString();
    saveDeal(row);
  }

  async function newAssignments() {
    const seen = seenSet();
    const byRep = new Map();
    for (const rep of cfg.reps) {
      for (const r of records()) {
        if (r.bucket !== 'Active / Other' || !(rep.regions || ['USA']).includes(r.region) || String(r.ownerId) !== rep.acUserId) continue;
        if (/DUP\s*-/i.test(r.title || r.dealTitle || '')) continue;
        const key = `${r.id}:${r.ownerId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!byRep.has(rep.key)) byRep.set(rep.key, []);
        byRep.get(rep.key).push(r);
      }
    }
    remember(seen);
    if (!meta.seededAssigned) { meta.seededAssigned = true; await saveMeta(); return 0; } // first run: remember, don't announce
    await saveMeta();
    let n = 0;
    for (const [key, list] of byRep) {
      const rep = repByKey(key);
      // A bulk reassignment shouldn't bury the channel: newest 10 one by one, the rest in one line.
      list.sort((a, b) => String(b.createdAt || b.date || '').localeCompare(String(a.createdAt || a.date || '')));
      for (const r of list.slice(0, 10)) {
        const prev = deals.get(String(r.id));
        await announceNew(rep, r, { reassigned: !!(prev && prev.repKey && prev.repKey !== rep.key) || list.length > 10 });
        n++;
      }
      if (list.length > 10) await postToRep(rep, tRep(rep).moreAssigned(list.length - 10));
    }
    return n;
  }

  // The cached records refresh every 30 minutes, too slow for speed-to-lead.
  // Every 5 minutes, ask ActiveCampaign directly for deals created in the last
  // few hours in the reps' pipelines.
  async function fastNewLeads() {
    if (!meta.seededAssigned || !client.listDeals) return 0;
    const { PIPELINE_REGION_MAP, CONTACT_FIELD_MAP } = require('../config');
    const regions = new Set(cfg.reps.flatMap((r) => r.regions || ['USA']));
    const groups = Object.entries(PIPELINE_REGION_MAP).filter(([, reg]) => regions.has(reg)).map(([g]) => g);
    const since = now() - 6 * 3600 * 1000;
    const seen = seenSet();
    let n = 0;
    for (const group of groups) {
      let list = [];
      try { list = await client.listDeals({ group, status: 0, createdAfter: new Date(since - 864e5).toISOString().slice(0, 10) }, { maxPages: 5 }); } catch (e) { log.warn('[leadmgr] fast leads:', e.message); continue; }
      for (const d of list || []) {
        const rep = cfg.reps.find((x) => x.acUserId === String(d.owner) && (x.regions || ['USA']).includes(PIPELINE_REGION_MAP[group]));
        if (!rep || /DUP\s*-/i.test(d.title || '')) continue;
        const created = Date.parse(String(d.cdate || ''));
        if (!Number.isFinite(created) || created < since) continue;
        const key = `${d.id}:${d.owner}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const mini = { id: String(d.id), contactId: d.contact ? String(d.contact) : null, region: PIPELINE_REGION_MAP[group], pipelineId: String(group), ownerId: String(d.owner), bucket: 'Active / Other', title: d.title || null, createdAt: d.cdate, date: String(d.cdate).slice(0, 10), name: null };
        try {
          if (d.contact) {
            const c = await client.getContact(d.contact);
            mini.name = c ? [c.firstName, c.lastName].filter(Boolean).join(' ') || null : null;
            mini.email = c && c.email ? c.email : null;
            const fv = await client.listContactFieldValues(d.contact);
            const k2 = { utmSource: 'source', utmMedium: 'medium', utmCampaign: 'campaign', utmLocation: 'location', course: 'course', admissionsTestScore: 'admissionsScore' };
            (fv || []).forEach((v) => { const k = CONTACT_FIELD_MAP[String(v.field)]; if (k && k2[k] && v.value) mini[k2[k]] = v.value; });
          }
        } catch (e) { /* announce with what we have */ }
        dealRow(mini.id, rep.key).mini = mini;
        await announceNew(rep, mini);
        n++;
      }
    }
    remember(seen); await saveMeta();
    return n;
  }

  // ---- speed-to-lead ----
  const noteTime = (n) => (n.cdate ? new Date(Date.parse(String(n.cdate).replace(' ', 'T'))).toISOString() : null);
  function markContacted(row, how) {
    if (!row.speed || row.speed.contactedAt) return;
    row.speed.contactedAt = new Date(now()).toISOString();
    const mins = P.workMinutes(row.speed.assignedAt, now(), cfg, rowTz(row));
    addLog(row, 'system', `First contact attempt after ${mins} working min (${how})`, 'contacted', { mins });
  }
  async function speedCheck() {
    const out = { nudged: 0, escalated: 0, contacted: 0 };
    const late = [];
    for (const row of deals.values()) {
      if (!row.speed || row.speed.contactedAt || ['won', 'lost'].includes(row.status)) continue;
      if (now() - Date.parse(row.speed.assignedAt) > 3 * 864e5) { row.speed.contactedAt = 'expired'; saveDeal(row); continue; }
      // A call, text or email logged after assignment counts as the first attempt.
      let notes = [];
      try {
        notes = [...(await client.listDealNotes(row.id) || [])];
        const r = record(row.id);
        if (r && r.contactId && client.listContactNotes) notes.push(...(await client.listContactNotes(r.contactId) || []));
      } catch (e) { continue; }
      const touched = notes.map((n) => ({ at: noteTime(n), t: C.touchOf({ kind: 'note', note: C.stripHtml(n.note), by: 'rep' }) }))
        .filter((n) => n.at && n.at >= row.speed.assignedAt && ['out', 'talk', 'free'].includes(n.t));
      if (touched.length) {
        // Credit the time of the first attempt, not the time we noticed it.
        const first = touched.map((x) => x.at).sort()[0];
        row.speed.contactedAt = first;
        const mins = P.workMinutes(row.speed.assignedAt, first, cfg, rowTz(row));
        addLog(row, 'system', `First contact attempt after ${mins} working min`, 'contacted', { mins });
        out.contacted++; saveDeal(row); continue;
      }
      if (!inRepHours(row)) continue; // nudges wait for the rep's working hours
      const step = P.speedStep(row, now(), cfg, rowTz(row));
      const rep = repByKey(row.repKey);
      if (step === 'nudge' || step === 'escalate') {
        const v = await verifyLead(row.id, rep);
        if (!v.go) { row.speed.contactedAt = v.why; settleRow(row, v); continue; }
      }
      if (step === 'nudge') {
        row.speed.nudged = true;
        await askInThread(row, tRep(rep).speedNudge(mention(rep), ref(row.id), P.workMinutes(row.speed.assignedAt, now(), cfg, rowTz(row))), 'reminder');
        out.nudged++;
      } else if (step === 'escalate') {
        row.speed.escalated = true;
        addLog(row, 'system', 'Speed-to-lead escalated to leadership', 'escalated');
        saveDeal(row);
        late.push({ row, rep, mins: P.workMinutes(row.speed.assignedAt, now(), cfg, rowTz(row)) });
        out.escalated++;
      }
    }
    for (const x of late) await escalate('no_first_contact', x.row, { minutes: x.mins });
    return out;
  }

  // ---- reminder ladder for unanswered questions ----
  async function ladder() {
    const byRep = new Map(); const lead = [];
    for (const row of deals.values()) {
      if (row.speed && !row.speed.contactedAt) continue; // speed-to-lead handles brand-new leads
      if (row.pendingFrom || !inRepHours(row)) continue;
      let level = P.ladderStep(row, now(), cfg, rowTz(row));
      if (!level) continue;
      const v = await verifyLead(row.id, repByKey(row.repKey), { since: row.lastAskedAt });
      if (!v.go) { settleRow(row, v); continue; }
      if (v.crmAt) { addLog(row, 'rep', 'Updated in ActiveCampaign', 'crm_update'); saveDeal(row); continue; }
      row.ladder = { askedAt: row.lastAskedAt, level };
      const final = level >= PX.ladder.length;
      if (final) { addLog(row, 'system', 'Unanswered question escalated to leadership', 'escalated'); lead.push(row); }
      else { if (!byRep.has(row.repKey)) byRep.set(row.repKey, { 1: [], 2: [] }); byRep.get(row.repKey)[Math.min(level, 2)].push(row); }
      saveDeal(row);
    }
    const links = (xs, t = I18N.en) => xs.map((d) => `• ${ref(d.id)}${d.thread ? ` — <${threadLink(d.thread)}|${t.openThread}>` : ''}`).join('\n');
    for (const [key, lv] of byRep) {
      const rep = repByKey(key);
      const t = tRep(rep);
      if (lv[1].length) await postToRep(rep, t.ladder1(mention(rep), lv[1].length) + links(lv[1], t));
      if (lv[2].length) await postToRep(rep, t.ladder2(mention(rep)) + links(lv[2], t));
    }
    for (const d of lead) await escalate('rep_ignored_two_reminders', d, {});
    return { reps: byRep.size, escalated: lead.length };
  }

  // ---- buying signals: the lead reached out (JustCall calls/texts in AC notes) ----
  async function callActivity() {
    const active = [...deals.values()].filter((d) => d.thread && !['won', 'lost'].includes(d.status) && awake(repByKey(d.repKey)))
      .sort((a, b) => String(b.lastAskedAt || '').localeCompare(String(a.lastAskedAt || ''))).slice(0, 60);
    for (const row of active) {
      let notes;
      try {
        // JustCall logs land on the deal or on the contact, depending on how the call was made.
        notes = [...(await client.listDealNotes(row.id) || [])];
        const rc = record(row.id);
        if (rc && rc.contactId && client.listContactNotes) notes.push(...(await client.listContactNotes(rc.contactId).catch(() => []) || []));
      } catch (e) { continue; }
      const since = row.lastNoteAt || row.lastAskedAt || new Date(now() - 864e5).toISOString();
      const all = (notes || []).map((n) => ({ at: noteTime(n), note: C.stripHtml(n.note) })).filter((n) => n.at).sort((a, b) => a.at.localeCompare(b.at));
      const fresh = all.filter((n) => n.at > since && !/via (Lali|Marketing Hub)/i.test(n.note));
      if (!fresh.length) continue;
      row.lastNoteAt = fresh[fresh.length - 1].at;
      const kind = (n) => C.touchOf({ kind: 'note', note: n.note, by: 'rep' });
      const talk = fresh.filter((n) => kind(n) === 'talk').pop();
      const inbound = fresh.filter((n) => kind(n) === 'in').pop();
      const ours = fresh.filter((n) => ['out', 'talk'].includes(kind(n)));
      // Someone answered an open signal.
      if (row.signal && !row.signal.answeredAt) {
        const ans = ours.find((n) => n.at > row.signal.at);
        if (ans) { row.signal.answeredAt = ans.at; addLog(row, 'system', 'Lead answered', 'signal_answered', { mins: P.workMinutes(row.signal.at, ans.at, cfg, rowTz(row)) }); }
      }
      if (row.speed && !row.speed.contactedAt && ours.length) markContacted(row, 'call or text logged');
      const recentNudge = row.lastNudgeAt && now() - Date.parse(row.lastNudgeAt) < 30 * MIN;
      const n = ref(row.id);
      if (!recentNudge && talk) {
        const d = talk.note.match(/Call Duration:\s*(\d+)h\s*(\d+)m/i);
        const mins = d ? Number(d[1]) * 60 + Number(d[2]) : null;
        row.lastNudgeAt = new Date(now()).toISOString();
        if (row.appointment && Math.abs(Date.parse(row.appointment.at) - Date.parse(talk.at)) < 3 * 3600 * 1000) { row.appointment = null; addLog(row, 'system', 'Appointment held (call logged)', 'held'); }
        await askInThread(row, tRow(row).callSeen(n, repClock(row, talk.at), mins), 'nudge');
      } else if (inbound && !(ours.length && ours[ours.length - 1].at > inbound.at)) {
        // They reached out and nobody has answered yet: a buying signal.
        const before = all.filter((x) => x.at < inbound.at && kind(x)).pop();
        const quietDays = before ? Math.floor((Date.parse(inbound.at) - Date.parse(before.at)) / 864e5) : null;
        const howKey = /SMS|WhatsApp|MMS|conversation/i.test(inbound.note) ? 'texted' : /Missed/i.test(inbound.note) ? 'missed' : 'called';
        const how = I18N.en.how[howKey]; // leadership and logs read English
        row.signal = { at: inbound.at, how, howKey, nudged: false, escalated: false, answeredAt: null };
        addLog(row, 'system', `Lead ${how}`, 'signal');
        if (!recentNudge) {
          row.lastNudgeAt = new Date(now()).toISOString();
          const t = tRow(row);
          await askInThread(row, t.inbound(n, t.how[howKey], repClock(row, inbound.at), mention(repByKey(row.repKey)), quietDays != null && quietDays >= 7 ? quietDays : null), 'nudge');
        } else saveDeal(row);
      } else saveDeal(row);
    }
  }

  // ---- email opens and clicks on leads Lali follows ----
  // A click is the strongest signal email gives us: alert right away. Opens are
  // noisier (previews, privacy proxies): alert only on a second open the same day.
  async function emailSignals() {
    if (!client.getContactEmailEngagement) return 0;
    const today = nyParts(now()).day;
    const active = [...deals.values()].filter((d) => d.thread && !['won', 'lost'].includes(d.status))
      .sort((a, b) => String(b.lastAskedAt || '').localeCompare(String(a.lastAskedAt || ''))).slice(0, 40);
    let sent = 0;
    for (const row of active) {
      const r = record(row.id);
      if (!r || !r.contactId || !inRepHours(row)) continue;
      let eng;
      try { eng = await client.getContactEmailEngagement(r.contactId); } catch (e) { continue; }
      const events = ((eng && eng.events) || []).filter((e) => e.timestamp && ['email_open', 'link_click'].includes(e.type));
      const since = row.emailSeenAt ? Date.parse(row.emailSeenAt) : null;
      row.emailSeenAt = new Date(Math.max(now(), ...events.map((e) => e.timestamp))).toISOString();
      if (since == null) { saveDeal(row); continue; } // first look: remember, don't alert on history
      const fresh = events.filter((e) => e.timestamp > since).sort((a, b) => a.timestamp - b.timestamp);
      const click = fresh.filter((e) => e.type === 'link_click').pop();
      const opensToday = events.filter((e) => e.type === 'email_open' && dayOf(new Date(e.timestamp).toISOString()) === today);
      const freshOpen = fresh.filter((e) => e.type === 'email_open').pop();
      const recent = row.lastEmailAlertAt && now() - Date.parse(row.lastEmailAlertAt) < 2 * 3600 * 1000;
      const n = ref(row.id);
      const rep = repByKey(row.repKey);
      let text = null;
      if (click && !recent) {
        addLog(row, 'system', click.detail || 'Clicked an email', 'email_click');
        const t = tRep(rep);
        const what = t === I18N.en ? String(click.detail || t.clickedLink).replace(/^Clicked/, 'clicked') : `${t.clickedLink}${click.detail ? ` (${String(click.detail).replace(/^Clicked\s*/, '')})` : ''}`;
        text = t.emailClick(n, what, repClock(row, new Date(click.timestamp).toISOString()), mention(rep));
      } else if (freshOpen && opensToday.length >= 2 && row.emailOpenAlertDay !== today && !recent) {
        row.emailOpenAlertDay = today;
        addLog(row, 'system', `Opened emails ${opensToday.length}x today`, 'email_open');
        text = tRep(rep).emailOpens(n, opensToday.length, String(freshOpen.detail || '').replace(/^Opened:\s*/, ''), mention(rep));
      }
      if (text) { row.lastEmailAlertAt = new Date(now()).toISOString(); await askInThread(row, text, 'reminder'); sent++; } else saveDeal(row);
    }
    return sent;
  }

  // ---- reps' Google Calendars (Calendly bookings land there with the lead as a guest) ----
  async function calendarSync() {
    if (!calendar) return { off: true };
    const { usersById } = getLookups() || {};
    const byEmail = new Map();
    records().forEach((r) => { if (r.email && r.bucket === 'Active / Other') { const k = String(r.email).toLowerCase(); if (!byEmail.has(k)) byEmail.set(k, []); byEmail.get(k).push(r); } });
    const out = { booked: 0, moved: 0, cancelled: 0, errors: [] };
    for (const rep of cfg.reps) {
      const u = usersById && usersById.get(String(rep.acUserId));
      const email = rep.calendarEmail || (u && u.email);
      if (!email) continue;
      let evs;
      try { evs = await calendar.events(email, { from: now() - 3 * 3600 * 1000, to: now() + 7 * 864e5 }); } catch (e) { out.errors.push(e.message); log.warn('[leadmgr] calendar:', e.message); continue; }
      for (const ev of evs) {
        const cands = ev.guests.flatMap((g) => byEmail.get(g.email) || []);
        if (!cands.length) continue;
        const r = cands.find((x) => String(x.ownerId) === rep.acUserId) || cands[0];
        const row = dealRow(r.id, rep.key);
        if (['won', 'lost'].includes(row.status)) continue;
        const n = refR(r);
        const start = Date.parse(ev.start);
        const what = calendarKind(ev.title);
        const mine = row.appointment && row.appointment.eventId === ev.id;
        if (ev.status === 'cancelled') {
          if (mine && start > now()) {
            row.appointment = null;
            addLog(row, 'system', 'Appointment cancelled (calendar)', 'appt_cancelled');
            await askInThread(row, tRep(rep).calCancelled(n, tRep(rep).kinds[what] || what, repWhen(row, ev.start), mention(rep)), 'ask');
            out.cancelled++;
          }
          continue;
        }
        if (start <= now()) continue; // already happened: the "did it happen?" check covers it
        if (mine) {
          if (Math.abs(Date.parse(row.appointment.at) - start) > 60 * 1000) {
            row.appointment = { ...row.appointment, at: new Date(start).toISOString(), reminded: false, checked: false };
            await askInThread(row, tRep(rep).calMoved(n, tRep(rep).kinds[what] || what, repWhen(row, ev.start)), 'reminder');
            out.moved++;
          }
          continue;
        }
        // The rep may already have told Lali about this one: just link it.
        if (row.appointment && Math.abs(Date.parse(row.appointment.at) - start) < 10 * 60 * 1000) { row.appointment.eventId = ev.id; saveDeal(row); continue; }
        row.appointment = { at: new Date(start).toISOString(), what, eventId: ev.id, source: 'calendar', reminded: false, checked: false };
        row.followUp = null;
        if (row.recovery) row.recovery.stopped = true;
        if (row.speed && !row.speed.contactedAt) markContacted(row, 'appointment booked');
        addLog(row, 'system', `Appointment set: ${what} ${repWhen(row, ev.start)} (calendar)`, 'appt_set');
        await askInThread(row, tRep(rep).calBooked(n, tRep(rep).kinds[what] || what, repWhen(row, ev.start)), 'reminder');
        out.booked++;
      }
    }
    status.calendar = { at: new Date(now()).toISOString(), ...out };
    return out;
  }

  // Read-only health check: can Lali open each rep's calendar, and does it match leads?
  // Counts only, no event titles or guests.
  // Can Lali send email as each rep? Signs in with gmail.send; sends nothing.
  async function gmailCheck() {
    if (!outreach.email) return { ok: false, off: true, reps: [] };
    const reps = [];
    for (const rep of cfg.reps) {
      const from = repEmail(rep);
      if (!from) { reps.push({ rep: rep.name, ok: false, error: 'no email for this rep' }); continue; }
      try { await (outreach.email.check ? outreach.email.check(from) : Promise.resolve(true)); reps.push({ rep: rep.name, from, ok: true }); } catch (e) { reps.push({ rep: rep.name, from, ok: false, error: e.message }); }
    }
    return { ok: reps.every((r) => r.ok), reps };
  }
  async function calendarCheck() {
    if (!calendar) return { ok: false, reason: 'calendar off: GA_BQ_KEY missing or LEADMGR_CALENDAR=off' };
    const { usersById } = getLookups() || {};
    const emails = new Set(records().filter((r) => r.email && r.bucket === 'Active / Other').map((r) => String(r.email).toLowerCase()));
    const reps = [];
    for (const rep of allReps) {
      const u = usersById && usersById.get(String(rep.acUserId));
      const email = rep.calendarEmail || (u && u.email) || null;
      if (!email) { reps.push({ rep: rep.name, ok: false, error: 'no calendar email (AC user has none; set calendarEmail)' }); continue; }
      try {
        const evs = await calendar.events(email, { from: now(), to: now() + 7 * 864e5 });
        const live = evs.filter((e) => e.status !== 'cancelled');
        reps.push({ rep: rep.name, calendar: email, ok: true, eventsNext7Days: live.length, withLeadAsGuest: live.filter((e) => e.guests.some((g) => emails.has(g.email))).length });
      } catch (e) { reps.push({ rep: rep.name, calendar: email, ok: false, error: e.message }); }
    }
    return { ok: reps.every((r) => r.ok), serviceAccount: calendar.clientEmail || null, reps };
  }

  async function signalCheck() {
    const late = [];
    for (const row of deals.values()) {
      if (['won', 'lost'].includes(row.status)) continue;
      if (!inRepHours(row)) continue;
      const step = P.signalStep(row.signal, now(), cfg, rowTz(row));
      if (!step) continue;
      const rep = repByKey(row.repKey);
      if (step === 'nudge') {
        row.signal.nudged = true;
        const t = tRep(rep);
        await askInThread(row, t.signalNudge(mention(rep), ref(row.id), t.how[row.signal.howKey] || row.signal.how, P.workMinutes(row.signal.at, now(), cfg, rowTz(row))), 'reminder');
      } else {
        row.signal.escalated = true;
        addLog(row, 'system', 'Unanswered lead escalated to leadership', 'escalated'); saveDeal(row);
        late.push({ row, rep });
      }
    }
    for (const x of late) await escalate('lead_reached_out_no_reply', x.row, { how: x.row.signal.how, at: nyClock(x.row.signal.at) });
    return late.length;
  }

  // ---- no-show recovery ----
  async function recovery() {
    for (const row of deals.values()) {
      if (!row.recovery || row.recovery.stopped) continue;
      if (['won', 'lost'].includes(row.status) || (row.appointment && Date.parse(row.appointment.at) > now())) { row.recovery.stopped = true; saveDeal(row); continue; }
      const i = P.recoveryStep(row.recovery, now(), cfg, rowTz(row));
      if (i < 0 || !inRepHours(row)) continue;
      const v = await verifyLead(row.id, repByKey(row.repKey), { since: row.recovery.at });
      if (!v.go) { row.recovery.stopped = true; settleRow(row, v); continue; }
      if (v.crmAt) { row.recovery.stopped = true; addLog(row, 'system', 'No-show recovery stopped: contact logged in ActiveCampaign', 'crm_update'); saveDeal(row); continue; }
      row.recovery.done = [...(row.recovery.done || []), i];
      const n = ref(row.id);
      const days = PX.recoveryDays;
      const t = tRow(row);
      const text = i === 0 ? t.rec0(n, firstName(row.id)) : i === days.length - 1 ? t.recLast(n, days[i]) : t.recMid(n, days[i]);
      await askInThread(row, text, 'ask');
      if (i === days.length - 1) row.recovery.stopped = true;
      saveDeal(row);
    }
  }

  // ---- closing: offer sent, not enrolled ----
  async function closing({ repKey = null, send = true } = {}) {
    const today = nyParts(now()).day;
    const out = [];
    for (const rep of cfg.reps.filter((x) => !repKey || x.key === repKey)) {
      for (const r of records()) {
        if (r.bucket !== 'Active / Other' || String(r.ownerId) !== rep.acUserId || !(rep.regions || ['USA']).includes(r.region) || !r.offerSentDate) continue;
        const row = deals.get(String(r.id));
        const step = P.closeStep(r.offerSentDate, today, row && row.closeChased, cfg);
        if (!step) continue;
        let skipWhy = null;
        if (send) {
          const v = await verifyLead(r.id, rep, { since: hoursAgo(24) });
          if (!v.go) { const rr0 = deals.get(String(r.id)); if (rr0) settleRow(rr0, v); continue; }
          if (v.crmAt) skipWhy = 'crm';
        }
        if (skipWhy) { const rr1 = dealRow(r.id, rep.key); rr1.closeChased = [...(rr1.closeChased || []), ...PX.closeDays.filter((d) => d <= step.days)]; addLog(rr1, 'system', `Offer day ${step.days} chase skipped: rep updated ActiveCampaign`, 'crm_update'); saveDeal(rr1); continue; }
        const n = refR(r);
        const sm = summary(r.id);
        const t = tRep(rep);
        const q = step.milestone >= 14 ? t.closeOld(n, step.days)
          : sm && sm.stuckAt === 'financing' ? t.closeFin(n, step.days)
            : sm && sm.stuckAt === 'paperwork' ? t.closePaper(n, step.days)
              : t.closeAny(n, step.days);
        out.push({ rep: rep.name, id: r.id, q });
        if (!send) continue;
        const rr = dealRow(r.id, rep.key);
        rr.closeChased = [...(rr.closeChased || []), ...PX.closeDays.filter((d) => d <= step.days)];
        await askInThread(rr, q, 'ask');
      }
    }
    return { chased: out };
  }

  // ---- next steps: open Good+ leads with nothing on the calendar ----
  async function nextSteps({ repKey = null, send = true } = {}) {
    const today = nyParts(now()).day;
    const out = [];
    for (const rep of cfg.reps.filter((x) => !repKey || x.key === repKey)) {
      const all = A.repLeads(records(), rep, summary, { now: now(), max: 1000 }).list;
      const missing = all.filter((x) => {
        const row = deals.get(String(x.r.id));
        if (!row) return true;
        if (['won', 'lost', 'done'].includes(row.status)) return false;
        if (row.appointment && Date.parse(row.appointment.at) > now()) return false;
        if (row.followUp && !row.followUp.sent) return false;
        return !(row.lastAskedAt && dayOf(row.lastAskedAt) === today);
      }).slice(0, 5);
      for (const x of missing) {
        if (send) {
          const v = await verifyLead(x.r.id, rep, { since: hoursAgo(24) });
          if (!v.go) { const rw = deals.get(String(x.r.id)); if (rw) settleRow(rw, v); continue; }
          if (v.crmAt) continue; // the rep worked it in the CRM today
        }
        const q = tRep(rep).noNextStep(refR(x.r));
        out.push({ rep: rep.name, id: x.r.id, q });
        if (send) await askInThread(dealRow(x.r.id, rep.key), q, 'ask');
      }
    }
    return { asked: out };
  }

  function scorecards(day = nyParts(now()).day) {
    return cfg.reps.map((rep) => P.scorecard({ rows: [...deals.values()], records: records(), rep, day, dayOf, cfg }));
  }

  // Deals that closed since we last looked.
  async function closures() {
    for (const row of deals.values()) {
      if (['won', 'lost'].includes(row.status)) continue;
      const r = record(row.id);
      if (!r) continue;
      if (r.bucket === 'Won') {
        row.status = 'won'; addLog(row, 'system', 'Enrolled', 'won');
        if (row.thread) await askInThread(row, tRow(row).enrolled(refR(r)), 'won');
        else saveDeal(row);
      } else if (/^Lost/.test(r.bucket)) { row.status = 'lost'; row.followUp = null; row.appointment = null; addLog(row, 'system', `Closed lost: ${r.reason || ''}`, 'lost'); saveDeal(row); }
    }
  }

  // =====================================================================
  // Scheduler
  // =====================================================================
  const JOBS = ['brief', 'agenda', 'closing', 'midday', 'nextsteps', 'checkin', 'recap'];
  async function runJob(job, { send = true, repKey = null } = {}) {
    const reps = repKey ? cfg.reps.filter((r) => r.key === repKey) : cfg.reps;
    if (job === 'brief') return leadershipBrief('morning', { send });
    if (job === 'midday') return leadershipBrief('midday', { send });
    if (job === 'agenda') {
      if (!send) return { previews: reps.map((rep) => { const a = agendaFor(rep); return { rep: rep.name, header: a.header, leads: a.list.map((x) => `[${x.tier}] ${A.leadText(x, { acAppUrl: cfg.acAppUrl })}`) }; }) };
      const out = []; for (const rep of reps) { try { const a = await sendAgenda(rep); out.push({ rep: rep.name, leads: a.list.length }); } catch (e) { out.push({ rep: rep.name, error: e.message }); } }
      return { sent: out };
    }
    if (job === 'checkin') {
      const out = []; for (const rep of reps) { const text = checkinText(rep); if (send) await postToRep(rep, text); out.push({ rep: rep.name, text }); } return { checkins: out };
    }
    if (job === 'recap') {
      const text = recapText();
      if (send) {
        if (cfg.teamChannel && cfg.mode === 'live') await postTo(cfg.teamChannel, text);
        else if (cfg.mode === 'live') { for (const rep of cfg.reps) if (rep.channel) await postTo(rep.channel, text); }
      }
      // Leadership gets one end-of-day brief instead of the recap plus the scorecard.
      const lead = await leadershipBrief('evening', { send });
      return { text, leadership: lead.text };
    }
    if (job === 'calendar') return send ? calendarSync() : calendarCheck();
    if (job === 'scorecard') { const cards = scorecards(); const text = P.scorecardText(cards, nyParts(now()).day); if (send) await postTo(cfg.leadershipChannel, text); return { cards, text }; }
    if (job === 'closing') return closing({ repKey, send });
    if (job === 'nextsteps') return nextSteps({ repKey, send });
    if (job === 'proactive') {
      if (!send) return { note: 'proactive checks always act; run with send=true' };
      const fast = await fastNewLeads(); const speed = await speedCheck(); const lad = await ladder(); const sig = await signalCheck(); await recovery();
      return { fastNewLeads: fast, speed, ladder: lad, signalsEscalated: sig };
    }
    if (job === 'triggers') { await closures(); const n = await newAssignments(); await callActivity(); await followUps(); await recovery(); return { newAssigned: n }; }
    throw Object.assign(new Error(`unknown job ${job}`), { status: 400 });
  }

  let ticking = false; let lastTrig = 0; let lastFast = 0;
  // Jobs that run at each rep's own local time; the rest run on New York time for leadership.
  const REP_JOBS = new Set(['agenda', 'closing', 'nextsteps', 'checkin']);
  async function tick() {
    if (ticking || cfg.mode === 'off' || !getRecords()) return;
    ticking = true;
    try {
      const t = now(); const p = nyParts(t);
      status.lastTick = new Date(t).toISOString();
      const due = (at, q, key) => cfg.workdays.includes(q.dow) && q.hm >= at && q.hm < addMin(at, 120) && meta.runs[key] !== q.day;
      for (const job of JOBS) {
        const at = cfg.times[job];
        // Run once a day, at or after its time (up to 2h late after a restart).
        if (!REP_JOBS.has(job)) {
          if (!due(at, p, job)) continue;
          meta.runs[job] = p.day; await saveMeta();
          try { await runJob(job); log.log(`[leadmgr] ${job} sent for ${p.day}`); } catch (e) { status.lastError = `${job}: ${e.message}`; log.warn(`[leadmgr] ${job} failed:`, e.message); }
          continue;
        }
        for (const rep of cfg.reps) {
          const q = P.nyHm(t, tzOf(rep)); const key = `${job}:${rep.key}`;
          if (!due(at, q, key)) continue;
          meta.runs[key] = q.day; await saveMeta();
          try { await runJob(job, { repKey: rep.key }); log.log(`[leadmgr] ${job} sent to ${rep.name} for ${q.day}`); } catch (e) { status.lastError = `${job} ${rep.name}: ${e.message}`; log.warn(`[leadmgr] ${job} ${rep.name} failed:`, e.message); }
        }
      }
      if (!cfg.reps.some((rep) => awake(rep, t))) return;
      await followUps();
      await recovery().catch((e) => log.warn('[leadmgr] recovery:', e.message));
      if (t - lastTrig > 15 * MIN) {
        lastTrig = t;
        try { await closures(); await newAssignments(); await calendarSync(); await callActivity(); await emailSignals(); } catch (e) { status.lastError = `triggers: ${e.message}`; log.warn('[leadmgr] triggers:', e.message); }
      }
      // Proactive checks every 5 minutes. New leads are picked up whenever any rep is
      // awake; each nudge waits for its own rep's working hours.
      if (t - lastFast > 5 * MIN) {
        lastFast = t;
        try { await fastNewLeads(); await speedCheck(); await signalCheck(); await ladder(); } catch (e) { status.lastError = `proactive: ${e.message}`; log.warn('[leadmgr] proactive:', e.message); }
      }
    } finally { ticking = false; }
  }

  function start() {
    if (cfg.mode === 'off') { log.log('[leadmgr] off (set LEADMGR_MODE=shadow or live)'); return; }
    if (!cfg.slackToken) { log.warn('[leadmgr] SLACK_BOT_TOKEN missing: not starting'); return; }
    load().then(() => {
      setInterval(() => { tick().catch((e) => log.warn('[leadmgr] tick:', e.message)); }, MIN).unref();
      // Say in the log whether Lali can send email as each rep (no email is sent).
      // Wait for the AC users (where each rep's email comes from) to load first.
      if (outreach.email) setTimeout(() => gmailCheck().then((g) => log.log(`[leadmgr] gmail check: ${g.reps.map((r) => `${r.rep} ${r.ok ? 'ok' : `FAILED (${r.error})`}`).join(' · ')}`)).catch((e) => log.warn('[leadmgr] gmail check:', e.message)), 3 * MIN).unref();
    });
    log.log(`[leadmgr] ${cfg.mode} mode · reps: ${cfg.reps.map((r) => `${r.name}${r.channel ? '' : ' (no channel)'}`).join(', ')}`);
  }

  const channels = () => [...new Set([...cfg.reps.map((r) => r.channel), cfg.leadershipChannel].filter(Boolean))];

  return {
    calendarCheck, gmailCheck,
    start, load, tick, inbound, processDeal, action, runJob, agendaFor, briefText, recapText, checkinText, channels, scorecards,
    _proactive: { calendarSync, emailSignals, fastNewLeads, speedCheck, ladder, callActivity, signalCheck, recovery, closing, nextSteps },
    status: () => ({ ...status, mode: cfg.mode, reps: allReps.map((r) => ({ key: r.key, name: r.name, channel: !!r.channel, active: cfg.reps.includes(r), tz: r.tz || TZ })), following: deals.size, pendingProposals: [...props.values()].filter((p) => p.status === 'pending').length, runs: meta.runs }),
    _brain: brain,
    _state: { deals, threads, props, meta: () => meta },
  };
}

module.exports = { createLeadManager, nyParts };
