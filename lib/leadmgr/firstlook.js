'use strict';
// ---------------------------------------------------------------------------
// "First look" at a brand-new lead, before the rep has talked to them.
//
// Not a score. The Admission Code Test Score is the rep's judgment after a
// conversation and is the only thing that goes to ActiveCampaign (and from
// there to Google / Meta). This is Lali's read of our own history: of past
// leads that came the same way and were scored by a rep, how many ended up
// Good / Very Good, compared with the market's average. Plus the email
// engagement band when AC has one. Never written anywhere.
// ---------------------------------------------------------------------------
const GOOD = ['Very Good', 'Good'];
const JUNK = ['Invalid Traffic', 'Fake Contact Details', 'Duplicate', 'Invalid / Spam'];
const MIN_N = 15; // fewer scored leads than this is too little to say anything
const DAY = 864e5;

function scoredPast(records, r, now, days) {
  const from = new Date(now - days * DAY).toISOString().slice(0, 10);
  return (records || []).filter((x) => x.region === r.region && String(x.id) !== String(r.id)
    && x.admissionsScore && !JUNK.includes(x.admissionsScore) && (x.date || '') >= from);
}

function rate(list) { return list.length ? list.filter((x) => GOOD.includes(x.admissionsScore)).length / list.length : null; }

/** Returns { basis, n, rate, base, verdict, engagement } or null when there's no history at all. */
function firstLook(r, records, { now = Date.now(), days = 180 } = {}) {
  const past = scoredPast(records, r, now, days);
  if (past.length < MIN_N) return null;
  const base = rate(past);
  const same = (k) => (x) => r[k] && x[k] === r[k];
  const tries = [
    { basis: 'campaign', match: (x) => same('campaign')(x) },
    { basis: 'source', match: (x) => same('source')(x) && (!r.medium || x.medium === r.medium) },
    { basis: 'course', match: (x) => same('course')(x) },
  ];
  let pick = null;
  for (const t of tries) {
    const list = past.filter(t.match);
    if (list.length >= MIN_N) { pick = { basis: t.basis, n: list.length, rate: rate(list) }; break; }
  }
  if (!pick) pick = { basis: 'market', n: past.length, rate: base };
  const ratio = base ? pick.rate / base : 1;
  const verdict = pick.basis === 'market' ? 'unknown' : ratio >= 1.4 ? 'promising' : ratio <= 0.6 ? 'below' : 'average';
  return { ...pick, base, verdict, engagement: typeof r.scoreBand === 'string' ? r.scoreBand : (r.scoreBand && r.scoreBand.label) || null };
}

const pct = (x) => `${Math.round((x || 0) * 100)}%`;
const BASIS = { campaign: 'this campaign', source: 'this source', course: 'this course', market: 'this market overall' };
const VERDICT = { promising: '🟢 Looks promising', average: '🟡 Looks average', below: '🔴 Below average', unknown: '⚪ No clear signal' };

function firstLookText(fl, region) {
  if (!fl) return '⚪ *First look:* not enough history to say. _Not scored yet — your call after you talk to them._';
  const vs = fl.basis === 'market' ? '' : ` (${region} average ${pct(fl.base)})`;
  return `${VERDICT[fl.verdict]} — *first look:* ${pct(fl.rate)} of ${fl.n} past leads from ${BASIS[fl.basis]} were scored Good+${vs}.`
    + `${fl.engagement ? ` Email engagement: ${fl.engagement}.` : ''} _Not scored yet — your call after you talk to them._`;
}

module.exports = { firstLook, firstLookText, MIN_N };
