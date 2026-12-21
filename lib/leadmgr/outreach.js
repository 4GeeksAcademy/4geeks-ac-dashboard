'use strict';
// ---------------------------------------------------------------------------
// Texts and emails to leads, sent as the rep, only after the rep clicks Send.
//   Texts:  JustCall API v2.1 from the rep's own JustCall number (USA reps).
//           JustCall logs the text in ActiveCampaign like any other.
//   Emails: the rep's Gmail, through the Hub's service account (GA_BQ_KEY) with
//           domain-wide delegation for gmail.send. Replies land in the rep's inbox.
// Lali never sends on her own: manager.js calls these from a confirmed proposal.
// ---------------------------------------------------------------------------
const crypto = require('crypto');
const { parseKey } = require('../attribution/ga4');

const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

/** Phone to E.164. US numbers without a country code get +1; others need one. */
function e164(phone, region) {
  const raw = String(phone || '').trim();
  if (!raw) return null;
  const d = raw.replace(/\D/g, '');
  if (raw.startsWith('+') || raw.startsWith('00')) { const x = raw.startsWith('00') ? d.slice(2) : d; return x.length >= 8 && x.length <= 15 ? `+${x}` : null; }
  if (region === 'USA' || !region) {
    if (d.length === 10) return `+1${d}`;
    if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  }
  return null;
}

function createJustCall({ apiKey, apiSecret, fetchImpl = (...a) => fetch(...a) }) {
  return async function sendSms({ from, to, body }) {
    const r = await fetchImpl('https://api.justcall.io/v2.1/texts/new', {
      method: 'POST',
      headers: { authorization: `${apiKey}:${apiSecret}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ justcall_number: from, contact_number: to, body, restrict_once: 'Yes' }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || (d.status && d.status !== 'success')) throw new Error(`JustCall: ${d.message || d.error || r.status}`);
    return { id: (d.data && (d.data.id || (Array.isArray(d.data) && d.data[0] && d.data[0].id))) || null };
  };
}

const b64h = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mimeWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);

/** RFC 5322 plain-text message, base64url for the Gmail API. */
function buildRaw({ from, fromName, to, subject, text }) {
  const head = [
    `From: ${fromName ? `${mimeWord(fromName)} ` : ''}<${from}>`,
    `To: <${to}>`,
    `Subject: ${mimeWord(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  const body = Buffer.from(String(text).replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
  return Buffer.from(`${head.join('\r\n')}\r\n\r\n${body}`, 'utf8').toString('base64url');
}

function createGmail({ key, fetchImpl = (...a) => fetch(...a), now = () => Date.now() }) {
  const sa = parseKey(key);
  const tokens = new Map();
  async function auth(subject) {
    const hit = tokens.get(subject);
    if (hit && now() < hit.exp - 60000) return hit.token;
    const iat = Math.floor(now() / 1000);
    const unsigned = `${b64h({ alg: 'RS256', typ: 'JWT' })}.${b64h({ iss: sa.client_email, sub: subject, scope: GMAIL_SCOPE, aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 })}`;
    const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
    const r = await fetchImpl('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${unsigned}.${sig}` });
    const d = await r.json();
    if (!r.ok || !d.access_token) {
      const why = d.error === 'unauthorized_client' ? ' (add gmail.send to the domain-wide delegation of this service account)' : '';
      throw new Error(`Google sign-in as ${subject} failed: ${d.error_description || d.error || r.status}${why}`);
    }
    tokens.set(subject, { token: d.access_token, exp: now() + (d.expires_in || 3600) * 1000 });
    return d.access_token;
  }
  async function sendEmail({ from, fromName, to, subject, text }) {
    const token = await auth(from);
    const r = await fetchImpl('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ raw: buildRaw({ from, fromName, to, subject, text }) }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Gmail ${from}: ${(d.error && d.error.message) || r.status}`);
    return { id: d.id || null };
  }
  // Can Lali sign in as this rep with gmail.send? Gets a token, sends nothing.
  sendEmail.check = async (subject) => { await auth(subject); return true; };
  return sendEmail;
}

/** The lead asked not to be texted (JustCall logs their reply in a note). */
function optedOut(notes) {
  return (notes || []).some((n) => /(^|[\s:>"“])(STOP|UNSUBSCRIBE|STOPALL|CANCEL)([\s.!"”]|$)/.test(String(n || '')));
}

module.exports = { e164, createJustCall, createGmail, buildRaw, optedOut, GMAIL_SCOPE };
