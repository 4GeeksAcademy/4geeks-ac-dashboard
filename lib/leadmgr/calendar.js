'use strict';
// ---------------------------------------------------------------------------
// Reps' Google Calendars, read-only, through the Hub's existing service
// account (GA_BQ_KEY) with domain-wide delegation for
// https://www.googleapis.com/auth/calendar.readonly. Calendly bookings land on
// the rep's calendar with the lead as a guest; Lali matches the guest's email
// to the lead in ActiveCampaign and follows the appointment.
//
// The code only ever asks for the calendars of the reps in the Lead Manager
// config, even though the delegation would technically allow any calendar in
// the domain.
// ---------------------------------------------------------------------------
const crypto = require('crypto');
const { parseKey } = require('../attribution/ga4');

const SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';

function createCalendar({ key, fetchImpl = (...a) => fetch(...a), now = () => Date.now() }) {
  const sa = parseKey(key);
  const tokens = new Map(); // rep email -> { token, exp }
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

  async function auth(subject) {
    const hit = tokens.get(subject);
    if (hit && now() < hit.exp - 60000) return hit.token;
    const iat = Math.floor(now() / 1000);
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: sa.client_email, sub: subject, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 })}`;
    const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
    const r = await fetchImpl('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${unsigned}.${sig}` });
    const d = await r.json();
    if (!r.ok || !d.access_token) {
      const why = d.error === 'unauthorized_client' ? ' (domain-wide delegation not authorized for this service account and scope yet)' : '';
      throw new Error(`Google sign-in as ${subject} failed: ${d.error_description || d.error || r.status}${why}`);
    }
    tokens.set(subject, { token: d.access_token, exp: now() + (d.expires_in || 3600) * 1000 });
    return d.access_token;
  }

  /** Events on a rep's primary calendar between two times, cancelled ones included. */
  async function events(email, { from, to }) {
    const token = await auth(email);
    const out = [];
    let page = null;
    do {
      const q = new URLSearchParams({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: 'true', orderBy: 'startTime', showDeleted: 'true', maxResults: '250' });
      if (page) q.set('pageToken', page);
      const r = await fetchImpl(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(email)}/events?${q}`, { headers: { authorization: `Bearer ${token}` } });
      const d = await r.json();
      if (!r.ok) throw new Error(`Calendar ${email}: ${(d.error && d.error.message) || r.status}`);
      out.push(...(d.items || []));
      page = d.nextPageToken;
    } while (page);
    return out.map((e) => ({
      id: e.id,
      status: e.status, // confirmed | tentative | cancelled
      title: e.summary || '',
      start: (e.start && (e.start.dateTime || null)) || null, // all-day events are not appointments
      guests: (e.attendees || []).filter((a) => !a.self && !a.resource).map((a) => ({ email: String(a.email || '').toLowerCase(), response: a.responseStatus || null })),
      updated: e.updated || null,
    })).filter((e) => e.start);
  }

  return { events, clientEmail: sa.client_email };
}

/** Rough kind of meeting from a calendar title. */
function kindOf(title) {
  const t = String(title || '').toLowerCase();
  if (/info(rmation)? session|open house|webinar/.test(t)) return 'info session';
  if (/interview|admission|call|llamada|chat|consult|meet/.test(t)) return 'call';
  return 'meeting';
}

module.exports = { createCalendar, kindOf, SCOPE };
