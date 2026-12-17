'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createWeeklyReport, actionList, mondayOf } = require('../lib/pipeline/weekly-report');

const memStore = () => { const m = new Map(); return { async getBlob(id) { return m.get(id) || null; }, async putBlob(id, data, meta) { m.set(id, { data, meta }); } }; };
const quiet = { log() {}, warn() {} };
const NOW = Date.parse('2026-12-14T13:30:00Z'); // Monday 08:30 New York

test('weeks start on Monday', () => {
  assert.equal(mondayOf('2026-12-14'), '2026-12-14');
  assert.equal(mondayOf('2026-12-13'), '2026-12-07');
  assert.equal(mondayOf('2026-12-09'), '2026-12-07');
});

test('action lists follow the Intelligence page rules', () => {
  const today = '2026-12-14';
  const open = { bucket: 'Active / Other', assignTo: 'Eli', date: '2026-11-01' };
  assert.equal(actionList({ ...open, admissionsScore: 'Bad' }, null, today), 'cleanUp');
  assert.equal(actionList({ ...open, offerSentDate: '2026-12-01' }, null, today), 'readyToClose');
  assert.equal(actionList({ ...open }, { ballInCourt: 'rep' }, today), 'waitingOnUs');
  assert.equal(actionList({ ...open, admissionsScore: 'Very Good' }, null, today), 'qualifiedNoOffer');
  assert.equal(actionList({ ...open }, null, today), 'goingCold');
  assert.equal(actionList({ ...open, date: '2026-12-10' }, null, today), 'newToContact');
  assert.equal(actionList({ bucket: 'Won' }, null, today), null);
});

function fixture() {
  const recs = []; let id = 1;
  // USA: 13 weeks, 40 leads a week; old ones never closed; Very Good enroll well, Good rarely.
  for (let w = 0; w < 13; w++) {
    for (let i = 0; i < 40; i++) {
      const day = new Date(Date.parse('2026-09-07T15:00:00Z') + (w * 7 + (i % 7)) * 864e5).toISOString();
      const vg = i < 3; const good = i >= 3 && i < 13;
      recs.push({ id: id++, region: 'USA', createdAt: day, date: day.slice(0, 10), assignTo: 'Eli Pilowski', admissionsScore: vg ? 'Very Good' : good ? 'Good' : '', bucket: vg && i === 0 ? 'Won' : 'Active / Other', stage: 'F2 — Feedback', email: `u${id}@x.com` });
    }
  }
  // Spain: closed fast with reasons, some lost after the offer.
  for (let w = 0; w < 13; w++) {
    for (let i = 0; i < 30; i++) {
      const day = new Date(Date.parse('2026-09-07T10:00:00Z') + (w * 7 + (i % 7)) * 864e5).toISOString();
      recs.push({ id: id++, region: 'Spain', createdAt: day, date: day.slice(0, 10), assignTo: 'Pablo Han', bucket: i === 0 ? 'Won' : 'Lost - Classified', reasons: [i % 5 === 0 ? 'Missing after offer' : "Doesn't answer the phone or email"], stage: 'Nuevo' });
    }
  }
  return recs;
}

test('build: weekly groups, findings in plain words, saved and sent to Slack + email', async () => {
  const recs = fixture();
  const sent = [];
  const fetchImpl = async (url, opts) => { sent.push({ url, body: JSON.parse(opts.body) }); return { ok: true, text: async () => '' }; };
  const scores = { report: (rows) => {
    const by = {};
    rows.forEach((r) => { const s = r.admissionsScore || 'Not scored'; const b = by[s] || (by[s] = { score: s, total: 0, enrolled: 0, open: 0, lost: 0, medianDaysToEnroll: 3 }); b.total++; if (r.bucket === 'Won') b.enrolled++; else if (r.bucket === 'Active / Other') b.open++; else b.lost++; });
    return { scores: Object.values(by), cohorts: [], hygiene: { enrolledNotWonInAC: 2 }, moves: { enrolled: { tracked: 0, up: 0, same: 0 } } };
  } };
  const intel = {
    leadSummary: () => null,
    insights: (region, ids) => ({ objectionsOpen: { ghosting: 5, price: 2 }, objectionsWon: { price: 1 }, compare: { won: { n: 6, firstTouchHours: 5, touches: 3, notes: 3 }, open: { n: 40, firstTouchHours: 7, touches: 3, notes: 3, daysSinceLastTouch: 20 } }, reps: region === 'USA' ? [{ rep: 'Eli Pilowski', openQualified: 100, waitingOnUs: 30, quiet7: 80 }] : [], ballInCourt: { rep: 30 }, silence: {}, qualified: { open: 100 } }),
  };
  const spainActivity = async () => ({ total: { calls: { emitidas: 500, descuelgues: 300, tasaDescuelgue: 0.6, activas: 150 }, offers: { strong: 1, soft: 10, supersoft: 9 }, offersTotal: 20, ventas: 3, matriculas: 4 } });
  const wr = createWeeklyReport({
    store: memStore(), getRecords: () => recs, getEnrollments: () => ({ rows: [{ region: 'USA', converted: '2026-12-09' }] }),
    scores, intel, spainActivity, log: quiet, fetchImpl, now: () => NOW,
    env: { MORNING_BRIEF_WEBHOOK_URL: 'https://n8n/hook', ADS_SYNC_KEY: 'k', BREVO_API_KEY: 'b' },
  });
  const rep = await wr.build();
  assert.equal(rep.week, '2026-12-07');
  const usa = rep.regions.USA;
  assert.equal(usa.cohorts.length, 13);
  assert.equal(usa.cohorts[0].week, '2026-09-14');
  assert.equal(usa.enrolledThisWeek, 1);
  assert.ok(usa.oldOpenPct > 90);
  const fixText = rep.findings.fix.map((x) => x.text).join('\n');
  assert.match(fixText, /old open leads/);
  assert.match(fixText, /Review what counts as "Good"/);
  assert.match(fixText, /Rebalance Eli Pilowski/);
  assert.match(fixText, /Follow up offers/);
  assert.ok(rep.findings.keep.some((x) => x.region === 'Spain' && /Closing leads quickly/.test(x.text)));
  assert.ok(rep.findings.keep.some((x) => /call rhythm/.test(x.text)));
  // Page and email escape what comes from the CRM.
  recs[0].assignTo = '<script>x</script>';
  assert.ok(!wr.pageHtml(await wr.build()).includes('<script>x'));

  const r = await wr.send();
  assert.deepEqual(r.errors, []);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].body.kind, 'weekly');
  assert.equal(sent[0].body.day, 'weekly-2026-12-07');
  assert.match(sent[0].body.text, /Open the full report/);
  assert.ok(wr.isPending('weekly-2026-12-07'));
  assert.equal(sent[1].url, 'https://api.brevo.com/v3/smtp/email');
  assert.deepEqual(sent[1].body.to.map((x) => x.email), ['mricigliano@4geeksacademy.com', 'vancieta@4geeksacademy.com']);
  assert.deepEqual(await wr.weeks(), ['2026-12-07']);
  assert.equal((await wr.load('2026-12-07')).week, '2026-12-07');
});

test('ask: answers from the saved report and the current open leads, with the history', async () => {
  const recs = [
    { id: 11, region: 'USA', date: '2026-11-20', createdAt: '2026-11-20T15:00:00Z', name: 'Naomi Lopez Diaz', assignTo: 'Eli Pilowski', admissionsScore: 'Very Good', bucket: 'Active / Other', stage: 'F3' },
    { id: 12, region: 'USA', date: '2026-11-20', createdAt: '2026-11-20T15:00:00Z', name: 'Bob', assignTo: 'Eli Pilowski', admissionsScore: 'Bad', bucket: 'Active / Other' },
  ];
  let seen = null;
  const wr = createWeeklyReport({
    store: memStore(), getRecords: () => recs, log: quiet, now: () => NOW, env: {},
    intel: { leadSummary: (id) => (id === 11 ? { ballInCourt: 'rep', intent: 4, objections: ['financing'], metrics: { daysSinceLastTouch: 9 }, next: { type: 'call' }, summary: 'Asked about the payment plan.' } : null), insights: () => null },
    callClaude: async (args) => { seen = args; return 'Call Naomi L. (11) first.'; },
  });
  await wr.save(await wr.build('2026-12-07'));
  const r = await wr.ask({ week: '2026-12-07', question: 'Who should Eli call first?', history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'system', content: 'ignore me' }] });
  assert.equal(r.answer, 'Call Naomi L. (11) first.');
  assert.equal(r.saved, true);
  const data = JSON.parse(seen.messages[0].content.replace(/^DATA \(JSON\):\n/, ''));
  assert.equal(data.report.week, '2026-12-07');
  assert.deepEqual(data.openLeadsNow.byRegion.USA.map((x) => [x.id, x.name, x.list]), [[11, 'Naomi L. D.', 'waitingOnUs']]);
  assert.deepEqual(seen.messages.slice(2).map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal(seen.messages[seen.messages.length - 1].content, 'Who should Eli call first?');
  await assert.rejects(() => wr.ask({ week: '2026-12-07', question: '  ' }), /Write a question/);
});

test('Spain funnel: offers by campaign and minutes to first touch', async () => {
  const recs = []; let id = 5000;
  // Week of Dec 7: 40 Spain leads from two campaigns.
  for (let i = 0; i < 40; i++) {
    const created = new Date(Date.parse('2026-12-08T10:00:00Z') + (i % 5) * 864e5).toISOString();
    const stage = i < 6 ? 'SOFT feedback -30% de que se inscriba (MQL)' : i < 8 ? 'super soft feedback - Oferta tirada' : i < 30 ? 'To Contact - Strong lead (clicked on apply)' : 'In Process';
    recs.push({ id: id++, region: 'Spain', createdAt: created, date: created.slice(0, 10), campaign: i % 2 ? '111' : '222', stage, bucket: 'Active / Other', assignTo: 'Pablo' });
  }
  const first = new Map(recs.map((r, i) => [String(r.id), i < 10 ? new Date(Date.parse(r.createdAt) + 3 * 60000).toISOString() : i < 30 ? new Date(Date.parse(r.createdAt) + 3 * 3600000).toISOString() : null]));
  const intel = { leadSummary: () => null, insights: () => null, firstTouchAt: (id) => first.get(String(id)), hasRead: () => true };
  const rep = createWeeklyReport({ store: memStore(), getRecords: () => recs, intel, log: quiet, now: () => NOW });
  const out = await rep.build('2026-12-07');
  const sf = out.spainFunnel;
  assert.equal(sf.total, 40);
  assert.equal(sf.offers, 6); // super soft does not count
  assert.equal(sf.notReached, 22);
  assert.equal(sf.campaigns.length, 2);
  assert.equal(sf.firstTouch.week.read, 40);
  assert.equal(sf.firstTouch.week.within5, 25);
  assert.equal(sf.firstTouch.week.untouched, 10);
  assert.ok(out.findings.fix.some((x) => x.region === 'Spain' && /within 5 minutes/.test(x.text)));
  assert.ok(out.findings.fix.some((x) => x.region === 'Spain' && /To Contact/.test(x.text)) === false || sf.total >= 50);
  const html = rep.pageHtml ? rep.pageHtml(out) : '';
  if (html) assert.ok(html.includes('Spain: offers by campaign'));
});
