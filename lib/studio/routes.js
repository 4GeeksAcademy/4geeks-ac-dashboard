// ---------------------------------------------------------------------------
// Campaign Studio — API. Mounted by server.js behind the Hub login.
//
//   GET    /api/studio/meta                         formats, channels, looks, photos, what's available
//   GET    /api/studio/projects                     gallery (summaries)
//   POST   /api/studio/projects                     new brief → Claude designs N options in the background
//   GET    /api/studio/projects/:id                 full project (designs, versions, copy, comments, exports)
//   PATCH  /api/studio/projects/:id                 title / status / brief / channels
//   DELETE /api/studio/projects/:id
//   POST   /api/studio/projects/:id/more            N more options
//   POST   /api/studio/projects/:id/comments        team comment
//   PATCH  /api/studio/projects/:id/designs/:did    name / favorite / approved
//   DELETE /api/studio/projects/:id/designs/:did
//   POST   …/designs/:did/feedback                  Claude revises the CURRENT version → new version
//   POST   …/designs/:did/edit                      manual edit (text edited in the preview) → new version
//   POST   …/designs/:did/restore                   bring back an old version as the newest
//   POST   …/designs/:did/variation                 a new option built from this one
//   POST   …/designs/:did/adapt                     re-laid out for other formats (new designs)
//   POST   …/designs/:did/export                    PNG / ZIP / MP4 of the current version
//   GET    /api/studio/assets  · POST (raw upload) · PATCH/DELETE /api/studio/assets/:id
//   GET    /api/studio/settings · PUT               team rules (learnings) + playbook
// Static: /studio-files/* (exports + uploads, unguessable URLs), /studio-assets/fonts.css
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const express = require('express');
const B = require('./brand');
const AI = require('./ai');
const R = require('./render');
const { createStudioStore, newId, nowIso, FILES_DIR, filePath, newFile } = require('./store');

const P = 'studio_project';
const A = 'studio_asset';
const S = 'studio_settings';
const LOOK_ROTATION = ['house_white', 'motion', 'photo', 'house_blue', 'native', 'house_yellow', 'proposal', 'playful'];
const MAX_UPLOAD = Number(process.env.STUDIO_MAX_UPLOAD_MB || 500) * 1024 * 1024;

const curVersion = (d) => (d.versions || []).find((v) => v.n === d.current) || (d.versions || [])[d.versions.length - 1] || null;

function fontsCss() {
  const dir = (pkg) => path.join(path.dirname(require.resolve(`@fontsource/${pkg}/package.json`)), 'files');
  const faces = [];
  [400, 500, 700, 800, 900].forEach((w) => ['normal', 'italic'].forEach((st) => {
    const f = `inter-latin-${w}-${st}.woff2`;
    if (fs.existsSync(path.join(dir('inter'), f))) faces.push(`@font-face{font-family:Inter;font-style:${st};font-weight:${w};font-display:block;src:url(/studio-assets/fonts/inter/${f}) format('woff2')}`);
    const fx = `inter-latin-ext-${w}-${st}.woff2`;
    if (fs.existsSync(path.join(dir('inter'), fx))) faces.push(`@font-face{font-family:Inter;font-style:${st};font-weight:${w};font-display:block;src:url(/studio-assets/fonts/inter/${fx}) format('woff2');unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}`);
  }));
  [400, 700, 800].forEach((w) => faces.push(`@font-face{font-family:'JetBrains Mono';font-weight:${w};font-display:block;src:url(/studio-assets/fonts/jetbrains-mono/jetbrains-mono-latin-${w}-normal.woff2) format('woff2')}`));
  ['normal', 'italic'].forEach((st) => faces.push(`@font-face{font-family:'DM Serif Display';font-style:${st};font-weight:400;font-display:block;src:url(/studio-assets/fonts/dm-serif-display/dm-serif-display-latin-400-${st}.woff2) format('woff2')}`));
  return { css: faces.join('\n'), dir };
}

function mountStudio(app, requireAuth, store = createStudioStore()) {
  console.log(`[studio] storage: ${store.kind} · files: ${FILES_DIR} · renderer: ${R.available() ? 'chromium' : 'NOT available'}`);
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
    console.error('[studio]', e.message);
    res.status(e.status || 500).json({ error: e.message });
  });
  const who = (req) => (req.user && req.user.name) || 'unknown';

  // ---------- static ----------
  const fonts = fontsCss();
  app.get('/studio-assets/fonts.css', (req, res) => res.type('text/css').set('cache-control', 'public, max-age=86400').send(fonts.css));
  app.get('/studio-assets/fonts/:pkg/:file', (req, res) => {
    if (!['inter', 'jetbrains-mono', 'dm-serif-display'].includes(req.params.pkg) || !/^[a-z0-9-]+\.woff2$/.test(req.params.file)) return res.sendStatus(404);
    res.set('cache-control', 'public, max-age=2592000').sendFile(path.join(fonts.dir(req.params.pkg), req.params.file));
  });
  app.get('/studio-assets/blank.html', (req, res) => res.type('html').send('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>'));
  app.use('/studio-files', express.static(FILES_DIR, { maxAge: '7d', fallthrough: false }));

  // ---------- helpers ----------
  async function settings() { return (await store.get(S, 'main')) || { rules: [], playbook: '' }; }
  async function assets() { return store.list(A, { full: true, limit: 200 }); }
  async function approvedExamples(kind, format) {
    const all = await store.list(P, { full: true, limit: 60 });
    const out = [];
    for (const p of all) {
      if (p.kind !== kind) continue;
      for (const d of p.designs || []) {
        const v = curVersion(d);
        if (d.approved && v && v.pages && v.pages.length) out.push({ look: d.look, format: d.format, pages: v.pages, same: d.format === format });
      }
    }
    return out.sort((a, b) => b.same - a.same).slice(0, 2);
  }
  const mutate = (id, fn, user) => store.mutate(P, id, fn, user);
  const findDesign = (p, did) => { const d = (p.designs || []).find((x) => x.id === did); if (!d) { const e = new Error('Design not found'); e.status = 404; throw e; } return d; };

  // Background job wrapper: marks the design busy, runs, records the result or the error.
  function job(projectId, designId, label, user, fn) {
    (async () => {
      try {
        const result = await fn();
        await mutate(projectId, (p) => {
          const d = (p.designs || []).find((x) => x.id === designId); if (!d) return p;
          d.busy = null; d.error = null; if (result && result.apply) result.apply(d, p);
          return p;
        }, user);
        if (result && result.after) await result.after();
      } catch (e) {
        console.error(`[studio] ${label} failed:`, e.message);
        await mutate(projectId, (p) => { const d = (p.designs || []).find((x) => x.id === designId); if (d) { d.busy = null; d.error = `${label}: ${e.message}`; if (!d.versions.length) d.status = 'error'; } return p; }, user).catch(() => {});
      }
    })();
  }

  function addVersion(d, v, user) {
    const n = (d.versions.reduce((m, x) => Math.max(m, x.n), 0)) + 1;
    d.versions.push({ n, at: nowIso(), by: user, ...v });
    d.current = n; d.status = 'ready';
    if (d.versions.length > 40) d.versions = d.versions.slice(-40);
    return n;
  }

  // A small PNG of page 1 so the gallery and cards load instantly.
  async function thumbnail(projectId, designId, user) {
    if (!R.available()) return;
    const p = await store.get(P, projectId); if (!p) return;
    const d = (p.designs || []).find((x) => x.id === designId); const v = d && curVersion(d);
    if (!v || !v.pages || !v.pages.length) return;
    const f = newFile(projectId, `${designId}-thumb.png`);
    await R.png(v.pages[0].html, d.format, f.abs);
    await mutate(projectId, (pp) => {
      const dd = (pp.designs || []).find((x) => x.id === designId); if (dd) { dd.thumb = f.url; dd.thumbV = v.n; }
      if (!pp.thumb || pp.thumbFrom === designId || !(pp.designs || []).some((x) => x.thumb && x.id !== designId)) { pp.thumb = f.url; pp.thumbFrom = designId; }
      return pp;
    }, user);
  }

  function startDesign(project, { look, option, of, avoid, user, from = null, fromFeedback = '' }) {
    const d = { id: newId(5), name: `Option ${option}`, look, format: project.format, status: 'generating', busy: 'Designing…', versions: [], current: 0, exports: [], created_at: nowIso(), parent: from ? from.id : null };
    job(project.id, d.id, 'Design', user, async () => {
      const [st, as, ex] = await Promise.all([settings(), assets(), approvedExamples(project.kind, project.format)]);
      let out;
      if (from) {
        const v = curVersion(from);
        out = await AI.revise({ project, design: from, pages: v.pages, settings: st, assets: as,
          feedback: { text: `Create a NEW variation of this design: a different composition and angle that keeps the brand, the message and anything the team fixed. ${fromFeedback}`, copy: true } });
      } else {
        out = await AI.generate({ project, settings: st, assets: as, examples: ex, option, of, look, avoid });
      }
      return {
        apply: (dd) => { dd.name = out.name || dd.name; dd.angle = out.angle; dd.look = out.look || dd.look; if (out.copy) dd.copy = out.copy; addVersion(dd, { pages: out.pages, note: out.note || (from ? 'Variation' : 'First version'), source: 'ai' }, user); },
        after: () => thumbnail(project.id, d.id, user).catch((e) => console.error('[studio] thumb', e.message)),
      };
    });
    return d;
  }

  function startFootage(project, d, user, feedback = null) {
    job(project.id, d.id, feedback ? 'Revision' : 'Overlays', user, async () => {
      const [st, as] = await Promise.all([settings(), assets()]);
      const src = as.find((a) => a.id === project.brief.footage);
      if (!src) throw new Error('The uploaded video is gone');
      const cur = feedback ? curVersion(d) : null;
      const out = await AI.footageLayers({ project, info: src.info || { duration: 30 }, settings: st, assets: as, current: cur, feedback });
      return { apply: (dd) => { if (out.copy) dd.copy = out.copy; addVersion(dd, { layers: out.layers, endCard: out.endCard, note: out.note || (feedback ? feedback.slice(0, 120) : 'First version'), source: 'ai', feedback: feedback || undefined }, user); } };
    });
  }

  // ---------- meta / settings ----------
  app.get('/api/studio/meta', requireAuth, wrap(async (req, res) => {
    res.json({ formats: B.FORMATS, channels: B.CHANNELS, kinds: B.KINDS, markets: Object.keys(B.MARKETS), looks: B.LOOKS, photos: B.PHOTOS, logos: B.LOGOS,
      ai: !!process.env.ANTHROPIC_API_KEY, render: R.available(), storage: store.kind, persistentFiles: !!process.env.STUDIO_DIR });
  }));
  app.get('/api/studio/settings', requireAuth, wrap(async (req, res) => res.json(await settings())));
  app.put('/api/studio/settings', requireAuth, wrap(async (req, res) => {
    const b = req.body || {}; const cur = await settings();
    const next = { ...cur, rules: Array.isArray(b.rules) ? b.rules.map((r) => (typeof r === 'string' ? { text: r } : r)).filter((r) => r && r.text) : cur.rules, playbook: b.playbook != null ? String(b.playbook) : cur.playbook, title: 'settings' };
    res.json(await store.put(S, 'main', next, who(req)));
  }));

  // ---------- assets ----------
  app.get('/api/studio/assets', requireAuth, wrap(async (req, res) => res.json({ items: await assets() })));
  app.post('/api/studio/assets', requireAuth, (req, res) => {
    const name = decodeURIComponent(String(req.get('x-file-name') || 'upload')).slice(0, 120);
    const type = String(req.get('content-type') || '');
    const kind = /^video\//.test(type) || /\.(mp4|mov|m4v|webm)$/i.test(name) ? 'video' : /^image\//.test(type) || /\.(png|jpe?g|webp|gif)$/i.test(name) ? 'image' : null;
    if (!kind) return res.status(400).json({ error: 'Only images (PNG, JPG, WEBP) and videos (MP4, MOV, WEBM) can be uploaded' });
    const id = newId(6);
    const f = newFile('uploads', name);
    let size = 0; let aborted = false;
    const out = fs.createWriteStream(f.abs);
    req.on('data', (c) => { size += c.length; if (size > MAX_UPLOAD && !aborted) { aborted = true; req.unpipe(out); out.destroy(); fs.rm(f.abs, () => {}); res.status(413).json({ error: `File too large (max ${MAX_UPLOAD / 1048576} MB)` }); } });
    req.pipe(out);
    out.on('finish', async () => {
      if (aborted) return;
      try {
        const item = { name, kind, url: f.url, rel: f.rel, size, description: decodeURIComponent(String(req.get('x-description') || '')).slice(0, 300), tags: [] };
        if (kind === 'video') {
          try {
            item.info = await R.probe(f.abs);
            const pf = newFile('uploads', `${id}-poster.jpg`); await R.posterFrame(f.abs, pf.abs, Math.min(1, item.info.duration / 2)); item.poster = pf.url;
          } catch (e) { item.info = item.info || { duration: 0 }; }
        }
        res.json(await store.create(A, item, who(req), id));
      } catch (e) { res.status(500).json({ error: e.message }); }
    });
    out.on('error', (e) => { if (!aborted) res.status(500).json({ error: e.message }); });
  });
  app.patch('/api/studio/assets/:id', requireAuth, wrap(async (req, res) => {
    const cur = await store.get(A, req.params.id); if (!cur) return res.status(404).json({ error: 'Not found' });
    const b = req.body || {};
    res.json(await store.put(A, cur.id, { ...cur, name: b.name != null ? String(b.name) : cur.name, description: b.description != null ? String(b.description).slice(0, 300) : cur.description }, who(req)));
  }));
  app.delete('/api/studio/assets/:id', requireAuth, wrap(async (req, res) => {
    const cur = await store.get(A, req.params.id);
    if (cur) { try { fs.rmSync(filePath(cur.rel), { force: true }); } catch (e) {} await store.remove(A, cur.id); }
    res.json({ ok: true });
  }));

  // ---------- projects ----------
  app.get('/api/studio/projects', requireAuth, wrap(async (req, res) => {
    const items = await store.list(P, { full: true, limit: 200 });
    res.json({ items: items.map((p) => ({ id: p.id, title: p.title, kind: p.kind, format: p.format, market: p.market, status: p.status, thumb: p.thumb, poster: p.poster,
      designs: (p.designs || []).length, busy: (p.designs || []).some((d) => d.busy), updated_at: p.updated_at, created_by: p.created_by, updated_by: p.updated_by })) });
  }));
  app.get('/api/studio/projects/:id', requireAuth, wrap(async (req, res) => {
    const p = await store.get(P, req.params.id); if (!p) return res.status(404).json({ error: 'Not found' });
    res.json(p);
  }));

  app.post('/api/studio/projects', requireAuth, wrap(async (req, res) => {
    const b = req.body || {}; const user = who(req);
    const kind = B.KINDS[b.kind] ? b.kind : 'graphic';
    const format = B.FORMATS[b.format] ? b.format : (kind === 'footage' || kind === 'motion' ? 'story' : kind === 'carousel' ? 'portrait' : 'square');
    const channels = (Array.isArray(b.channels) ? b.channels : []).filter((c) => B.CHANNELS[c]);
    const brief = { ...(b.brief || {}) };
    const n = kind === 'footage' ? 1 : Math.min(4, Math.max(1, Number(b.options) || (kind === 'graphic' ? 3 : 2)));
    if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: 'Claude is not configured (ANTHROPIC_API_KEY)' });
    if (kind === 'footage' && !brief.footage) return res.status(400).json({ error: 'Upload the video first' });
    const title = String(b.title || brief.message || brief.program || 'Untitled').slice(0, 120);
    let project = await store.create(P, { title, kind, format, market: B.MARKETS[b.market] ? b.market : 'USA', channels, brief, status: 'draft', designs: [], comments: [] }, user);
    if (kind === 'footage') {
      const as = await store.get(A, brief.footage);
      const d = { id: newId(5), name: 'Edit', format, status: 'generating', busy: 'Designing the overlays…', versions: [], current: 0, exports: [], created_at: nowIso() };
      project = await mutate(project.id, (p) => { p.designs.push(d); if (as) { p.poster = as.poster; p.thumb = as.poster; } return p; }, user);
      startFootage(project, d, user);
    } else {
      const look = b.look && b.look !== 'surprise' ? b.look : null;
      const start = Math.floor(Math.random() * LOOK_ROTATION.length);
      const ds = [...Array(n)].map((_, i) => startDesign(project, { look: look || (b.look === 'surprise' || !b.look ? LOOK_ROTATION[(start + i) % LOOK_ROTATION.length] : 'surprise'), option: i + 1, of: n, user }));
      project = await mutate(project.id, (p) => { p.designs.push(...ds); return p; }, user);
    }
    res.json(project);
  }));

  app.patch('/api/studio/projects/:id', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    res.json(await mutate(req.params.id, (p) => {
      if (b.title != null) p.title = String(b.title).slice(0, 120);
      if (b.status && ['draft', 'review', 'approved', 'published', 'archived'].includes(b.status)) p.status = b.status;
      if (Array.isArray(b.channels)) p.channels = b.channels.filter((c) => B.CHANNELS[c]);
      if (b.brief) p.brief = { ...p.brief, ...b.brief };
      return p;
    }, who(req)));
  }));
  app.delete('/api/studio/projects/:id', requireAuth, wrap(async (req, res) => {
    await store.remove(P, req.params.id);
    try { fs.rmSync(filePath(req.params.id.replace(/[^a-zA-Z0-9_-]/g, '')), { recursive: true, force: true }); } catch (e) {}
    res.json({ ok: true });
  }));

  app.post('/api/studio/projects/:id/more', requireAuth, wrap(async (req, res) => {
    const user = who(req);
    const p0 = await store.get(P, req.params.id); if (!p0) return res.status(404).json({ error: 'Not found' });
    if (p0.kind === 'footage') return res.status(400).json({ error: 'Use feedback to change a video edit' });
    const n = Math.min(3, Math.max(1, Number((req.body || {}).n) || 2));
    const avoid = (p0.designs || []).map((d) => [d.angle, d.name].filter(Boolean).join(' / ')).filter(Boolean);
    const extra = (req.body || {}).note ? ` ${(req.body || {}).note}` : '';
    const proj = { ...p0, brief: { ...p0.brief, message: `${p0.brief.message || ''}${extra}` } };
    const start = Math.floor(Math.random() * LOOK_ROTATION.length);
    const ds = [...Array(n)].map((_, i) => startDesign(proj, { look: (req.body || {}).look || LOOK_ROTATION[(start + i) % LOOK_ROTATION.length], option: (p0.designs || []).length + i + 1, of: (p0.designs || []).length + n, avoid, user }));
    res.json(await mutate(p0.id, (p) => { p.designs.push(...ds); return p; }, user));
  }));

  app.post('/api/studio/projects/:id/comments', requireAuth, wrap(async (req, res) => {
    const text = String((req.body || {}).text || '').trim().slice(0, 2000); if (!text) return res.status(400).json({ error: 'Empty comment' });
    res.json(await mutate(req.params.id, (p) => { (p.comments = p.comments || []).push({ id: newId(4), text, by: who(req), at: nowIso(), design: (req.body || {}).design || null }); return p; }, who(req)));
  }));

  // ---------- designs ----------
  app.patch('/api/studio/projects/:id/designs/:did', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    res.json(await mutate(req.params.id, (p) => {
      const d = findDesign(p, req.params.did);
      if (b.name != null) d.name = String(b.name).slice(0, 80);
      if (b.favorite != null) d.favorite = !!b.favorite;
      if (b.approved != null) d.approved = !!b.approved;
      if (b.copy && typeof b.copy === 'object') d.copy = b.copy;
      if (b.trim) p.brief = { ...p.brief, trimIn: Number(b.trim.in) || 0, trimOut: Number(b.trim.out) || null, fit: b.trim.fit === 'fill' ? 'fill' : 'crop' };
      return p;
    }, who(req)));
  }));
  app.delete('/api/studio/projects/:id/designs/:did', requireAuth, wrap(async (req, res) => {
    res.json(await mutate(req.params.id, (p) => { p.designs = (p.designs || []).filter((d) => d.id !== req.params.did); return p; }, who(req)));
  }));

  app.post('/api/studio/projects/:id/designs/:did/feedback', requireAuth, wrap(async (req, res) => {
    const user = who(req); const b = req.body || {};
    const text = String(b.text || '').trim(); if (!text) return res.status(400).json({ error: 'Write what to change' });
    const p0 = await store.get(P, req.params.id); if (!p0) return res.status(404).json({ error: 'Not found' });
    const d0 = findDesign(p0, req.params.did);
    if (d0.busy) return res.status(409).json({ error: 'Claude is still working on this one' });
    if (b.remember) {
      AI.toRule(text).then(async (rule) => {
        const st = await settings(); st.rules = [...(st.rules || []), { text: rule, from: text, by: user, at: nowIso() }];
        await store.put(S, 'main', { ...st, title: 'settings' }, user);
      }).catch((e) => console.error('[studio] rule', e.message));
    }
    const p = await mutate(p0.id, (pp) => {
      const d = findDesign(pp, d0.id); d.busy = 'Applying your feedback…'; d.error = null;
      (d.feedback = d.feedback || []).push({ text, page: b.pageIndex != null ? Number(b.pageIndex) : null, by: user, at: nowIso() });
      return pp;
    }, user);
    if (p.kind === 'footage') { startFootage(p, findDesign(p, d0.id), user, text); return res.json(p); }
    job(p.id, d0.id, 'Revision', user, async () => {
      const [st, as] = await Promise.all([settings(), assets()]);
      const d = findDesign(p, d0.id); const v = curVersion(d);
      const history = (d.feedback || []).slice(0, -1).map((f) => f.text);
      const out = await AI.revise({ project: p, design: d, pages: v.pages, pageIndex: b.pageIndex != null ? Number(b.pageIndex) : null,
        feedback: { text, references: b.references || [], copy: /copy|caption|texto del post|headline|primary/i.test(text) }, settings: st, assets: as, history });
      return {
        apply: (dd) => { if (out.copy) dd.copy = out.copy; addVersion(dd, { pages: out.pages, note: out.note || text.slice(0, 120), source: 'ai', feedback: text }, user); },
        after: () => thumbnail(p.id, d0.id, user).catch(() => {}),
      };
    });
    res.json(p);
  }));

  app.post('/api/studio/projects/:id/designs/:did/edit', requireAuth, wrap(async (req, res) => {
    const user = who(req); const b = req.body || {};
    const p = await mutate(req.params.id, (pp) => {
      const d = findDesign(pp, req.params.did);
      if (pp.kind === 'footage') {
        const v = curVersion(d);
        addVersion(d, { layers: Array.isArray(b.layers) ? b.layers : v.layers, endCard: b.endCard !== undefined ? b.endCard : v.endCard, note: b.note || 'Manual edit', source: 'manual' }, user);
      } else {
        if (!Array.isArray(b.pages) || !b.pages.length) { const e = new Error('pages[] required'); e.status = 400; throw e; }
        addVersion(d, { pages: b.pages.map((x) => ({ html: R.clean(x.html), duration: x.duration || null })), note: b.note || 'Text edited by hand', source: 'manual' }, user);
      }
      return pp;
    }, user);
    if (p.kind !== 'footage') thumbnail(p.id, req.params.did, user).catch(() => {});
    res.json(p);
  }));

  app.post('/api/studio/projects/:id/designs/:did/restore', requireAuth, wrap(async (req, res) => {
    const user = who(req); const n = Number((req.body || {}).n);
    const p = await mutate(req.params.id, (pp) => {
      const d = findDesign(pp, req.params.did); const v = d.versions.find((x) => x.n === n);
      if (!v) { const e = new Error('Version not found'); e.status = 404; throw e; }
      const { n: _n, at, by, ...rest } = v;
      addVersion(d, { ...rest, note: `Restored v${n}`, source: 'restore' }, user);
      return pp;
    }, user);
    if (p.kind !== 'footage') thumbnail(p.id, req.params.did, user).catch(() => {});
    res.json(p);
  }));

  app.post('/api/studio/projects/:id/designs/:did/variation', requireAuth, wrap(async (req, res) => {
    const user = who(req);
    const p0 = await store.get(P, req.params.id); if (!p0) return res.status(404).json({ error: 'Not found' });
    const from = findDesign(p0, req.params.did);
    if (p0.kind === 'footage' || !curVersion(from)) return res.status(400).json({ error: 'Nothing to vary yet' });
    const d = startDesign(p0, { look: from.look, option: (p0.designs || []).length + 1, of: (p0.designs || []).length + 1, user, from, fromFeedback: String((req.body || {}).note || '') });
    d.name = `${from.name} · variation`;
    res.json(await mutate(p0.id, (p) => { p.designs.push(d); return p; }, user));
  }));

  app.post('/api/studio/projects/:id/designs/:did/adapt', requireAuth, wrap(async (req, res) => {
    const user = who(req);
    const p0 = await store.get(P, req.params.id); if (!p0) return res.status(404).json({ error: 'Not found' });
    const from = findDesign(p0, req.params.did); const v = curVersion(from);
    if (p0.kind === 'footage' || !v) return res.status(400).json({ error: 'Nothing to adapt yet' });
    const fmts = ((req.body || {}).formats || []).filter((f) => B.FORMATS[f] && f !== from.format).slice(0, 4);
    if (!fmts.length) return res.status(400).json({ error: 'Pick at least one other format' });
    const ds = fmts.map((fmt) => {
      const d = { id: newId(5), name: `${from.name} · ${fmt}`, look: from.look, angle: from.angle, format: fmt, status: 'generating', busy: `Adapting to ${B.FORMATS[fmt].label}…`, versions: [], current: 0, exports: [], created_at: nowIso(), parent: from.id, copy: from.copy };
      job(p0.id, d.id, 'Adapt', user, async () => {
        const [st, as] = await Promise.all([settings(), assets()]);
        const out = await AI.adapt({ project: p0, pages: v.pages, fromFmt: from.format, toFmt: fmt, settings: st, assets: as });
        return { apply: (dd) => addVersion(dd, { pages: out.pages, note: out.note || `Adapted from ${from.format}`, source: 'ai' }, user), after: () => thumbnail(p0.id, d.id, user).catch(() => {}) };
      });
      return d;
    });
    res.json(await mutate(p0.id, (p) => { p.designs.push(...ds); return p; }, user));
  }));

  app.post('/api/studio/projects/:id/designs/:did/export', requireAuth, wrap(async (req, res) => {
    const user = who(req);
    if (!R.available()) return res.status(503).json({ error: 'The renderer (Chromium) is not installed on this server' });
    const p0 = await store.get(P, req.params.id); if (!p0) return res.status(404).json({ error: 'Not found' });
    const d0 = findDesign(p0, req.params.did); const v = curVersion(d0);
    if (!v) return res.status(400).json({ error: 'Nothing to export yet' });
    if (d0.busy) return res.status(409).json({ error: 'Claude is still working on this one' });
    const slug = String(d0.name || 'design').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'design';
    const p = await mutate(p0.id, (pp) => { findDesign(pp, d0.id).busy = p0.kind === 'footage' || p0.kind === 'motion' ? 'Rendering the video… (1-5 min)' : 'Rendering…'; return pp; }, user);
    job(p.id, d0.id, 'Export', user, async () => {
      const files = [];
      if (p0.kind === 'footage') {
        const src = await store.get(A, p0.brief.footage); if (!src) throw new Error('The uploaded video is gone');
        const f = newFile(p0.id, `${slug}-${d0.format}-v${v.n}.mp4`);
        const info = await R.footage({ src: filePath(src.rel), trimIn: p0.brief.trimIn, trimOut: p0.brief.trimOut, fmt: d0.format, fit: p0.brief.fit, layers: v.layers || [], endCard: v.endCard, file: f.abs });
        files.push({ type: 'mp4', url: f.url, seconds: info.seconds });
      } else if (p0.kind === 'motion') {
        const f = newFile(p0.id, `${slug}-${d0.format}-v${v.n}.mp4`);
        const info = await R.motion(v.pages.map((pg) => ({ html: pg.html, duration: pg.duration || 3 })), d0.format, f.abs);
        files.push({ type: 'mp4', url: f.url, seconds: info.seconds });
        const c = newFile(p0.id, `${slug}-${d0.format}-cover.png`); await R.png(v.pages[0].html, d0.format, c.abs); files.push({ type: 'png', url: c.url, label: 'cover' });
      } else {
        const pngs = [];
        for (const [i, pg] of v.pages.entries()) {
          const f = newFile(p0.id, `${slug}-${d0.format}-${String(i + 1).padStart(2, '0')}.png`);
          await R.png(pg.html, d0.format, f.abs); pngs.push({ path: f.abs, name: `${String(i + 1).padStart(2, '0')}.png` }); files.push({ type: 'png', url: f.url, page: i + 1 });
        }
        if (pngs.length > 1) { const z = newFile(p0.id, `${slug}-${d0.format}-v${v.n}.zip`); await R.zip(pngs, z.abs); files.unshift({ type: 'zip', url: z.url }); }
      }
      return { apply: (dd) => { (dd.exports = dd.exports || []).unshift({ version: v.n, at: nowIso(), by: user, files }); dd.exports = dd.exports.slice(0, 10); } };
    });
    res.json(p);
  }));
}

module.exports = { mountStudio };
