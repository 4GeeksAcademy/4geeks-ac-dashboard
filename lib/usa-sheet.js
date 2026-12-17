// ---------------------------------------------------------------------------
// USA enrollments from the "2026 USA DATA" Google Sheet, tab ATTRIBUTION
// REPORT — the sheet the USA team keeps (and the n8n "USA Won Sync" fills from
// Notion + ActiveCampaign). Read through a small n8n webhook that uses the
// team's existing Google Sheets credential, so the Hub needs no Google keys:
//
//   USA_ENROLL_FEED_URL  https://n8n.4geeks.com/webhook/marketing-hub-usa-enrollments-…
//   USA_ENROLL_FEED_KEY  shared secret, sent as header x-hub-key
//
// Columns: (A, unnamed) enrollment date · EMAIL · SOURCE · CAMPAIGN · CONTENT ·
// TERM · CREATED · LOCATION · PROGRAM · CONV TIME (days) · ENR PLAN ·
// TICKET AMT · MONTHLY PMT · DATE. n8n names the unnamed column "col_1".
// ---------------------------------------------------------------------------
const { money } = require('./money');

const PROGRAMS = [
  [/^(ai[-\s]?eng|aie\b|ai\b|applied ai|ai[-\s]?ml|machine)/i, 'AI Engineering'],
  [/^(fs|full[-\s]?stack)/i, 'Full-Stack'],
  [/^(cs|cyber)/i, 'Cybersecurity'],
  [/^(ds|data)/i, 'Data Science & ML'],
  [/fluency/i, 'AI Fluency'],
  [/flex/i, 'AI Flex'],
];
function program(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'Other / not set';
  const spanish = /[-\s]es$/i.test(s);
  const hit = PROGRAMS.find(([re]) => re.test(s.replace(/[-\s]es$/i, '').trim()));
  const name = hit ? hit[1] : s;
  return spanish ? `${name} (Spanish)` : name;
}
const CITY = { ny: 'New York', nyc: 'New York', newyork: 'New York', 'downtown-miami': 'Miami', miami: 'Miami', losangeles: 'Los Angeles', la: 'Los Angeles', sanfrancisco: 'San Francisco' };
function location(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/-(usa|us)$/, '');
  if (CITY[s]) return CITY[s];
  return s.replace(/-canada$/, ' (Canada)').split(/[-\s]+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}
const SOURCE = { fb: 'facebook', ig: 'instagram', 'chatgpt.com': 'chatgpt', 'facebook (organic)': 'facebook' };
function source(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  return SOURCE[s] || s;
}
// "1/4/2026" or "2026-01-04" -> "2026-01-04"
function usDate(raw) {
  const s = String(raw || '').trim();
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`; }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
const pick = (row, ...names) => {
  for (const n of names) {
    const k = Object.keys(row).find((x) => x.trim().toLowerCase() === n.toLowerCase());
    if (k && row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '') return String(row[k]).trim();
  }
  return null;
};

// Since late October the n8n "USA Won Sync" writes its own rows, laid out
// differently from the ones the team typed: the enrollment-date column (col_1)
// is empty, CREATED holds the moment the sync wrote the row (an ISO time with
// offset), CONV TIME holds the ActiveCampaign won time once AC has one, DATE
// holds the team's date, and TICKET AMT comes 100x too big ($1,339,200.00 for
// $13,392.00). The same student can also appear twice (a first write before AC
// had the won time, then a second one; or a short placeholder row plus the full
// one). Those rows are read here so they land in the right month, with the right
// price, once per enrollment.
const ISO_STAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}/;
const isSyncRow = (row) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?([+-]\d{2}:?\d{2}|Z)$/.test(String(pick(row, 'CREATED') || ''));
const cleanEmail = (v) => (v ? String(v).trim().toLowerCase() || null : null);

function readRow(row) {
  const sync = isSyncRow(row);
  const conv = pick(row, 'CONV TIME');
  const wonAt = conv && ISO_STAMP.test(conv) ? usDate(conv) : null;
  // DATE is the lead/deal created date on the sync's rows (Quincy: lead from
  // March, won Dec 14), so a sync row without the AC won time is dated by the
  // moment the sync wrote it — the sync writes when AC marks the deal Won.
  const syncedAt = sync ? usDate(pick(row, 'CREATED')) : null;
  const converted = usDate(pick(row, 'col_1', '', 'DATE ENROLLED', 'ENROLLED')) || wonAt || syncedAt || usDate(pick(row, 'DATE'));
  if (!converted) return null;
  // Placeholder rows carry a fixed CREATED (11/19/2025) and another sheet's
  // campaign/content ("datascience-ml" / "latam-pt-…"): not attribution.
  const stub = !sync && !pick(row, 'col_1') && /^latam-/i.test(pick(row, 'CONTENT') || '');
  const created = sync || stub ? null : usDate(pick(row, 'CREATED'));
  let days = Number(conv);
  if (!Number.isFinite(days) || days < 0 || days > 1500) days = null; // date serials typed by mistake
  if (created) days = Math.max(0, Math.round((new Date(converted) - new Date(created)) / 86400000));
  if (sync || stub) days = null;
  let price = money(pick(row, 'TICKET AMT'));
  if (price && sync && price > 100000) price = Math.round(price) / 100; // cents written as dollars
  const monthly = pick(row, 'MONTHLY PMT');
  return {
    sheetRow: row.row_number || null,
    email: cleanEmail(pick(row, 'EMAIL')),
    source: stub ? null : source(pick(row, 'SOURCE')),
    campaign: stub ? null : pick(row, 'CAMPAIGN'),
    content: stub ? null : pick(row, 'CONTENT'),
    term: pick(row, 'TERM'),
    created,
    converted,
    wonAt,
    location: location(pick(row, 'LOCATION')),
    courseRaw: pick(row, 'PROGRAM'),
    program: program(pick(row, 'PROGRAM')),
    daysToConvert: days,
    plan: pick(row, 'ENR PLAN'),
    price,
    monthly: monthly && /\d/.test(monthly) ? money(monthly) : null,
    sync, stub,
  };
}

// One enrollment per student: rows for the same email within 45 days are the
// same enrollment written twice. Keep the fullest row; the date is the AC won
// time when any copy has it, else the earliest date.
const SAME_ENROLLMENT_DAYS = 45;
function dedupe(rows) {
  const out = []; const byEmail = new Map();
  rows.slice().sort((a, b) => a.converted.localeCompare(b.converted)).forEach((r) => {
    if (!r.email) { out.push([r]); return; }
    const groups = byEmail.get(r.email) || byEmail.set(r.email, []).get(r.email);
    const last = groups[groups.length - 1];
    const lastDay = last && last[last.length - 1].converted;
    if (last && (new Date(r.converted) - new Date(lastDay)) / 86400000 <= SAME_ENROLLMENT_DAYS) last.push(r);
    else { const g = [r]; groups.push(g); out.push(g); }
  });
  const score = (r) => (r.price ? 4 : 0) + (r.plan ? 2 : 0) + (r.stub ? 0 : 1) + (r.wonAt ? 1 : 0);
  return out.map((g) => {
    if (g.length === 1) return g[0];
    const best = g.slice().sort((a, b) => score(b) - score(a) || (b.sheetRow || 0) - (a.sheetRow || 0))[0];
    const merged = { ...best };
    for (const k of Object.keys(merged)) if (merged[k] == null) { const o = g.find((x) => x[k] != null); if (o) merged[k] = o[k]; }
    // The AC won time when any copy has it; else the sync's write date (a
    // placeholder row's DATE is the deal created date); else the earliest.
    const won = g.map((x) => x.wonAt).filter(Boolean).sort()[0];
    const synced = g.filter((x) => x.sync).map((x) => x.converted).sort()[0];
    merged.converted = won || synced || g.map((x) => x.converted).sort()[0];
    return merged;
  }).sort((a, b) => (a.sheetRow || 0) - (b.sheetRow || 0));
}

async function fetchUsaSheet({ url = process.env.USA_ENROLL_FEED_URL, key = process.env.USA_ENROLL_FEED_KEY, fetchImpl = fetch } = {}) {
  if (!url) return null;
  const r = await fetchImpl(url, { headers: { 'x-hub-key': key || '', accept: 'application/json' } });
  if (!r.ok) throw new Error(`USA sheet feed returned ${r.status}`);
  const text = await r.text();
  if (!text.trim()) throw new Error('USA sheet feed returned an empty body (check USA_ENROLL_FEED_KEY)');
  const data = JSON.parse(text);
  const rows = Array.isArray(data) ? data : (data.rows || []);
  return dedupe(rows.map(readRow).filter(Boolean));
}

module.exports = { fetchUsaSheet, readRow, dedupe, program, location, source, usDate };
