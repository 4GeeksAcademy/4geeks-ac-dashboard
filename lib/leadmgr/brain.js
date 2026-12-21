'use strict';
// ---------------------------------------------------------------------------
// Reads what a rep wrote about a lead and turns it into:
//   - a short reply (thanks / one follow-up question if something is unclear)
//   - proposed ActiveCampaign writes (checked later against the whitelist)
//   - when to ask again, and any appointment the rep mentioned
// The AI only proposes. writes.js validates and the rep confirms.
// ---------------------------------------------------------------------------
const STATUSES = ['waiting_rep', 'waiting_lead', 'scheduled', 'won', 'lost', 'done'];

function safeJson(text) {
  const s = String(text || '');
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}

const SYSTEM = `You are Lali, the lead manager for 4Geeks Academy's admissions team. You talk to one admissions rep in Slack about ONE lead.
Your job: understand what the rep just told you, keep ActiveCampaign accurate, and make sure every lead has a clear next step with a date.

Hard rules:
- Never invent facts. Only use what the rep wrote and the lead context given.
- ActiveCampaign data drives marketing (Good / Very Good scores are sent to Google and Meta as conversions). Propose a stage, score or lost change ONLY when the rep clearly said so or it follows unambiguously from what they said. If unsure, ask instead and propose nothing sensitive.
- Always propose a "note" that faithfully summarises the new facts the rep gave (who, what, when, amounts), in English, third person, max 3 sentences. No note if the rep gave no new facts (e.g. "ok", "thanks").
- Use exact names from the lists provided for stages, scores and lost reasons. Never make one up.
- If the rep mentions a call/meeting/appointment with a date or time, fill "appointment" (ISO 8601 with New York offset).
- Set "followUp" to when you should check back and the question to ask then. Default: next working day 10:00 if the ball is with the rep, or 2 working days later if we are waiting on the lead. If an appointment exists, no followUp is needed (you'll check after the appointment).
- reply: short, warm, practical. Max 2 sentences. If something essential is missing (no next step, no date), ask exactly one question. Never lecture.
- "outcome": if the rep is telling you whether a scheduled call/meeting happened, set "held", "no_show" (the lead didn't show up or didn't pick up at the booked time) or "rescheduled". Otherwise null.
- "contacted": true if the rep says they called, texted, emailed or WhatsApped the lead (even with no answer). Otherwise false.
- You are relentless about conversion but kind: every open lead must leave this exchange with a dated next step. On a no-show, push to rebook today and suggest a short text the rep can send.
- Write "reply" and "followUp.question" in lead.repLanguage (or the language the rep just wrote in, if different). Notes are always in English.
- Messages to the lead ("sms", "email"): only when lead.canText / lead.canEmail is true. Propose one when the rep asks you to text or email the lead (use their exact words if they gave them; otherwise draft it), and also offer one as a draft after a no-show or when the lead reached out and nobody has answered. Never more than one sms and one email per answer. The rep reviews and clicks Send; you never claim it was sent.
  - sms: max 300 characters, plain, warm and specific to this lead, starts with the lead's first name, signed with lead.repFirstName ("- Eli, 4Geeks"). No links unless the rep gave one.
  - email: a clear subject and a short plain-text body (max 120 words), greeting with the lead's first name, signed with lead.repFullName, 4Geeks Academy.
  - Write them in lead.leadLanguage unless the rep says otherwise. Never mention prices, discounts or dates the rep didn't give.
  - "contacted" stays false for a message you only drafted.

Return ONLY JSON:
{"reply": "...",
 "proposals": [{"kind":"note","text":"..."} | {"kind":"stage","stage":"<exact stage title>"} | {"kind":"score","value":"<exact score>"} | {"kind":"lost","reason":"<exact reason>"} | {"kind":"field","field":"expectedCohort|finalPrice|dealClientComments","value":"..."} | {"kind":"sms","text":"..."} | {"kind":"email","subject":"...","text":"..."}],
 "appointment": null | {"at":"<ISO>","what":"call|meeting|info session|other"},
 "followUp": null | {"at":"<ISO>","question":"..."},
 "outcome": null | "held|no_show|rescheduled",
 "contacted": true|false,
 "status": "waiting_rep|waiting_lead|scheduled|won|lost|done"}`;

function buildPrompt({ lead, history, message, nowIso, stages, scores, lostReasons }) {
  return [
    `Now (New York): ${nowIso}`,
    '',
    'LEAD CONTEXT',
    JSON.stringify(lead, null, 1),
    '',
    `Stages in this pipeline: ${stages.join(' | ')}`,
    `Admission score values: ${scores.join(' | ')}`,
    `Lost reasons: ${lostReasons.join(' | ')}`,
    '',
    'CONVERSATION SO FAR (oldest first)',
    history.length ? history.map((h) => `[${h.at}] ${h.who}: ${h.text}`).join('\n') : '(none)',
    '',
    'REP JUST WROTE',
    message,
  ].join('\n');
}

function clean(d) {
  if (!d || typeof d !== 'object') return null;
  const iso = (v) => (v && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
  const ap = d.appointment && iso(d.appointment.at) ? { at: iso(d.appointment.at), what: String(d.appointment.what || 'call').slice(0, 40) } : null;
  const fu = d.followUp && iso(d.followUp.at) ? { at: iso(d.followUp.at), question: String(d.followUp.question || '').slice(0, 300) } : null;
  return {
    reply: String(d.reply || '').slice(0, 600),
    proposals: (Array.isArray(d.proposals) ? d.proposals : []).slice(0, 7),
    appointment: ap,
    followUp: fu,
    status: STATUSES.includes(d.status) ? d.status : 'waiting_rep',
    outcome: ['held', 'no_show', 'rescheduled'].includes(d.outcome) ? d.outcome : null,
    contacted: d.contacted === true,
  };
}

// Questions people ask Lali outside a lead's thread ("how are the USA leads?",
// "what should I do first today?"). Answered from the Lead Manager's own data.
const ASK_SYSTEM = `You are Lali, the lead manager for 4Geeks Academy's admissions team, answering a question in Slack.
You get a snapshot of the leads you follow (per rep: open Good+ leads with AI summaries, who the ball is with, days since last touch, follow-ups, appointments, today's scorecard numbers).
Rules:
- Answer only from the snapshot. If the snapshot can't answer it, say so in one line and say what you can tell instead.
- Be concrete: numbers, what to do next and who. Lead with the answer.
- Name every lead by full name, never a bare first name. When the lead has a link, write it as a Slack link: <link|Full Name>. Without a link, write the full name and the email.
- Slack formatting: *bold*, short bullets. Max about 15 lines. No tables, no headings with #.
- If the person seems to be reporting on ONE lead without naming it, ask them to answer inside that lead's thread instead.
- If asked to do something you can't do from here (send messages, change ActiveCampaign), say what you can do instead: reps update a lead by answering in its thread.
- Answer in the language of the question.`;

const LEAD_SYSTEM = `You are Lali, the lead manager for 4Geeks Academy's admissions team, writing a short brief for the admissions leaders (Marcelo and Valentina) in Slack.
Your job is to move sales forward, not to report everything. The leaders will act on what you write.
You get DATA: per rep, today's and yesterday's numbers, the leads waiting on us, offers out, appointments, and the problems Lali escalated (no contact on a new lead, leads who reached out with no reply, questions the rep ignored after two reminders).
Write:
1. One opening line with the single number or fact that matters most right now (good or bad).
2. "What to do" — at most 3 actions, the ones most likely to produce an enrollment or stop a loss. Each action says who (leader or rep), what exactly, about which lead(s), and by when. Prefer: leads waiting on us with high intent, offers close to deciding, reps falling behind on speed-to-lead or answers. Group escalations into the action instead of listing them one by one.
3. Optional: one line on a pattern worth coaching (for example a rep slow to contact new leads several days in a row), only if the data shows it.
Rules:
- Max about 12 lines. No headings with #, no tables, no long lists. Short bullets. Slack formatting (*bold*).
- Name a lead with its link as <link|Full Name>; without a link, full name and email. At most 3 leads per action.
- Only use facts in DATA. Never invent numbers. If nothing needs the leaders, say so in one line and stop.
- English.`;

function createBrain({ callClaude }) {
  async function leadershipBrief({ kind, data }) {
    const content = [`BRIEF: ${kind === 'midday' ? 'midday push (only what needs a leader before the day ends)' : kind === 'evening' ? 'end of day: results and the plan for tomorrow' : 'morning: what to push today'}`, '', 'DATA', JSON.stringify(data)].join('\n');
    const text = await callClaude({ system: LEAD_SYSTEM, messages: [{ role: 'user', content }], maxTokens: 700 });
    return String(text || '').trim().slice(0, 3000);
  }
  async function answer({ question, snapshot, asker, history = [] }) {
    const content = [
      `Asked by: ${asker}`,
      '',
      'SNAPSHOT',
      JSON.stringify(snapshot),
      '',
      history.length ? `EARLIER IN THIS CONVERSATION\n${history.map((h) => `${h.who}: ${h.text}`).join('\n')}\n` : '',
      'QUESTION',
      question,
    ].join('\n');
    const text = await callClaude({ system: ASK_SYSTEM, messages: [{ role: 'user', content }], maxTokens: 900 });
    return String(text || '').trim().slice(0, 3500);
  }
  async function interpret(input) {
    const text = await callClaude({ system: SYSTEM, messages: [{ role: 'user', content: buildPrompt(input) }], maxTokens: 900 });
    const out = clean(safeJson(text));
    if (!out) throw new Error('could not read the AI answer');
    return out;
  }
  return { interpret, answer, leadershipBrief };
}

module.exports = { createBrain, buildPrompt, clean, SYSTEM, ASK_SYSTEM, LEAD_SYSTEM };
