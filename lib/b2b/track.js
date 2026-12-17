// ---------------------------------------------------------------------------
// B2B Pipeline — engagement tracking.
//
//   Email opens   a 1×1 image in each tracked email: /t/o/<token>.gif
//   Email clicks  links rewritten to /t/c/<token>?u=<url>&s=<sig> (signed, so the
//                 Hub never becomes an open redirect). A click to 4geeksbusiness.com
//                 carries ?b2b=<org token> so the site script can link the visitor.
//   Site visits   the site posts page views to /t/v with its visitor id; once a
//                 visitor is linked to an organization (tracked click or form),
//                 its visits land on that organization's history.
//
// Tokens are HMAC-signed with B2B_TRACK_SECRET (falls back to B2B_INGEST_TOKEN).
// Note for readers of the numbers: Apple Mail and some corporate filters load
// images automatically, so an open is a signal, not proof. Clicks are reliable.
// ---------------------------------------------------------------------------
const crypto = require('crypto');

const secret = () => process.env.B2B_TRACK_SECRET || process.env.B2B_INGEST_TOKEN || 'dev-b2b-track-secret';
const b64 = (s) => Buffer.from(String(s)).toString('base64url');
const unb64 = (s) => { try { return Buffer.from(String(s), 'base64url').toString('utf8'); } catch (e) { return ''; } };
const sig = (s, n = 16) => crypto.createHmac('sha256', secret()).update(String(s)).digest('base64url').slice(0, n);
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// "<orgId>.<messageId>" → token, and back (null when tampered)
function makeToken(orgId, msgId = '') { const raw = `${orgId}.${msgId}`; return `${b64(raw)}.${sig(raw)}`; }
function readToken(tok) {
  const [p, s] = String(tok || '').replace(/\.gif$/, '').split('.');
  if (!p || !s) return null;
  const raw = unb64(p);
  if (!same(s, sig(raw))) return null;
  const i = raw.indexOf('.');
  return { orgId: i < 0 ? raw : raw.slice(0, i), msgId: i < 0 ? '' : raw.slice(i + 1) };
}
const urlSig = (tok, url) => sig(`${tok}|${url}`, 12);

const SITE_RE = /(^|\.)4geeksbusiness\.com$|^business\.4geeks\.com$/i;
function withOrgParam(url, orgId) {
  try { const u = new URL(url); if (SITE_RE.test(u.hostname)) u.searchParams.set('b2b', makeToken(orgId)); return u.toString(); } catch (e) { return url; }
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Plain text (or simple HTML) → tracked HTML email body.
function trackedHtml({ body, html, baseUrl, orgId, msgId }) {
  const tok = makeToken(orgId, msgId);
  const link = (url) => `${baseUrl}/t/c/${tok}?u=${encodeURIComponent(url)}&s=${urlSig(tok, url)}`;
  let out;
  if (html) {
    out = String(html).replace(/href="(https?:\/\/[^"]+)"/gi, (m, u) => `href="${link(u.replace(/&amp;/g, '&'))}"`);
  } else {
    const urlRe = /(https?:\/\/[^\s<>()"]+[^\s<>()".,;:!?])/g;
    out = String(body || '').split(/\n{2,}/).map((para) => {
      const e = esc(para).replace(urlRe, (u) => `<a href="${link(u.replace(/&amp;/g, '&'))}">${u}</a>`);
      return `<p style="margin:0 0 14px">${e.replace(/\n/g, '<br>')}</p>`;
    }).join('\n');
    out = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222">${out}</div>`;
  }
  return `${out}\n<img src="${baseUrl}/t/o/${tok}.gif" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;opacity:0">`;
}

const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

// Very small in-memory rate limiter for the public endpoints.
function limiter(max, windowMs) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, res, next) => {
    const k = (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
    const n = (hits.get(k) || 0) + 1; hits.set(k, n);
    if (n > max) return res.status(429).json({ error: 'Too many requests' });
    next();
  };
}
// Public endpoints are called from the website (any origin, no cookies).
function cors(req, res, next) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}

module.exports = { makeToken, readToken, urlSig, withOrgParam, trackedHtml, PIXEL, limiter, cors, SITE_RE };
