// ---------------------------------------------------------------------------
// B2B Pipeline — HTTP routes. Mounted by server.js behind the dashboard login,
// except /api/b2b/ingest, which the outreach agent calls with a token.
//
//   GET    /api/b2b/meta                 stages, tracks, owners, storage, last import
//   GET    /api/b2b/orgs                 every organization (slim) + the action queue
//   POST   /api/b2b/orgs                 add one by hand {name, track, ...}
//   GET    /api/b2b/orgs/:id             one organization + its timeline
//   PATCH  /api/b2b/orgs/:id             change fields; a stage change is logged
//   DELETE /api/b2b/orgs/:id             admin only
//   POST   /api/b2b/orgs/:id/events      log what happened {type, text, at} — moves the stage forward when it should
//   POST   /api/b2b/import               the sheet as the raw body (.xlsx or .csv; ?dry=1 to preview)
//   PUT    /api/b2b/settings             {owners: [...]}
//   POST   /api/b2b/ingest               agent → app (header x-b2b-token = B2B_INGEST_TOKEN)
//   GET    /api/b2b/ingest/lookup        agent: does this company exist? (?company=) — same token
// ---------------------------------------------------------------------------
const express = require('express');
const crypto = require('crypto');
const M = require('./model');
const { createB2bStore } = require('./store');
const { importTabs } = require('./importer');
const { readXlsx, readCsv, isZip } = require('./sheet');

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function slim(o) {
  return {
    id: o.id, name: o.name, kind: o.kind, track: o.track, stage: o.stage, sentiment: o.sentiment || '', close_reason: o.close_reason || '',
    owner: o.owner || '', next_step: clip(o.next_step, 220), next_due: o.next_due || '',
    contact: { name: (o.contact || {}).name || '', title: (o.contact || {}).title || '' },
    channel: o.channel || '', location: clip(o.location, 80), roles: clip(o.roles, 160), website: o.website || '',
    found_at: o.found_at || '', last_touch_at: o.last_touch_at || '', source: o.source || '', proposal_id: o.proposal_id || '',
    value: o.value || null, updated_at: o.updated_at,
  };
}

function mountB2b(app, requireAuth, { store = createB2bStore(), requireAdmin } = {}) {
  console.log(`[b2b] storage: ${store.kind}`);
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error('[b2b]', e.message); res.status(e.status || 500).json({ error: e.message }); });
  const who = (req) => (req.user && req.user.name) || 'unknown';
  const owners = async () => ((await store.getMeta('settings')) || {}).owners || M.DEFAULT_OWNERS;

  app.get('/api/b2b/meta', requireAuth, wrap(async (req, res) => {
    res.json({
      stages: M.STAGES, open_stages: M.OPEN_STAGES, tracks: M.TRACKS, kinds: M.KINDS, sentiments: M.SENTIMENTS, close_reasons: M.CLOSE_REASONS,
      event_types: M.EVENT_TYPES, owners: await owners(), storage: store.kind, last_import: await store.getMeta('last_import'),
      ingest: !!process.env.B2B_INGEST_TOKEN, today: today(),
    });
  }));

  app.get('/api/b2b/orgs', requireAuth, wrap(async (req, res) => {
    const orgs = (await store.listOrgs()).map(slim);
    res.json({ orgs, queue: M.actionQueue(orgs, today()), storage: store.kind });
  }));

  app.get('/api/b2b/orgs/:id', requireAuth, wrap(async (req, res) => {
    const o = await store.getOrg(req.params.id);
    if (!o) return res.status(404).json({ error: 'Not found' });
    res.json({ org: o, events: await store.listEvents(o.id) });
  }));

  app.post('/api/b2b/orgs', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const key = M.orgKey(b.name);
    if (!key) return res.status(400).json({ error: 'name is required' });
    if (await store.getOrgByKey(key)) return res.status(409).json({ error: 'This organization is already in the pipeline' });
    const stage = M.STAGES.includes(b.stage) ? b.stage : 'prospect';
    const o = await store.createOrg(key, stage, { ...b, stage, track: M.TRACKS.includes(b.track) ? b.track : 'talent', kind: b.kind || 'company', source: 'Added by hand', edited_in_app: true, found_at: today(), last_touch_at: today() }, who(req));
    await store.addEvent(o.id, { type: 'found', at: new Date(), by: who(req), text: 'Added by hand' });
    res.json(o);
  }));

  const EDITABLE = ['name', 'website', 'kind', 'track', 'stage', 'sentiment', 'close_reason', 'owner', 'next_step', 'next_due', 'contact', 'roles', 'location', 'channel', 'value', 'proposal_id', 'notes', 'links'];
  app.patch('/api/b2b/orgs/:id', requireAuth, wrap(async (req, res) => {
    const cur = await store.getOrg(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Not found' });
    const patch = {};
    for (const k of EDITABLE) if (req.body[k] !== undefined) patch[k] = req.body[k];
    if (patch.stage && !M.STAGES.includes(patch.stage)) return res.status(400).json({ error: `stage must be one of ${M.STAGES.join(', ')}` });
    if (patch.track && !M.TRACKS.includes(patch.track)) return res.status(400).json({ error: `track must be one of ${M.TRACKS.join(', ')}` });
    if (patch.contact) patch.contact = { ...(cur.contact || {}), ...patch.contact };
    if (patch.links) patch.links = { ...(cur.links || {}), ...patch.links };
    patch.edited_in_app = true;
    const o = await store.updateOrg(cur.id, patch, who(req));
    if (patch.stage && patch.stage !== cur.stage) await store.addEvent(cur.id, { type: 'stage_change', by: who(req), from: cur.stage, to: patch.stage, text: req.body.reason || '' });
    if (patch.owner !== undefined && patch.owner !== cur.owner) await store.addEvent(cur.id, { type: 'note', by: who(req), text: patch.owner ? `Owner: ${patch.owner}` : 'Owner removed' });
    res.json(o);
  }));

  app.delete('/api/b2b/orgs/:id', requireAdmin || requireAuth, wrap(async (req, res) => { await store.removeOrg(req.params.id); res.json({ success: true }); }));

  // Log something that happened. Moves the stage forward when the event implies it.
  async function logEvent(org, b, by) {
    const type = M.EVENT_TYPES.includes(b.type) ? b.type : 'note';
    const at = b.at ? new Date(b.at) : new Date();
    const ev = { type, at, by, text: String(b.text || '').slice(0, 8000) };
    ['sentiment', 'channel', 'slack', 'link', 'subject', 'source_ref'].forEach((k) => { if (b[k]) ev[k] = b[k]; });
    const added = await store.addEvent(org.id, ev);
    const patch = {};
    const nextStage = M.advance(org.stage, M.EVENT_STAGE[type]);
    if (nextStage !== org.stage) patch.stage = nextStage;
    if (type === 'reply' && b.sentiment) patch.sentiment = b.sentiment;
    if (type === 'lost') patch.sentiment = patch.sentiment || 'negative';
    if (['contacted', 'followed_up', 'reply', 'our_reply', 'meeting_booked', 'meeting_held', 'profiles_sent', 'proposal_sent', 'interviewing'].includes(type)) patch.last_touch_at = at.toISOString().slice(0, 10);
    if (type === 'contacted' && !org.contacted_at) patch.contacted_at = at.toISOString().slice(0, 10);
    if (b.next_step !== undefined) patch.next_step = b.next_step;
    if (b.next_due !== undefined) patch.next_due = b.next_due;
    if (Object.keys(patch).length) await store.updateOrg(org.id, { ...patch, edited_in_app: by !== 'agent' ? true : org.edited_in_app }, by);
    return added;
  }

  app.post('/api/b2b/orgs/:id/events', requireAuth, wrap(async (req, res) => {
    const org = await store.getOrg(req.params.id);
    if (!org) return res.status(404).json({ error: 'Not found' });
    await logEvent(org, req.body || {}, who(req));
    res.json({ org: await store.getOrg(org.id), events: await store.listEvents(org.id) });
  }));

  app.put('/api/b2b/settings', requireAuth, wrap(async (req, res) => {
    const list = (req.body.owners || []).map((x) => String(x).trim()).filter(Boolean).slice(0, 30);
    const cur = (await store.getMeta('settings')) || {};
    await store.setMeta('settings', { ...cur, owners: list.length ? list : M.DEFAULT_OWNERS });
    res.json({ owners: await owners() });
  }));

  // The sheet, uploaded as the raw request body.
  app.post('/api/b2b/import', requireAuth, express.raw({ type: () => true, limit: '40mb' }), wrap(async (req, res) => {
    const buf = req.body;
    if (!buf || !buf.length) return res.status(400).json({ error: 'Upload the sheet (.xlsx or .csv)' });
    let tabs;
    if (isZip(buf)) tabs = await readXlsx(buf, { only: ['Grok Ops', 'Jobs Tracking', 'Email Drafts'] });
    else {
      const rows = readCsv(buf.toString('utf8'));
      const head = rows.find(Boolean) || {};
      if ('Company' in head && 'Status' in head) tabs = { 'Grok Ops': rows };
      else if ('C: Company' in head) tabs = { 'Jobs Tracking': rows };
      else return res.status(400).json({ error: 'This CSV does not look like the Grok Ops or Jobs Tracking tab' });
    }
    if (!tabs['Grok Ops'] && !tabs['Jobs Tracking']) return res.status(400).json({ error: 'No "Grok Ops" or "Jobs Tracking" tab found in this file' });
    if (req.query.jobs === '0') delete tabs['Jobs Tracking'];
    const sum = await importTabs(store, tabs, { today: today(), user: who(req), dryRun: req.query.dry === '1' });
    res.json(sum);
  }));

  // ---------------- agent → app ----------------
  const tokenOk = (req) => {
    const want = process.env.B2B_INGEST_TOKEN; const got = String(req.get('x-b2b-token') || '');
    return !!want && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
  };
  const requireAgent = (req, res, next) => (tokenOk(req) ? next() : res.status(401).json({ error: 'Bad or missing x-b2b-token' }));

  app.get('/api/b2b/ingest/lookup', requireAgent, wrap(async (req, res) => {
    const o = await store.getOrgByKey(M.orgKey(req.query.company));
    res.json(o ? { exists: true, id: o.id, stage: o.stage, track: o.track, last_touch_at: o.last_touch_at || null } : { exists: false });
  }));

  // Body: { company, website?, track?, kind?, contact?{name,title,email,x}, roles?, location?, channel?, fit_notes?, links?,
  //         event?{type, text, at, sentiment?, slack?, subject?, source_ref?}, next_step? }
  app.post('/api/b2b/ingest', requireAgent, wrap(async (req, res) => {
    const b = req.body || {};
    const key = M.orgKey(b.company);
    if (!key) return res.status(400).json({ error: 'company is required' });
    let org = await store.getOrgByKey(key);
    const fields = {};
    ['website', 'kind', 'roles', 'location', 'channel', 'fit_notes', 'seniority'].forEach((k) => { if (b[k]) fields[k] = b[k]; });
    if (!org) {
      org = await store.createOrg(key, 'prospect', { name: b.company, track: M.TRACKS.includes(b.track) ? b.track : 'talent', kind: 'company', ...fields, contact: b.contact || {}, links: b.links || {}, source: 'Agent', found_at: today(), last_touch_at: today(), next_step: b.next_step || '' }, 'agent');
      await store.addEvent(org.id, { type: 'found', by: 'agent', text: b.fit_notes || '' });
    } else {
      const fill = {};
      for (const [k, v] of Object.entries(fields)) if (!org[k]) fill[k] = v;
      if (b.contact) fill.contact = { ...b.contact, ...(org.contact || {}) };
      if (Object.keys(fill).length) org = await store.updateOrg(org.id, fill, 'agent');
    }
    if (b.event && b.event.type) await logEvent(org, { ...b.event, next_step: b.next_step }, 'agent');
    org = await store.getOrg(org.id);
    res.json({ id: org.id, stage: org.stage });
  }));
}

module.exports = { mountB2b, slim };
