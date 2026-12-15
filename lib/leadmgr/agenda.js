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

const fmtDay = (iso, tz = 'America/New_York') => (iso ? new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(iso)) : null);

/** The one question Lali asks about a lead this morning. */
function questionFor({ r, sm }) {
  const n = shortName(r.name).split(' ')[0];
  const reason = sm && sm.ballReason;
  if (reason === 'lead_replied_last' || reason === 'lead_reached_us_no_reply') {
    const when = fmtDay(sm.lastLeadAt);
    return `${n} reached out last${when ? ` (${when})` : ''} and is waiting on us. Has anyone answered? What's the plan today?`;
  }
  if (reason === 'after_call') return `The last thing on ${n}'s record is a call. What came out of it, and what's the next step?`;
  const stuck = sm && sm.stuckAt;
  if (stuck === 'financing') return `Where is ${n}'s financing at: approved, pending or declined? What's missing?`;
  if (stuck === 'paperwork') return `Has ${n} signed the enrollment agreement and paid the registration? If not, what's holding it?`;
  if (stuck === 'offer') return `${n} has the offer. Have they reacted to it? When are you talking next?`;
  if (stuck === 'decision') return `${n} is deciding. What would get them to yes, and when is the next touch?`;
  if (stuck === 'not_reached' || stuck === 'first_contact') return `Have you been able to reach ${n} yet? When is the next attempt?`;
  return `What's the next step with ${n}, and when?`;
}

const NEXT_LABEL = { call: 'Call', sms: 'Text', email: 'Email', whatsapp: 'WhatsApp', send_offer: 'Send the offer', send_financing: 'Send financing', book_call: 'Book a call', close_lost: 'Consider closing as lost', wait: 'Wait' };
const WHEN_LABEL = { today: 'today', this_week: 'this week', next_week: 'next week', later: 'later' };

/** The Slack text for one lead's thread root. */
function leadText(item, { acAppUrl = null } = {}) {
  const { r, sm, days } = item;
  const bits = [r.admissionsScore || 'not scored', r.stage || null,
    days == null ? null : days === 0 ? 'touched today' : `last touch ${days}d ago`,
    sm && sm.ballInCourt === 'rep' ? '*waiting on us*' : sm && sm.ballInCourt === 'lead' ? 'waiting on them' : null,
  ].filter(Boolean);
  const link = acAppUrl ? ` · <${acAppUrl}/app/deals/${encodeURIComponent(r.id)}|AC #${r.id}>` : ` · #${r.id}`;
  const lines = [`*${shortName(r.name)}*${link}`, bits.join(' · ')];
  if (sm && sm.summary) lines.push(`_${sm.summary}_`);
  if (sm && sm.next && sm.next.type) lines.push(`Suggested: ${NEXT_LABEL[sm.next.type] || sm.next.type} ${WHEN_LABEL[sm.next.when] || ''}${sm.next.why ? ` — ${sm.next.why}` : ''}`.trim());
  lines.push(`👉 ${questionFor(item)}`);
  return lines.join('\n');
}

module.exports = { repLeads, tierOf, questionFor, leadText, shortName, daysSinceTouch, TIER_LABEL, GOOD };
