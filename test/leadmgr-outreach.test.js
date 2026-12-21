'use strict';
const test = require('node:test');
const assert = require('node:assert');
const O = require('../lib/leadmgr/outreach');
const { clean } = require('../lib/leadmgr/brain');
const { createLeadManager } = require('../lib/leadmgr/manager');
const { loadConfig } = require('../lib/leadmgr/config');

const quiet = { log() {}, warn() {}, error() {} };
const NOW = Date.parse('2026-12-16T15:00:00Z'); // Wed 10:00 New York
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
  return { sent, async post(channel, text, opts = {}) { n++; const ts = `100.${n}`; sent.push({ channel, text, ts, ...opts }); return { ts }; }, async update(channel, ts, text) { sent.push({ channel, ts, text, update: true }); return {}; }, async call(m, p) { sent.push({ method: m, ...p }); return {}; } };
};
const ELI = { key: 'eli', name: 'Eli', fullName: 'Eli Pilowsky', acUserId: '155', slackUserId: 'UELI', regions: ['USA'], channel: 'CELI', smsFrom: '+17863055288' };
const rec = () => ({ id: '11', name: 'Nel Wilson', region: 'USA', pipelineId: '5', bucket: 'Active / Other', ownerId: '155', admissionsScore: 'Very Good', stage: 'Contacted', stageId: '1', contactId: '501', phone: '(305) 555-0101', email: 'nel@example.com' });

function setup({ mode = 'live', proposals, notes = [], rep = ELI } = {}) {
  const records = [rec()];
  const cfg = { ...loadConfig({ LEADMGR_MODE: mode }), reps: [rep], leaders: ['UBOSS'], leadershipChannel: 'CLEAD', mode };
  const slack = fakeSlack();
  const notesAdded = [];
  const client = { async addDealNote(id, n) { notesAdded.push(n); }, async listDealNotes() { return notes; }, async listContactNotes() { return []; }, async listDealCustomFieldMeta() { return []; } };
  const sent = { sms: [], email: [] };
  const outreach = { async sms(m) { sent.sms.push(m); return {}; }, async email(m) { sent.email.push(m); return {}; } };
  const leads = [];
  const brain = { async interpret(input) { leads.push(input.lead); return clean({ reply: 'Draft below.', proposals, status: 'waiting_lead' }); } };
  let t = NOW;
  const usersById = new Map([['155', { email: 'epilowsky@4geeksacademy.com' }]]);
  const m = createLeadManager({ cfg, store: memStore(), slack, brain, client, outreach, intel: null, getRecords: () => records, getLookups: () => ({ stagesById: new Map(), usersById }), log: quiet, now: () => t });
  return { m, slack, sent, notesAdded, leads, setNow: (x) => { t = x; } };
}
async function talk(m, slack, text = 'text him that the financing link is ready') {
  await m.runJob('agenda', { send: true, repKey: 'eli' });
  const root = slack.sent.find((s) => /Nel Wilson/.test(s.text));
  await m.inbound({ channel: root.channel, user: 'UELI', text, ts: '200.1', thread_ts: root.ts, immediate: true });
  await m.processDeal('11');
  return slack.sent.filter((s) => s.blocks);
}

test('outreach helpers: E.164, the Gmail message, STOP replies', () => {
  assert.equal(O.e164('(786) 555-1234', 'USA'), '+17865551234');
  assert.equal(O.e164('1 786 555 1234', 'USA'), '+17865551234');
  assert.equal(O.e164('+34 600 11 22 33', 'Spain'), '+34600112233');
  assert.equal(O.e164('600112233', 'Spain'), null);
  const raw = Buffer.from(O.buildRaw({ from: 'eli@x.com', fromName: 'Eli Pilowsky', to: 'nel@example.com', subject: 'Tu financiación', text: 'Hola Nel' }), 'base64url').toString();
  assert.match(raw, /From: Eli Pilowsky <eli@x\.com>/);
  assert.match(raw, /Subject: =\?UTF-8\?B\?/);
  assert.ok(O.optedOut(['Inbound SMS: STOP']));
  assert.ok(!O.optedOut(['He will stop by the campus']));
});

test('JustCall: posts the text from the rep number with key:secret auth', async () => {
  const calls = [];
  const send = O.createJustCall({ apiKey: 'k', apiSecret: 's', fetchImpl: async (url, o) => { calls.push({ url, o }); return { ok: true, async json() { return { status: 'success', data: { id: 9 } } } }; } });
  const r = await send({ from: '+17863055288', to: '+13055550101', body: 'Hi Nel' });
  assert.equal(r.id, 9);
  assert.equal(calls[0].url, 'https://api.justcall.io/v2.1/texts/new');
  assert.equal(calls[0].o.headers.authorization, 'k:s');
  assert.deepStrictEqual(JSON.parse(calls[0].o.body), { justcall_number: '+17863055288', contact_number: '+13055550101', body: 'Hi Nel', restrict_once: 'Yes' });
});

test('a drafted text gets its own Send card; Send sends from the rep number and counts as contact', async () => {
  const { m, slack, sent, leads } = setup({ proposals: [{ kind: 'note', text: 'Financing link ready.' }, { kind: 'sms', text: 'Nel, your financing link is ready! - Eli, 4Geeks' }] });
  const cards = await talk(m, slack);
  assert.equal(leads[0].canText, true);
  assert.equal(leads[0].canEmail, true);
  assert.equal(leads[0].leadLanguage, 'English');
  assert.equal(cards.length, 2); // Save card + Send card
  const card = cards.find((c) => /Send this to the lead/.test(c.blocks[0].text.text));
  assert.match(card.blocks[0].text.text, /Text to Nel \(…0101\)/);
  assert.equal(card.blocks[1].elements[0].text.text, '📤 Send');
  const res = await m.action({ actionId: 'lm_confirm', value: card.blocks[1].elements[0].value, user: 'UELI', channel: card.channel, messageTs: card.ts });
  assert.equal(res.ok, true);
  assert.deepStrictEqual(sent.sms, [{ from: '+17863055288', to: '+13055550101', body: 'Nel, your financing link is ready! - Eli, 4Geeks' }]);
  assert.match(slack.sent[slack.sent.length - 1].text, /📤 Sent by Eli/);
  const row = m._state.deals.get('11');
  assert.equal(row.sent.length, 1);
});

test('guardrails: shadow, outside the lead hours, daily cap, STOP', async () => {
  // Shadow: confirmed but not sent.
  let s = setup({ mode: 'shadow', proposals: [{ kind: 'sms', text: 'Hi Nel' }] });
  let cards = await talk(s.m, s.slack);
  await s.m.action({ actionId: 'lm_confirm', value: cards[0].blocks[1].elements[0].value, user: 'UBOSS', channel: cards[0].channel, messageTs: cards[0].ts });
  assert.equal(s.sent.sms.length, 0);
  assert.match(s.slack.sent[s.slack.sent.length - 1].text, /not sent \(shadow mode\)/);
  // 21:00 in New York: held back.
  s = setup({ proposals: [{ kind: 'sms', text: 'Hi Nel' }] });
  cards = await talk(s.m, s.slack);
  s.setNow(Date.parse('2026-12-17T02:00:00Z'));
  await s.m.action({ actionId: 'lm_confirm', value: cards[0].blocks[1].elements[0].value, user: 'UELI', channel: cards[0].channel, messageTs: cards[0].ts });
  assert.equal(s.sent.sms.length, 0);
  assert.match(s.slack.sent[s.slack.sent.length - 1].text, /outside the lead's 09:00–20:00/);
  // The lead replied STOP.
  s = setup({ proposals: [{ kind: 'sms', text: 'Hi Nel' }], notes: [{ note: 'SMS from lead: STOP', cdate: '2026-12-10T10:00:00Z' }] });
  cards = await talk(s.m, s.slack);
  await s.m.action({ actionId: 'lm_confirm', value: cards[0].blocks[1].elements[0].value, user: 'UELI', channel: cards[0].channel, messageTs: cards[0].ts });
  assert.equal(s.sent.sms.length, 0);
  assert.match(s.slack.sent[s.slack.sent.length - 1].text, /replied STOP/);
  // Cap: two a day.
  s = setup({ proposals: [{ kind: 'sms', text: 'Hi Nel' }] });
  const row = (await talk(s.m, s.slack)) && s.m._state.deals.get('11');
  row.sent = [{ at: new Date(NOW - 3600e3).toISOString(), kind: 'sms' }, { at: new Date(NOW - 1800e3).toISOString(), kind: 'email' }];
  const card = s.slack.sent.filter((x) => x.blocks).pop();
  await s.m.action({ actionId: 'lm_confirm', value: card.blocks[1].elements[0].value, user: 'UELI', channel: card.channel, messageTs: card.ts });
  assert.equal(s.sent.sms.length, 0);
  assert.match(s.slack.sent[s.slack.sent.length - 1].text, /already 2 messages/);
});

test('email: sent from the rep\'s Gmail and noted on the deal; Change it sends nothing', async () => {
  const { m, slack, sent, notesAdded } = setup({ proposals: [{ kind: 'email', subject: 'Your financing link', text: 'Hi Nel,\nHere it is.\nEli Pilowsky, 4Geeks Academy' }] });
  const cards = await talk(m, slack, 'email him the financing link');
  assert.match(cards[0].blocks[0].text.text, /Email to Nel: \*Your financing link\*/);
  await m.action({ actionId: 'lm_confirm', value: cards[0].blocks[1].elements[0].value, user: 'UELI', channel: cards[0].channel, messageTs: cards[0].ts });
  assert.deepStrictEqual(sent.email[0], { from: 'epilowsky@4geeksacademy.com', fromName: 'Eli Pilowsky', to: 'nel@example.com', subject: 'Your financing link', text: 'Hi Nel,\nHere it is.\nEli Pilowsky, 4Geeks Academy' });
  assert.match(notesAdded[0], /Email sent to the lead: “Your financing link”/);
  const s2 = setup({ proposals: [{ kind: 'email', subject: 'Hi', text: 'Hello there Nel' }] });
  const c2 = await talk(s2.m, s2.slack);
  await s2.m.action({ actionId: 'lm_reject', value: c2[0].blocks[1].elements[0].value, user: 'UELI', channel: c2[0].channel, messageTs: c2[0].ts });
  assert.equal(s2.sent.email.length, 0);
  assert.match(s2.slack.sent[s2.slack.sent.length - 1].text, /didn't send it/);
});

test('no texts for a rep without a JustCall number; LEADMGR_SEND=off turns sending off', async () => {
  const { smsFrom, ...noNumber } = ELI;
  const s = setup({ proposals: [{ kind: 'sms', text: 'Hola' }], rep: noNumber });
  const cards = await talk(s.m, s.slack);
  assert.equal(s.leads[0].canText, false);
  assert.equal(s.leads[0].canEmail, true);
  assert.equal(cards.length, 0); // the text is dropped, nothing to send
  assert.equal(loadConfig({ LEADMGR_SEND: 'off' }).send.on, false);
  assert.equal(loadConfig({}).send.perLeadPerDay, 2);
});

test('gmail check signs in as each rep without sending, and names who fails', async () => {
  const { createLeadManager } = require('../lib/leadmgr/manager');
  const tried = [];
  const email = async () => { throw new Error('should not send'); };
  email.check = async (from) => { tried.push(from); if (from.startsWith('nat')) throw new Error('unauthorized_client'); return true; };
  const cfg = { ...require('../lib/leadmgr/config').loadConfig({ LEADMGR_MODE: 'live' }), reps: [{ key: 'eli', name: 'Eli', acUserId: '155', email: 'eli@4geeks.com', channel: 'C1' }, { key: 'nat', name: 'Natasha', acUserId: '178', email: 'nat@4geeks.com', channel: 'C2' }], slackToken: 'x', mode: 'live' };
  const m = createLeadManager({ cfg, store: { async all() { return []; }, async get() { return null; }, async put() {} }, slack: { async call() { return {}; } }, brain: {}, client: {}, intel: null, outreach: { email }, getRecords: () => [], getLookups: () => ({}), log: { log() {}, warn() {} } });
  const g = await m.gmailCheck();
  assert.deepStrictEqual(tried, ['eli@4geeks.com', 'nat@4geeks.com']);
  assert.equal(g.ok, false);
  assert.deepStrictEqual(g.reps.map((r) => r.ok), [true, false]);
});
