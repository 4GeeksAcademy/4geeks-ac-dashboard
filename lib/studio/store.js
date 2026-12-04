// ---------------------------------------------------------------------------
// Campaign Studio — storage.
//
// Projects (brief + designs + every version + comments) live in Postgres
// (same DATABASE_URL as the rest of the Hub), one JSONB row per project, with
// a few summary columns so the gallery loads fast. Assets (uploads) and the
// studio settings (team rules / learnings) use the same table with kind.
// Rendered files (PNG, MP4, ZIP) and uploads go to disk under STUDIO_DIR —
// mount a Railway volume there so they survive redeploys.
// Without DATABASE_URL everything is kept in a JSON file (local previews).
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const newId = (n = 8) => crypto.randomBytes(n).toString('hex');
const nowIso = () => new Date().toISOString();
const FILES_DIR = process.env.STUDIO_DIR || path.join(__dirname, '..', '..', 'data', 'studio');
fs.mkdirSync(FILES_DIR, { recursive: true });

function summaryOf(kind, data) {
  return {
    title: String(data.title || data.name || '').slice(0, 200),
    status: data.status || null,
    sub: data.kind || null,
    thumb: data.thumb || null,
  };
}

function pgStore(url) {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: url,
    ssl: /sslmode=require|railway\.app|rlwy\.net/.test(url) && !/localhost|\.internal/.test(url) ? { rejectUnauthorized: false } : undefined,
  });
  const q = (text, params) => pool.query(text, params);
  let ready;
  const init = () => ready || (ready = q(`
    CREATE TABLE IF NOT EXISTS studio_items (
      kind TEXT NOT NULL, id TEXT NOT NULL,
      title TEXT, status TEXT, sub TEXT, thumb TEXT,
      data JSONB NOT NULL DEFAULT '{}',
      created_by TEXT, updated_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (kind, id));
    CREATE INDEX IF NOT EXISTS studio_items_kind_idx ON studio_items (kind, updated_at DESC);
  `));
  const shape = (r, full = true) => r && ({
    ...(full ? r.data : {}), id: r.id, title: r.title, status: r.status, kind_sub: r.sub, thumb: r.thumb,
    created_by: r.created_by, updated_by: r.updated_by,
    created_at: r.created_at && new Date(r.created_at).toISOString(), updated_at: r.updated_at && new Date(r.updated_at).toISOString(),
  });
  return {
    kind: 'postgres',
    async list(kind, { full = false, limit = 300 } = {}) {
      await init();
      const { rows } = await q(`SELECT kind,id,title,status,sub,thumb,created_by,updated_by,created_at,updated_at${full ? ',data' : ''} FROM studio_items WHERE kind=$1 ORDER BY updated_at DESC LIMIT $2`, [kind, limit]);
      return rows.map((r) => shape(r, full));
    },
    async get(kind, id) { await init(); const { rows } = await q('SELECT * FROM studio_items WHERE kind=$1 AND id=$2', [kind, id]); return shape(rows[0]); },
    async put(kind, id, data, user, isNew) {
      await init();
      const s = summaryOf(kind, data);
      const d = { ...data }; ['id', 'created_by', 'updated_by', 'created_at', 'updated_at', 'kind_sub'].forEach((k) => delete d[k]);
      await q(`INSERT INTO studio_items (kind,id,title,status,sub,thumb,data,created_by,updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
        ON CONFLICT (kind,id) DO UPDATE SET title=EXCLUDED.title,status=EXCLUDED.status,sub=EXCLUDED.sub,thumb=EXCLUDED.thumb,data=EXCLUDED.data,updated_by=EXCLUDED.updated_by,updated_at=now()`,
      [kind, id, s.title, s.status, s.sub, s.thumb, d, user]);
      return this.get(kind, id);
    },
    async remove(kind, id) { await init(); await q('DELETE FROM studio_items WHERE kind=$1 AND id=$2', [kind, id]); },
  };
}

function fileStore(dir) {
  const file = path.join(dir, 'studio.json');
  let db; try { db = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { db = {}; }
  const save = () => { fs.mkdirSync(dir, { recursive: true }); const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, file); };
  const bucket = (k) => db[k] || (db[k] = {});
  const shape = (k, id, full = true) => { const r = bucket(k)[id]; if (!r) return null; const s = summaryOf(k, r.data); return { ...(full ? r.data : {}), id, title: s.title, status: s.status, kind_sub: s.sub, thumb: s.thumb, created_by: r.created_by, updated_by: r.updated_by, created_at: r.created_at, updated_at: r.updated_at }; };
  return {
    kind: 'file',
    async list(kind, { full = false } = {}) { return Object.keys(bucket(kind)).map((id) => shape(kind, id, full)).sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || '')); },
    async get(kind, id) { return shape(kind, id); },
    async put(kind, id, data, user) {
      const d = { ...data }; ['id', 'created_by', 'updated_by', 'created_at', 'updated_at', 'kind_sub'].forEach((k) => delete d[k]);
      const prev = bucket(kind)[id]; const t = nowIso();
      bucket(kind)[id] = { data: d, created_by: prev ? prev.created_by : user, updated_by: user, created_at: prev ? prev.created_at : t, updated_at: t };
      save(); return shape(kind, id);
    },
    async remove(kind, id) { delete bucket(kind)[id]; save(); },
  };
}

function createStudioStore() {
  const base = process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL) : fileStore(path.join(__dirname, '..', '..', 'data'));
  // One writer per project at a time: AI jobs finish in the background while
  // people edit, so every change is a read-modify-write under a lock.
  const locks = new Map();
  async function mutate(kind, id, fn, user) {
    const prev = locks.get(id) || Promise.resolve();
    let release; const mine = new Promise((r) => { release = r; });
    const chain = prev.then(() => mine);
    locks.set(id, chain);
    await prev;
    try {
      const cur = await base.get(kind, id);
      if (!cur) { const e = new Error('Not found'); e.status = 404; throw e; }
      const next = (await fn(cur)) || cur;
      return await base.put(kind, id, next, user);
    } finally { release(); if (locks.get(id) === chain) locks.delete(id); }
  }
  return { ...base, mutate, create: (kind, data, user, id = newId()) => base.put(kind, id, data, user, true) };
}

// Files: <STUDIO_DIR>/<projectId>/<random>-<name>. Public by unguessable URL
// (/studio-files/...), so exports can be pasted in Slack or Buffer.
function filePath(rel) {
  const p = path.normalize(path.join(FILES_DIR, rel));
  if (!p.startsWith(FILES_DIR)) throw new Error('bad path');
  return p;
}
function newFile(folder, name) {
  const safe = String(name || 'file').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(-60);
  const rel = path.join(String(folder).replace(/[^a-zA-Z0-9_-]/g, ''), `${newId(6)}-${safe}`);
  fs.mkdirSync(path.dirname(filePath(rel)), { recursive: true });
  return { rel, abs: filePath(rel), url: `/studio-files/${rel.split(path.sep).join('/')}` };
}

module.exports = { createStudioStore, newId, nowIso, FILES_DIR, filePath, newFile };
