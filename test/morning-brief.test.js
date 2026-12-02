'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createMorningBrief, qualityOf, createdDay } = require('../lib/pipeline/morning-brief');

const memStore = () => { const m = new Map(); return { async getBlob(id) { return m.get(id) || null; }, async putBlob(id, data, meta) { m.set(id, { data, meta }); } }; };
const quiet = { log() {}, warn() {} };

test('quality: rep score, Spain stage rule, junk and not scored', () => {
  assert.equal(qualityOf({ region: 'USA', admissionsScore: 'Very Good' }), 'veryGood');
  assert.equal(qualityOf({ region: 'USA', admissionsScore: 'Good' }), 'good');
  assert.equal(qualityOf({ region: 'USA', admissionsScore: 'Bad' }), 'bad');
  assert.equal(qualityOf({ region: 'USA', admissionsScore: 'Duplicate' }), 'junk');
  assert.equal(qualityOf({ region: 'LATAM', admissionsScore: '' }), 'notScored');
  assert.equal(qualityOf({ region: 'Spain', stage: 'STRONG FEEDBACK + 50% DE QUE SE INSCRIBA' }), 'veryGood');
  assert.equal(qualityOf({ region: 'Spain', stage: 'SUPER SOFT FEEDBACK - OFERTA TIRADA', offerSentDate: '2026-12-01' }), 'notScored');
  assert.equal(qualityOf({ region: 'Spain', stage: 'Contactado', offerSentDate: '2026-12-01' }), 'good');
});

test('created day is the New York day of the exact creation time', () => {
  assert.equal(createdDay({ createdAt: '2026-12-02T03:30:00Z', date: '2026-12-02' }), '2026-12-01'); // 22:30 NY on the 1st
  assert.equal(createdDay({ createdAt: '2026-12-01T15:00:00-06:00' }), '2026-12-01');
  assert.equal(createdDay({ date: '2026-12-01' }), '2026-12-01');
});

test('report + text: yesterday per market, quality, Spain offers, enrollments, ad spend day + month', async () => {
  const recs = [
    { id: 1, region: 'USA', createdAt: '2026-12-01T14:00:00Z', admissionsScore: 'Very Good' },
    { id: 2, region: 'USA', createdAt: '2026-12-01T15:00:00Z', admissionsScore: 'Good' },
    { id: 3, region: 'USA', createdAt: '2026-12-01T16:00:00Z', admissionsScore: '' },
    { id: 4, region: 'USA', createdAt: '2026-12-01T17:00:00Z', admissionsScore: 'Bad' },
    { id: 5, region: 'USA', createdAt: '2026-12-01T18:00:00Z', title: 'DUP - Jane' },
    { id: 6, region: 'USA', createdAt: '2026-11-28T18:00:00Z', admissionsScore: 'Good' }, // other day: only in the 7-day avg
    { id: 7, region: 'Spain', createdAt: '2026-12-01T10:00:00Z', stage: 'STRONG FEEDBACK +50% (SQL)' },
    { id: 8, region: 'Spain', createdAt: '2026-12-01T11:00:00Z', stage: 'Nuevo' },
    { id: 9, region: 'LATAM', createdAt: '2026-12-02T12:00:00Z', admissionsScore: 'Good' }, // today: not counted
  ];
  const enr = { rows: [
    { region: 'USA', converted: '2026-12-01', name: 'Ana', program: 'AI Engineering', assignTo: 'Eli' },
    { region: 'Spain', converted: '2026-12-01', status: 'dropped', name: 'X' },
    { region: 'LATAM', converted: '2026-11-30', name: 'Y' },
  ] };
  const spendCalls = [];
  const adSpend = async (region, from, to) => {
    spendCalls.push([region, from, to]);
    if (region === 'LATAM') throw new Error('Center 500');
    return region === 'Spain'
      ? { currency: 'EUR', total: 3000, daily: [{ date: '2026-12-01', spend: 100 }] }
      : { currency: 'USD', total: 10000, daily: [{ date: '2026-11-30', spend: 300 }, { date: '2026-12-01', spend: 400 }] };
  };
  const mb = createMorningBrief({
    store: memStore(), getRecords: () => recs, getEnrollments: () => enr, log: quiet, adSpend,
    spainOffers: async () => ({ strong: 2, soft: 1, supersoft: 3, other: 0 }),
    env: {}, now: () => Date.parse('2026-12-02T12:00:00Z'),
  });
  const { text, report } = await mb.brief(undefined, { send: false });
  assert.equal(report.day, '2026-12-01');
  const usa = report.regions.USA;
  assert.deepEqual([usa.leads, usa.dups, usa.veryGood, usa.good, usa.bad, usa.notScored, usa.enrollments.length], [4, 1, 1, 1, 1, 1, 1]);
  assert.equal(report.regions.Spain.veryGood, 1);
  assert.equal(report.regions.Spain.enrollments.length, 0);
  assert.equal(report.regions.LATAM.leads, 0);
  assert.deepEqual(spendCalls[0], ['USA', '2026-12-01', '2026-12-01']);
  assert.deepEqual(usa.spend, { currency: 'USD', day: 400, month: 10000 });
  assert.ok(text.includes('*USA* — *4 leads*'));
  assert.ok(text.includes('Good / Very Good: *2* (50%)'));
  assert.ok(text.includes('Strong feedback 2'));
  assert.ok(text.includes('Ana · AI Engineering · Eli'));
  assert.ok(text.includes('*$400* yesterday · $100/lead · $200/Good+ · *$10,000* so far in December'));
  assert.ok(text.includes('€100'));
  assert.ok(text.includes('not available'));
  assert.ok(text.includes('*Total:* 6 leads · 3 Good/Very Good (50%) · 1 enrollment'));
});

test('month to date starts on the 1st of yesterday month (briefing on the 1st covers last month)', async () => {
  const calls = [];
  const mb = createMorningBrief({ store: memStore(), getRecords: () => [], getEnrollments: () => ({ rows: [] }), log: quiet, env: {},
    adSpend: async (r, from, to) => { calls.push([from, to]); return { currency: 'USD', total: 0, daily: [] }; },
    now: () => Date.parse('2026-12-01T12:00:00Z') });
  await mb.brief(undefined, { send: false });
  assert.deepEqual(calls[0], ['2026-11-01', '2026-11-30']);
});

test('send: posts to the webhook with the key, marks pending for n8n verify, needs the URL', async () => {
  const posted = [];
  const fetchImpl = async (url, opt) => { posted.push({ url, body: JSON.parse(opt.body), key: opt.headers['x-hub-key'] }); return { ok: true, status: 200 }; };
  const mb = createMorningBrief({ store: memStore(), getRecords: () => [], getEnrollments: () => ({ rows: [] }), log: quiet, fetchImpl,
    env: { MORNING_BRIEF_WEBHOOK_URL: 'https://n8n/x', ADS_SYNC_KEY: 'k' }, now: () => Date.parse('2026-12-02T12:00:00Z') });
  await mb.brief();
  assert.equal(posted[0].key, 'k');
  assert.equal(posted[0].body.kind, 'morning');
  assert.equal(posted[0].body.day, '2026-12-01');
  assert.ok(mb.isPending('2026-12-01'));
  assert.equal(mb.status().lastBrief.day, '2026-12-01');
  const off = createMorningBrief({ store: memStore(), getRecords: () => [], getEnrollments: () => ({ rows: [] }), log: quiet, env: {} });
  await assert.rejects(() => off.brief('2026-12-01'), /MORNING_BRIEF_WEBHOOK_URL/);
});
