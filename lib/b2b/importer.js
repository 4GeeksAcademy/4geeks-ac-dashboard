// ---------------------------------------------------------------------------
// B2B Pipeline — import the outreach agent's sheet into the app.
// Safe to run again: organizations match by normalized name, events by a
// source reference, and anything the team has changed in the app wins over
// the sheet (the app is the source of truth; the sheet only fills gaps).
// ---------------------------------------------------------------------------
const M = require('./model');

const IMPORTED_FIELDS = ['stage', 'sentiment', 'close_reason', 'next_step', 'owner', 'agent_status', 'agent_notes', 'last_touch_at', 'contacted_at'];

function mergeForExisting(existing, incoming) {
  const out = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (k === 'contact' || k === 'links') {
      const cur = existing[k] || {}; const m = { ...cur };
      for (const [a, b] of Object.entries(v || {})) if ((m[a] === undefined || m[a] === '' || (Array.isArray(m[a]) && !m[a].length)) && b) m[a] = b;
      out[k] = m;
    } else if (existing.edited_in_app && IMPORTED_FIELDS.includes(k)) {
      continue; // a person changed this org in the app: keep their version
    } else if (existing.edited_in_app && existing[k]) {
      continue;
    } else out[k] = v;
  }
  return out;
}

// tabs: { 'Grok Ops': rows[], 'Jobs Tracking': rows[], 'Email Drafts': rows[] } (rows may contain nulls)
async function importTabs(store, tabs, { today = new Date().toISOString().slice(0, 10), user = 'import', dryRun = false } = {}) {
  const sum = { created: 0, updated: 0, unchanged: 0, events: 0, skipped: 0, by_stage: {}, by_track: {}, tabs: [] };
  const items = new Map(); // key → {org, events}
  const grok = tabs['Grok Ops'];
  if (grok) {
    sum.tabs.push('Grok Ops');
    grok.forEach((row, i) => {
      if (!row) return;
      const r = M.fromGrokRow(row, i + 2, today);
      if (!r || !r.key) { sum.skipped++; return; }
      const prev = items.get(r.key);
      if (prev) { // same org found twice by the agent: keep the most advanced record, all events
        prev.events.push(...r.events);
        if (M.STAGES.indexOf(r.org.stage) > M.STAGES.indexOf(prev.org.stage)) prev.org = r.org;
      } else items.set(r.key, r);
    });
  }
  const jobs = tabs['Jobs Tracking'];
  if (jobs) {
    sum.tabs.push('Jobs Tracking');
    const drafts = {};
    (tabs['Email Drafts'] || []).forEach((d) => { if (d && d.job_id !== null && d.job_id !== undefined) drafts[String(d.job_id).replace(/\.0$/, '')] = d; });
    jobs.forEach((row, i) => {
      if (!row) return;
      const jid = String(row['J: Job ID'] === null || row['J: Job ID'] === undefined ? '' : row['J: Job ID']).replace(/\.0$/, '');
      const r = M.fromJobsRow(row, i + 2, today, drafts[jid]);
      if (!r || !r.key) return;
      const prev = items.get(r.key);
      if (prev) { if (prev.org.source === 'Jobs pipeline (v4)') prev.events.push(...r.events); return; } // agent record wins
      items.set(r.key, r);
    });
  }
  for (const { org } of items.values()) {
    sum.by_stage[org.stage] = (sum.by_stage[org.stage] || 0) + 1;
    sum.by_track[org.track] = (sum.by_track[org.track] || 0) + 1;
  }
  sum.organizations = items.size;
  if (dryRun) return sum;

  for (const [key, { org, events }] of items) {
    let rec = await store.getOrgByKey(key);
    if (!rec) { rec = await store.createOrg(key, org.stage, org, user); sum.created++; }
    else {
      const patch = mergeForExisting(rec, org);
      const changed = Object.entries(patch).some(([k, v]) => JSON.stringify(rec[k]) !== JSON.stringify(v));
      if (changed) { await store.updateOrg(rec.id, patch, user); sum.updated++; } else sum.unchanged++;
    }
    for (const ev of events) if (await store.addEvent(rec.id, ev)) sum.events++;
  }
  await store.setMeta('last_import', { at: new Date().toISOString(), by: user, ...sum });
  return sum;
}

module.exports = { importTabs, mergeForExisting };
