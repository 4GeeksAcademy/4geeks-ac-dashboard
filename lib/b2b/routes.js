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
//   POST   /api/b2b/email/prepare        agent/n8n: log an outgoing email and get its tracked HTML — same token
//   GET    /api/b2b/sync/export          n8n: app status per sheet row, for the sheet mirror (?since=ISO) — same token
//   POST   /api/b2b/forms                public: 4geeksbusiness.com forms (partner / contact)
//   POST   /api/b2b/notify/verify        public: n8n fetches the Slack text of a pending alert by its one-time id
//   GET    /t/o/:token.gif  /t/c/:token  public: email open pixel and tracked links
//   POST   /t/v                          public: website page views (visitor id; linked to an org once known)
// ---------------------------------------------------------------------------
const express = require('express');
const crypto = require('crypto');
const M = require('./model');
const { createB2bStore } = require('./store');
const { importTabs } = require('./importer');
const { readXlsx, readCsv, isZip } = require('./sheet');
const T = require('./track');
const fetchImpl = require('node-fetch');

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function slim(o) {
  return {
    id: o.id, name: o.name, kind: o.kind, track: o.track, stage: o.stage, sentiment: o.sentiment || '', close_reason: o.close_reason || '',
    owner: o.owner || '', next_step: clip(o.next_step, 220), next_due: o.next_due || '',
    contact: { name: (o.contact || {}).name || '', title: (o.contact || {}).title || '' },
    channel: o.channel || '', location: clip(o.location, 80), roles: clip(o.roles, 160), website: o.website || '',
    found_at: o.found_at || '', last_touch_at: o.last_touch_at || '', source: o.source || '', proposal_id: o.proposal_id || '',
    value: o.value || null, updated_at: o.updated_at, inbound: !!o.inbound, eng: o.eng || null,
  };
}
const baseUrl = () => (process.env.PUBLIC_URL || 'https://marketing.4geeksacademy.com').replace(/\/$/, '');

function mountB2b(app, requireAuth, { store = createB2bStore(), requireAdmin } = {}) {
  console.log(`[b2b] storage: ${store.kind}`);
  const tokenOk = (req) => {
    const want = process.env.B2B_INGEST_TOKEN; const got = String(req.get('x-b2b-token') || '');
    return !!want && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
  };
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
  app.post('/api/b2b/import', (req, res, next) => (tokenOk(req) ? (req.user = { name: 'sheet sync' }, next()) : requireAuth(req, res, next)), express.raw({ type: () => true, limit: '40mb' }), wrap(async (req, res) => {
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

  // ---------------- engagement ----------------
  async function engage(orgId, kind, at, extra = {}) {
    const org = await store.getOrg(orgId);
    if (!org) return null;
    const e = { opens: 0, clicks: 0, visits: 0, ...(org.eng || {}) };
    const now = (at ? new Date(at) : new Date()).toISOString();
    if (kind === 'email_open') { e.opens++; e.last_open_at = now; }
    if (kind === 'email_click') { e.clicks++; e.last_click_at = now; }
    if (kind === 'site_visit') { e.visits++; e.last_visit_at = now; }
    e.last_at = now;
    await store.updateOrg(orgId, { eng: e }, 'tracking');
    return e;
  }

  // Email open pixel. One history entry per email per hour (mail clients re-load images).
  app.get('/t/o/:tok', async (req, res) => {
    res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, no-cache, must-revalidate, private', Pragma: 'no-cache' });
    res.end(T.PIXEL);
    try {
      const t = T.readToken(req.params.tok); if (!t) return;
      const hour = new Date().toISOString().slice(0, 13);
      const added = await store.addEvent(t.orgId, { type: 'email_open', by: 'tracking', msg: t.msgId, source_ref: `open:${t.msgId}:${hour}`, text: 'Opened the email' });
      if (added) await engage(t.orgId, 'email_open');
    } catch (e) { console.warn('[b2b] open:', e.message); }
  });

  // Tracked link: log the click, then go where the link pointed.
  app.get('/t/c/:tok', async (req, res) => {
    const url = String(req.query.u || ''); const s2 = String(req.query.s || '');
    const t = T.readToken(req.params.tok);
    if (!t || !/^https?:\/\//i.test(url) || s2 !== T.urlSig(req.params.tok, url)) return res.redirect(302, 'https://4geeks.com');
    res.redirect(302, T.withOrgParam(url, t.orgId));
    try {
      const minute = new Date().toISOString().slice(0, 16);
      const added = await store.addEvent(t.orgId, { type: 'email_click', by: 'tracking', msg: t.msgId, link: url, source_ref: `click:${t.msgId}:${url}:${minute}`, text: `Clicked ${url}` });
      if (added) await engage(t.orgId, 'email_click');
    } catch (e) { console.warn('[b2b] click:', e.message); }
  });

  // Website page views. Body: { vid, url, title, ref, b2b? } (b2b = org token from a tracked email link)
  const pub = express.text({ type: () => true, limit: '20kb' });
  const parse = (req) => { try { return typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); } catch (e) { return {}; } };
  const visitEvent = (orgId, v) => store.addEvent(orgId, { type: 'site_visit', at: v.at || new Date(), by: 'website', link: v.url, text: `Visited ${v.title || v.url}`, source_ref: `visit:${orgId}:${String(v.url).split('?')[0]}:${String(v.at || new Date().toISOString()).slice(0, 10)}` });
  async function linkAndBackfill(vid, orgId) {
    const past = await store.linkVisitor(vid, orgId);
    for (const v of past) if (await visitEvent(orgId, v)) await engage(orgId, 'site_visit', v.at);
  }
  app.options('/t/v', T.cors);
  app.post('/t/v', T.cors, T.limiter(240, 60000), pub, async (req, res) => {
    res.status(204).end();
    try {
      const b = parse(req); const vid = String(b.vid || '').slice(0, 64);
      if (!/^[\w-]{8,64}$/.test(vid)) return;
      const v = { url: String(b.url || '').slice(0, 500), title: String(b.title || '').slice(0, 200), ref: String(b.ref || '').slice(0, 300) };
      let orgId = await store.addVisit(vid, v);
      const t = b.b2b ? T.readToken(b.b2b) : null;
      if (t && t.orgId !== orgId) { await linkAndBackfill(vid, t.orgId); orgId = null; } // backfill covers this view
      if (orgId && await visitEvent(orgId, { ...v, at: new Date().toISOString() })) await engage(orgId, 'site_visit');
    } catch (e) { console.warn('[b2b] visit:', e.message); }
  });

  // ---------------- Slack alerts (through n8n) ----------------
  // The Hub never sends the text to n8n directly: it sends a one-time id, and n8n
  // asks the Hub for the text. A forged webhook call therefore cannot post anything.
  const pendingAlerts = new Map();
  async function notify(text) {
    const url = process.env.B2B_NOTIFY_WEBHOOK_URL;
    if (!url) return;
    const nid = crypto.randomBytes(12).toString('hex');
    pendingAlerts.set(nid, text); setTimeout(() => pendingAlerts.delete(nid), 10 * 60000).unref();
    try { await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nid }) }); } catch (e) { console.warn('[b2b] notify:', e.message); }
  }
  app.post('/api/b2b/notify/verify', wrap(async (req, res) => {
    const nid = String((req.body || {}).nid || ''); const text = pendingAlerts.get(nid);
    if (!text) return res.json({ ok: false });
    pendingAlerts.delete(nid); res.json({ ok: true, text });
  }));

  // ---------------- website forms ----------------
  const FREE = /@(gmail|googlemail|hotmail|outlook|live|yahoo|icloud|me|aol|proton|protonmail|gmx|yandex|msn)\./i;
  const NEED_TRACK = [[/studio|deploy/i, '4ai'], [/hire|talent/i, 'talent'], [/upskill|train/i, 'training'], [/universit|government|partner/i, 'partnership']];
  app.options('/api/b2b/forms', T.cors);
  app.post('/api/b2b/forms', T.cors, T.limiter(10, 60000), pub, wrap(async (req, res) => {
    const b = parse(req);
    if (b.website_url) return res.json({ ok: true }); // honeypot: bots fill hidden fields
    const s = (k, n = 300) => String(b[k] || '').trim().slice(0, n);
    const email = s('email', 200).toLowerCase();
    const form = ['contact', 'download'].includes(b.form) ? b.form : 'partner';
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || (form !== 'download' && !s('name'))) return res.status(400).json({ error: form === 'download' ? 'A valid work email is required' : 'Name and a valid email are required' });
    if (form === 'download' && !b.name) b.name = email.split('@')[0];
    const asset = s('asset', 120) || 'the 4Geeks AI Studio deck';
    const orgName = s('organization', 160) || (FREE.test(email) ? s('name') : email.split('@')[1].replace(/^www\./, ''));
    const needs = (Array.isArray(b.needs) ? b.needs : String(b.needs || '').split(/[,;]/)).map((x) => String(x).trim()).filter(Boolean).slice(0, 10);
    const track = form === 'download' ? '4ai' : (NEED_TRACK.find(([re]) => needs.some((n) => re.test(n))) || [null, form === 'partner' ? 'training' : 'partnership'])[1];
    const key = M.orgKey(orgName);
    let org = await store.getOrgByKey(key);
    const contact = { name: s('name'), title: s('role', 120), email };
    const lines = [form === 'download' ? `Downloaded ${asset}` : form === 'partner' ? 'Partnership request' : `Contact: ${s('subject', 120) || 'General question'}`,
      needs.length && `Looking for: ${needs.join(', ')}`, s('country') && `Country: ${s('country')}`, s('size') && `People to train: ${s('size')}`, s('message', 4000) && `\n${s('message', 4000)}`].filter(Boolean);
    const due = new Date(Date.now() + (form === 'download' ? 2 : 1) * 864e5).toISOString().slice(0, 10);
    const firstStep = form === 'download' ? `Downloaded ${asset}: follow up within 2 days` : 'Reply within one business day';
    if (!org) {
      org = await store.createOrg(key, form === 'download' ? 'prospect' : 'replied', { name: orgName, website: FREE.test(email) ? '' : email.split('@')[1], kind: 'company', track, contact, location: s('country'), roles: needs.join(', '), source: form === 'download' ? 'business.4geeks.com download' : 'business.4geeks.com form', inbound: true, sentiment: 'positive', next_step: firstStep, next_due: due, found_at: today(), last_touch_at: today() }, 'website');
    } else {
      const floor = form === 'download' ? 'prospect' : 'replied';
      const stage = M.OPEN_STAGES.includes(org.stage) && M.STAGES.indexOf(org.stage) > M.STAGES.indexOf(floor) ? org.stage : floor;
      org = await store.updateOrg(org.id, { stage, inbound: true, sentiment: 'positive', contact: { ...(org.contact || {}), ...contact }, next_step: org.next_step || firstStep, next_due: org.next_due || due, last_touch_at: today() }, 'website');
    }
    await store.addEvent(org.id, { type: 'form', by: 'website', text: lines.join('\n'), link: s('page', 300) });
    const vid = String(b.vid || ''); if (/^[\w-]{8,64}$/.test(vid)) await linkAndBackfill(vid, org.id);
    const hub = `${baseUrl()}/?view=b2b`;
    notify([form === 'download' ? `:page_facing_up: *${asset[0].toUpperCase() + asset.slice(1)} downloaded on business.4geeks.com*` : `:incoming_envelope: *New ${form === 'partner' ? 'partnership request' : 'contact message'} from business.4geeks.com*`,
      `*${orgName}* · ${s('name')}${contact.title ? ` (${contact.title})` : ''} · ${email}`,
      needs.length ? `Looking for: ${needs.join(', ')}` : '', s('country') ? `Country: ${s('country')}${s('size') ? ` · People to train: ${s('size')}` : ''}` : '',
      s('message', 600) ? `> ${s('message', 600).replace(/\n/g, '\n> ')}` : '', `<${hub}|Open in the B2B Pipeline> · ${form === 'download' ? 'follow up within 2 days' : 'reply within one business day'}`].filter(Boolean).join('\n'));
    res.json({ ok: true });
  }));

  // ---------------- tracked outgoing email (agent / n8n) ----------------
  // Body: { company, to, subject, body | html, kind: 'contacted' | 'followed_up', contact?, track?, slack?, next_step? }
  app.post('/api/b2b/email/prepare', requireAgent, wrap(async (req, res) => {
    const b = req.body || {};
    const key = M.orgKey(b.company);
    if (!key || !b.subject || !(b.body || b.html)) return res.status(400).json({ error: 'company, subject and body (or html) are required' });
    let org = await store.getOrgByKey(key);
    if (!org) org = await store.createOrg(key, 'prospect', { name: b.company, track: M.TRACKS.includes(b.track) ? b.track : 'talent', kind: 'company', contact: b.contact || { email: b.to || '' }, source: 'Agent', channel: 'email', found_at: today(), last_touch_at: today() }, 'agent');
    const msgId = crypto.randomBytes(9).toString('base64url');
    const html = T.trackedHtml({ body: b.body, html: b.html, baseUrl: baseUrl(), orgId: org.id, msgId });
    await logEvent(org, { type: b.kind === 'followed_up' ? 'followed_up' : 'contacted', subject: String(b.subject).slice(0, 300), text: String(b.body || b.html).slice(0, 6000), slack: b.slack, source_ref: `mail:${msgId}`, channel: 'email', next_step: b.next_step }, 'agent');
    if (b.to && !(org.contact || {}).email) await store.updateOrg(org.id, { contact: { ...(org.contact || {}), email: b.to } }, 'agent');
    res.json({ org_id: org.id, message_id: msgId, to: b.to || (org.contact || {}).email || '', subject: b.subject, html });
  }));

  // ---------------- sheet mirror (app → sheet) ----------------
  // One row per organization that came from the sheet, changed since ?since=ISO.
  app.get('/api/b2b/sync/export', requireAgent, wrap(async (req, res) => {
    const since = req.query.since ? new Date(String(req.query.since)) : new Date(0);
    const stageLabel = { prospect: 'Found', drafted: 'Draft to approve', approved: 'Approved, not sent', contacted: 'Contacted', followed_up: 'Followed up', replied: 'Replied', in_conversation: 'In conversation', meeting: 'Meeting', offer_out: 'Profiles / proposal out', won: 'Won', lost: 'Lost', closed: 'Closed' };
    const rows = (await store.listOrgs())
      .filter((o) => o.source === 'Grok Ops' && o.sheet_row && new Date(o.updated_at) > since)
      .map((o) => {
        const e = o.eng || {};
        const engTxt = [e.opens && `${e.opens} open${e.opens > 1 ? 's' : ''}`, e.clicks && `${e.clicks} click${e.clicks > 1 ? 's' : ''}`, e.visits && `${e.visits} site visit${e.visits > 1 ? 's' : ''}`].filter(Boolean).join(' · ');
        return {
          row_number: o.sheet_row,
          'App Stage': (stageLabel[o.stage] || o.stage) + (o.stage === 'closed' && o.close_reason ? ` (${o.close_reason.replace(/_/g, ' ')})` : ''),
          'App Owner': o.owner || '', 'App Next Step': o.next_step || '', 'App Engagement': engTxt,
          'App Updated': new Date(o.updated_at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
          'App Link': `${baseUrl()}/?view=b2b&org=${o.id}`,
        };
      });
    res.json({ now: new Date().toISOString(), count: rows.length, rows });
  }));
}

module.exports = { mountB2b, slim };
