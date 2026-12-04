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
