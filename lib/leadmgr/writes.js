'use strict';
// ---------------------------------------------------------------------------
// What Lali may write to ActiveCampaign, and how.
//
// Lali never writes on her own judgment. She proposes; the rep (or Marcelo /
// Valentina) confirms with a click; only then is it written, and every write
// is logged with who confirmed it and the value before and after.
//
// Only these kinds exist. Anything else the AI proposes is dropped.
//   note    a deal note (always the rep's words, summarised)
//   stage   move the deal to a stage of its own pipeline        (sensitive)
//   score   the contact's Admission Code Test Score              (sensitive:
//           Good / Very Good feeds the Google & Meta conversion signal)
//   lost    close the deal as lost with a reason from AC's list  (sensitive)
//   field   one of a few deal fields: expected cohort, final price, client comments
//   sms     a text to the lead from the rep's JustCall number          (outbound)
//   email   an email to the lead from the rep's Gmail                  (outbound)
//           Outbound items go in their own proposal with a Send button.
// ---------------------------------------------------------------------------
const { DEAL_FIELD_MAP, CONTACT_FIELD_MAP } = require('../config');

const SCORE_FIELD_ID = Object.entries(CONTACT_FIELD_MAP).find(([, v]) => v === 'admissionsTestScore')[0];
const FIELDS = {
  expectedCohort: { id: DEAL_FIELD_MAP.expectedCohort, label: 'Expected cohort', recordKey: null },
  finalPrice: { id: DEAL_FIELD_MAP.finalPrice, label: 'Final price', recordKey: null },
  dealClientComments: { id: DEAL_FIELD_MAP.dealClientComments, label: 'Client comments', recordKey: 'feedback' },
};
const SENSITIVE = new Set(['stage', 'score', 'lost']);
const OUTBOUND = new Set(['sms', 'email']);
const last4 = (p) => String(p || '').slice(-4);

/** Score values reps actually use (taken from the data, so we match AC's dropdown exactly). */
function scoreValues(records) {
  const n = {};
  (records || []).forEach((r) => { if (r.admissionsScore) n[r.admissionsScore] = (n[r.admissionsScore] || 0) + 1; });
  return Object.keys(n).filter((k) => n[k] >= 2).sort();
}

/**
 * Check one proposed write against the whitelist and the deal's own pipeline.
 * ctx: { record, stages: [{id,title,group}], scores: [..], lostReasons: [..] }
 * Returns { ok, item, error }. item carries what will be written and a label.
 */
function validate(p, ctx) {
  const r = ctx.record;
  if (!p || typeof p !== 'object') return { ok: false, error: 'empty' };
  const kind = p.kind;
  const sensitive = SENSITIVE.has(kind);
  switch (kind) {
    case 'note': {
      const text = String(p.text || '').trim().slice(0, 1500);
      if (text.length < 3) return { ok: false, error: 'empty note' };
      return { ok: true, item: { kind, text, label: `Note: “${text}”`, sensitive } };
    }
    case 'stage': {
      const want = String(p.stage || '').trim().toLowerCase();
      const st = (ctx.stages || []).find((s) => String(s.group) === String(r.pipelineId) && s.title.trim().toLowerCase() === want);
      if (!st) return { ok: false, error: `stage “${p.stage}” is not in this deal's pipeline` };
      if (String(st.id) === String(r.stageId)) return { ok: false, error: 'already in that stage' };
      return { ok: true, item: { kind, stageId: String(st.id), stage: st.title, before: r.stage || null, label: `Stage: ${r.stage || '—'} → *${st.title}*`, sensitive } };
    }
    case 'score': {
      const v = (ctx.scores || []).find((s) => s.toLowerCase() === String(p.value || '').trim().toLowerCase());
      if (!v) return { ok: false, error: `score “${p.value}” is not one of AC's values` };
      if (v === r.admissionsScore) return { ok: false, error: 'score unchanged' };
      if (!r.contactId) return { ok: false, error: 'deal has no contact' };
      return { ok: true, item: { kind, value: v, before: r.admissionsScore || null, label: `Admission score: ${r.admissionsScore || '—'} → *${v}*`, sensitive } };
    }
    case 'lost': {
      const reason = (ctx.lostReasons || []).find((s) => s.toLowerCase() === String(p.reason || '').trim().toLowerCase());
      if (!reason) return { ok: false, error: `lost reason “${p.reason}” is not one of AC's reasons` };
      return { ok: true, item: { kind, reason, label: `Close as *lost*: ${reason}`, sensitive } };
    }
    case 'field': {
      const f = FIELDS[p.field];
      if (!f) return { ok: false, error: `field ${p.field} is not writable` };
      const value = String(p.value == null ? '' : p.value).trim().slice(0, 500);
      if (!value) return { ok: false, error: 'empty value' };
      return { ok: true, item: { kind, field: p.field, fieldId: f.id, value, before: f.recordKey ? r[f.recordKey] || null : null, label: `${f.label}: *${value}*`, sensitive } };
    }
    case 'sms': {
      const s = ctx.sms;
      if (!s || !s.from) return { ok: false, error: 'texts are not set up for this rep' };
      if (!s.to) return { ok: false, error: 'lead has no usable phone number' };
      const text = String(p.text || '').trim().slice(0, 600);
      if (text.length < 2) return { ok: false, error: 'empty text' };
      return { ok: true, item: { kind, from: s.from, to: s.to, text, outbound: true, label: `Text to ${ctx.leadName || 'the lead'} (…${last4(s.to)}): “${text}”` } };
    }
    case 'email': {
      const e = ctx.email;
      if (!e || !e.from) return { ok: false, error: 'emails are not set up for this rep' };
      if (!e.to) return { ok: false, error: 'lead has no email' };
      const subject = String(p.subject || '').trim().replace(/[\r\n]+/g, ' ').slice(0, 150);
      const text = String(p.text || '').trim().slice(0, 4000);
      if (subject.length < 2 || text.length < 5) return { ok: false, error: 'email needs a subject and a body' };
      return { ok: true, item: { kind, from: e.from, fromName: e.fromName || null, to: e.to, subject, text, outbound: true, label: `Email to ${ctx.leadName || 'the lead'}: *${subject}*\n>${text.replace(/\n/g, '\n>')}` } };
    }
    default:
      return { ok: false, error: `unknown kind ${kind}` };
  }
}

/** Write one validated item. Returns { after } (what AC now holds, as we wrote it). */
async function apply(item, { client, record, stamp, patchRecord = () => {}, outreach = {} }) {
  const id = record.id;
  switch (item.kind) {
    case 'sms':
      if (!outreach.sms) throw new Error('texts are not configured (JustCall key)');
      await outreach.sms({ from: item.from, to: item.to, body: item.text });
      return { after: 'sent' }; // JustCall logs the text in ActiveCampaign itself
    case 'email':
      if (!outreach.email) throw new Error('emails are not configured (Gmail)');
      await outreach.email({ from: item.from, fromName: item.fromName, to: item.to, subject: item.subject, text: item.text });
      await client.addDealNote(id, `Email sent to the lead: “${item.subject}”\n${item.text}\n${stamp}`).catch(() => {});
      return { after: 'sent' };
    case 'note':
      await client.addDealNote(id, `${item.text}\n${stamp}`);
      return { after: item.text };
    case 'stage':
      await client.updateDeal(id, { stage: Number(item.stageId) });
      patchRecord(id, { stageId: item.stageId, stage: item.stage });
      return { after: item.stage };
    case 'score':
      await client.setContactFieldValue(record.contactId, SCORE_FIELD_ID, item.value);
      patchRecord(id, { admissionsScore: item.value });
      return { after: item.value };
    case 'lost':
      await client.setDealCustomField(id, DEAL_FIELD_MAP.lostReason, [item.reason]);
      await client.updateDeal(id, { status: 2 });
      patchRecord(id, { bucket: 'Lost - Classified', reasons: [item.reason], reason: item.reason });
      return { after: `lost: ${item.reason}` };
    case 'field':
      await client.setDealCustomField(id, item.fieldId, item.value);
      if (FIELDS[item.field].recordKey) patchRecord(id, { [FIELDS[item.field].recordKey]: item.value });
      return { after: item.value };
    default:
      throw new Error(`unknown kind ${item.kind}`);
  }
}

module.exports = { validate, apply, scoreValues, FIELDS, SENSITIVE, OUTBOUND, SCORE_FIELD_ID };
