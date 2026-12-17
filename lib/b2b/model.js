// ---------------------------------------------------------------------------
// B2B Pipeline — the model: stages, tracks, and how one row of the outreach
// agent's sheet ("Grok Ops" tab of "4Geeks AI Jobs Pipeline") becomes an
// organization with a timeline.
//
// One record per organization. Its life:
//   prospect → drafted → approved (not sent yet) → contacted → followed_up → replied → in_conversation
//   → meeting → offer_out (profiles sent / proposal sent) → won
//   and the exits: lost (they said no) · closed (no reply, bounced, do not contact)
// The track says what we are selling them:
//   talent (GeekForce: we send grads), 4ai (we deploy AI for them),
//   training (upskilling their team), partnership, investor.
// ---------------------------------------------------------------------------

const STAGES = ['prospect', 'drafted', 'approved', 'contacted', 'followed_up', 'replied', 'in_conversation', 'meeting', 'offer_out', 'won', 'lost', 'closed'];
const OPEN_STAGES = ['prospect', 'drafted', 'approved', 'contacted', 'followed_up', 'replied', 'in_conversation', 'meeting', 'offer_out'];
const TRACKS = ['talent', '4ai', 'training', 'partnership', 'investor'];
const KINDS = ['company', 'recruiter', 'investor', 'institution'];
const SENTIMENTS = ['positive', 'neutral', 'negative', 'unread'];
const CLOSE_REASONS = ['no_reply', 'bounced', 'no_channel', 'draft_expired', 'do_not_contact', 'duplicate', 'other'];
// Things that can happen to an organization. Some move the stage forward.
const EVENT_TYPES = ['found', 'drafted', 'approved', 'contacted', 'followed_up', 'reply', 'our_reply', 'meeting_booked', 'meeting_held', 'profiles_sent', 'proposal_sent', 'interviewing', 'won', 'lost', 'note', 'stage_change', 'import', 'form', 'email_open', 'email_click', 'site_visit'];
const EVENT_STAGE = {
  drafted: 'drafted', approved: 'approved', contacted: 'contacted', followed_up: 'followed_up', reply: 'replied', our_reply: 'in_conversation',
  meeting_booked: 'meeting', meeting_held: 'meeting', profiles_sent: 'offer_out', proposal_sent: 'offer_out', interviewing: 'offer_out', won: 'won', lost: 'lost', form: 'replied',
};
const DEFAULT_OWNERS = ['Marcelo', 'Valentina', 'Fabiana', 'Victor R.'];
// Days without an answer after which a sent message counts as "no reply".
const NO_REPLY_DAYS = { contacted: 21, followed_up: 14 };
// A draft nobody approved in this many days is stale (the role has likely moved on).
const DRAFT_EXPIRE_DAYS = 14;

const stageIndex = (s) => STAGES.indexOf(s);
// A new event only moves an org forward, never back (a late follow-up does not undo a reply).
// Exits (won / lost / closed) are always explicit.
function advance(current, next) {
  if (!next || next === current) return current;
  if (['won', 'lost', 'closed'].includes(next)) return next;
  if (['won', 'lost', 'closed'].includes(current)) return next; // re-opened by new activity
  return stageIndex(next) > stageIndex(current) ? next : current;
}

// "Ajax (via recruiter Merna Emara) (recruiter partner)" → "ajax"; "Sully.ai (YC S21)" → "sullyai"
function orgKey(name) {
  return String(name || '').toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\b(inc|llc|ltd|corp|co)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 80);
}

// ---------- dates ----------
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function toIsoDate(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10);
  const s = String(v).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // Excel serial day number (sheet cells exported without a date format)
  if (/^\d{5}(\.\d+)?$/.test(s)) { const d = new Date(Date.UTC(1899, 11, 30) + Number(s) * 86400000); return d.toISOString().slice(0, 10); }
  const d = new Date(s);
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
}
// First "Oct 23" / "Nov 3 8:58 AM" style date in free text, in the year of `refIso`.
function dateInText(text, refIso) {
  const m = String(text || '').match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})\b/i);
  if (!m) return null;
  const ref = refIso ? new Date(refIso + 'T12:00:00Z') : new Date();
  let y = ref.getUTCFullYear();
  const mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
  if (ref.getUTCMonth() >= 10 && mo <= 1) y += 1; // a "Jan 4" reply to a November email
  const d = new Date(Date.UTC(y, mo, Number(m[2])));
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
}
const daysBetween = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86400000);

// ---------- reading a reply ----------
// The agent writes what happened in "Next Step" and "Notes". This turns that
// prose into a stage + sentiment + whether we owe them something.
function classifyReply(status, text) {
  const t = String(text || '').toLowerCase();
  const st = String(status || '').toLowerCase();
  if (/unsubscribe|do not contact/.test(t)) return { stage: 'closed', close_reason: 'do_not_contact', sentiment: 'negative' };
  if (/accepted[^.]{0,60}(meeting|invite)|meeting (is )?(booked|scheduled|held)|met with/.test(t)) return { stage: 'meeting', sentiment: 'positive' };
  const wantsTalk = /calendly|book a (\d+-min )?(call|meeting)|asked to (meet|book)|short call|intro call|partnership|partnering|interested in learning more/.test(t);
  const negative = /declin|not interested|not a fit|no fit|no capacity|polite no|already selected|not now|none of these|full-time only|won't take|not working with recruiters|closed[:.]|closed \(|closed unless|5\+ yrs only/.test(t);
  if (negative && !wantsTalk) return { stage: 'lost', sentiment: 'negative' };
  if (/(profiles|cvs?) (were )?sent|sent (\d+ )?(grad )?(profiles|cvs)|shared (\d+ )?(profiles|cvs)/.test(t)) return { stage: 'offer_out', sentiment: 'positive' };
  if (wantsTalk) return { stage: 'in_conversation', sentiment: 'positive' };
  if (/encrypt|chat pin/.test(t) || st.includes('encrypted')) return { stage: 'replied', sentiment: 'unread' };
  const yes = /\byes\b|\bsure\b|happy to|send (over|them|the|their|profiles|2|info)|please (do )?(share|send)|feel free to send|hit me with|interested/.test(t) || st.includes('positive');
  return { stage: yes ? 'in_conversation' : 'replied', sentiment: yes ? 'positive' : 'neutral' };
}

function guessOwner(text) {
  const t = String(text || '');
  if (/\bMarcelo (to|:|is replying|should)/i.test(t)) return 'Marcelo';
  if (/forwarded to (Valentina|vancieta)|Valentina\/Fabiana|Valentina (and|&) Fabiana/i.test(t)) return 'Valentina';
  if (/forwarded to (Fabiana|fpereira)/i.test(t)) return 'Fabiana';
  return '';
}

const SLACK_RE = /https:\/\/4geeksacademy\.slack\.com\/archives\/[A-Z0-9]+\/p\d+/g;
const clip = (s, n) => { s = String(s || '').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const str = (v) => (v === null || v === undefined ? '' : String(v).trim());

// One "Grok Ops" row → { key, org, events }. `today` is YYYY-MM-DD (injectable for tests).
function fromGrokRow(row, rowNumber, today) {
  const company = str(row['Company']);
  if (!company) return null;
  const purpose = str(row['Purpose']).toLowerCase();
  const status = str(row['Status']);
  const nextStep = str(row['Next Step']);
  const notes = str(row['Notes']);
  const fit = str(row['Fit Notes']);
  const all = [nextStep, notes, fit].join(' | ');
  const found = toIsoDate(row['Date Found']);
  const contacted = toIsoDate(row['Date Contacted']);
  const followed = toIsoDate(row['Last Follow-up']);

  const track = purpose.includes('studio') ? '4ai' : purpose.includes('invest') ? 'investor' : 'talent';
  const kind = track === 'investor' ? 'investor'
    : /recruit|talent partner|talent group|staffing|\(independent/i.test(company + ' ' + str(row['Contact Title'])) || /recruiter partner/i.test(notes) ? 'recruiter' : 'company';
  const channel = /channel:\s*x[ _]?dm|x dm\b/i.test(all) && !/channel:\s*email/i.test(all) ? 'x_dm'
    : str(row['Email']) || /channel:\s*email/i.test(all) ? 'email' : (str(row['X Handle']) ? 'x_dm' : '');

  let stage; let sentiment = ''; let close_reason = '';
  const s = status.toLowerCase();
  if (s.startsWith('replied')) ({ stage, sentiment, close_reason = '' } = classifyReply(status, nextStep + ' ' + notes));
  else if (s.startsWith('do not contact')) { stage = 'closed'; close_reason = 'do_not_contact'; }
  else if (s.includes('bounced')) { stage = 'closed'; close_reason = 'bounced'; }
  else if (s.includes('inbox closed')) { stage = 'closed'; close_reason = 'no_channel'; }
  else if (s.startsWith('followed')) stage = 'followed_up';
  else if (s.startsWith('contacted')) stage = 'contacted';
  else if (s.startsWith('drafted')) {
    if (/^duplicate/i.test(nextStep)) { stage = 'closed'; close_reason = 'duplicate'; }
    else if (/^do not send/i.test(nextStep)) { stage = 'closed'; close_reason = 'do_not_contact'; }
    else if (/inbox closed|x account doesn't exist|another contact route/i.test(nextStep)) { stage = 'closed'; close_reason = 'no_channel'; }
    else stage = /^approved\b/i.test(nextStep) ? 'approved' : 'drafted';
  }
  else stage = 'prospect';

  // Sent with no answer for too long → closed (no reply). Reversible in the app.
  const lastTouch = followed || contacted;
  if (NO_REPLY_DAYS[stage] && lastTouch && today && daysBetween(lastTouch, today) > NO_REPLY_DAYS[stage]) { stage = 'closed'; close_reason = 'no_reply'; }

  if (stage === 'drafted' && found && today && daysBetween(found, today) > DRAFT_EXPIRE_DAYS) { stage = 'closed'; close_reason = 'draft_expired'; }

  const slack = [...new Set(all.match(SLACK_RE) || [])];
  const open = OPEN_STAGES.includes(stage);
  const org = {
    name: company,
    website: str(row['Website']),
    kind, track, stage, sentiment, close_reason,
    contact: { name: str(row['Contact Name']), title: str(row['Contact Title']), email: str(row['Email']).split(/[,;\s]+/)[0] || '', emails: str(row['Email']), x: str(row['X Handle']) },
    roles: str(row['Role(s) Hiring']),
    seniority: str(row['Seniority']),
    location: str(row['Location']),
    fit_notes: fit,
    channel,
    next_step: open ? nextStep : '',
    owner: open ? guessOwner(all) : '',
    links: { source: str(row['Source Post']).replace(/^Job:\s*/i, '').split(/\s/)[0], careers: str(row['Careers Link']), slack },
    agent_status: status,
    agent_notes: notes,
    source: 'Grok Ops',
    sheet_row: rowNumber,
    found_at: found, contacted_at: contacted, last_touch_at: lastTouch || found,
  };
  const events = [];
  const ev = (type, at, text, extra = {}) => { if (at) events.push({ type, at, by: 'agent', text: clip(text, 1200), source_ref: `grok:${rowNumber}:${type}`, ...extra }); };
  ev('found', found, [org.roles && `Hiring signal: ${clip(org.roles, 300)}`, fit && `Why it fits: ${clip(fit, 400)}`].filter(Boolean).join('\n'));
  if (['drafted', 'approved'].includes(stage) || close_reason === 'draft_expired') ev('drafted', found, 'Draft posted in #outreach-b2b-usa for approval', { slack: slack[0] || '' });
  if (stage === 'approved') ev('approved', dateInText(nextStep, found) || found, nextStep);
  ev('contacted', contacted, `First message sent${channel ? ` by ${channel === 'x_dm' ? 'X DM' : 'email'}` : ''}`, { slack: slack[0] || '' });
  if (followed && followed !== contacted) ev('followed_up', followed, 'Follow-up sent');
  if (s.startsWith('replied')) ev('reply', dateInText(nextStep, contacted || found) || followed || contacted || found, nextStep || notes, { sentiment });
  if (s.includes('bounced')) ev('note', followed || contacted || found, 'Email bounced');
  return { key: orgKey(company), org, events };
}

// One row of the older "Jobs Tracking" tab (Apollo/Adzuna pipeline, v4), only the ones we contacted.
function fromJobsRow(row, rowNumber, today, draft) {
  const company = str(row['C: Company']);
  if (!company || str(row['K: Status']) !== 'Contacted') return null;
  const found = toIsoDate(row['A: Date Found']);
  let stage = 'contacted'; let close_reason = '';
  if (found && today && daysBetween(found, today) > NO_REPLY_DAYS.contacted) { stage = 'closed'; close_reason = 'no_reply'; }
  const org = {
    name: company, website: '', kind: 'company', track: 'talent', stage, sentiment: '', close_reason,
    contact: { name: str(draft && draft.to_name), title: str(draft && draft.title), email: str(draft && draft.to_email).replace(/^=/, ''), emails: '', x: '' },
    roles: str(row['B: Job Title']), seniority: str(row['G: Experience Level']), location: str(row['D: Location']),
    fit_notes: '', channel: 'email', next_step: '', owner: '',
    links: { source: str(row['I: URL']), careers: '', slack: [] },
    agent_status: 'Contacted', agent_notes: '', source: 'Jobs pipeline (v4)', sheet_row: rowNumber,
    found_at: found, contacted_at: found, last_touch_at: found,
  };
  const events = [];
  if (found) events.push({ type: 'contacted', at: found, by: 'agent', source_ref: `jobs:${rowNumber}:contacted`, text: draft ? `Email: ${clip(draft.subject, 200)}\n\n${clip(draft.body, 1000)}` : 'Email sent (Apollo/Adzuna pipeline)' });
  return { key: orgKey(company), org, events };
}

// Days after the first message without a reply before a follow-up is due.
const FOLLOW_UP_DAYS = 4;
// Engagement counts as "hot" for this many days.
const HOT_DAYS = 3;
const recent = (d, today, n) => !!d && daysBetween(String(d).slice(0, 10), today) <= n;
function isHot(o, today) {
  const e = o.eng || {};
  return recent(e.last_click_at, today, HOT_DAYS) || recent(e.last_visit_at, today, HOT_DAYS) || ((e.opens || 0) >= 2 && recent(e.last_open_at, today, HOT_DAYS));
}

// What the team should do now, most urgent first. Pure function over slim orgs.
function actionQueue(orgs, today) {
  const out = [];
  for (const o of orgs) {
    let why = null; let rank = 9;
    if (o.inbound && ['replied', 'prospect'].includes(o.stage)) { why = 'inbound'; rank = -1; }
    else if (o.stage === 'replied' && o.sentiment === 'unread') { why = 'unread_reply'; rank = 1; }
    else if (o.stage === 'replied') { why = 'answer_reply'; rank = 1; }
    else if (o.stage === 'in_conversation' && o.sentiment !== 'negative') { why = /call|calendly|meet|partner/i.test(o.next_step) ? 'book_call' : o.track === 'talent' ? 'send_profiles' : 'move_forward'; rank = 0; }
    else if (o.stage === 'meeting') { why = 'meeting'; rank = 2; }
    else if (o.next_due && o.next_due <= today && OPEN_STAGES.includes(o.stage)) { why = 'due'; rank = 3; }
    else if (['contacted', 'followed_up', 'offer_out'].includes(o.stage) && isHot(o, today)) { why = 'engaged'; rank = 1; }
    else if (o.stage === 'approved') { why = 'send_approved'; rank = 5; }
    else if (o.stage === 'contacted' && o.last_touch_at && daysBetween(o.last_touch_at, today) >= FOLLOW_UP_DAYS) { why = 'follow_up_due'; rank = 6; }
    else if (o.stage === 'offer_out' && o.last_touch_at && daysBetween(o.last_touch_at, today) >= 5) { why = 'chase_feedback'; rank = 4; }
    if (why) out.push({ id: o.id, why, rank });
  }
  const byId = Object.fromEntries(orgs.map((o) => [o.id, o]));
  return out.sort((a, b) => a.rank - b.rank || String(byId[b.id].last_touch_at || '').localeCompare(String(byId[a.id].last_touch_at || '')));
}

module.exports = {
  STAGES, OPEN_STAGES, TRACKS, KINDS, SENTIMENTS, CLOSE_REASONS, EVENT_TYPES, EVENT_STAGE, DEFAULT_OWNERS, NO_REPLY_DAYS, DRAFT_EXPIRE_DAYS,
  advance, orgKey, toIsoDate, dateInText, daysBetween, classifyReply, guessOwner, fromGrokRow, fromJobsRow, actionQueue, isHot, FOLLOW_UP_DAYS,
};
