'use strict';
// ---------------------------------------------------------------------------
// Which leads each rep works today, in what order, and the one question Lali
// asks about each. Pure functions: no I/O, no AI.
//
// A lead is on a rep's list when it is open, in one of the rep's markets,
// owned by the rep in ActiveCampaign, and either scored Good / Very Good or
// read by Pipeline intelligence as intent 4-5.
//
// Tiers (same idea as the lists the team already gets):
//   top     intent 4-5 with a touch in the last 7 days, or the lead is
//           waiting on us (they wrote/called last)
//   push    intent 3, or Good+ with a touch in the last 7 days
//   revive  everything else on the list: older contact, still worth a call
// ---------------------------------------------------------------------------
const I18N = require('./i18n');
const GOOD = ['Very Good', 'Good'];
const DAY = 864e5;
const TIER_ORDER = { top: 0, push: 1, revive: 2 };
const TIER_LABEL = { top: 'Highest priority', push: 'Next tier', revive: 'Worth a call (older contact)' };

const isOpen = (r) => r.bucket === 'Active / Other';

/** "Nel Wilson" -> "Nel W." (what reps see in Slack; full record stays in AC). */
function shortName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Unnamed lead';
  const first = parts[0][0].toUpperCase() + parts[0].slice(1).toLowerCase();
  return parts.length > 1 ? `${first} ${parts[parts.length - 1][0].toUpperCase()}.` : first;
}

/** "jarek adams" -> "Jarek Adams". */
function fullName(name) {
  return String(name || '').trim().split(/\s+/).filter(Boolean)
    .map((w) => w.split('-').map((x) => (x ? x[0].toUpperCase() + x.slice(1).toLowerCase() : x)).join('-')).join(' ');
}

/**
 * How Lali names a lead in Slack so the rep can find them in one click:
 * the full name linked to the deal in ActiveCampaign; without a link, the
 * full name plus email; without a name, the email. Never just a first name.
 */
function leadRef(r, acAppUrl = null) {
  const x = r || {};
  const name = fullName(x.name).replace(/[<>|]/g, '');
  const email = x.email && /@/.test(x.email) ? String(x.email).trim() : null;
  if (acAppUrl && x.id) return `<${acAppUrl}/app/deals/${encodeURIComponent(x.id)}|${name || email || `Deal #${x.id}`}>`;
  if (name && email) return `${name} (${email})`;
  return name || email || (x.id ? `Deal #${x.id}` : 'Unnamed lead');
}

function daysSinceTouch(sm, now) {
  if (sm && sm.metrics && Number.isFinite(Number(sm.metrics.daysSinceLastTouch))) return Number(sm.metrics.daysSinceLastTouch);
  const last = [sm && sm.lastUsAt, sm && sm.lastLeadAt].filter(Boolean).sort().pop();
  return last ? Math.max(0, Math.floor((now - Date.parse(last)) / DAY)) : null;
}

function tierOf(r, sm, now) {
  const intent = sm && sm.intent ? sm.intent : null;
  const days = daysSinceTouch(sm, now);
  const recent = days != null && days <= 7;
  if (sm && sm.ballInCourt === 'rep') return 'top';
  if (intent >= 4 && recent) return 'top';
  if (intent === 3 || (GOOD.includes(r.admissionsScore) && recent)) return 'push';
  return 'revive';
}

/** Leads for one rep, ranked. summaryOf(id) -> Pipeline intelligence summary or null. */
function repLeads(records, rep, summaryOf, { now = Date.now(), max = 12, skip = () => false } = {}) {
  const regions = rep.regions || ['USA'];
  const items = [];
  for (const r of records || []) {
    if (!isOpen(r) || !regions.includes(r.region) || String(r.ownerId) !== String(rep.acUserId)) continue;
    if (/DUP\s*-/i.test(r.title || r.dealTitle || '')) continue;
    const sm = summaryOf(r.id);
    const good = GOOD.includes(r.admissionsScore);
    if (!good && !(sm && sm.intent >= 4)) continue;
    if (skip(r)) continue;
    items.push({ r, sm, tier: tierOf(r, sm, now), days: daysSinceTouch(sm, now) });
  }
  items.sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier]
    || ((b.sm && b.sm.ballInCourt === 'rep') - (a.sm && a.sm.ballInCourt === 'rep'))
    || ((b.sm && b.sm.intent) || 0) - ((a.sm && a.sm.intent) || 0)
    || (a.days ?? 999) - (b.days ?? 999));
  return { list: items.slice(0, max), more: Math.max(0, items.length - max), total: items.length };
}

const fmtDay = (iso, tz = 'America/New_York', locale = 'en-US') => (iso ? new Intl.DateTimeFormat(locale, { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(iso)) : null);

/** The one question Lali asks about a lead this morning (t: strings from i18n.js). */
function questionFor({ r, sm }, t = I18N.en) {
  const n = shortName(r.name).split(' ')[0];
  const Q = t.q;
  const reason = sm && sm.ballReason;
  if (reason === 'lead_replied_last' || reason === 'lead_reached_us_no_reply') return Q.reachedOut(n, fmtDay(sm.lastLeadAt, undefined, t === I18N.es ? 'es-ES' : 'en-US'));
  if (reason === 'after_call') return Q.afterCall(n);
  const stuck = sm && sm.stuckAt;
  if (stuck === 'financing') return Q.financing(n);
  if (stuck === 'paperwork') return Q.paperwork(n);
  if (stuck === 'offer') return Q.offer(n);
  if (stuck === 'decision') return Q.decision(n);
  if (stuck === 'not_reached' || stuck === 'first_contact') return Q.notReached(n);
  return Q.generic(n);
}

/** The Slack text for one lead's thread root. */
function leadText(item, { acAppUrl = null, t = I18N.en } = {}) {
  const { r, sm, days } = item;
  const bits = [r.admissionsScore || t.notScored, r.stage || null,
    days == null ? null : days === 0 ? t.touchedToday : t.lastTouch(days),
    sm && sm.ballInCourt === 'rep' ? t.waitingUs : sm && sm.ballInCourt === 'lead' ? t.waitingThem : null,
  ].filter(Boolean);
  const email = acAppUrl && r.email && /@/.test(r.email) ? ` · ${String(r.email).trim()}` : '';
  const lines = [`*${leadRef(r, acAppUrl)}*${email}`, bits.join(' · ')];
  if (sm && sm.summary) lines.push(`_${sm.summary}_`);
  if (sm && sm.next && sm.next.type) lines.push(`${t.suggested}: ${t.next[sm.next.type] || sm.next.type} ${t.when[sm.next.when] || ''}${sm.next.why ? ` — ${sm.next.why}` : ''}`.trim());
  lines.push(`👉 ${questionFor(item, t)}`);
  return lines.join('\n');
}

module.exports = { repLeads, tierOf, questionFor, leadText, shortName, fullName, leadRef, daysSinceTouch, TIER_LABEL, GOOD };
