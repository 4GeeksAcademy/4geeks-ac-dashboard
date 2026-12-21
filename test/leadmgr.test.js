'use strict';
const test = require('node:test');
const assert = require('node:assert');
const A = require('../lib/leadmgr/agenda');
const W = require('../lib/leadmgr/writes');
const { clean } = require('../lib/leadmgr/brain');
const { createLeadManager } = require('../lib/leadmgr/manager');
const { loadConfig } = require('../lib/leadmgr/config');

const quiet = { log() {}, warn() {}, error() {} };
const NOW = Date.parse('2026-12-16T14:00:00Z'); // Wed 09:00 New York
const memStore = () => {
  const items = new Map(); const actions = [];
  return {
    kind: 'mem', actions,
    async all(kind) { return [...items.entries()].filter(([k]) => k.startsWith(kind + '|')).map(([k, v]) => ({ ...v, id: k.split('|')[1] })); },
    async get(kind, id) { const v = items.get(`${kind}|${id}`); return v ? { ...v, id } : null; },
    async put(kind, id, data) { items.set(`${kind}|${id}`, JSON.parse(JSON.stringify(data))); },
    async logAction(a) { actions.push(a); return a; },
  };
};
const fakeSlack = () => {
  const sent = []; let n = 0;
  return { sent, async post(channel, text, opts = {}) { n++; const ts = `100.${n}`; sent.push({ channel, text, ts, ...opts }); return { ts }; }, async update(channel, ts, text) { sent.push({ channel, ts, text, update: true }); return {}; }, async call(m, p) { sent.push({ method: m, ...p }); return {}; } };
};
const fakeClient = () => {
  const calls = [];
  return { calls,
    async addDealNote(id, note) { calls.push(['note', id, note]); return {}; },
    async updateDeal(id, f) { calls.push(['deal', id, f]); return {}; },
    async setContactFieldValue(c, f, v) { calls.push(['contactField', c, f, v]); return {}; },
    async setDealCustomField(id, f, v) { calls.push(['dealField', id, f, v]); return {}; },
    async listDealCustomFieldMeta() { return [{ id: 2, options: ['Price', 'Not interested'] }]; },
    async listDealNotes() { return []; },
  };
};
const stagesById = new Map([['1', { id: '1', title: 'Contacted', group: '5', order: 1 }], ['2', { id: '2', title: 'Offer Sent', group: '5', order: 2 }], ['9', { id: '9', title: 'Nuevo', group: '16', order: 1 }]]);

const recs = () => [
  { id: '11', name: 'Nel Wilson', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', admissionsScore: 'Very Good', stage: 'Contacted', stageId: '1', contactId: '501' },
  { id: '12', name: 'jarek adams', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', admissionsScore: 'Good', stage: 'Contacted', stageId: '1', contactId: '502' },
  { id: '13', name: 'Old Lead', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', admissionsScore: 'Good', stage: 'Contacted', stageId: '1', contactId: '503' },
  { id: '14', name: 'Bad Lead', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', admissionsScore: 'Bad', stage: 'Contacted', stageId: '1', contactId: '504' },
  { id: '15', name: 'Other Rep', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '178', admissionsScore: 'Good', stage: 'Contacted', stageId: '1', contactId: '505' },
  { id: '16', name: 'Won Lead', region: 'USA', pipelineId: '5', bucket: 'Won', ownerId: '155', admissionsScore: 'Good', stage: 'Won', stageId: '1', contactId: '506' },
  { id: '17', name: 'Bad Two', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '178', admissionsScore: 'Bad', stage: 'Contacted', stageId: '1', contactId: '507' },
];
const sums = {
  11: { intent: 4, ballInCourt: 'lead', metrics: { daysSinceLastTouch: 2 }, summary: 'Approved financing, wants a coach call', stuckAt: 'decision' },
  12: { intent: 3, ballInCourt: 'rep', ballReason: 'lead_replied_last', lastLeadAt: '2026-12-15T15:00:00Z', metrics: { daysSinceLastTouch: 1 } },
  13: { intent: 2, ballInCourt: 'lead', metrics: { daysSinceLastTouch: 30 } },
};
const ELI = { key: 'eli', name: 'Eli', acUserId: '155', slackUserId: 'UELI', regions: ['USA'], channel: 'CELI' };

function setup({ mode = 'live', brainOut } = {}) {
  const records = recs();
  const cfg = { ...loadConfig({ LEADMGR_MODE: mode }), reps: [ELI, { key: 'natasha', name: 'Natasha', acUserId: '178', slackUserId: 'UNAT', regions: ['USA'], channel: 'CNAT' }], leaders: ['UBOSS'], leadershipChannel: 'CLEAD', slackToken: 'x', mode };
  const slack = fakeSlack(); const client = fakeClient(); const store = memStore();
  const brain = { async interpret() { return clean(brainOut || { reply: 'Thanks!', proposals: [{ kind: 'note', text: 'Call booked Thursday 3pm.' }, { kind: 'stage', stage: 'Offer Sent' }, { kind: 'score', value: 'Excellent' }], appointment: { at: '2026-12-17T15:00:00-05:00', what: 'call' }, status: 'scheduled' }); } };
  let t = NOW;
  const m = createLeadManager({ cfg, store, slack, brain, client, intel: { leadSummary: (id) => sums[id] || null, markStale() {} }, getRecords: () => records, getLookups: () => ({ stagesById }), log: quiet, now: () => t });
  return { m, slack, client, store, records, setNow: (x) => { t = x; } };
}

test('slack: waits and retries when Slack rate-limits a burst', async () => {
  const { createSlack } = require('../lib/leadmgr/slack');
  let n = 0; const waits = [];
  const fetchImpl = async () => { n++; return n < 3
    ? { status: 429, headers: { get: () => '1' }, async json() { return { ok: false, error: 'ratelimited' }; } }
    : { status: 200, headers: { get: () => null }, async json() { return { ok: true, ts: '1.1' }; } }; };
  const s = createSlack({ token: 'x', fetchImpl, sleep: async (ms) => { waits.push(ms); } });
  assert.equal((await s.post('C1', 'hi')).ts, '1.1');
  assert.deepStrictEqual(waits, [1000, 1000]);
  const bad = createSlack({ token: 'x', fetchImpl: async () => ({ status: 200, headers: { get: () => null }, async json() { return { ok: false, error: 'channel_not_found' }; } }), sleep: async () => {} });
  await assert.rejects(bad.post('C1', 'hi'), /channel_not_found/);
});

test('agenda: only the rep\'s open Good+ leads, waiting-on-us first, then intent', () => {
  const { list, total } = A.repLeads(recs(), ELI, (id) => sums[id] || null, { now: NOW });
  assert.deepStrictEqual(list.map((x) => x.r.id), ['12', '11', '13']);
  assert.equal(total, 3);
  assert.deepStrictEqual(list.map((x) => x.tier), ['top', 'top', 'revive']);
  assert.equal(A.shortName('jarek adams'), 'Jarek A.');
  assert.match(A.questionFor(list[0]), /Jarek reached out last/);
});

test('writes: whitelist, exact AC values, own pipeline only', () => {
  const r = recs()[0];
  const ctx = { record: r, stages: [...stagesById.values()], scores: ['Bad', 'Good', 'Very Good'], lostReasons: ['Price'] };
  assert.equal(W.validate({ kind: 'stage', stage: 'offer sent' }, ctx).item.stage, 'Offer Sent');
  assert.equal(W.validate({ kind: 'stage', stage: 'Nuevo' }, ctx).ok, false); // Spain stage
  assert.equal(W.validate({ kind: 'score', value: 'Excellent' }, ctx).ok, false);
  assert.equal(W.validate({ kind: 'score', value: 'Very Good' }, ctx).ok, false); // unchanged
  assert.equal(W.validate({ kind: 'score', value: 'good' }, ctx).item.value, 'Good');
  assert.equal(W.validate({ kind: 'lost', reason: 'Too far' }, ctx).ok, false);
  assert.equal(W.validate({ kind: 'delete' }, ctx).ok, false);
  assert.equal(W.validate({ kind: 'field', field: 'owner', value: '1' }, ctx).ok, false);
  assert.equal(W.validate({ kind: 'stage', stage: 'Offer Sent' }, ctx).item.sensitive, true);
});

test('morning list posts one thread per lead and a rep reply becomes a proposal; confirm writes and logs', async () => {
  const { m, slack, client, store } = setup();
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  const roots = slack.sent.filter((s) => s.channel === 'CELI' && !s.thread_ts);
  assert.equal(roots.length, 4); // header + 3 leads
  const nel = roots.find((s) => /Nel Wilson/.test(s.text));
  const res = await m.inbound({ channel: 'CELI', user: 'UELI', text: 'Talked to him, call booked Thu 3pm, sent the offer', ts: '200.1', thread_ts: nel.ts, immediate: true });
  assert.equal(res.handled, true);
  await m.processDeal('11');
  const prop = slack.sent.find((s) => s.blocks);
  assert.ok(prop, 'proposal posted');
  assert.match(prop.blocks[0].text.text, /Note: “Call booked/);
  assert.match(prop.blocks[0].text.text, /⚠️ Stage: Contacted → \*Offer Sent\*/);
  assert.doesNotMatch(prop.blocks[0].text.text, /Excellent/); // invalid score dropped
  // Someone else can't confirm.
  const id = prop.blocks[1].elements[0].value;
  const denied = await m.action({ actionId: 'lm_confirm', value: id, user: 'UNAT', channel: 'CELI', messageTs: prop.ts });
  assert.equal(denied.forbidden, true);
  assert.equal(client.calls.length, 0);
  const ok = await m.action({ actionId: 'lm_confirm', value: id, user: 'UELI', channel: 'CELI', messageTs: prop.ts });
  assert.equal(ok.ok, true);
  assert.deepStrictEqual(client.calls.map((c) => c[0]), ['note', 'deal']);
  assert.match(client.calls[0][2], /via Lali \(confirmed by Eli\)/);
  assert.equal(store.actions.length, 2);
  assert.equal(store.actions[1].payload.before, 'Contacted');
  // A second click does nothing.
  assert.equal((await m.action({ actionId: 'lm_confirm', value: id, user: 'UELI', channel: 'CELI', messageTs: prop.ts })).ok, false);
  assert.equal(client.calls.length, 2);
});

test('shadow mode: everything goes to leadership, nothing is written', async () => {
  const { m, slack, client } = setup({ mode: 'shadow' });
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  assert.ok(slack.sent.every((s) => s.channel === 'CLEAD'));
  assert.match(slack.sent[0].text, /shadow → Eli/);
  const root = slack.sent.find((s) => /Nel Wilson/.test(s.text));
  await m.inbound({ channel: 'CLEAD', user: 'UBOSS', text: 'call booked thursday', ts: '9.1', thread_ts: root.ts, immediate: true });
  await m.processDeal('11');
  const prop = slack.sent.find((s) => s.blocks);
  await m.action({ actionId: 'lm_confirm', value: prop.blocks[1].elements[0].value, user: 'UBOSS', channel: 'CLEAD', messageTs: prop.ts });
  assert.equal(client.calls.length, 0);
});

test('appointment: reminder 15 min before, "what happened" 30 min after', async () => {
  const { m, slack, setNow } = setup();
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  const nel = slack.sent.find((s) => /Nel Wilson/.test(s.text));
  await m.inbound({ channel: 'CELI', user: 'UELI', text: 'call Thursday 3pm', ts: '2', thread_ts: nel.ts, immediate: true });
  await m.processDeal('11');
  const appt = Date.parse('2026-12-17T20:00:00Z');
  setNow(appt - 10 * 60000); await m.runJob('triggers');
  assert.ok(slack.sent.some((s) => s.thread_ts === nel.ts && /⏰ call with Nel Wilson at 3:00/.test(s.text)));
  setNow(appt + 31 * 60000); await m.runJob('triggers');
  assert.ok(slack.sent.some((s) => s.thread_ts === nel.ts && /Did the call with Nel Wilson happen/.test(s.text)));
});

test('new assignment: first pass only remembers; then every new lead is announced with a first look', async () => {
  const { m, slack, records } = setup();
  await m.runJob('triggers');
  assert.equal(slack.sent.length, 0);
  // History: 20 scored USA leads from campaign 77, 12 of them Good+ (60%) vs a lower market average.
  for (let i = 0; i < 20; i++) records.push({ id: `h${i}`, name: 'Past', region: 'USA', bucket: 'Lost - Classified', ownerId: '1', campaign: '77', date: '2026-11-01', admissionsScore: i < 12 ? 'Good' : 'Bad' });
  for (let i = 0; i < 40; i++) records.push({ id: `b${i}`, name: 'Past', region: 'USA', bucket: 'Lost - Classified', ownerId: '1', campaign: '88', date: '2026-11-01', admissionsScore: i < 4 ? 'Good' : 'Bad' });
  records.push({ id: '20', name: 'Ashlee Woods', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '178', campaign: '77', course: 'AI Engineering', scoreBand: 'High engagement', stage: 'New', stageId: '1', contactId: '520' });
  records.push({ id: '21', name: 'Scored One', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '178', admissionsScore: 'Very Good', stage: 'New', stageId: '1', contactId: '521' });
  // Reassignment counts as new for the new owner.
  records.find((r) => r.id === '15').ownerId = '155';
  const out = await m.runJob('triggers');
  assert.equal(out.newAssigned, 3);
  const ash = slack.sent.find((s) => /New lead assigned: Ashlee Woods/.test(s.text));
  assert.equal(ash.channel, 'CNAT');
  assert.match(ash.text, /🟢 Looks promising — \*first look:\* 60% of 20 past leads from this campaign were scored Good\+ \(USA average 2\d%\)/);
  assert.match(ash.text, /Email engagement: High engagement/);
  assert.match(ash.text, /Not scored yet/);
  assert.match(slack.sent.find((s) => /Scored One/.test(s.text)).text, /Scored \*Very Good\*/);
  assert.ok(slack.sent.some((s) => s.channel === 'CELI' && /Other Rep/.test(s.text)));
  // Nothing repeats.
  slack.sent.length = 0;
  await m.runJob('triggers');
  assert.equal(slack.sent.filter((s) => /New lead assigned/.test(s.text)).length, 0);
});

test('messages outside a thread: command, name match, or ask which lead', async () => {
  const { m, slack } = setup();
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  slack.sent.length = 0;
  await m.inbound({ channel: 'CELI', user: 'UELI', text: 'agenda', ts: '5' });
  assert.match(slack.sent[0].text, /Your list right now/);
  const r = await m.inbound({ channel: 'CELI', user: 'UELI', text: 'Jarek paid the $500', ts: '6', immediate: true });
  assert.equal(r.dealId, '12');
  slack.sent.length = 0;
  await m.inbound({ channel: 'CELI', user: 'UELI', text: 'someone called', ts: '7' });
  assert.match(slack.sent[0].text, /which lead is this about/);
  assert.equal((await m.inbound({ channel: 'CRANDOM', user: 'UELI', text: 'hi', ts: '8' })).handled, false);
});

test('questions outside a lead thread: leadership and reps get an answer from the snapshot', async () => {
  const { m, slack } = setup({ mode: 'shadow' });
  const asked = [];
  m._brain.answer = async (q) => { asked.push(q); return `answer ${asked.length}`; };
  // Leadership: a top-level @Lali question covers every rep.
  const r = await m.inbound({ channel: 'CLEAD', user: 'UBOSS', text: 'can you give me USA leads updates?', ts: '50.1' });
  assert.equal(r.asked, true);
  assert.deepStrictEqual(asked[0].snapshot.reps.map((x) => x.rep), ['Eli', 'Natasha']);
  assert.ok(asked[0].snapshot.reps[0].leads.some((l) => l.name === 'Nel Wilson' && /financing/.test(l.summary)));
  assert.equal(asked[0].asker, 'someone');
  const reply = slack.sent.find((s) => s.text === 'answer 1');
  assert.equal(reply.thread_ts, '50.1');
  // A follow-up in the same thread carries the conversation.
  await m.inbound({ channel: 'CLEAD', user: 'UBOSS', text: 'and Natasha?', ts: '50.3', thread_ts: '50.1' });
  assert.equal(asked[1].history.length, 2);
  // Someone who isn't a leader is ignored in the leadership channel.
  assert.equal((await m.inbound({ channel: 'CLEAD', user: 'UELI', text: 'hi', ts: '51' })).handled, false);
});

test('a rep asking a general question gets an answer about their own leads only', async () => {
  const { m, slack } = setup();
  const asked = [];
  m._brain.answer = async (q) => { asked.push(q); return 'Start with Jarek.'; };
  await m.inbound({ channel: 'CELI', user: 'UELI', text: 'what should I do first today?', ts: '60' });
  assert.deepStrictEqual(asked[0].snapshot.reps.map((x) => x.rep), ['Eli']);
  assert.equal(slack.sent.find((s) => s.text === 'Start with Jarek.').thread_ts, '60');
  await m.inbound({ channel: 'CELI', user: 'UELI', text: 'and after that?', ts: '62', thread_ts: '60' });
  assert.equal(asked.length, 2);
});

test('brief, check-in and recap read from the conversation state', async () => {
  const { m, slack, setNow } = setup();
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  const nel = slack.sent.find((s) => /Nel Wilson/.test(s.text));
  await m.inbound({ channel: 'CELI', user: 'UELI', text: 'sent the offer', ts: '3', thread_ts: nel.ts, immediate: true });
  const check = m.checkinText({ key: 'eli', name: 'Eli' });
  assert.match(check, /2 leads still need/);
  assert.doesNotMatch(check, /Nel/);
  assert.match(m.recapText(), /\*Eli\*: 1\/3 leads updated/);
  setNow(NOW + 864e5); // next day
  assert.match(m.briefText(), /reply to 2 questions left open yesterday/);
  assert.match(m.briefText(), /answer 1 lead waiting on us: Jarek Adams/);
});
