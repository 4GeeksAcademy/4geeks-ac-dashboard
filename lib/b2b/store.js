// ---------------------------------------------------------------------------
// B2B Pipeline — storage. The app is the source of truth for B2B outreach.
//
//   b2b_orgs    one row per organization: id, key (normalized name, unique),
//               stage (column, for fast filters), data JSONB (everything else)
//   b2b_events  the timeline: id, org_id, type, at, by, data JSONB
//               (source_ref is unique, so re-importing the sheet never duplicates)
//   b2b_meta    small settings (owners list, last import summary)
// Postgres when DATABASE_URL is set (same Railway Postgres as the rest of the Hub);
// otherwise a JSON file under HUB_DATA_DIR for local previews.
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const newId = () => crypto.randomBytes(8).toString('hex');
const META = ['id', 'key', 'stage', 'created_at', 'updated_at', 'created_by', 'updated_by'];
const clean = (d) => { const o = { ...(d || {}) }; META.forEach((k) => delete o[k]); return o; };
const iso = (d) => (d ? new Date(d).toISOString() : null);
const shapeOrg = (r) => (r ? { ...(r.data || {}), id: r.id, key: r.key, stage: r.stage, created_at: iso(r.created_at), updated_at: iso(r.updated_at), created_by: r.created_by, updated_by: r.updated_by } : null);
const shapeEv = (r) => ({ ...(r.data || {}), id: r.id, org_id: r.org_id, type: r.type, at: iso(r.at), by: r.by });

function pgStore(url) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, ssl: /sslmode=require|railway\.app|rlwy\.net/.test(url) && !/localhost|\.internal/.test(url) ? { rejectUnauthorized: false } : undefined, max: 4 });
  const q = (t, p) => pool.query(t, p);
  let ready;
  const init = () => ready || (ready = q(`
    CREATE TABLE IF NOT EXISTS b2b_orgs (
      id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, stage TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}',
      created_by TEXT, updated_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS b2b_orgs_stage_idx ON b2b_orgs (stage);
    CREATE TABLE IF NOT EXISTS b2b_events (
      id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES b2b_orgs(id) ON DELETE CASCADE, type TEXT NOT NULL,
      at TIMESTAMPTZ NOT NULL DEFAULT now(), by TEXT, source_ref TEXT UNIQUE, data JSONB NOT NULL DEFAULT '{}');
    CREATE INDEX IF NOT EXISTS b2b_events_org_idx ON b2b_events (org_id, at);
    CREATE TABLE IF NOT EXISTS b2b_meta (k TEXT PRIMARY KEY, v JSONB NOT NULL DEFAULT '{}');
    CREATE TABLE IF NOT EXISTS b2b_visitors (vid TEXT PRIMARY KEY, org_id TEXT, first_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS b2b_visits (id BIGSERIAL PRIMARY KEY, vid TEXT NOT NULL, url TEXT, title TEXT, ref TEXT, at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS b2b_visits_vid_idx ON b2b_visits (vid, at);
  `));
  const api = {
    kind: 'postgres',
    async listOrgs() { await init(); const { rows } = await q('SELECT * FROM b2b_orgs ORDER BY updated_at DESC'); return rows.map(shapeOrg); },
    async getOrg(id) { await init(); const { rows } = await q('SELECT * FROM b2b_orgs WHERE id=$1', [id]); return shapeOrg(rows[0]); },
    async getOrgByKey(key) { await init(); const { rows } = await q('SELECT * FROM b2b_orgs WHERE key=$1', [key]); return shapeOrg(rows[0]); },
    async createOrg(key, stage, data, user) {
      await init(); const id = newId();
      await q('INSERT INTO b2b_orgs (id, key, stage, data, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$5)', [id, key, stage, clean(data), user]);
      return api.getOrg(id);
    },
    async updateOrg(id, patch, user) {
      await init(); const p = clean(patch);
      const { rowCount } = await q('UPDATE b2b_orgs SET data = data || $2::jsonb, stage = COALESCE($3, stage), updated_by=$4, updated_at=now() WHERE id=$1', [id, JSON.stringify(p), patch.stage || null, user]);
      return rowCount ? api.getOrg(id) : null;
    },
    async removeOrg(id) { await init(); await q('DELETE FROM b2b_orgs WHERE id=$1', [id]); },
    async listEvents(orgId) { await init(); const { rows } = await q('SELECT * FROM b2b_events WHERE org_id=$1 ORDER BY at ASC, id ASC', [orgId]); return rows.map(shapeEv); },
    async addEvent(orgId, ev) {
      await init(); const { type, at, by, source_ref, ...rest } = ev;
      const { rowCount } = await q('INSERT INTO b2b_events (id, org_id, type, at, by, source_ref, data) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (source_ref) DO NOTHING',
        [newId(), orgId, type, at ? new Date(at) : new Date(), by || null, source_ref || null, rest]);
      return rowCount > 0;
    },
    async getMeta(k) { await init(); const { rows } = await q('SELECT v FROM b2b_meta WHERE k=$1', [k]); return rows[0] ? rows[0].v : null; },
    async setMeta(k, v) { await init(); await q('INSERT INTO b2b_meta (k, v) VALUES ($1,$2) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v', [k, v]); },
    // ---- website visitors ----
    async addVisit(vid, v) {
      await init();
      await q('INSERT INTO b2b_visitors (vid) VALUES ($1) ON CONFLICT (vid) DO UPDATE SET last_at=now()', [vid]);
      await q('INSERT INTO b2b_visits (vid, url, title, ref) VALUES ($1,$2,$3,$4)', [vid, v.url || '', v.title || '', v.ref || '']);
      const { rows } = await q('SELECT org_id FROM b2b_visitors WHERE vid=$1', [vid]);
      return rows[0] ? rows[0].org_id : null;
    },
    async linkVisitor(vid, orgId) {
      await init();
      const { rows } = await q('SELECT org_id FROM b2b_visitors WHERE vid=$1', [vid]);
      const was = rows[0] ? rows[0].org_id : null;
      await q('INSERT INTO b2b_visitors (vid, org_id) VALUES ($1,$2) ON CONFLICT (vid) DO UPDATE SET org_id=EXCLUDED.org_id, last_at=now()', [vid, orgId]);
      if (was === orgId) return [];
      const v = await q('SELECT url, title, at FROM b2b_visits WHERE vid=$1 ORDER BY at ASC LIMIT 200', [vid]);
      return v.rows.map((r) => ({ ...r, at: iso(r.at) }));
    },
  };
  return api;
}

function fileStore(dir) {
  const file = path.join(dir, 'b2b.json');
  let db; try { db = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { db = {}; }
  db.orgs = db.orgs || {}; db.events = db.events || {}; db.meta = db.meta || {};
  let timer = null;
  const save = () => { clearTimeout(timer); timer = setTimeout(() => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file + '.tmp', JSON.stringify(db)); fs.renameSync(file + '.tmp', file); }, 50); };
  const refs = new Set(Object.values(db.events).flat().map((e) => e.source_ref).filter(Boolean));
  const now = () => new Date().toISOString();
  const api = {
    kind: 'file',
    async listOrgs() { return Object.values(db.orgs).map((o) => ({ ...o })).sort((a, b) => b.updated_at.localeCompare(a.updated_at)); },
    async getOrg(id) { return db.orgs[id] ? { ...db.orgs[id] } : null; },
    async getOrgByKey(key) { const o = Object.values(db.orgs).find((x) => x.key === key); return o ? { ...o } : null; },
    async createOrg(key, stage, data, user) { const id = newId(); const t = now(); db.orgs[id] = { ...clean(data), id, key, stage, created_at: t, updated_at: t, created_by: user, updated_by: user }; save(); return { ...db.orgs[id] }; },
    async updateOrg(id, patch, user) { const o = db.orgs[id]; if (!o) return null; Object.assign(o, clean(patch)); if (patch.stage) o.stage = patch.stage; o.updated_by = user; o.updated_at = now(); save(); return { ...o }; },
    async removeOrg(id) { delete db.orgs[id]; delete db.events[id]; save(); },
    async listEvents(orgId) { return (db.events[orgId] || []).slice().sort((a, b) => a.at.localeCompare(b.at)); },
    async addEvent(orgId, ev) {
      if (ev.source_ref && refs.has(ev.source_ref)) return false;
      if (ev.source_ref) refs.add(ev.source_ref);
      (db.events[orgId] = db.events[orgId] || []).push({ ...ev, id: newId(), org_id: orgId, at: new Date(ev.at || Date.now()).toISOString() }); save(); return true;
    },
    async getMeta(k) { return db.meta[k] || null; },
    async setMeta(k, v) { db.meta[k] = v; save(); },
    async addVisit(vid, v) {
      db.visitors = db.visitors || {}; db.visits = db.visits || [];
      db.visitors[vid] = db.visitors[vid] || { org_id: null };
      db.visits.push({ vid, url: v.url || '', title: v.title || '', at: now() }); save();
      return db.visitors[vid].org_id;
    },
    async linkVisitor(vid, orgId) {
      db.visitors = db.visitors || {}; db.visits = db.visits || [];
      const was = (db.visitors[vid] || {}).org_id;
      db.visitors[vid] = { org_id: orgId }; save();
      return was === orgId ? [] : db.visits.filter((x) => x.vid === vid).slice(0, 200);
    },
  };
  return api;
}

function createB2bStore() {
  if (process.env.DATABASE_URL) return pgStore(process.env.DATABASE_URL);
  return fileStore(process.env.HUB_DATA_DIR || path.join(__dirname, '..', '..', 'data'));
}

module.exports = { createB2bStore, fileStore };
