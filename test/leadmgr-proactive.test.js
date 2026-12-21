'use strict';
const test = require('node:test');
const assert = require('node:assert');
const P = require('../lib/leadmgr/proactive');
const { clean } = require('../lib/leadmgr/brain');
const { createLeadManager } = require('../lib/leadmgr/manager');
const { loadConfig } = require('../lib/leadmgr/config');

const quiet = { log() {}, warn() {}, error() {} };
const NOW = Date.parse('2026-12-16T14:00:00Z'); // Wed 09:00 New York
const MIN = 60000;
const cfg0 = loadConfig({ LEADMGR_MODE: 'live' });

const memStore = () => {
  const items = new Map();
  return {
    async all(kind) { return [...items.entries()].filter(([k]) => k.startsWith(kind + '|')).map(([k, v]) => ({ ...v, id: k.split('|')[1] })); },
    async get(kind, id) { const v = items.get(`${kind}|${id}`); return v ? { ...v, id } : null; },
    async put(kind, id, data) { items.set(`${kind}|${id}`, JSON.parse(JSON.stringify(data))); },
    async logAction() {},
  };
};
const fakeSlack = () => {
  const sent = []; let n = 0;
  return { sent, async post(channel, text, opts = {}) { n++; const ts = `100.${n}`; sent.push({ channel, text, ts, ...opts }); return { ts }; }, async update() { return {}; }, async call() { return {}; } };
};
const stagesById = new Map([['1', { id: '1', title: 'Contacted', group: '5', order: 1 }]]);
const ELI = { key: 'eli', name: 'Eli', acUserId: '155', slackUserId: 'UELI', regions: ['USA'], channel: 'CELI' };
const NAT = { key: 'natasha', name: 'Natasha', acUserId: '178', slackUserId: 'UNAT', regions: ['USA'], channel: 'CNAT' };
// AC note dates are New York local "YYYY-MM-DD HH:MM:SS" with offset in practice; ISO works the same here.
const acDate = (t) => new Date(t).toISOString();

function setup({ brainOut, records: extra = [] } = {}) {
  const records = [
    { id: '11', name: 'Nel Wilson', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', admissionsScore: 'Very Good', stage: 'Contacted', stageId: '1', contactId: '501' },
    { id: '12', name: 'Jarek Adams', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', admissionsScore: 'Good', stage: 'Contacted', stageId: '1', contactId: '502' },
    ...extra,
  ];
  const cfg = { ...cfg0, reps: [ELI, NAT], leaders: ['UBOSS'], leadershipChannel: 'CLEAD', slackToken: 'x', mode: 'live' };
  const slack = fakeSlack(); const store = memStore();
  const notes = {}; // dealId -> notes
  const contactNotes = {}; // contactId -> notes
  const email = {}; // contactId -> events
  const client = {
    async listDealNotes(id) { return notes[id] || []; },
    async listContactNotes(id) { return contactNotes[id] || []; },
    async getContactEmailEngagement(id) { return { events: email[id] || [] }; },
    async listDealCustomFieldMeta() { return []; },
    async addDealNote() { return {}; },
    deals: [],
    async listDeals() { return client.deals; },
    async getContact(id) { return { firstName: 'Fresh', lastName: `Lead${id}` }; },
    async listContactFieldValues() { return [{ field: '2', value: 'AI Engineering' }, { field: '59', value: 'google' }]; },
  };
  let out = brainOut || { reply: 'Thanks!', proposals: [], status: 'waiting_lead' };
  const brain = { async interpret() { return clean(typeof out === 'function' ? out() : out); } };
  let t = NOW;
  const m = createLeadManager({ cfg, store, slack, brain, client, intel: { leadSummary: () => null, markStale() {} }, getRecords: () => records, getLookups: () => ({ stagesById }), log: quiet, now: () => t });
  return { m, slack, client, notes, contactNotes, email, records, cfg, setNow: (x) => { t = x; }, setBrain: (x) => { out = x; } };
}

// ---------------------------------------------------------------- pure rules
test('working minutes only count inside working hours on workdays', () => {
  const at = (s) => Date.parse(s);
  assert.equal(P.workMinutes(at('2026-12-16T14:00:00Z'), at('2026-12-16T14:30:00Z'), cfg0), 30); // Wed 9:00-9:30 NY
  // Wed 22:00 NY -> Thu 09:10 NY: only the 10 minutes after opening count.
  assert.equal(P.workMinutes(at('2026-12-17T03:00:00Z'), at('2026-12-17T14:10:00Z'), cfg0), 10);
  // Fri 18:50 NY -> Mon 09:10 NY: 10 + 10.
  assert.equal(P.workMinutes(at('2026-12-18T23:50:00Z'), at('2026-12-21T14:10:00Z'), cfg0), 20);
  assert.equal(P.inHours(at('2026-12-19T15:00:00Z'), cfg0), false); // Saturday
});

test('speed, ladder, signal, recovery and closing steps', () => {
  const row = { speed: { assignedAt: new Date(NOW).toISOString() } };
  assert.equal(P.speedStep(row, NOW + 4 * MIN, cfg0), 'ok');
  assert.equal(P.speedStep(row, NOW + 5 * MIN, cfg0), 'nudge');
  row.speed.nudged = true;
  assert.equal(P.speedStep(row, NOW + 10 * MIN, cfg0), 'ok');
  assert.equal(P.speedStep(row, NOW + 30 * MIN, cfg0), 'escalate');

  const asked = { lastAskedAt: new Date(NOW).toISOString(), log: [], status: 'waiting_rep' };
  assert.equal(P.ladderStep(asked, NOW + 119 * MIN, cfg0), 0);
  assert.equal(P.ladderStep(asked, NOW + 121 * MIN, cfg0), 1);
  asked.ladder = { askedAt: asked.lastAskedAt, level: 1 };
  assert.equal(P.ladderStep(asked, NOW + 150 * MIN, cfg0), 0);
  assert.equal(P.ladderStep(asked, NOW + 241 * MIN, cfg0), 2);
  asked.log.push({ who: 'rep', at: new Date(NOW + 200 * MIN).toISOString() });
  assert.equal(P.ladderStep(asked, NOW + 600 * MIN, cfg0), 0);

  const sig = { at: new Date(NOW).toISOString() };
  assert.equal(P.signalStep(sig, NOW + 10 * MIN, cfg0), null);
  assert.equal(P.signalStep(sig, NOW + 15 * MIN, cfg0), 'nudge');
  assert.equal(P.signalStep({ ...sig, nudged: true }, NOW + 60 * MIN, cfg0), 'escalate');
  assert.equal(P.signalStep({ ...sig, answeredAt: 'x' }, NOW + 60 * MIN, cfg0), null);

  const rec = { at: new Date(NOW).toISOString(), done: [] };
  assert.equal(P.recoveryStep(rec, NOW + 2 * 3600e3, cfg0), -1);
  assert.equal(P.recoveryStep(rec, NOW + 3 * 3600e3, cfg0), 0);
  assert.equal(P.recoveryStep({ ...rec, done: [0] }, NOW + 864e5 + 3600e3, cfg0), 1);
  assert.equal(P.recoveryStep({ ...rec, done: [0] }, NOW + 4 * 864e5 + 3600e3, cfg0), 2); // skips to the latest due

  assert.equal(P.closeStep('2026-12-16', '2026-12-16', [], cfg0), null);
  assert.deepStrictEqual(P.closeStep('2026-12-13', '2026-12-16', [], cfg0), { days: 3, milestone: 3 });
  assert.equal(P.closeStep('2026-12-13', '2026-12-16', [1, 3], cfg0), null);
});

// ---------------------------------------------------------------- manager
test('speed-to-lead: nudge the rep at 5 minutes, leadership at 30, stop once a call is logged', async () => {
  const { m, slack, records, notes, setNow } = setup();
  await m.runJob('triggers'); // seeds what already exists
  records.push({ id: '30', name: 'Mia Lopez', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', stage: 'New', stageId: '1', contactId: '530', createdAt: new Date(NOW).toISOString() });
  await m.runJob('triggers');
  const root = slack.sent.find((s) => /New lead assigned: Mia Lopez/.test(s.text));
  assert.match(root.text, /call now/);

  setNow(NOW + 6 * MIN);
  let out = await m._proactive.speedCheck();
  assert.equal(out.nudged, 1);
  assert.ok(slack.sent.some((s) => s.thread_ts === root.ts && /<@UELI> Mia Lopez came in 6 min ago/.test(s.text)));
  setNow(NOW + 31 * MIN);
  out = await m._proactive.speedCheck();
  assert.equal(out.escalated, 1);
  assert.ok(!slack.sent.some((s) => s.channel === 'CLEAD'), 'queued for the next leadership brief, not posted');
  const mid = await m.runJob('midday');
  assert.match(mid.text, /\*Eli\*: Mia Lopez \(new lead not contacted\)/);
  assert.equal((await m.runJob('midday')).skipped, 'nothing queued'); // sent once

  // A second lead gets called after 3 minutes: recorded, no nudge.
  records.push({ id: '31', name: 'Sam Roe', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', stage: 'New', stageId: '1', contactId: '531', createdAt: new Date(NOW + 31 * MIN).toISOString() });
  await m.runJob('triggers');
  notes['31'] = [{ cdate: acDate(NOW + 34 * MIN), note: 'Outgoing Call (No Answer) Call Duration: 0h 0m 0s' }];
  setNow(NOW + 40 * MIN);
  out = await m._proactive.speedCheck();
  assert.equal(out.contacted, 1);
  const cards = m.scorecards();
  const eli = cards.find((c) => c.rep === 'Eli');
  assert.equal(eli.newLeads, 2);
  assert.equal(eli.contacted, 1);
  assert.equal(eli.within5, 1);
  assert.equal(eli.notContacted, 1);
});

test('fast new-lead check finds deals before the 30-minute refresh, without double announcements', async () => {
  const { m, slack, client, records, setNow } = setup();
  await m.runJob('triggers');
  client.deals = [
    { id: '40', owner: '178', contact: '540', title: 'New deal', cdate: new Date(NOW - 2 * MIN).toISOString(), group: '5' },
    { id: '41', owner: '999', contact: '541', title: 'Not a rep', cdate: new Date(NOW - 2 * MIN).toISOString(), group: '5' },
    { id: '42', owner: '178', contact: '542', title: 'Old', cdate: new Date(NOW - 10 * 3600e3).toISOString(), group: '5' },
  ];
  const n = await m._proactive.fastNewLeads();
  assert.equal(n, 1);
  const msg = slack.sent.find((s) => /New lead assigned: Fresh Lead/.test(s.text));
  assert.equal(msg.channel, 'CNAT');
  assert.match(msg.text, /AI Engineering · google/);
  // Later the cached records include it: not announced again.
  records.push({ id: '40', name: 'Fresh Lead540', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '178', stage: 'New', stageId: '1', contactId: '540' });
  setNow(NOW + 20 * MIN);
  await m.runJob('triggers');
  assert.equal(slack.sent.filter((s) => /New lead assigned/.test(s.text)).length, 1);
});

test('reminder ladder: two batched reminders to the rep, then leadership', async () => {
  const { m, slack, setNow } = setup();
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  slack.sent.length = 0;
  setNow(NOW + 121 * MIN);
  await m._proactive.ladder();
  const first = slack.sent.find((s) => s.channel === 'CELI' && /🔔 <@UELI> 2 leads are still waiting/.test(s.text));
  assert.ok(first);
  assert.match(first.text, /Nel Wilson/);
  setNow(NOW + 150 * MIN);
  await m._proactive.ladder();
  assert.equal(slack.sent.filter((s) => /🔔/.test(s.text)).length, 1); // nothing new yet
  setNow(NOW + 241 * MIN);
  await m._proactive.ladder();
  assert.ok(slack.sent.some((s) => /second reminder/.test(s.text)));
  setNow(NOW + 481 * MIN);
  await m._proactive.ladder();
  assert.ok(!slack.sent.some((s) => s.channel === 'CLEAD'));
  await m.runJob('midday');
  assert.match(slack.sent.find((s) => s.channel === 'CLEAD').text, /\*Eli\*: .*no answer after 2 reminders/);
});

test('buying signal: the lead texts, nobody answers, Lali pings then escalates', async () => {
  const { m, slack, notes, setNow } = setup();
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  const nel = slack.sent.find((s) => /Nel Wilson/.test(s.text));
  notes['11'] = [
    { cdate: acDate(NOW - 10 * 864e5), note: 'Outgoing SMS: hi' },
    { cdate: acDate(NOW + 2 * MIN), note: 'Incoming SMS: is the offer still valid?' },
  ];
  setNow(NOW + 3 * MIN);
  await m._proactive.callActivity();
  assert.ok(slack.sent.some((s) => s.thread_ts === nel.ts && /🔥 Nel Wilson is back after 10 days of silence and texted/.test(s.text)));
  setNow(NOW + 18 * MIN);
  await m._proactive.signalCheck();
  assert.ok(slack.sent.some((s) => s.thread_ts === nel.ts && /texted 16 min ago/.test(s.text)));
  setNow(NOW + 63 * MIN);
  await m._proactive.signalCheck();
  await m.runJob('midday');
  assert.match(slack.sent.find((s) => s.channel === 'CLEAD').text, /\*Eli\*: Nel Wilson \(reached out, no reply\)/);
  // The rep finally texts back: the signal closes with its response time.
  notes['11'].push({ cdate: acDate(NOW + 70 * MIN), note: 'Outgoing SMS: yes it is!' });
  setNow(NOW + 75 * MIN);
  await m._proactive.callActivity();
  const card = m.scorecards().find((c) => c.rep === 'Eli');
  assert.equal(card.signals, 1);
  assert.equal(card.signalMedian, 68);
});

test('no-show starts recovery; rebooking stops it; every answer leaves a dated next step', async () => {
  const { m, slack, setNow, setBrain } = setup();
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  const nel = slack.sent.find((s) => /Nel Wilson/.test(s.text));
  setBrain({ reply: 'Ugh. Let\'s rebook.', proposals: [], outcome: 'no_show', status: 'waiting_lead' });
  await m.inbound({ channel: 'CELI', user: 'UELI', text: 'she didnt show up', ts: '5', thread_ts: nel.ts, immediate: true });
  await new Promise((r) => setTimeout(r, 10));
  const row = m._state.deals.get('11');
  assert.ok(row.recovery);
  assert.ok(row.followUp && row.followUp.auto, 'auto next step when the AI gave none');
  setNow(NOW + 3 * 3600e3 + MIN);
  await m._proactive.recovery();
  assert.ok(slack.sent.some((s) => s.thread_ts === nel.ts && /Did Nel Wilson rebook\?/.test(s.text)));
  setBrain({ reply: 'Great!', proposals: [], appointment: { at: '2026-12-17T15:00:00-05:00', what: 'call' }, status: 'scheduled' });
  await m.inbound({ channel: 'CELI', user: 'UELI', text: 'rebooked for tomorrow 3pm', ts: '6', thread_ts: nel.ts, immediate: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(row.recovery.stopped, true);
  const card = m.scorecards().find((c) => c.rep === 'Eli');
  assert.equal(card.noShow, 1);
  assert.equal(card.apptsSet, 1);
});

test('closing: offers sent and not enrolled are chased once per milestone; next steps for leads with nothing planned', async () => {
  const { m, slack } = setup({ records: [{ id: '50', name: 'Offer Person', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', admissionsScore: 'Good', stage: 'Offer Sent', stageId: '1', contactId: '550', offerSentDate: '2026-12-13' }] });
  let out = await m.runJob('closing');
  assert.equal(out.chased.length, 1);
  assert.ok(slack.sent.some((s) => /💰 Offer Person got the offer 3 days ago/.test(s.text)));
  out = await m.runJob('closing');
  assert.equal(out.chased.length, 0);
  const ns = await m.runJob('nextsteps');
  // Nel and Jarek have never been asked; Offer was asked today.
  assert.deepStrictEqual(ns.asked.map((x) => x.id).sort(), ['11', '12']);
  assert.ok(slack.sent.some((s) => /📌 Nel Wilson has no next step on the calendar/.test(s.text)));
});

test('leadership gets one end-of-day brief, written by the AI from the day\'s data', async () => {
  const { m, slack } = setup();
  let seen = null;
  m._brain.leadershipBrief = async ({ kind, data }) => { seen = { kind, data }; return '*1 enrollment today.* What to do: Eli calls <x|Nel Wilson> before 10am.'; };
  const out = await m.runJob('recap');
  const lead = slack.sent.filter((s) => s.channel === 'CLEAD');
  assert.equal(lead.length, 1, 'one message, not recap + scorecard');
  assert.match(lead[0].text, /What to do: Eli calls/);
  assert.equal(seen.kind, 'evening');
  assert.deepStrictEqual(seen.data.reps.map((r) => r.rep), ['Eli', 'Natasha']);
  assert.ok('waitingOnUs' in seen.data.reps[0] && seen.data.reps[0].today);
  assert.ok(out.text); // reps still get their recap
  // AI down: a short fallback, still one message.
  m._brain.leadershipBrief = async () => { throw new Error('down'); };
  slack.sent.length = 0;
  await m.runJob('brief');
  const fb = slack.sent.filter((s) => s.channel === 'CLEAD');
  assert.equal(fb.length, 1);
  assert.match(fb[0].text, /today's push/);
  assert.ok(fb[0].text.split('\n').length <= 12);
});

test('texts logged on the contact (not the deal) count as buying signals too', async () => {
  const { m, slack, contactNotes, setNow } = setup();
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  contactNotes['502'] = [{ cdate: acDate(NOW + 2 * MIN), note: 'Incoming WhatsApp: can we talk?' }];
  setNow(NOW + 3 * MIN);
  await m._proactive.callActivity();
  assert.ok(slack.sent.some((s) => /Jarek Adams texted at/.test(s.text) && /<@UELI> call back now/.test(s.text)));
});

test('email: a click alerts right away, a second open the same day alerts once, history never does', async () => {
  const { m, slack, email, setNow } = setup();
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  const nel = slack.sent.find((s) => /Nel Wilson/.test(s.text));
  email['501'] = [{ type: 'link_click', detail: 'Clicked https://x/old in: Old', timestamp: NOW - 864e5 }];
  await m._proactive.emailSignals(); // first pass only remembers
  assert.equal(slack.sent.filter((s) => /🔥|👀/.test(s.text)).length, 0);
  email['501'].push({ type: 'link_click', detail: 'Clicked https://4geeks.com/pricing in: Your offer', timestamp: NOW + 5 * MIN });
  setNow(NOW + 6 * MIN);
  assert.equal(await m._proactive.emailSignals(), 1);
  assert.ok(slack.sent.some((s) => s.thread_ts === nel.ts && /🔥 Nel Wilson just clicked https:\/\/4geeks.com\/pricing in: Your offer/.test(s.text)));
  // Opens on Jarek: one is not enough, two the same day is.
  email['502'] = [];
  await m._proactive.emailSignals();
  email['502'].push({ type: 'email_open', detail: 'Opened: Financing options', timestamp: NOW + 7 * MIN });
  setNow(NOW + 8 * MIN);
  assert.equal(await m._proactive.emailSignals(), 0);
  email['502'].push({ type: 'email_open', detail: 'Opened: Financing options', timestamp: NOW + 9 * MIN });
  setNow(NOW + 10 * MIN);
  assert.equal(await m._proactive.emailSignals(), 1);
  assert.ok(slack.sent.some((s) => /👀 Jarek Adams has opened our emails 2 times today \(last: Financing options\)/.test(s.text)));
  email['502'].push({ type: 'email_open', detail: 'Opened: Financing options', timestamp: NOW + 200 * MIN });
  setNow(NOW + 201 * MIN);
  assert.equal(await m._proactive.emailSignals(), 0);
});

test('calendar: Calendly booking on the rep calendar becomes an appointment; moves and cancellations follow', async () => {
  const cal = { evs: [], async events(email) { if (email === 'bad@4geeks.com') throw new Error('Google sign-in as bad@4geeks.com failed: unauthorized_client'); return cal.evs; }, clientEmail: 'hub@p.iam.gserviceaccount.com' };
  const records = [{ id: '60', name: 'Cal Guest', email: 'Cal@Mail.com', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', admissionsScore: 'Good', stage: 'Contacted', stageId: '1', contactId: '560' }];
  const cfg = { ...cfg0, reps: [ELI, { ...NAT, calendarEmail: 'bad@4geeks.com' }], leaders: [], leadershipChannel: 'CLEAD', slackToken: 'x', mode: 'live' };
  const slack = fakeSlack(); let t = NOW;
  const users = new Map([['155', { email: 'eli@4geeks.com' }]]);
  const m = createLeadManager({ cfg, store: memStore(), slack, brain: { async interpret() { return clean({ reply: 'ok', proposals: [] }); } }, client: { async listDealNotes() { return []; } }, calendar: cal, intel: null, getRecords: () => records, getLookups: () => ({ stagesById, usersById: users }), log: quiet, now: () => t });
  const at = '2026-12-17T20:00:00Z'; // Thu 3:00 PM NY
  cal.evs = [{ id: 'e1', status: 'confirmed', title: 'Admissions call with Cal', start: at, guests: [{ email: 'cal@mail.com' }] }, { id: 'e2', status: 'confirmed', title: 'Team sync', start: at, guests: [{ email: 'boss@4geeks.com' }] }];
  let out = await m.runJob('calendar', { send: true });
  assert.equal(out.booked, 1);
  assert.match(out.errors[0], /unauthorized_client/);
  assert.ok(slack.sent.some((s) => /📅 Cal Guest \(Cal@Mail.com\) booked a call for Thu 3:00 PM/.test(s.text)));
  out = await m.runJob('calendar', { send: true });
  assert.equal(out.booked, 0); // no repeat
  cal.evs[0] = { ...cal.evs[0], start: '2026-12-17T21:00:00Z' };
  out = await m.runJob('calendar', { send: true });
  assert.equal(out.moved, 1);
  cal.evs[0] = { ...cal.evs[0], status: 'cancelled' };
  out = await m.runJob('calendar', { send: true });
  assert.equal(out.cancelled, 1);
  assert.ok(slack.sent.some((s) => /Cal Guest \(Cal@Mail.com\) cancelled the call/.test(s.text)));
  const check = await m.calendarCheck();
  assert.equal(check.ok, false);
  assert.deepStrictEqual(check.reps.map((r) => r.ok), [true, false]);
  assert.equal(check.reps[0].calendar, 'eli@4geeks.com');
  t = NOW;
});

test('reps in other time zones: morning list at 9:00 their time, nudges in their hours, their clock in messages', async () => {
  const SEB = { key: 'sebastian', name: 'Sebastián', acUserId: '158', slackUserId: 'USEB', regions: ['Spain'], tz: 'Europe/Madrid', channel: 'CSEB' };
  const NOCH = { key: 'paula', name: 'Paula', acUserId: '73', slackUserId: 'UPAU', regions: ['LATAM'], tz: 'America/Caracas' };
  const records = [{ id: '70', name: 'Ana Ruiz', region: 'Spain', pipelineId: '16', bucket: 'Active / Other', ownerId: '158', admissionsScore: 'Good', stage: 'Contacted', stageId: '1', contactId: '570' }];
  const cfg = { ...cfg0, reps: [ELI, SEB, NOCH], leaders: [], leadershipChannel: 'CLEAD', slackToken: 'x', mode: 'live' };
  const slack = fakeSlack();
  const MAD9 = Date.parse('2026-12-16T08:00:00Z'); // Wed 09:00 Madrid = 03:00 New York
  let t = MAD9 - 30 * MIN;
  const cal = { async events() { return []; }, clientEmail: 'x' };
  const m = createLeadManager({ cfg, store: memStore(), slack, brain: { async interpret() { return clean({ reply: 'ok', proposals: [] }); } }, client: { async listDealNotes() { return []; }, async listContactNotes() { return []; } }, calendar: cal, intel: null, getRecords: () => records, getLookups: () => ({ stagesById, usersById: new Map() }), log: quiet, now: () => t });
  // Paula has no channel yet: not active in live mode, but her calendar is still checked.
  assert.deepStrictEqual(m.status().reps.map((r) => [r.key, r.active]), [['eli', true], ['sebastian', true], ['paula', false]]);
  assert.equal((await m.calendarCheck()).reps.length, 3);
  await m.tick();
  assert.equal(slack.sent.length, 0); // 08:30 Madrid: nothing yet
  t = MAD9 + MIN;
  await m.tick();
  assert.ok(slack.sent.some((s) => s.channel === 'CSEB' && /Good morning Sebastián/.test(s.text)));
  assert.ok(!slack.sent.some((s) => s.channel === 'CELI')); // 03:01 in New York
  // A text at 10:00 Madrid shows as 10:00 AM for him; the nudge comes in his working hours.
  const row = m._state.deals.get('70');
  row.signal = { at: new Date(MAD9 + 60 * MIN).toISOString(), how: 'texted' };
  t = MAD9 + 80 * MIN;
  await m._proactive.signalCheck();
  assert.ok(slack.sent.some((s) => s.channel === 'CSEB' && /Ana Ruiz texted 20 min ago/.test(s.text)));
  t = Date.parse('2026-12-16T21:00:00Z'); // 22:00 Madrid
  row.signal = { at: new Date(t - 60 * MIN).toISOString(), how: 'called' };
  const before = slack.sent.length;
  await m._proactive.signalCheck();
  assert.equal(slack.sent.length, before);
});

test('Spanish for Spain and LATAM reps: morning list, lead thread, buttons, nudges, first look', async () => {
  const SEB = { key: 'sebastian', name: 'Sebastián', acUserId: '158', slackUserId: 'USEB', regions: ['Spain'], tz: 'Europe/Madrid', lang: 'es', channel: 'CSEB' };
  const records = [{ id: '70', name: 'Ana Ruiz', region: 'Spain', pipelineId: '16', bucket: 'Active / Other', ownerId: '158', admissionsScore: 'Good', stage: 'Contacted', stageId: '1', contactId: '570' }];
  const cfg = { ...cfg0, reps: [SEB], leaders: [], leadershipChannel: 'CLEAD', slackToken: 'x', mode: 'live' };
  const slack = fakeSlack();
  let t = Date.parse('2026-12-16T08:05:00Z'); // 09:05 Madrid
  let seenLang = null;
  const brain = { async interpret(input) { seenLang = input.lead.repLanguage; return clean({ reply: 'Perfecto', proposals: [{ kind: 'note', text: 'Call booked.' }], status: 'waiting_lead' }); } };
  const m = createLeadManager({ cfg, store: memStore(), slack, brain, client: { async listDealNotes() { return []; }, async listContactNotes() { return []; }, async addDealNote() { return {}; } }, intel: null, getRecords: () => records, getLookups: () => ({ stagesById, usersById: new Map() }), log: quiet, now: () => t });
  await m.runJob('agenda', { send: true });
  assert.ok(slack.sent.some((s) => /¡Buenos días Sebastián! \*1 lead\* para hoy/.test(s.text)));
  const root = slack.sent.find((s) => /Ana Ruiz/.test(s.text));
  assert.match(root.text, /¿Cuál es el siguiente paso con Ana y cuándo\?/);
  await m.inbound({ channel: 'CSEB', user: 'USEB', text: 'la llamé, agendamos', ts: '9', thread_ts: root.ts, immediate: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seenLang, 'Spanish');
  const card = slack.sent.find((s) => s.blocks);
  assert.match(card.blocks[0].text.text, /¿Guardar en ActiveCampaign\?/);
  assert.equal(card.blocks[1].elements[0].text.text, '✅ Guardar');
  // The automatic next step is asked in Spanish too.
  assert.match(m._state.deals.get('70').followUp.question, /siguiente paso con Ana/);
  // Speed nudge in Spanish, first look in Spanish.
  await m.runJob('triggers');
  records.push({ id: '71', name: 'Luis Gil', region: 'Spain', pipelineId: '16', bucket: 'Active / Other', ownerId: '158', stage: 'New', stageId: '1', contactId: '571', createdAt: new Date(t).toISOString() });
  await m.runJob('triggers');
  const nl = slack.sent.find((s) => /Nuevo lead asignado: Luis Gil/.test(s.text));
  assert.match(nl.text, /Primera impresión/);
  t += 6 * MIN;
  await m._proactive.speedCheck();
  assert.ok(slack.sent.some((s) => /Luis Gil entró hace 6 min/.test(s.text)));
});

// ------------------------------------------------- lead links and live checks
test('every lead is named with its AC link, or full name and email, never a bare first name', () => {
  const A2 = require('../lib/leadmgr/agenda');
  const r = { id: '11', name: 'nel wilson', email: 'nel@mail.com' };
  assert.equal(A2.leadRef(r, 'https://x.activehosted.com'), '<https://x.activehosted.com/app/deals/11|Nel Wilson>');
  assert.equal(A2.leadRef(r, null), 'Nel Wilson (nel@mail.com)');
  assert.equal(A2.leadRef({ id: '9', email: 'a@b.com' }, null), 'a@b.com');
  assert.equal(A2.leadRef({ id: '9', name: 'A <b> | c' }, 'https://x'), '<https://x/app/deals/9|A b  C>');
});

test('live check: a CRM note after Lali\'s question counts as the answer, so no reminder', async () => {
  const { m, slack, notes, setNow } = setup();
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  slack.sent.length = 0;
  notes['11'] = [{ cdate: acDate(NOW + 60 * MIN), note: 'Called, he is reviewing the financing docs, follow up Friday' }];
  setNow(NOW + 121 * MIN);
  await m._proactive.ladder();
  const msg = slack.sent.find((s) => /🔔/.test(s.text));
  assert.ok(msg, 'Jarek still gets a reminder');
  assert.doesNotMatch(msg.text, /Nel Wilson/);
  assert.match(msg.text, /Jarek Adams/);
});

test('live check: deals won, lost or reassigned in AC since the last refresh get no message', async () => {
  const { m, slack, client } = setup({ records: [{ id: '50', name: 'Offer Person', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', admissionsScore: 'Good', stage: 'Offer Sent', stageId: '1', contactId: '550', offerSentDate: '2026-12-13' }] });
  const live = { 11: { status: '1', owner: '155', stage: '1' }, 12: { status: '0', owner: '178', stage: '1' }, 50: { status: '0', owner: '155', stage: '2' } };
  client.getDeal = async (id) => live[id] || null;
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  const roots = slack.sent.filter((s) => s.channel === 'CELI' && !s.thread_ts);
  assert.ok(!roots.some((s) => /Nel Wilson|Jarek Adams/.test(s.text)), 'won and reassigned leads dropped from the morning list');
  assert.ok(roots.some((s) => /Offer Person/.test(s.text)));
  const ns = await m.runJob('nextsteps');
  assert.ok(!ns.asked.some((x) => ['11', '12'].includes(x.id)));
});

test('live check: offer chase skipped when the rep updated the deal in the last day', async () => {
  const { m, slack, notes } = setup({ records: [{ id: '50', name: 'Offer Person', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', admissionsScore: 'Good', stage: 'Offer Sent', stageId: '1', contactId: '550', offerSentDate: '2026-12-13' }] });
  notes['50'] = [{ cdate: acDate(NOW - 3 * 3600 * 1000), note: 'Spoke with her, signing tonight' }, { cdate: acDate(NOW - 3600 * 1000), note: 'Offer reminder — via Lali (confirmed by Eli)' }];
  const out = await m.runJob('closing');
  assert.equal(out.chased.length, 0);
  assert.ok(!slack.sent.some((s) => /💰/.test(s.text)));
  // Lali's own notes don't count as the rep working it.
  const { m: m2, notes: notes2 } = setup({ records: [{ id: '50', name: 'Offer Person', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', admissionsScore: 'Good', stage: 'Offer Sent', stageId: '1', contactId: '550', offerSentDate: '2026-12-13' }] });
  notes2['50'] = [{ cdate: acDate(NOW - 3600 * 1000), note: 'Offer reminder — via Lali (confirmed by Eli)' }];
  assert.equal((await m2.runJob('closing')).chased.length, 1);
});
