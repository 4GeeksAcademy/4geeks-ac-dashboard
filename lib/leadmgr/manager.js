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
//   17:30  check-in: threads still waiting on the rep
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

function createLeadManager({ cfg, store, slack, brain, client, intel, getRecords, getLookups, patchRecord = () => {}, log = console, now = () => Date.now() }) {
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
  const record = (id) => records().find((r) => String(r.id) === String(id)) || null;
  const summary = (id) => { try { return intel ? intel.leadSummary(id) : null; } catch (e) { return null; } };
  const nameOf = (userId) => { const rep = cfg.reps.find((r) => r.slackUserId === userId); return rep ? rep.name : leaderNames[userId] || 'someone'; };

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
  function addLog(row, who, text, type) {
    row.log.push({ at: new Date(now()).toISOString(), who, text: String(text || '').slice(0, 1500), type });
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
      th = await postToRep(rep, A.leadText({ r, sm: summary(r.id), days: A.daysSinceTouch(summary(r.id), now()) }, { acAppUrl: cfg.acAppUrl }));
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
  // Morning list per rep (09:00)
  // =====================================================================
  function agendaFor(rep) {
    const today = nyParts(now()).day;
    const { list, more, total } = A.repLeads(records(), rep, summary, {
      now: now(), max: cfg.maxPerRep,
      // A lead the rep told us to leave until a later day doesn't get a morning question.
      skip: (r) => { const row = deals.get(String(r.id)); return !!(row && row.followUp && dayOf(row.followUp.at) > today && !(row.appointment && dayOf(row.appointment.at) === today)); },
    });
    const appts = [...deals.values()].filter((d) => d.repKey === rep.key && d.appointment && dayOf(d.appointment.at) === today)
      .map((d) => { const r = record(d.id); return `${A.shortName(r && r.name)} ${nyClock(d.appointment.at)}`; });
    const counts = { top: 0, push: 0, revive: 0 };
    list.forEach((x) => { counts[x.tier]++; });
    const header = [
      `☀️ Good morning ${rep.name}! *${list.length} leads* for today${total > list.length ? ` (${total} on your list, ${more} more in the Hub)` : ''}.`,
      `🔴 ${A.TIER_LABEL.top}: ${counts.top} · 🟡 ${A.TIER_LABEL.push}: ${counts.push} · ⚪ ${A.TIER_LABEL.revive}: ${counts.revive}`,
      appts.length ? `📅 Appointments today: ${appts.join(', ')}` : null,
      'Answer in each lead\'s thread — no need to tag me. I\'ll suggest the ActiveCampaign update and you confirm with one click.',
    ].filter(Boolean).join('\n');
    return { rep, header, list };
  }
  async function sendAgenda(rep) {
    const a = agendaFor(rep);
    if (!a.list.length) { await postToRep(rep, `☀️ Good morning ${rep.name}! No Good / Very Good leads waiting on you today. I'll ping you when a new one comes in.`); return a; }
    await postToRep(rep, a.header);
    const dot = { top: '🔴', push: '🟡', revive: '⚪' };
    for (const item of a.list) {
      const row = dealRow(item.r.id, rep.key);
      const text = `${dot[item.tier]} ${A.leadText(item, { acAppUrl: cfg.acAppUrl })}`;
      const th = await postToRep(rep, text);
      linkThread(row, th);
      row.lastNoteAt = new Date(now()).toISOString();
      row.status = 'waiting_rep';
      addLog(row, 'lali', A.questionFor(item), 'ask');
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
      const names = (xs) => xs.slice(0, 5).map((x) => A.shortName((x.r || record(x.id) || {}).name)).join(', ') + (xs.length > 5 ? ` +${xs.length - 5}` : '');
      lines.push('', `*${rep.name}* — ${all.total} Good+ leads open${appts.length ? ` · ${appts.length} appointment${appts.length > 1 ? 's' : ''} today` : ''}`);
      const asks = [];
      if (waiting.length) asks.push(`answer ${waiting.length} lead${waiting.length > 1 ? 's' : ''} waiting on us: ${names(waiting)}`);
      if (open.length) asks.push(`reply to ${open.length} question${open.length > 1 ? 's' : ''} left open yesterday: ${names(open)}`);
      if (stale.length) asks.push(`${stale.length} Good+ lead${stale.length > 1 ? 's' : ''} with no touch in 7+ days: ${names(stale)}`);
      lines.push(asks.length ? asks.map((a) => `   • ${a}`).join('\n') : '   • nothing overdue 🙌');
      lines.push(`   _Yesterday: ${savedOn(rep, yday)} ActiveCampaign update${savedOn(rep, yday) === 1 ? '' : 's'} saved through Lali._`);
    }
    lines.push('', `_Each rep gets their list at ${cfg.times.agenda}. I'll follow up with them during the day._`);
    return lines.join('\n');
  }

  // =====================================================================
  // Check-in (17:30) and recap (18:30)
  // =====================================================================
  function checkinText(rep) {
    const today = nyParts(now()).day;
    const open = unanswered(rep, today);
    if (!open.length) return `🙌 ${rep.name}, every lead I asked about today has an answer. Thanks!`;
    return `Before you log off, ${rep.name}: ${open.length} lead${open.length > 1 ? 's' : ''} still need${open.length > 1 ? '' : 's'} an answer in ${open.length > 1 ? 'their threads' : 'its thread'}:\n`
      + open.map((d) => `• ${A.shortName((record(d.id) || {}).name)}${d.thread ? ` — <${threadLink(d.thread)}|open thread>` : ''}`).join('\n');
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
      const n = (xs) => xs.map((d) => A.shortName((record(d.id) || {}).name)).slice(0, 6).join(', ') + (xs.length > 6 ? ` +${xs.length - 6}` : '');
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
    const inShadow = cfg.mode === 'shadow' && channel === cfg.leadershipChannel;
    const rep = repByChannel(channel);
    if (!rep && !inShadow) return { handled: false };
    let dealId = thread_ts ? threads.get(`${channel}:${thread_ts}`) : null;
    if (!dealId && rep && !thread_ts) {
      // A message outside any thread: a command, or a lead named by first name.
      if (/^\s*(agenda|list|my leads|leads)\s*\??\s*$/i.test(text)) {
        const a = agendaFor(rep);
        await postToRep(rep, a.list.length ? `Your list right now:\n${a.list.map((x, i) => `${i + 1}. ${A.shortName(x.r.name)} — ${x.r.admissionsScore || ''} · ${x.r.stage || ''}`).join('\n')}` : 'No Good / Very Good leads waiting on you right now.');
        return { handled: true };
      }
      const mine = [...deals.values()].filter((d) => d.repKey === rep.key && d.thread && !['won', 'lost'].includes(d.status));
      const hits = mine.filter((d) => { const first = A.shortName((record(d.id) || {}).name).split(' ')[0].toLowerCase(); return first.length > 2 && new RegExp(`\\b${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text); });
      if (hits.length !== 1) {
        await postToRep(rep, 'Got it — which lead is this about? Answer inside the lead\'s thread (or start with their first name) so I file it in the right place.', { thread_ts: ts, channel });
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

  async function processDeal(dealId) {
    const row = deals.get(String(dealId));
    if (!row || !row.pendingFrom) return null;
    if (!getRecords()) { setTimeout(() => processDeal(dealId).catch(() => {}), MIN).unref(); return null; } // data still loading
    const since = row.pendingFrom;
    row.pendingFrom = null;
    const rep = repByKey(row.repKey);
    const r = record(dealId);
    const th = row.thread;
    if (!r) { if (th) await postToRep(rep, 'I can\'t find this lead in the current data any more (closed or moved). Nothing to update.', { thread_ts: th.ts, channel: th.channel }); return null; }
    const sm = summary(dealId);
    const message = row.log.filter((e) => e.at >= since && (e.who === 'rep' || e.who === 'leader')).map((e) => e.text).join('\n');
    const history = row.log.filter((e) => e.at < since).slice(-20);
    const stages = stagesFor(r);
    const scores = W.scoreValues(records());
    const lost = await lostReasons();
    const lead = {
      name: A.shortName(r.name), region: r.region, course: r.course || r.dealCourse || null, stage: r.stage, admissionsScore: r.admissionsScore || null,
      rep: rep && rep.name, aiSummary: sm && sm.summary, stuckAt: sm && sm.stuckAt, waitingOn: sm && sm.ballInCourt, intent: sm && sm.intent,
      objections: sm && sm.objections, lastTouchDays: A.daysSinceTouch(sm, now()), appointment: row.appointment || null, followUp: row.followUp || null,
    };
    let out;
    try {
      out = await brain.interpret({ lead, history, message, nowIso: nyIso(now()), stages: stages.map((s) => s.title), scores, lostReasons: lost });
    } catch (e) {
      log.warn('[leadmgr] AI failed:', e.message);
      if (th) await postToRep(rep, '⚠️ I couldn\'t process that just now. Your message is saved here; I\'ll try again on your next message.', { thread_ts: th.ts, channel: th.channel });
      return null;
    }
    if (out.reply && th) { await postToRep(rep, out.reply, { thread_ts: th.ts, channel: th.channel }); addLog(row, 'lali', out.reply, 'reply'); }
    const ctx = { record: r, stages, scores, lostReasons: lost };
    const items = []; const dropped = [];
    out.proposals.forEach((p) => { const v = W.validate(p, ctx); if (v.ok) items.push(v.item); else dropped.push(v.error); });
    if (dropped.length) log.log(`[leadmgr] deal ${dealId}: dropped proposals: ${dropped.join('; ')}`);
    if (items.length && th) await propose(row, items);
    if (out.appointment) { row.appointment = { ...out.appointment, reminded: false, checked: false }; row.followUp = null; }
    else if (out.followUp) row.followUp = { ...out.followUp, sent: false };
    row.status = out.status;
    row.lastAnsweredAt = new Date(now()).toISOString();
    saveDeal(row);
    return { out, items, dropped };
  }

  async function propose(row, items) {
    const rep = repByKey(row.repKey);
    const id = `p${now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const p = { id, dealId: row.id, repKey: row.repKey, items, status: 'pending', createdAt: new Date(now()).toISOString(), thread: row.thread };
    const lines = items.map((it) => `• ${it.sensitive ? '⚠️ ' : ''}${it.label}`);
    const text = `*Save to ActiveCampaign?*\n${lines.join('\n')}${items.some((it) => it.sensitive) ? '\n_⚠️ changes data that marketing uses (stage, score or lost) — please double-check._' : ''}${cfg.mode === 'shadow' ? '\n_Shadow mode: confirming will not write anything._' : ''}`;
    const blocks = [
      { type: 'section', text: { type: 'mrkdwn', text: text.slice(0, 2900) } },
      { type: 'actions', elements: [
        { type: 'button', style: 'primary', text: { type: 'plain_text', text: '✅ Save' }, action_id: 'lm_confirm', value: id },
        { type: 'button', text: { type: 'plain_text', text: '✏️ Not right' }, action_id: 'lm_reject', value: id },
      ] },
    ];
    const msg = await postToRep(rep, `Save to ActiveCampaign? ${items.map((i) => i.label).join(' · ')}`.slice(0, 300), { thread_ts: row.thread.ts, channel: row.thread.channel, blocks });
    p.message = msg;
    props.set(id, p);
    saveProp(p);
    return p;
  }

  // Button clicks (relayed by Lali).
  async function action({ actionId, value, user, channel, messageTs }) {
    const p = props.get(String(value));
    const done = (text) => slack.update(channel, messageTs, text, []).catch(() => {});
    if (!p) { await done('⏱️ This proposal is no longer available.'); return { ok: false }; }
    if (p.status !== 'pending') return { ok: false, status: p.status };
    const rep = repByKey(p.repKey);
    if (!(rep && user === rep.slackUserId) && !cfg.leaders.includes(user)) {
      await slack.call('chat.postEphemeral', { channel, user, text: `Only ${rep ? rep.name : 'the rep'} or a team lead can confirm this one.` }).catch(() => {});
      return { ok: false, forbidden: true };
    }
    if (now() - Date.parse(p.createdAt) > 72 * 3600 * 1000) { p.status = 'expired'; saveProp(p); await done('⏱️ This proposal expired. Tell me again in the thread if it still applies.'); return { ok: false }; }
    const row = dealRow(p.dealId);
    const who = nameOf(user);
    if (actionId === 'lm_reject') {
      p.status = 'rejected'; p.decidedBy = who; saveProp(p);
      addLog(row, 'system', `${who} rejected: ${p.items.map((i) => i.label).join(' · ')}`, 'rejected'); saveDeal(row);
      await done(`✏️ ${who} said this isn't right — nothing was saved. Tell me what's correct in this thread and I'll redo it.`);
      return { ok: true, rejected: true };
    }
    if (actionId !== 'lm_confirm') return { ok: false };
    p.status = 'applying'; saveProp(p);
    const r = record(p.dealId);
    const results = [];
    for (const item of p.items) {
      if (cfg.mode !== 'live') { results.push(`• ${item.label} — _not written (shadow mode)_`); continue; }
      if (!r) { results.push(`• ${item.label} — ❌ lead not in current data`); continue; }
      try {
        const { after } = await W.apply(item, { client, record: r, stamp: `— via Lali (confirmed by ${who})`, patchRecord });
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
    await done(`${cfg.mode === 'live' ? '✅ Saved to ActiveCampaign' : '👀 Confirmed (shadow mode)'} by ${who}\n${results.join('\n')}`);
    return { ok: true, results };
  }

  // =====================================================================
  // Timed follow-ups, appointments and triggers
  // =====================================================================
  async function followUps() {
    const t = now();
    for (const row of deals.values()) {
      if (['won', 'lost'].includes(row.status)) continue;
      const r = record(row.id);
      const n = A.shortName(r && r.name).split(' ')[0];
      try {
        if (row.appointment) {
          const at = Date.parse(row.appointment.at);
          if (!row.appointment.reminded && t >= at - 15 * MIN && t < at) {
            row.appointment.reminded = true;
            const sm = summary(row.id);
            await askInThread(row, `⏰ ${row.appointment.what || 'Call'} with ${n} at ${nyClock(row.appointment.at)}.${sm && sm.summary ? ` Context: ${sm.summary}` : ''}`, 'reminder');
          } else if (!row.appointment.checked && t >= at + 30 * MIN) {
            row.appointment.checked = true;
            await askInThread(row, `Did the ${row.appointment.what || 'call'} with ${n} happen? What came out of it, and what's next?`, 'ask');
            row.appointment = null; saveDeal(row);
          }
        }
        if (row.followUp && !row.followUp.sent && t >= Date.parse(row.followUp.at)) {
          row.followUp.sent = true;
          await askInThread(row, row.followUp.question || `Checking back on ${n}: any news?`, 'ask');
          row.followUp = null; saveDeal(row);
        }
      } catch (e) { log.warn(`[leadmgr] follow-up ${row.id}:`, e.message); }
    }
  }

  // Every lead newly assigned to a rep (new deal, or reassigned to them), with
  // Lali's first look when the rep hasn't scored it yet. Keyed deal:owner, so a
  // reassignment counts as new for the new owner.
  async function newAssignments() {
    const seen = new Set(meta.seenAssigned || []);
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
    meta.seenAssigned = [...seen].slice(-50000);
    if (!meta.seededAssigned) { meta.seededAssigned = true; await saveMeta(); return 0; } // first run: remember, don't announce
    await saveMeta();
    let n = 0;
    for (const [key, list] of byRep) {
      const rep = repByKey(key);
      // A bulk reassignment shouldn't bury the channel: newest 10 one by one, the rest in one line.
      list.sort((a, b) => String(b.createdAt || b.date || '').localeCompare(String(a.createdAt || a.date || '')));
      for (const r of list.slice(0, 10)) {
        const row = dealRow(r.id, rep.key);
        const scored = r.admissionsScore ? `Scored *${r.admissionsScore}*.` : FL.firstLookText(FL.firstLook(r, records(), { now: now() }), r.region);
        const where = [r.course || r.dealCourse, r.source && `${r.source}${r.medium ? ` / ${r.medium}` : ''}`, r.location].filter(Boolean).join(' · ');
        const link = cfg.acAppUrl ? ` · <${cfg.acAppUrl}/app/deals/${encodeURIComponent(r.id)}|AC #${r.id}>` : ` · #${r.id}`;
        const th = await postToRep(rep, `🆕 *New lead assigned: ${A.shortName(r.name)}*${link}\n${where || '—'}\n${scored}\n👉 Have you reached them yet? Tell me here how it went.`);
        linkThread(row, th);
        row.lastNoteAt = new Date(now()).toISOString();
        row.status = 'waiting_rep';
        addLog(row, 'lali', 'New lead assigned', 'new');
        row.lastAskedAt = new Date(now()).toISOString();
        saveDeal(row);
        n++;
      }
      if (list.length > 10) await postToRep(rep, `…and ${list.length - 10} more leads were just assigned to you. They're in ActiveCampaign; the Good / Very Good ones will be on your morning list.`);
    }
    return n;
  }

  // Calls and texts JustCall logged in AC on leads in today's threads.
  async function callActivity() {
    const cutoff = now() - 2 * 864e5;
    const active = [...deals.values()].filter((d) => d.thread && !['won', 'lost'].includes(d.status) && d.lastAskedAt && Date.parse(d.lastAskedAt) > cutoff).slice(0, 40);
    for (const row of active) {
      let notes;
      try { notes = await client.listDealNotes(row.id); } catch (e) { continue; }
      const since = row.lastNoteAt || row.lastAskedAt;
      const fresh = (notes || []).map((n) => ({ at: n.cdate ? new Date(Date.parse(String(n.cdate).replace(' ', 'T'))).toISOString() : null, note: C.stripHtml(n.note) }))
        .filter((n) => n.at && n.at > since && !/via (Lali|Marketing Hub)/i.test(n.note)).sort((a, b) => a.at.localeCompare(b.at));
      if (!fresh.length) continue;
      row.lastNoteAt = fresh[fresh.length - 1].at;
      const talk = fresh.filter((n) => C.touchOf({ kind: 'note', note: n.note, by: 'rep' }) === 'talk').pop();
      const inbound = fresh.filter((n) => C.touchOf({ kind: 'note', note: n.note, by: 'rep' }) === 'in').pop();
      const recentNudge = row.lastNudgeAt && now() - Date.parse(row.lastNudgeAt) < 30 * MIN;
      const r = record(row.id); const n = A.shortName(r && r.name).split(' ')[0];
      if (!recentNudge && talk) {
        const d = talk.note.match(/Call Duration:\s*(\d+)h\s*(\d+)m/i);
        const mins = d ? Number(d[1]) * 60 + Number(d[2]) : null;
        row.lastNudgeAt = new Date(now()).toISOString();
        if (row.appointment && Math.abs(Date.parse(row.appointment.at) - Date.parse(talk.at)) < 3 * 3600 * 1000) row.appointment = null;
        await askInThread(row, `📞 I see a call with ${n} at ${nyClock(talk.at)}${mins ? ` (${mins} min)` : ''}. What came out of it, and what's the next step?`, 'nudge');
      } else if (!recentNudge && inbound) {
        row.lastNudgeAt = new Date(now()).toISOString();
        const kind = /SMS|WhatsApp|MMS|conversation/i.test(inbound.note) ? 'texted' : /Missed/i.test(inbound.note) ? 'called (missed)' : 'called';
        await askInThread(row, `💬 ${n} ${kind} at ${nyClock(inbound.at)}. Is someone on it?`, 'nudge');
      } else saveDeal(row);
    }
  }

  // Deals that closed since we last looked.
  async function closures() {
    for (const row of deals.values()) {
      if (['won', 'lost'].includes(row.status)) continue;
      const r = record(row.id);
      if (!r) continue;
      if (r.bucket === 'Won') {
        row.status = 'won'; addLog(row, 'system', 'Enrolled', 'won');
        if (row.thread) await askInThread(row, `🎉 ${A.shortName(r.name)} is enrolled! Great work.`, 'won');
        else saveDeal(row);
      } else if (/^Lost/.test(r.bucket)) { row.status = 'lost'; row.followUp = null; row.appointment = null; addLog(row, 'system', `Closed lost: ${r.reason || ''}`, 'lost'); saveDeal(row); }
    }
  }

  // =====================================================================
  // Scheduler
  // =====================================================================
  const JOBS = ['brief', 'agenda', 'checkin', 'recap'];
  async function runJob(job, { send = true, repKey = null } = {}) {
    const reps = repKey ? cfg.reps.filter((r) => r.key === repKey) : cfg.reps;
    if (job === 'brief') { const text = briefText(); if (send) await postTo(cfg.leadershipChannel, text); return { text }; }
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
        if (cfg.leadershipChannel) await postTo(cfg.leadershipChannel, text);
      }
      return { text };
    }
    if (job === 'triggers') { await closures(); const n = await newAssignments(); await callActivity(); await followUps(); return { newAssigned: n }; }
    throw Object.assign(new Error(`unknown job ${job}`), { status: 400 });
  }

  let ticking = false; let lastTrig = 0;
  async function tick() {
    if (ticking || cfg.mode === 'off' || !getRecords()) return;
    ticking = true;
    try {
      const t = now(); const p = nyParts(t);
      status.lastTick = new Date(t).toISOString();
      const workday = cfg.workdays.includes(p.dow);
      if (workday) {
        for (const job of JOBS) {
          const at = cfg.times[job];
          // Run once a day, at or after its time (up to 2h late after a restart).
          if (p.hm >= at && p.hm < addMin(at, 120) && meta.runs[job] !== p.day) {
            meta.runs[job] = p.day; await saveMeta();
            try { await runJob(job); log.log(`[leadmgr] ${job} sent for ${p.day}`); } catch (e) { status.lastError = `${job}: ${e.message}`; log.warn(`[leadmgr] ${job} failed:`, e.message); }
          }
        }
      }
      if (p.hm >= '07:00' && p.hm <= '21:00') {
        await followUps();
        if (workday && t - lastTrig > 15 * MIN) {
          lastTrig = t;
          try { await closures(); await newAssignments(); await callActivity(); } catch (e) { status.lastError = `triggers: ${e.message}`; log.warn('[leadmgr] triggers:', e.message); }
        }
      }
    } finally { ticking = false; }
  }

  function start() {
    if (cfg.mode === 'off') { log.log('[leadmgr] off (set LEADMGR_MODE=shadow or live)'); return; }
    if (!cfg.slackToken) { log.warn('[leadmgr] SLACK_BOT_TOKEN missing: not starting'); return; }
    load().then(() => { setInterval(() => { tick().catch((e) => log.warn('[leadmgr] tick:', e.message)); }, MIN).unref(); });
    log.log(`[leadmgr] ${cfg.mode} mode · reps: ${cfg.reps.map((r) => `${r.name}${r.channel ? '' : ' (no channel)'}`).join(', ')}`);
  }

  const channels = () => [...new Set([...cfg.reps.map((r) => r.channel), cfg.mode === 'shadow' ? cfg.leadershipChannel : null].filter(Boolean))];

  return {
    start, load, tick, inbound, processDeal, action, runJob, agendaFor, briefText, recapText, checkinText, channels,
    status: () => ({ ...status, mode: cfg.mode, reps: cfg.reps.map((r) => ({ key: r.key, name: r.name, channel: !!r.channel })), following: deals.size, pendingProposals: [...props.values()].filter((p) => p.status === 'pending').length, runs: meta.runs }),
    _state: { deals, threads, props, meta: () => meta },
  };
}

module.exports = { createLeadManager, nyParts };
