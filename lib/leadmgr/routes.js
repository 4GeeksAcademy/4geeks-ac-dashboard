'use strict';
// HTTP API for Lali · Lead Manager.
//   Lali → Hub (header x-lali-secret = LEADMGR_SHARED_SECRET):
//     GET  /api/leadmgr/channels       channels Lali should relay messages from
//     POST /api/leadmgr/slack/event    a message a rep wrote, or a question for Lali
//     POST /api/leadmgr/slack/action   a button a rep clicked (lm_confirm / lm_reject)
//   Admins (Hub login):
//     GET  /api/leadmgr/status
//     GET  /api/leadmgr/gmail/check      can Lali send email as each rep (signs in, sends nothing)
//     GET  /api/leadmgr/calendar/check   can Lali read each rep's calendar (counts only)
//     POST /api/leadmgr/run  { job: brief|agenda|closing|nextsteps|checkin|recap|scorecard|calendar|triggers|proactive, send?, rep? }
const crypto = require('crypto');

function mountLeadManagerRoutes(app, { manager, cfg, requireAdmin }) {
  const okSecret = (req) => {
    const got = Buffer.from(String(req.get('x-lali-secret') || ''));
    const want = Buffer.from(String(cfg.secret || ''));
    return want.length > 0 && got.length === want.length && crypto.timingSafeEqual(got, want);
  };
  const fromLali = (req, res, next) => (okSecret(req) ? next() : res.status(401).json({ error: 'bad secret' }));
  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
    console.error('[leadmgr]', req.method, req.path, e.message);
    res.status(e.status && e.status < 600 ? e.status : 500).json({ error: e.message });
  });

  app.get('/api/leadmgr/channels', fromLali, (req, res) => res.json({ mode: cfg.mode, channels: manager.channels() }));
  app.post('/api/leadmgr/slack/event', fromLali, wrap(async (req, res) => {
    const b = req.body || {};
    res.json(await manager.inbound({ channel: b.channel, user: b.user, text: b.text, ts: b.ts, thread_ts: b.thread_ts || null }));
  }));
  app.post('/api/leadmgr/slack/action', fromLali, wrap(async (req, res) => {
    const b = req.body || {};
    res.json(await manager.action({ actionId: b.actionId, value: b.value, user: b.user, channel: b.channel, messageTs: b.messageTs }));
  }));

  app.get('/api/leadmgr/status', requireAdmin, (req, res) => res.json(manager.status()));
  // Can Lali read every rep's Google Calendar? Counts only.
  app.get('/api/leadmgr/gmail/check', requireAdmin, wrap(async (req, res) => res.json(await manager.gmailCheck())));
  app.get('/api/leadmgr/calendar/check', requireAdmin, wrap(async (req, res) => res.json(await manager.calendarCheck())));
  app.post('/api/leadmgr/run', requireAdmin, wrap(async (req, res) => {
    const b = req.body || {};
    res.json(await manager.runJob(String(b.job || ''), { send: !!b.send, repKey: b.rep ? String(b.rep).toLowerCase() : null }));
  }));
}

module.exports = { mountLeadManagerRoutes };
