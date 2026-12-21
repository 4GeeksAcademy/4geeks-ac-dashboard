'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const C = require('../lib/pipeline/classify');
const { cleanDiagnosis, safeJson, createIntel } = require('../lib/pipeline/intel');
const { fileStore } = require('../lib/pipeline/store');

const NOW = Date.parse('2026-10-22T12:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 86400000).toISOString().slice(0, 10);

test('stageGroup maps the USA F-stages and common buckets', () => {
  assert.strictEqual(C.stageGroup('F2 — Some Feedback'), 'f2');
  assert.strictEqual(C.stageGroup('F5 — EA / Reg Sent'), 'f5');
  assert.strictEqual(C.stageGroup('Never Answered'), 'not_reached');
  assert.strictEqual(C.stageGroup('Day 7 (No ans 7x) - No Reply Automation USA (Auto-Texting)'), 'not_reached');
  assert.strictEqual(C.stageGroup('All Duplicates'), 'junk');
  assert.strictEqual(C.stageGroup('Follow Up Later'), 'stalled');
  assert.strictEqual(C.stageGroup('AI Engineering Core'), 'other');
});

test('candidatePriority reads money-closest deals first and skips junk', () => {
  const base = { bucket: 'Active / Other', date: daysAgo(30), admissionsScore: 'Very Good' };
  assert.strictEqual(C.candidatePriority({ ...base, stage: 'F4 — Likely To Enroll' }, NOW), 0);
  assert.strictEqual(C.candidatePriority({ ...base, stage: 'F3 — Strong Feedback' }, NOW), 1);
  assert.strictEqual(C.candidatePriority({ ...base, stage: 'F2 — Some Feedback' }, NOW), 2);
  assert.strictEqual(C.candidatePriority({ ...base, admissionsScore: 'Invalid Traffic', stage: 'F4' }, NOW), null);
  assert.strictEqual(C.candidatePriority({ ...base, admissionsScore: 'Bad', stage: 'Never Answered' }, NOW), null);
  assert.strictEqual(C.candidatePriority({ ...base, bucket: 'Won', stage: 'Won' }, NOW), 6);
  assert.strictEqual(C.candidatePriority({ ...base, bucket: 'Lost - Classified', lostDate: daysAgo(10) }, NOW), 7);
  assert.strictEqual(C.candidatePriority({ ...base, bucket: 'Lost - Classified', lostDate: daysAgo(400) }, NOW), null);
});

test('needsRefresh: never read, deal changed, or a day old for open deals', () => {
  const r = { bucket: 'Active / Other', dealUpdatedAt: '2026-10-21 10:00:00' };
  assert.ok(C.needsRefresh(r, null, NOW));
  assert.ok(C.needsRefresh(r, { fetchedAt: '2026-10-20T00:00:00Z' }, NOW));
  assert.ok(!C.needsRefresh(r, { fetchedAt: '2026-10-22T06:00:00Z' }, NOW));
  assert.ok(C.needsRefresh({ ...r, dealUpdatedAt: null }, { fetchedAt: '2026-10-21T06:00:00Z' }, NOW));
});

test('buildTimeline merges notes, strips HTML, names reps and stage moves, newest first', () => {
  const usersById = new Map([['7', { firstName: 'Eli', lastName: 'P' }]]);
  const stagesById = new Map([['10', { title: 'F2 — Some Feedback' }], ['11', { title: 'F3 — Strong Feedback' }]]);
  const tl = C.buildTimeline({
    dealNotes: [{ note: '<p>Asked about <b>financing</b></p>', cdate: '2026-10-10T10:00:00Z', userid: '7' }],
    contactNotes: [{ note: 'Wife needs to agree', cdate: '2026-10-12T09:00:00Z', userid: '7' }, { note: '<p>Asked about <b>financing</b></p>', cdate: '2026-10-10T10:00:00Z', userid: '7' }],
    activities: [{ dataType: 'deal', dataAction: 'stage', dataOldval: '10', d_stageid: '11', cdate: '2026-10-11T08:00:00Z', userid: '7' }, { dataType: 'note', cdate: '2026-10-10T10:00:00Z' }],
    usersById, stagesById,
  });
  assert.strictEqual(tl.length, 3);
  assert.strictEqual(tl[0].note, 'Wife needs to agree');
  assert.strictEqual(tl[1].kind, 'stage');
  assert.strictEqual(tl[1].note, 'F2 — Some Feedback → F3 — Strong Feedback');
  assert.strictEqual(tl[2].note, 'Asked about financing');
  assert.strictEqual(tl[2].by, 'Eli P');
  const m = C.timelineMetrics({ date: '2026-10-09' }, tl, NOW);
  assert.strictEqual(m.notes, 2);
  assert.strictEqual(m.daysSinceLastTouch, 10);
  assert.strictEqual(m.daysInStage, 11);
  assert.ok(m.firstTouchHours >= 0);
});

test('cleanDiagnosis keeps only known values and never uses an "email" key', () => {
  const d = cleanDiagnosis(safeJson('Sure! {"summary":"Waiting on financing","stuckAt":"financing","ballInCourt":"rep","objections":["financing","banana"],"intent":9,"nextAction":{"type":"send_financing","when":"today","why":"asked twice"},"scripts":{"sms":"Hi {first_name}","email":"Body","email_subject":"Your plan"}}'));
  assert.strictEqual(d.ballInCourt, 'rep');
  assert.deepStrictEqual(d.objections, ['financing']);
  assert.strictEqual(d.intent, 5);
  assert.strictEqual(d.scripts.emailBody, 'Body');
  assert.ok(!('email' in d.scripts));
  assert.strictEqual(cleanDiagnosis(safeJson('no json here')), null);
});

test('intel: reads conversations, diagnoses once per change, aggregates and hides done leads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-'));
  const store = fileStore(dir);
  const records = [
    { id: '1', contactId: '11', region: 'USA', bucket: 'Active / Other', stage: 'F3 — Strong Feedback', admissionsScore: 'Very Good', date: '2026-10-01', assignTo: 'Eli' },
    { id: '2', contactId: '12', region: 'USA', bucket: 'Won', stage: 'Won', admissionsScore: 'Very Good', date: '2026-09-01', assignTo: 'Eli' },
    { id: '3', contactId: '13', region: 'USA', bucket: 'Active / Other', stage: 'Never Answered', admissionsScore: 'Bad', date: '2026-09-01', assignTo: 'Eli' },
  ];
  const calls = [];
  const client = {
    listDealNotes: async (id) => { calls.push(`notes:${id}`); return [{ note: `Spoke with lead ${id}: she asked us to call back with the financing options`, cdate: '2026-10-15 10:00:00', userid: '1' }]; },
    listContactNotes: async () => [],
    listDealActivities: async () => [],
    interactive: (fn) => fn(),
  };
  let aiCalls = 0;
  process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test';
  const intel = createIntel({
    client, store, getRecords: () => records,
    getLookups: () => ({ usersById: new Map([['1', { firstName: 'Eli' }]]), stagesById: new Map() }),
    callClaude: async () => { aiCalls++; return JSON.stringify({ summary: 'stuck', stuckAt: 'decision', ballInCourt: 'rep', objections: ['family'], intent: 4, nextAction: { type: 'call', when: 'today', why: 'x' }, scripts: {} }); },
    log: { log() {}, error() {} },
  });
  await intel.load();
  await intel.tick();
  assert.deepStrictEqual(calls.sort(), ['notes:1', 'notes:2']); // junk deal 3 not read
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(aiCalls, 2);
  await intel.tick(); // nothing changed: no re-read, no new AI calls
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(aiCalls, 2);
  const ins = intel.insights('USA');
  assert.strictEqual(ins.byScore['Very Good'].won, 1);
  assert.strictEqual(ins.ballInCourt.rep, 1);
  assert.strictEqual(ins.objectionsOpen.family, 1);
  assert.strictEqual(intel.leadSummary('1').ballInCourt, 'rep');
  await intel.setState('1', { doneUntil: new Date(Date.now() + 86400000).toISOString() });
  assert.ok(intel.hiddenUntil('1'));
  assert.strictEqual(intel.hiddenUntil('2'), null);
});

test('ads-sync posts each Good/Very Good USA lead once per tier, hashed, and never sends clear email', async () => {
  const http = require('http');
  const { createAdsSync, normalizeEmail } = require('../lib/pipeline/ads-sync');
  assert.strictEqual(normalizeEmail(' Jo.Hn+ads@Gmail.com '), 'john@gmail.com');
  const got = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { got.push({ key: req.headers['x-hub-key'], body: JSON.parse(b) }); res.end('ok'); }); });
  await new Promise((r) => srv.listen(0, r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-'));
  const today = new Date().toISOString().slice(0, 10);
  const mk = (id, score, extra = {}) => { const { g, ...rest } = extra; const r = { id, region: 'USA', bucket: 'Active / Other', admissionsScore: score, date: today, email: `p${id}@x.com`, ...rest }; Object.defineProperty(r, 'gclid', { value: g || null, enumerable: false, writable: true }); return r; };
  const records = [mk('1', 'Very Good', { g: 'abc' }), mk('2', 'Good'), mk('3', 'Bad'), mk('4', 'Very Good', { region: 'LATAM' }), mk('5', 'Good', { bucket: 'Lost - Classified' })];
  const sync = createAdsSync({ store: fileStore(dir), getRecords: () => records, log: { log() {}, warn() {} }, env: { ADS_SYNC_WEBHOOK_URL: `http://127.0.0.1:${srv.address().port}/hook`, ADS_SYNC_KEY: 'k', ADS_SYNC_REGIONS: 'USA' } });
  await sync.run();
  assert.deepStrictEqual(got.map((g) => g.body.dealId).sort(), ['1', '2']);
  const one = got.find((g) => g.body.dealId === '1').body;
  assert.strictEqual(one.tier, 'very_good'); assert.strictEqual(one.gclid, 'abc'); assert.match(one.emailSha256, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(got).includes('@x.com'));
  assert.strictEqual(got[0].key, 'k');
  await sync.run();
  assert.strictEqual(got.length, 2); // nothing re-sent
  records[1].admissionsScore = 'Very Good';
  await sync.run();
  assert.strictEqual(got.length, 3); // upgrade Good -> Very Good is its own conversion
  assert.ok(!JSON.stringify(records[0]).includes('abc')); // gclid never serialized
  // n8n reports back; the log shows each state; failures can be retried.
  await sync.recordResult({ deal_id: '1', tier: 'very_good', ok: true, identifier_used: 'gclid' });
  await sync.recordResult({ deal_id: '2', tier: 'very_good', ok: false, identifier_used: 'hashed_email', error: 'CLICK_NOT_FOUND' });
  records.push(mk('6', 'Good', { email: '' }));
  const byKey = Object.fromEntries(sync.logRows().map((r) => [r.key, r.status]));
  assert.strictEqual(byKey['1:very_good'], 'uploaded');
  assert.strictEqual(byKey['2:very_good'], 'failed');
  assert.strictEqual(byKey['2:good'], 'queued');
  assert.strictEqual(byKey['6:good'], 'no_id');
  assert.strictEqual(sync.summary().counts.uploaded, 1);
  assert.strictEqual(await sync.retry(['2:very_good']), 1);
  await sync.run();
  assert.strictEqual(got.length, 4); // failed one sent again
  assert.ok(sync.checkKey('k') && !sync.checkKey('x'));
  // Temporary Google errors and silent uploads go again by themselves; duplicates count as uploaded.
  await sync.recordResult({ deal_id: '1', tier: 'very_good', ok: false, error: '{"conversionUploadError":"TOO_RECENT_CONVERSION_ACTION"}' });
  await sync.recordResult({ deal_id: '2', tier: 'good', ok: false, error: 'DUPLICATE_ORDER_ID' });
  await sync.autoRetry(Date.now() + 8 * 3600000);
  const after = Object.fromEntries(sync.logRows().map((r) => [r.key, r.status]));
  assert.strictEqual(after['1:very_good'], 'pending');
  assert.strictEqual(after['2:good'], 'uploaded');
  srv.closeAllConnections(); srv.close();
});

test('ads-sync sends every market by default, each with its own currency and expected-revenue value', async (t) => {
  const http = require('http');
  const { createAdsSync } = require('../lib/pipeline/ads-sync');
  const got = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { got.push(JSON.parse(b)); res.end('ok'); }); });
  await new Promise((r) => srv.listen(0, r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-'));
  const today = new Date().toISOString().slice(0, 10);
  let n = 0;
  const old = new Date(Date.now() - 200 * 86400000).toISOString().slice(0, 10); // history: outside the 30-day send window
  const mk = (region, score, bucket = 'Active / Other', dealValue = 0, date = today) => ({ id: String(++n), region, bucket, admissionsScore: score, date, email: `p${n}@x.com`, dealValue });
  const records = [mk('USA', 'Good'), mk('Spain', 'Very Good'), mk('LATAM', 'Good'), mk('Unmapped pipeline', 'Good')];
  // Spain history: 20 decided Very Good leads, 5 won -> 25% x 8,000 EUR tuition = 2,000. CRM deal amounts are ignored.
  for (let i = 0; i < 20; i++) records.push(mk('Spain', 'Very Good', i < 5 ? 'Won' : 'Lost - Classified', i < 5 ? 999999 : 0, old));
  Object.defineProperty(records[2], 'gclid', { value: 'IwZXh0bgNhZW0BMAB0c2Fm', enumerable: false }); // a Meta click id in the GCLID field
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const sync = createAdsSync({ store: fileStore(dir), getRecords: () => records, log: { log() {}, warn() {} }, env: { ADS_SYNC_WEBHOOK_URL: `http://127.0.0.1:${srv.address().port}/hook`, ADS_SYNC_KEY: 'k', ADS_VALUES: '{"LATAM":{"good":40}}', ADS_TUITION: '{"Spain":8000}' } });
  await sync.run();
  const by = Object.fromEntries(got.map((b) => [b.region, b]));
  assert.deepStrictEqual(Object.keys(by).sort(), ['LATAM', 'Spain', 'USA']); // unmapped pipelines never go
  assert.strictEqual(by.USA.currency, 'USD'); assert.strictEqual(by.USA.value, 90);
  assert.strictEqual(by.Spain.currency, 'EUR'); assert.strictEqual(by.Spain.value, 2000);
  assert.strictEqual(by.LATAM.currency, 'USD'); assert.strictEqual(by.LATAM.value, 40);
  assert.strictEqual(by.LATAM.gclid, null); // fbclid is not sent as a Google click
  const s = sync.summary();
  assert.strictEqual(s.byRegion.Spain.queued, 1);
  assert.strictEqual(s.values.Spain.currency, 'EUR');
  await sync.recordResult({ deal_id: by.Spain.dealId, tier: 'very_good', ok: true, identifier_used: 'hashed_email' });
  assert.strictEqual(sync.summary().uploadedValueByCurrency.EUR, 2000);
  assert.ok(sync.logRows().every((r) => r.region && r.currency));
  // A lead that qualified and was later lost still gets its retry.
  const before = got.length;
  await sync.recordResult({ deal_id: by.LATAM.dealId, tier: 'good', ok: false, error: 'TOO_RECENT_CONVERSION_ACTION' });
  records.find((r) => r.id === by.LATAM.dealId).bucket = 'Lost - Classified';
  await sync.autoRetry(Date.now() + 8 * 3600000);
  await sync.run();
  assert.strictEqual(got.length, before + 1);
  assert.strictEqual(got[got.length - 1].dealId, by.LATAM.dealId);
});

test('meta sync: same qualified leads, own log, matched by email / phone / Meta click', async () => {
  const { createAdsSync, metaPhone } = require('../lib/pipeline/ads-sync');
  const today = new Date().toISOString().slice(0, 10);
  const store = { _d: new Map(), async all(ns) { return [...(this._d.get(ns) || new Map()).entries()].map(([id, v]) => ({ id, ...v })); }, async put(ns, k, v) { (this._d.get(ns) || this._d.set(ns, new Map()).get(ns)).set(k, v); } };
  const recs = [
    { id: 1, region: 'USA', admissionsScore: 'Very Good', bucket: 'Active / Other', date: today, email: 'a@x.com' },
    { id: 2, region: 'LATAM', admissionsScore: 'Good', bucket: 'Active / Other', date: today, phone: '+57 300 123 4567' },
    { id: 3, region: 'Spain', admissionsScore: 'Good', bucket: 'Active / Other', date: today },
    { id: 4, region: 'USA', admissionsScore: 'Bad', bucket: 'Active / Other', date: today, email: 'b@x.com' },
  ];
  Object.defineProperty(recs[2], 'gclid', { value: 'IwAR0abc', enumerable: false });
  const meta = createAdsSync({ store, getRecords: () => recs, platform: 'meta', env: { META_SYNC_WEBHOOK_URL: 'https://n8n/x', ADS_SYNC_KEY: 'k' }, log: { log() {}, warn() {} } });
  const google = createAdsSync({ store, getRecords: () => recs, env: { ADS_SYNC_WEBHOOK_URL: 'https://n8n/g', ADS_SYNC_KEY: 'k' }, log: { log() {}, warn() {} } });
  assert.deepEqual(meta.due().map((x) => x.r.id).sort(), [1, 2, 3]); // Meta can match the phone-only and fbclid-only leads
  assert.deepEqual(google.due().map((x) => x.r.id).sort(), [1]);
  assert.equal(meta.logRows().find((x) => x.dealId === '3').viaFbc, true);
  assert.equal(meta.summary().platform, 'meta');
  assert.equal(metaPhone('+57 300 123 4567'), '573001234567');
  assert.equal(meta.checkKey('k'), true);
  await meta.recordResult({ deal_id: '1', tier: 'very_good', ok: true, identifier_used: 'email+phone' });
  assert.equal((await store.all('metasync')).length, 1);
  assert.equal((await store.all('adsync')).length, 0);
});

test('ads-sync qualifies Spain leads by stage (strong feedback, offer sent, won) and lets a rep\'s Bad win', async (t) => {
  const http = require('http');
  const { createAdsSync, qualify } = require('../lib/pipeline/ads-sync');
  const sp = (o) => ({ region: 'Spain', bucket: 'Active / Other', admissionsScore: '', ...o });
  assert.deepStrictEqual(qualify(sp({ stage: 'Strong Feedback + 50% de que se inscriba (SQL)' })), { tier: 'very_good', basis: 'stage' });
  assert.deepStrictEqual(qualify(sp({ stage: 'SOFT feedback -30% de que se inscriba (MQL) ' })), { tier: 'good', basis: 'stage' });
  assert.strictEqual(qualify(sp({ stage: 'super soft feedback - Oferta tirada sin más no sé qué esperar', offerSentDate: 'x' })), null);
  assert.deepStrictEqual(qualify(sp({ stage: 'super soft feedback - Oferta tirada sin más no sé qué esperar', offerSentDate: 'x', admissionsScore: 'Good' })), { tier: 'good', basis: 'score' });
  assert.deepStrictEqual(qualify(sp({ stage: 'Seguimiento Activo - Inscripción máx. 3 meses', offerSentDate: '2026-10-20T10:00:00-04:00' })), { tier: 'good', basis: 'stage' });
  assert.deepStrictEqual(qualify(sp({ stage: 'WON AI ENG TARDES (02 NOV - 12 MAY)', bucket: 'Won' })), { tier: 'very_good', basis: 'stage' });
  assert.strictEqual(qualify(sp({ stage: 'Seguimiento Activo - Inscripción máx. 3 meses' })), null);
  assert.strictEqual(qualify(sp({ stage: 'HOT LEADS - This leads have showed interest.' })), null);
  // The rep's own call: Bad / junk is never sent; Good is kept, and upgraded when the stage says more.
  assert.strictEqual(qualify(sp({ stage: 'Strong Feedback + 50%', admissionsScore: 'Bad' })), null);
  assert.strictEqual(qualify(sp({ stage: 'SOFT feedback', offerSentDate: 'x', admissionsScore: 'Duplicate' })), null);
  assert.deepStrictEqual(qualify(sp({ stage: 'HOT LEADS', admissionsScore: 'Good' })), { tier: 'good', basis: 'score' });
  assert.deepStrictEqual(qualify(sp({ stage: 'SOFT feedback', admissionsScore: 'Very Good' })), { tier: 'very_good', basis: 'score' });
  assert.deepStrictEqual(qualify(sp({ stage: 'Strong Feedback + 50%', admissionsScore: 'Good' })), { tier: 'very_good', basis: 'stage' });
  // Other markets keep using the score only.
  assert.strictEqual(qualify({ region: 'USA', stage: 'F3 — Strong Feedback', offerSentDate: 'x', admissionsScore: '' }), null);
  assert.deepStrictEqual(qualify({ region: 'LATAM', stage: 'Won', bucket: 'Won', admissionsScore: 'Good' }), { tier: 'good', basis: 'score' });

  const got = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { got.push(JSON.parse(b)); res.end('ok'); }); });
  await new Promise((r) => srv.listen(0, r));
  t.after(() => srv.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-stage-'));
  const today = new Date().toISOString().slice(0, 10);
  const records = [
    sp({ id: 1, date: today, email: 'a@x.es', stage: 'Strong Feedback + 50% de que se inscriba (SQL)', offerSentDate: 'x' }),
    sp({ id: 2, date: today, email: 'b@x.es', stage: 'SOFT feedback -30% de que se inscriba (MQL)', offerSentDate: 'x' }),
    sp({ id: 3, date: today, email: 'c@x.es', stage: 'To Contact - Strong lead (clicked on apply)' }),
    sp({ id: 4, date: today, email: 'd@x.es', stage: 'SOFT feedback', offerSentDate: 'x', bucket: 'Lost - Classified' }),
    sp({ id: 5, date: today, email: 'e@x.es', stage: 'SOFT feedback', offerSentDate: 'x', admissionsScore: 'Bad' }),
  ];
  const store = fileStore(dir);
  const sync = createAdsSync({ store, getRecords: () => records, log: { log() {}, warn() {} }, env: { ADS_SYNC_WEBHOOK_URL: `http://127.0.0.1:${srv.address().port}/hook`, ADS_SYNC_KEY: 'k' } });
  await sync.run();
  assert.deepStrictEqual(got.map((b) => `${b.dealId}:${b.tier}:${b.score}`).sort(), ['1:very_good:Very Good', '2:good:Good']);
  assert.ok(sync.logRows().filter((x) => ['1', '2'].includes(x.dealId)).every((x) => x.basis === 'stage' && x.status === 'queued'));
  // The lead moves up to Strong Feedback: sent once more, as Very Good. Nothing is ever sent twice.
  records[1].stage = 'Strong Feedback + 50% de que se inscriba (SQL)';
  await sync.run(); await sync.run();
  assert.deepStrictEqual(got.map((b) => `${b.dealId}:${b.tier}`).sort(), ['1:very_good', '2:good', '2:very_good']);
});

// ---- "Waiting on us" from facts (Dec 2026: three USA/Spain leads were wrongly flagged) ----
{
  const test = require('node:test');
  const assert = require('node:assert');
  const C = require('../lib/pipeline/classify');
  const open = { bucket: 'Active / Other' };
  const sms = (at, msg) => ({ cdate: at, userid: '63', note: `Outgoing SMS\n SMS ID: 1\nSent via: Natasha\nMessage: ${msg}\nSent by: Admissions 4Geeks` });
  const tl = (dealNotes, contactNotes = [], activities = []) => C.buildTimeline({ dealNotes, contactNotes, activities, usersById: new Map([['63', { firstName: 'Admissions', lastName: '4Geeks' }], ['1', { firstName: 'Admin' }]]) });

  test('automated SMS cadence with no reply is waiting on the lead, not on us', () => {
    const t = tl([
      sms('2026-12-02T19:18:11-06:00', "Hey axel! I'm Natasha from admissions, and I'll be reaching out shortly to walk you through the program."),
      sms('2026-12-03T11:11:33-06:00', 'Quick question, are you looking to switch careers into AI?'),
      { cdate: '2026-12-07T12:45:08-06:00', userid: '63', note: 'Outgoing Call (Unanswered)\nCall ID: 1\nCall Source: JustCall Dialer' },
      sms('2026-12-10T16:02:14-06:00', 'Would a quick call help, or would you rather I answer questions by text?'),
    ]);
    const b = C.ballFromTimeline(open, t);
    assert.strictEqual(b.ball, 'lead'); assert.strictEqual(b.sure, true); assert.strictEqual(b.reason, 'no_reply_yet');
  });

  test('a 0-second "Answered" call to a phone menu is not a conversation', () => {
    const t = tl([
      sms('2026-12-05T19:19:11-06:00', 'Hey aiden!'),
      { cdate: '2026-12-07T10:32:08-06:00', userid: '63', note: 'Outgoing Call (Answered)\nCall Duration: 00h 00m 00s\nCall Traits: IVR/Multi Level IVR/Extension' },
      sms('2026-12-07T15:02:23-06:00', 'If a call feels like a lot, I’m happy to answer questions over text too.'),
    ]);
    assert.strictEqual(C.ballFromTimeline(open, t).ball, 'lead');
  });

  test('nobody has reached the lead yet: "new", not waiting on us', () => {
    const t = tl([], [
      { cdate: '2026-12-07T15:18:20-06:00', userid: '1', note: 'Here are the most updated locations, URL, and source: madrid-spain' },
      { cdate: '2026-12-07T15:18:23-06:00', userid: '1', note: 'This contact applied thru the contact form, maybe its not a real lead.' },
    ], [{ cdate: '2026-12-07T15:18:21-06:00', userid: '0', dataType: '', dataAction: 'add' }]);
    const b = C.ballFromTimeline(open, t);
    assert.strictEqual(b.ball, 'new'); assert.strictEqual(b.reason, 'never_contacted');
  });

  test('the lead texting back after our last touch is waiting on us', () => {
    const t = tl([sms('2026-12-02T10:00:00-06:00', 'Hi!'), { cdate: '2026-12-03T09:00:00-06:00', userid: '63', note: 'Incoming SMS\nMessage: Yes, what are the payment options?' }]);
    const b = C.ballFromTimeline(open, t);
    assert.strictEqual(b.ball, 'rep'); assert.strictEqual(b.sure, true);
  });

  test('SMS conversation notes read the newest message, and "We replied" flips it', () => {
    const t = tl([], [{ cdate: '2026-12-03T09:00:00-06:00', mdate: '2026-12-03T15:00:00-06:00', userid: '63',
      note: 'SMS conversation with Ana\n\n[Incoming , 03:00 PM , Ana , SMS ID: 2]: Can you call me tomorrow?\n\n[Outgoing , 09:00 AM , Admissions 4Geeks , SMS ID: 1]: Hi Ana!' }]);
    assert.strictEqual(C.ballFromTimeline(open, t).ball, 'rep');
    assert.strictEqual(C.ballFromTimeline(open, t, { repliedAt: '2026-12-04T10:00:00.000Z' }).ball, 'lead');
  });

  test('a real call or a rep\'s own note leaves the call to the AI', () => {
    const t1 = tl([sms('2026-12-02T10:00:00-06:00', 'Hi'), { cdate: '2026-12-03T10:00:00-06:00', userid: '63', note: 'Outgoing Call (Answered)\nCall Duration: 00h 06m 12s' }]);
    assert.strictEqual(C.ballFromTimeline(open, t1).sure, false);
    const t2 = tl([{ cdate: '2026-12-03T10:00:00-06:00', userid: '178', note: 'Spoke with her, she wants the financing PDF' }]);
    assert.strictEqual(C.ballFromTimeline(open, t2).ball, null);
    assert.strictEqual(C.ballFromTimeline({ bucket: 'Won' }, t2).ball, 'none');
  });
}

{
  const test = require('node:test');
  const assert = require('node:assert');
  const C = require('../lib/pipeline/classify');
  const open = { bucket: 'Active / Other' };
  const note = (at, text, userid = '178') => ({ cdate: at, userid, note: text });
  const tl = (n) => C.buildTimeline({ dealNotes: n, usersById: new Map([['178', { firstName: 'Marcia' }]]) });
  test('rep logs and "stopped answering" notes are our move, not waiting on us', () => {
    ['WA', 'wa enviado', 'nc', 'pide información y deja de contestar', 'solicita información pero no contesta más', 'Dejo de responder', 'No responde los recontactos'].forEach((txt) => {
      const b = C.ballFromTimeline(open, tl([note('2026-12-10T10:00:00Z', txt)]));
      assert.strictEqual(b.ball, 'lead', txt);
    });
  });
  test('automation notes are not touches; win-back email is ours; missed call is theirs', () => {
    assert.strictEqual(C.ballFromTimeline(open, tl([note('2026-12-10T10:00:00Z', 'Lead Qualification Summary (Preliminary)\nScore: Good')])).ball, 'new');
    assert.strictEqual(C.ballFromTimeline(open, tl([note('2026-12-10T10:00:00Z', 'Admissions Desk: win-back email "USA Win Back two"')])).ball, 'lead');
    assert.strictEqual(C.ballFromTimeline(open, tl([note('2026-12-09T10:00:00Z', 'WA'), note('2026-12-10T10:00:00Z', 'Missed Call\nFrom lead')])).ball, 'rep');
  });
  test('a note that records what the lead asked still goes to the AI', () => {
    const b = C.ballFromTimeline(open, tl([note('2026-12-10T10:00:00Z', 'L: Si me puede enviar información sobre la financiación y los horarios, gracias')]));
    assert.strictEqual(b.sure, false);
  });
}

{
  const test = require('node:test');
  const assert = require('node:assert');
  const C = require('../lib/pipeline/classify');
  test('a rep moving the stage is a touch from us (d_stageid activities)', () => {
    const t = C.buildTimeline({ activities: [{ cdate: '2026-12-07T12:45:03-06:00', userid: '178', dataType: 'd_stageid', dataAction: '1297', dataOldval: '1319', d_stageid: '1319' }], usersById: new Map([['178', { firstName: 'Natasha' }]]) });
    assert.strictEqual(t[0].kind, 'stage');
    assert.strictEqual(C.ballFromTimeline({ bucket: 'Active / Other' }, t).ball, 'lead');
    assert.strictEqual(C.touchOf({ kind: 'activity', by: 'Natasha', note: 'd_stageid / 1297', at: 'x' }), 'out');
  });
}

test('ads-sync sends each enrollment once to Google and Meta with its real amount and date', async (t) => {
  const http = require('http');
  const { createAdsSync } = require('../lib/pipeline/ads-sync');
  const got = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { got.push({ url: req.url, ...JSON.parse(b) }); res.end('ok'); }); });
  await new Promise((r) => srv.listen(0, r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const e = (id, region, on, extra = {}) => ({ id, region, status: 'enrolled', converted: day(on), created: day(on + 200), email: `w${id}@x.com`, price: 1000, currency: region === 'Spain' ? 'EUR' : 'USD', priceUsd: 1000, ...extra });
  const rows = [
    e('usa-7', 'USA', 2, { email: 'one@x.com', price: 13392 }),
    e('20', 'Spain', 10, { price: 4500 }),
    e('30', 'LATAM', 1, { price: 1380000, currency: 'CLP', priceUsd: 1500 }),
    e('31', 'LATAM', 1, { price: null, priceUsd: null }), // no price yet: waits
    e('32', 'LATAM', 5, { price: null, priceUsd: null }), // waited enough: average
    e('40', 'USA', 3, { status: 'dropped' }),
    e('41', 'USA', 45),
    e('42', 'Other', 1),
  ];
  Object.defineProperty(rows[1], 'gclid', { value: 'Cj0abc', enumerable: false });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const env = { ADS_SYNC_WEBHOOK_URL: `${base}/g`, META_SYNC_WEBHOOK_URL: `${base}/m`, ADS_SYNC_KEY: 'k' };
  const mk = (platform) => createAdsSync({ store: fileStore(fs.mkdtempSync(path.join(os.tmpdir(), 'won-'))), getRecords: () => [], getEnrollments: () => ({ rows }), platform, env, log: { log() {}, warn() {} } });
  const g = mk('google'); const m = mk('meta');
  await g.run(); await m.run();
  const G = Object.fromEntries(got.filter((x) => x.url === '/g').map((x) => [x.dealId, x]));
  const M = Object.fromEntries(got.filter((x) => x.url === '/m').map((x) => [x.dealId, x]));
  assert.deepStrictEqual(Object.keys(G).sort(), ['20', '30', '32', 'usa-7']);
  assert.deepStrictEqual(Object.keys(M).sort(), ['30', '32', 'usa-7']); // Meta refuses the 10-day-old one
  assert.ok(Object.values(G).every((x) => x.tier === 'won'));
  assert.strictEqual(G['usa-7'].value, 13392);
  assert.deepStrictEqual([G['20'].value, G['20'].currency, G['20'].gclid], [4500, 'EUR', 'Cj0abc']);
  assert.strictEqual(G['20'].qualifiedAt.slice(0, 10), day(10)); // the real day, not today
  assert.deepStrictEqual([G['30'].value, G['30'].currency], [1500, 'USD']); // pesos go as dollars
  assert.strictEqual(G['32'].value, 1400);
  assert.strictEqual(M['usa-7'].eventName, 'Enrolled');
  assert.ok(Date.now() / 1000 - M['32'].eventTime < 7 * 86400);
  assert.ok(!JSON.stringify(got).includes('@x.com'));
  const log = Object.fromEntries(g.logRows().map((x) => [x.key, x]));
  assert.strictEqual(log['31:won'].waitingPrice, true);
  assert.strictEqual(log['32:won'].estimated, true);
  // The sheet row finds its CRM deal later: same person, not a second enrollment.
  rows[0].id = '900';
  const n = got.length;
  await g.run(); await m.run();
  assert.strictEqual(got.length, n);
  // Real amounts stay apart from the leads' expected value; failures can be retried.
  await g.recordResult({ deal_id: '20', tier: 'won', ok: true, identifier_used: 'gclid' });
  assert.strictEqual(g.summary().enrolledValueByCurrency.EUR, 4500);
  assert.strictEqual(g.summary().uploadedValueByCurrency.EUR, undefined);
  await g.recordResult({ deal_id: '30', tier: 'won', ok: false, error: 'X' });
  await g.retry(['30:won']); await g.run();
  assert.strictEqual(got.length, n + 1);
});
