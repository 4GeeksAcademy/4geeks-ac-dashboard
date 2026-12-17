const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const M = require('../lib/b2b/model');
const { readCsv } = require('../lib/b2b/sheet');
const { fileStore } = require('../lib/b2b/store');
const { importTabs } = require('../lib/b2b/importer');

const TODAY = '2026-12-04';
const row = (o) => ({ 'Date Found': '2026-12-03', Company: 'Acme (YC S26)', Website: 'acme.ai', 'Contact Name': 'Ana', 'X Handle': '', 'Contact Title': 'CEO', Email: 'ana@acme.ai', 'Role(s) Hiring': 'FDE', Seniority: 'Mid', Location: 'NYC', 'Source Post': 'https://x.com/a', 'Careers Link': '', 'Fit Notes': 'fits', Status: 'Contacted', 'Date Contacted': '2026-12-03', 'Last Follow-up': '', 'Next Step': '', Notes: 'Channel: email', Purpose: 'Hiring', ...o });

test('orgKey strips parentheticals, suffixes and punctuation', () => {
  assert.equal(M.orgKey('Sully.ai (YC S21)'), 'sullyai');
  assert.equal(M.orgKey('Ajax (via recruiter Merna Emara) (recruiter partner)'), 'ajax');
  assert.equal(M.orgKey('Acme, Inc.'), 'acme');
});

test('advance only moves forward, exits are explicit', () => {
  assert.equal(M.advance('replied', 'followed_up'), 'replied');
  assert.equal(M.advance('contacted', 'replied'), 'replied');
  assert.equal(M.advance('in_conversation', 'lost'), 'lost');
  assert.equal(M.advance('closed', 'replied'), 'replied');
});

test('classifyReply reads the agent prose', () => {
  assert.equal(M.classifyReply('Replied - positive', "Replied: 'Yes, please send over the 2 profiles'").stage, 'in_conversation');
  assert.equal(M.classifyReply('Replied', "Declined Oct 8 ('not working with recruiters')").stage, 'lost');
  assert.deepEqual(M.classifyReply('Replied - encrypted', 'encrypted X Chat, needs Chat PIN'), { stage: 'replied', sentiment: 'unread' });
  assert.equal(M.classifyReply('Replied', "replied 'unsubscribe'").close_reason, 'do_not_contact');
  assert.equal(M.classifyReply('Replied', 'Sal accepted the meeting invite').stage, 'meeting');
  assert.equal(M.classifyReply('Replied', 'profiles sent Oct 6 by vancieta@; await feedback').stage, 'offer_out');
  // a call / partnership offer beats "apply directly"
  assert.equal(M.classifyReply('Replied', 'grads should apply directly; offers a local partnership and a short call').stage, 'in_conversation');
});

test('fromGrokRow maps status, approval and stale sends', () => {
  const a = M.fromGrokRow(row({}), 10, TODAY);
  assert.equal(a.key, 'acme'); assert.equal(a.org.stage, 'contacted'); assert.equal(a.org.track, 'talent'); assert.equal(a.org.channel, 'email');
  assert.ok(a.events.some((e) => e.type === 'contacted' && e.source_ref === 'grok:10:contacted'));
  assert.equal(M.fromGrokRow(row({ Status: 'Drafted', 'Next Step': 'Approved ✅ by Victor Rojas (Nov 24); not sent yet' }), 2, TODAY).org.stage, 'approved');
  assert.equal(M.fromGrokRow(row({ Status: 'Drafted', 'Next Step': 'Awaiting ✅ in Slack' }), 2, TODAY).org.stage, 'drafted');
  const old = M.fromGrokRow(row({ Status: 'Drafted', 'Date Found': '2026-10-01', 'Next Step': 'Awaiting ✅ in Slack' }), 2, TODAY).org;
  assert.equal(old.stage, 'closed'); assert.equal(old.close_reason, 'draft_expired');
  const stale = M.fromGrokRow(row({ Status: 'Followed up', 'Date Contacted': '2026-10-01', 'Last Follow-up': '2026-10-05' }), 2, TODAY).org;
  assert.equal(stale.stage, 'closed'); assert.equal(stale.close_reason, 'no_reply');
  assert.equal(M.fromGrokRow(row({ Purpose: 'AI Studio' }), 2, TODAY).org.track, '4ai');
});

test('actionQueue puts yeses first and skips closed', () => {
  const orgs = [
    { id: 'a', stage: 'in_conversation', sentiment: 'positive', track: 'talent', next_step: '', last_touch_at: '2026-12-01' },
    { id: 'b', stage: 'replied', sentiment: 'unread', track: 'talent', next_step: '', last_touch_at: '2026-12-02' },
    { id: 'c', stage: 'closed', track: 'talent', next_step: '', last_touch_at: '2026-12-02' },
    { id: 'd', stage: 'in_conversation', sentiment: 'positive', track: 'talent', next_step: 'book a short call', last_touch_at: '2026-12-03' },
  ];
  const q = M.actionQueue(orgs, TODAY);
  assert.deepEqual(q.map((x) => x.id), ['d', 'a', 'b']);
  assert.equal(q[0].why, 'book_call');
});

test('readCsv handles quotes, commas and newlines', () => {
  const rows = readCsv('Company,Status,Notes\n"Acme, Inc",Contacted,"line1\nline2 ""q"""\n');
  assert.equal(rows[0].Company, 'Acme, Inc'); assert.equal(rows[0].Notes, 'line1\nline2 "q"');
});

test('import is idempotent and keeps what the team changed in the app', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2b-'));
  const st = fileStore(dir);
  const tabs = { 'Grok Ops': [row({}), row({ Company: 'Beta', Status: 'Replied - positive', 'Next Step': "Replied: 'Sure, send them'" })] };
  const s1 = await importTabs(st, tabs, { today: TODAY });
  assert.equal(s1.created, 2);
  const again = await importTabs(st, tabs, { today: TODAY });
  assert.equal(again.created, 0); assert.equal(again.events, 0);
  const beta = await st.getOrgByKey('beta');
  await st.updateOrg(beta.id, { stage: 'meeting', owner: 'Fabiana', edited_in_app: true }, 'fabiana');
  await importTabs(st, tabs, { today: TODAY });
  const after = await st.getOrg(beta.id);
  assert.equal(after.stage, 'meeting'); assert.equal(after.owner, 'Fabiana');
});

// ---------------- tracking, forms, visitors ----------------
const T = require('../lib/b2b/track');

test('tracking tokens round-trip and reject tampering', () => {
  const tok = T.makeToken('org123', 'msgA');
  assert.deepEqual(T.readToken(tok), { orgId: 'org123', msgId: 'msgA' });
  assert.deepEqual(T.readToken(tok + '.gif'), { orgId: 'org123', msgId: 'msgA' });
  assert.equal(T.readToken(tok.slice(0, -2) + 'xx'), null);
});

test('trackedHtml rewrites links, adds the pixel and only tags our site', () => {
  const html = T.trackedHtml({ body: 'Hi Ana,\n\nSee https://www.4geeksbusiness.com/#impact and https://example.com.\n\nMarcelo', baseUrl: 'https://hub.test', orgId: 'o1', msgId: 'm1' });
  assert.match(html, /\/t\/o\/[^"]+\.gif/);
  assert.equal((html.match(/\/t\/c\//g) || []).length, 2);
  assert.ok(!html.includes('href="https://example.com"'));
  assert.match(T.withOrgParam('https://www.4geeksbusiness.com/x', 'o1'), /b2b=/);
  assert.equal(T.withOrgParam('https://example.com/x', 'o1'), 'https://example.com/x');
});

test('actionQueue: inbound first, engaged contacts surface', () => {
  const q = M.actionQueue([
    { id: 'a', stage: 'contacted', track: 'talent', next_step: '', last_touch_at: '2026-12-03', eng: { clicks: 1, last_click_at: '2026-12-04T10:00:00Z' } },
    { id: 'b', stage: 'replied', inbound: true, track: '4ai', next_step: '', last_touch_at: '2026-12-04' },
    { id: 'c', stage: 'contacted', track: 'talent', next_step: '', last_touch_at: '2026-11-28' },
  ], TODAY);
  assert.deepEqual(q.map((x) => [x.id, x.why]), [['b', 'inbound'], ['a', 'engaged'], ['c', 'follow_up_due']]);
});

test('forms, pixel, clicks and site visits land on the organization', async () => {
  const express = require('express');
  const http = require('http');
  const { mountB2b } = require('../lib/b2b/routes');
  process.env.B2B_INGEST_TOKEN = 'agent-test-token';
  process.env.PUBLIC_URL = 'https://hub.test';
  delete process.env.B2B_NOTIFY_WEBHOOK_URL;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2b-api-'));
  const st = fileStore(dir);
  const app = express(); app.use(express.json());
  const pass = (req, res, next) => { req.user = { name: 'tester' }; next(); };
  mountB2b(app, pass, { store: st });
  const srv = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (u, body, headers = {}) => fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    // a visitor browses before filling the form
    await post('/t/v', { vid: 'visitor-0001', url: 'https://www.4geeksbusiness.com/#solutions', title: 'Solutions' });
    const f = await post('/api/b2b/forms', { form: 'partner', name: 'Ana Ruiz', email: 'ana@acme.io', organization: 'Acme Robotics', role: 'CTO', country: 'Spain', needs: ['Deploy with 4Geeks AI Studio'], message: 'We need agents.', vid: 'visitor-0001' });
    assert.equal(f.status, 200);
    const org = await st.getOrgByKey('acmerobotics');
    assert.equal(org.track, '4ai'); assert.equal(org.inbound, true); assert.equal(org.stage, 'replied');
    let evs = await st.listEvents(org.id);
    assert.ok(evs.some((e) => e.type === 'form')); assert.ok(evs.some((e) => e.type === 'site_visit'));
    // honeypot
    assert.equal((await post('/api/b2b/forms', { name: 'x', email: 'x@y.co', website_url: 'spam' })).status, 200);
    assert.equal(await st.getOrgByKey('y'), null);
    // tracked email
    const prep = await (await post('/api/b2b/email/prepare', { company: 'Acme Robotics', to: 'ana@acme.io', subject: 'Hello', body: 'Hi\n\nhttps://www.4geeksbusiness.com/' }, { 'x-b2b-token': 'agent-test-token' })).json();
    const pix = prep.html.match(/https:\/\/hub\.test(\/t\/o\/[^"]+)"/)[1];
    const clk = prep.html.match(/href="https:\/\/hub\.test(\/t\/c\/[^"]+)"/)[1].replace(/&amp;/g, '&');
    assert.equal((await fetch(base + pix)).headers.get('content-type'), 'image/gif');
    const r = await fetch(base + clk, { redirect: 'manual' });
    assert.equal(r.status, 302); assert.match(r.headers.get('location'), /4geeksbusiness\.com\/\?b2b=/);
    // forged click goes nowhere useful
    assert.equal((await fetch(base + clk.replace(/s=[^&]+/, 's=bad'), { redirect: 'manual' })).headers.get('location'), 'https://4geeks.com');
    await new Promise((res) => setTimeout(res, 50));
    const after = await st.getOrg(org.id);
    assert.equal(after.eng.opens, 1); assert.equal(after.eng.clicks, 1); assert.ok(after.eng.visits >= 1);
    evs = await st.listEvents(org.id);
    assert.ok(evs.some((e) => e.type === 'contacted' && e.subject === 'Hello'));
    // agent token required
    assert.equal((await post('/api/b2b/email/prepare', { company: 'X', subject: 's', body: 'b' })).status, 401);
    assert.equal((await fetch(base + '/api/b2b/sync/export')).status, 401);
  } finally { srv.close(); }
});

test('deck download form: email only, 4Ai track, prospect stage', async () => {
  const express = require('express');
  const http = require('http');
  const { mountB2b } = require('../lib/b2b/routes');
  const st = fileStore(fs.mkdtempSync(path.join(os.tmpdir(), 'b2b-dl-')));
  const app = express(); app.use(express.json());
  mountB2b(app, (req, res, next) => next(), { store: st });
  const srv = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const r = await fetch(base + '/api/b2b/forms', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ form: 'download', email: 'cto@globex.com', asset: 'the 4Geeks AI Studio deck' }) });
    assert.equal(r.status, 200);
    const o = await st.getOrgByKey('globexcom');
    assert.equal(o.stage, 'prospect'); assert.equal(o.track, '4ai'); assert.equal(o.inbound, true);
    assert.match(o.next_step, /Downloaded/);
    assert.equal((await fetch(base + '/api/b2b/forms', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ form: 'download', email: 'bad' }) })).status, 400);
    assert.match(T.withOrgParam('https://business.4geeks.com/', 'o1'), /b2b=/);
  } finally { srv.close(); }
});
