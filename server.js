require('dotenv').config();
const express = require('express');
const path = require('path');
const { ActiveCampaignClient } = require('./lib/ac-client');
const { buildDataset } = require('./lib/analysis');
const { redactPii, redactText, redactJsonResponses } = require('./lib/pii');

const app = express();
const PORT = process.env.PORT || 3000;
const CACHE_TTL_SECONDS = Number(process.env.CACHE_TTL_SECONDS || 1800);
const CACHE_TTL_MS = CACHE_TTL_SECONDS * 1000;

// How far back to pull deals/contacts from ActiveCampaign. The account has
// ~47k deals across all pipelines going back years -- pulling everything is
// slow and, worse, silently truncates data for whichever pipeline sorts last
// once AC's pagination cap is hit (this is what caused LATAM lost reasons to
// show up empty). Scoping to a rolling window keeps requests complete for
// the window that actually matters day-to-day.
const DATA_WINDOW_MONTHS = Number(process.env.DATA_WINDOW_MONTHS || 6);
const DATA_WINDOW_MS = DATA_WINDOW_MONTHS * 30 * 24 * 60 * 60 * 1000;
// Wall-clock cap on a single enrichment pass. Whatever it manages is cached
// and reused, so the next pass picks up where this one stopped instead of
// starting over -- the window fills in across a few refreshes rather than
// blocking one refresh indefinitely.
const ENRICH_DEADLINE_MS = Number(process.env.ENRICH_DEADLINE_MS || 60000);
// Emergency brake: set AC_DISABLE_ENRICHMENT=true to stop all per-entity
// custom field fetching. The dashboard still works (deals, contacts, values,
// stages); only the CRM custom field columns go blank. Use this if the
// dashboard is ever competing with production workflows for the account's
// shared API budget.
const DISABLE_ENRICHMENT = String(process.env.AC_DISABLE_ENRICHMENT || '').toLowerCase() === 'true';

// https://<account>.api-us1.com -> https://<account>.activehosted.com, used
// for "Open in ActiveCampaign" links on each lead.
const AC_APP_URL = (() => {
    const m = String(process.env.AC_API_URL || '').match(/^https?:\/\/([^./]+)\.api-us\d*\.com/i);
    return process.env.AC_APP_URL || (m ? `https://${m[1]}.activehosted.com` : null);
})();

let client;
try {
    // The AC client appends `/api/3/...` to the base URL, so AC_API_URL must be
    // just the account origin. Some stores keep it WITH `/api/3` on the end,
    // which would produce `/api/3/api/3/deals` (404); strip it defensively.
    const acUrl = (process.env.AC_API_URL || '').replace(/\/+$/, '').replace(/\/api\/3$/, '');
    client = new ActiveCampaignClient({ apiUrl: acUrl, apiKey: process.env.AC_API_KEY });
} catch (e) {
    console.warn(`[startup] ${e.message} -- /api routes will return 500 until env vars are set.`);
}

// The ActiveCampaign pull (deals + contacts + per-deal/per-contact custom
// field data for the whole window) can take a couple of minutes on a cold
// cache -- longer than Railway's edge proxy will hold a request open. So we
// NEVER do this fetch inline inside a request handler. A background loop
// keeps `cache.records` warm; route handlers only ever read whatever is
// currently cached and return immediately.
let cache = { at: 0, records: null };
// Leads with no source in the CRM: their channel from the Google Analytics visits linked to them
// (filled after each GA4 sync; lib/attribution/lead-channel.js).
const { applyChannels, gaChannel } = require('./lib/attribution/lead-channel');
let gaChannelById = new Map();
let refreshing = false;
let lastError = null;
let dealFieldSample = null;
let leadNotes = {}; // In-memory storage for lead notes (contactId -> { notes, tags, emailSent, etc })
let sessionAdsData = {}; // Store uploaded ads data per session

// Per-entity custom field rows, kept BETWEEN refreshes. Without this the
// 5-minute refresh refetched every deal and contact in the window from
// scratch -- thousands of requests, every time, so the pull never got ahead
// of the clock. With it, a refresh only pays for entities it hasn't seen.
const dealFieldCache = new Map();
const contactFieldCache = new Map();
const MAX_FIELD_CACHE = 60000;

// Entity lists from the last pass, reused while enrichment is still catching
// up so we don't burn ~90s of every cycle re-paginating unchanged data.
let lastEntities = null;
const ENTITY_REUSE_MS = 30 * 60 * 1000;

function trimFieldCaches() {
    [dealFieldCache, contactFieldCache].forEach((store) => {
        if (store.size <= MAX_FIELD_CACHE) return;
        const excess = store.size - MAX_FIELD_CACHE;
        let i = 0;
        for (const key of store.keys()) {
            if (i++ >= excess) break;
            store.delete(key);
        }
    });
}

// Progress is exposed on /api/status so a slow first load is legible instead
// of looking like a hang.
let refreshProgress = { phase: 'idle', done: 0, total: 0, startedAt: null };

// Owner (user) and stage names. AC deals only carry numeric ids, which made
// the Owner filter unusable ("4", "73", ...). Both lists are tiny and change
// rarely, so refresh them at most hourly.
let lookups = { at: 0, usersById: new Map(), stagesById: new Map() };
async function refreshLookups() {
    if (!client || Date.now() - lookups.at < 60 * 60 * 1000) return;
    try {
        const [users, stages] = await Promise.all([client.listUsers(), client.listDealStages()]);
        lookups = {
            at: Date.now(),
            usersById: new Map(users.map((u) => [String(u.id), u])),
            stagesById: new Map(stages.map((st) => [String(st.id), st])),
        };
        console.log(`[lookups] ${users.length} users, ${stages.length} stages`);
    } catch (e) {
        console.warn(`[lookups] failed: ${e.message} -- owners/stages will show as ids`);
    }
}

function buildRecords(deals, contactsRaw, dealCustomFieldData, fieldValuesRaw) {
    // One row per AC deal, whatever the pagination returned.
    deals = ActiveCampaignClient._dedupeById(deals || []);
    contactsRaw = ActiveCampaignClient._dedupeById(contactsRaw || []);
    const contactsById = new Map(contactsRaw.map((c) => [String(c.id), c]));
    const contactFieldValuesById = new Map();
    (fieldValuesRaw || []).forEach((fv) => {
        const key = String(fv.contact);
        if (!contactFieldValuesById.has(key)) contactFieldValuesById.set(key, []);
        contactFieldValuesById.get(key).push(fv);
    });
    return applyChannels(buildDataset({
        deals, dealCustomFieldData, contactsById, contactFieldValuesById,
        usersById: lookups.usersById, stagesById: lookups.stagesById,
    }), gaChannelById);
}

// Two phases:
//   1. deals + contacts only (~100 paginated requests, tens of seconds) and
//      PUBLISH immediately, so the dashboard renders instead of polling 202
//      for nine minutes and giving up.
//   2. custom-field enrichment in the background, republishing when it lands.
// buildDataset already tolerates missing custom field data, so phase 1 is a
// valid dataset -- just without the custom-field-derived columns.
async function refreshCache() {
    if (!client || refreshing) return;
    refreshing = true;
    const startedAt = Date.now();
    refreshProgress = { phase: 'deals+contacts', done: 0, total: 0, startedAt };
    try {
        const windowStart = new Date(startedAt - DATA_WINDOW_MS).toISOString().slice(0, 10);
        await refreshLookups();

        // Re-paginating every deal and contact costs ~350 requests (~90s of a
        // 300s cycle). While enrichment is still catching up that is capacity
        // we'd rather spend on custom fields, so reuse the entity lists from
        // the last pass until they go stale.
        let deals;
        let contactsRaw;
        let sideDealFields = null;
        let sideContactFields = null;
        const enrichmentPending = !!(cache.records && !cache.fullyEnriched);
        if (enrichmentPending && lastEntities && Date.now() - lastEntities.at < ENTITY_REUSE_MS) {
            ({ deals, contactsRaw } = lastEntities);
            console.log(`[refresh] reusing entity lists (${deals.length} deals) -- spending this pass on enrichment`);
        } else {
            // Ask AC to side-load custom fields with the list pages. When it
            // works this replaces ~34,000 per-entity requests with the ~370
            // pagination requests we make anyway.
            const [dealRes, contactRes] = await Promise.all([
                client.listDealsWithCustomFields({ createdAfter: windowStart }),
                client.listContactsWithFieldValues({ createdAfter: windowStart }),
            ]);
            deals = dealRes.deals;
            contactsRaw = contactRes.contacts;
            if (dealRes.includeSupported) sideDealFields = dealRes.dealCustomFieldData;
            dealFieldSample = (dealRes.dealCustomFieldData || []).slice(0, 3).map((r) => Object.keys(r));
            if (contactRes.includeSupported) sideContactFields = contactRes.fieldValues;
            console.log(`[refresh] side-load support: deals=${dealRes.includeSupported} (${dealRes.dealCustomFieldData.length} rows), contacts=${contactRes.includeSupported} (${contactRes.fieldValues.length} rows)`);
            lastEntities = { deals, contactsRaw, at: Date.now() };
        }

        // Enrich newest-first. The table sorts by date descending, so the
        // rows anyone actually looks at are the most recent ones -- fetching
        // in list order meant the visible rows were served LAST and every
        // custom field on screen showed "-" for hours.
        const byDateDesc = (a, b) => String(b.cdate || '').localeCompare(String(a.cdate || ''));
        const dealIds = deals.slice().sort(byDateDesc).map((d) => d.id);
        // Only contacts that actually have a deal in the window matter -- the
        // rest were being fetched for nothing. Ordered to match dealIds so the
        // newest deals' contacts are enriched first too.
        const contactsWithDeals = new Set(deals.map((d) => String(d.contact)).filter(Boolean));
        const dealOrder = new Map(dealIds.map((id, i) => [String(id), i]));
        const contactIds = contactsRaw
            .filter((c) => contactsWithDeals.has(String(c.id)))
            .map((c) => c.id);
        const contactPriority = new Map();
        deals.forEach((d) => {
            const key = String(d.contact);
            const rank = dealOrder.get(String(d.id));
            if (rank !== undefined && (!contactPriority.has(key) || rank < contactPriority.get(key))) {
                contactPriority.set(key, rank);
            }
        });
        contactIds.sort((a, b) => (contactPriority.get(String(a)) ?? 1e9) - (contactPriority.get(String(b)) ?? 1e9));

        // If AC side-loaded the custom fields, we already have everything and
        // there is no per-entity enrichment to do at all.
        if (sideDealFields && sideContactFields) {
            // Side-load pulls the FULL window's custom fields every refresh
            // cycle (not just new rows), so this must REPLACE each key's
            // rows, not append to them. Appending here was the memory leak:
            // every ~30 minutes the same ~117k deal / ~102k contact rows got
            // pushed onto whatever was already cached, growing unbounded
            // until the process hit its heap limit and crashed with an OOM.
            const freshDealRows = new Map();
            sideDealFields.forEach((row) => {
                const key = String(row.dealId ?? row.deal);
                if (!freshDealRows.has(key)) freshDealRows.set(key, []);
                freshDealRows.get(key).push(row);
            });
            const freshContactRows = new Map();
            sideContactFields.forEach((row) => {
                const key = String(row.contact);
                if (!freshContactRows.has(key)) freshContactRows.set(key, []);
                freshContactRows.get(key).push(row);
            });
            freshDealRows.forEach((rows, key) => dealFieldCache.set(key, rows));
            freshContactRows.forEach((rows, key) => contactFieldCache.set(key, rows));
            trimFieldCaches();

            const records = buildRecords(deals, contactsRaw, sideDealFields, sideContactFields);
            cache = {
                at: Date.now(),
                records,
                enriched: true,
                fullyEnriched: true,
                coverage: {
                    deals: { done: dealIds.length, total: dealIds.length },
                    contacts: { done: contactIds.length, total: contactIds.length },
                },
            };
            lastError = null;
            refreshProgress = { phase: 'idle', done: 0, total: 0, startedAt };
            console.log(`[refresh] ok via side-load -- ${records.length} records in ${((Date.now() - startedAt) / 1000).toFixed(1)}s | AC stats ${JSON.stringify(client.stats)}`);
            return;
        }

        // --- Phase 1: publish something usable NOW ---
        if (!cache.records) {
            const partial = buildRecords(
                deals,
                contactsRaw,
                dealIds.flatMap((id) => dealFieldCache.get(String(id)) || []),
                contactIds.flatMap((id) => contactFieldCache.get(String(id)) || [])
            );
            cache = { at: Date.now(), records: partial, enriched: false };
            lastError = null;
            console.log(`[refresh] phase 1 published ${partial.length} records in ${((Date.now() - startedAt) / 1000).toFixed(1)}s (custom fields still loading)`);
        }

        if (DISABLE_ENRICHMENT) {
            console.log('[refresh] enrichment disabled via AC_DISABLE_ENRICHMENT -- serving deals/contacts only');
            refreshProgress = { phase: 'idle', done: 0, total: 0, startedAt };
            return;
        }

        // --- Phase 2: enrichment, cheapest strategy that works ---
        //
        // BULK first. This is how the dashboard originally worked, and it is
        // ~1 request per 100 ROWS instead of 1 per ENTITY. It was abandoned
        // because the paginator silently capped at 200 pages and truncated the
        // data; that cap is now 5000 and truncation logs loudly, so the cheap
        // path is viable again. Per-entity fetching survives only as a
        // last resort for ids the bulk pull genuinely didn't cover.
        refreshProgress = { phase: 'custom-fields', done: 0, total: dealIds.length + contactIds.length, startedAt };
        const onProgress = () => { refreshProgress.done += 100; };

        let dealCustomFieldData = [];
        let fieldValuesRaw = [];
        const dealIdSet = new Set(dealIds.map(String));
        const contactIdSet = new Set(contactIds.map(String));

        try {
            const [allDealFields, allContactFields] = await Promise.all([
                client.listAllDealCustomFieldData(),
                client.listAllContactFieldValues(),
            ]);
            dealCustomFieldData = allDealFields.filter((r) => dealIdSet.has(String(r.dealId ?? r.deal)));
            fieldValuesRaw = allContactFields.filter((r) => contactIdSet.has(String(r.contact)));

            // Same replace-not-append fix as the side-load path above: this
            // bulk pull also covers the full window every cycle, so pushing
            // onto an existing cached array duplicates data forever instead
            // of refreshing it.
            const freshBulkDealRows = new Map();
            dealCustomFieldData.forEach((row) => {
                const key = String(row.dealId ?? row.deal);
                if (!freshBulkDealRows.has(key)) freshBulkDealRows.set(key, []);
                freshBulkDealRows.get(key).push(row);
            });
            const freshBulkContactRows = new Map();
            fieldValuesRaw.forEach((row) => {
                const key = String(row.contact);
                if (!freshBulkContactRows.has(key)) freshBulkContactRows.set(key, []);
                freshBulkContactRows.get(key).push(row);
            });
            freshBulkDealRows.forEach((rows, key) => dealFieldCache.set(key, rows));
            freshBulkContactRows.forEach((rows, key) => contactFieldCache.set(key, rows));

            console.log(`[refresh] bulk custom fields: ${dealCustomFieldData.length} deal rows, ${fieldValuesRaw.length} contact rows | AC requests so far ${client.stats.requests}`);
        } catch (e) {
            console.warn(`[refresh] bulk custom field pull failed (${e.message}) -- falling back to per-entity`);
            const [d, f] = await Promise.all([
                client.listDealCustomFieldDataForDeals(dealIds, { cache: dealFieldCache, onProgress, deadlineMs: ENRICH_DEADLINE_MS }),
                client.listContactFieldValuesForContacts(contactIds, { cache: contactFieldCache, onProgress, deadlineMs: ENRICH_DEADLINE_MS }),
            ]);
            dealCustomFieldData = d;
            fieldValuesRaw = f;
        }
        trimFieldCaches();

        // `enriched` only meant "a pass finished", which reads as "all data is
        // in" when a pass usually stops at its deadline with most entities
        // still unfetched. Report actual coverage instead.
        const dealsCovered = dealIds.filter((id) => dealFieldCache.has(String(id))).length;
        const contactsCovered = contactIds.filter((id) => contactFieldCache.has(String(id))).length;
        const fullyEnriched = dealsCovered === dealIds.length && contactsCovered === contactIds.length;

        const records = buildRecords(deals, contactsRaw, dealCustomFieldData, fieldValuesRaw);
        cache = {
            at: Date.now(),
            records,
            enriched: true,
            fullyEnriched,
            coverage: {
                deals: { done: dealsCovered, total: dealIds.length },
                contacts: { done: contactsCovered, total: contactIds.length },
            },
        };
        lastError = null;
        console.log(`[refresh] custom field coverage: deals ${dealsCovered}/${dealIds.length}, contacts ${contactsCovered}/${contactIds.length}`);
        const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
        console.log(`[refresh] ok -- ${records.length} records (${deals.length} deals, ${contactsRaw.length} contacts) in ${secs}s | AC stats ${JSON.stringify(client.stats)}`);
    } catch (e) {
        lastError = e.message;
        console.error(`[refresh] failed: ${e.message}`);
    } finally {
        refreshing = false;
        refreshProgress = { ...refreshProgress, phase: 'idle' };
    }
}

// Enrollments (won deals by conversion date, all regions incl. Spain) --
// its own small pull, see lib/enrollments.js.
const { createEnrollments } = require('./lib/enrollments');
const enrollments = createEnrollments({
  client,
  getLookups: () => lookups,
  getMainRecords: () => cache.records,
  getContactCaches: () => {
    const contactsById = new Map(((lastEntities && lastEntities.contactsRaw) || []).map((c) => [String(c.id), c]));
    return { contactsById, fieldValuesById: contactFieldCache };
  },
});
async function refreshEnrollments() { await refreshLookups(); await enrollments.refresh(); }

if (client) {
  refreshCache();
  setInterval(refreshCache, CACHE_TTL_MS);
  // Start after the main pull has had a head start, then on the same cadence.
  setTimeout(() => { refreshEnrollments(); setInterval(refreshEnrollments, CACHE_TTL_MS); }, 45000);
}

// ---------------------------------------------------------------------------
// Attribution machine (lib/attribution): /t.js runs on the 4Geeks sites
// (installed through Google Tag Manager) and posts visits to /t/c. Public on
// purpose, so it only accepts 4Geeks origins, small payloads and no bots.
// ---------------------------------------------------------------------------
const { createAttributionStore } = require('./lib/attribution/store');
const { createAttribution } = require('./lib/attribution/journeys');
const attrStore = createAttributionStore();
const attribution = createAttribution({
    store: attrStore,
    getRecords: () => cache.records,
    getEnrollOf: () => (global.__scoreJourneys ? global.__scoreJourneys.matcher() : () => null),
});
// Channel from GA for leads the CRM has no source on (last 150 days).
async function refreshGaChannels() {
    const recs = (cache.records || []).filter((r) => r.channelBy === 'none' || r.channelBy === 'GA4');
    const since = new Date(Date.now() - 150 * 864e5).toISOString().slice(0, 10);
    const target = recs.filter((r) => r.date >= since);
    const next = new Map();
    for (let i = 0; i < target.length; i += 1500) {
        const js = await attribution.journeysFor(target.slice(i, i + 1500));
        Object.entries(js).forEach(([id, j]) => { const c = gaChannel(j.touches); if (c) next.set(id, c); });
    }
    gaChannelById = next;
    applyChannels(cache.records || [], gaChannelById);
    dataPatches++; // the cached summary carries channels: rebuild it
    console.log(`[attribution] channels: ${next.size} of ${target.length} leads with no CRM source got their channel from Google Analytics`);
}
setTimeout(() => { if (cache.records) refreshGaChannels().catch((e) => console.warn('[attribution] channels:', e.message)); }, 4 * 60 * 1000).unref();
// Main source: the GA4 export in BigQuery that the server-side GTM already feeds
// (lib/attribution/ga4.js). Every 3 hours it links new leads to their GA visitor
// and loads their visits. /t.js below stays available but isn't needed.
const { createGa4Sync } = require('./lib/attribution/ga4');
const ga4Sync = createGa4Sync({ store: attrStore, getRecords: () => cache.records });
if (ga4Sync.configured) {
    const runGa4 = () => { if (!cache.records || refreshing) return false; ga4Sync.run().then(refreshGaChannels).catch((e) => console.warn('[attribution] channels:', e.message)); return true; };
    // First run once the leads are loaded (checked every minute from minute 3), then every 3 hours.
    const firstRun = () => { if (!runGa4()) setTimeout(firstRun, 60 * 1000).unref(); };
    setTimeout(firstRun, 3 * 60 * 1000).unref();
    setInterval(runGa4, 3 * 3600 * 1000).unref();
    console.log(`[attribution] GA4 sync on (${ga4Sync.status().project} · ${ga4Sync.status().dataset}); first run in ~3 min, then every 3 h`);
} else if (!ga4Sync.status().lastError) console.log('[attribution] GA4 export not configured (set GA_BQ_KEY and GA_BQ_PROJECT)');
const ATTR_HOSTS = String(process.env.ATTR_ALLOWED_HOSTS || '4geeks.com,4geeksacademy.com,4geeks.co').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
const attrHostOk = (h) => { const host = String(h || '').toLowerCase(); return ATTR_HOSTS.some((d) => host === d || host.endsWith('.' + d)) || (process.env.ATTR_ALLOW_LOCAL === '1' && /^(localhost|127\.0\.0\.1)$/.test(host)); };
const attrOrigin = (req) => { try { return new URL(req.get('origin') || req.get('referer') || '').hostname; } catch (e) { return ''; } };
const attrHits = new Map();
setInterval(() => attrHits.clear(), 60 * 1000).unref();
app.get('/t.js', (req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.set('Access-Control-Allow-Origin', '*');
    res.type('application/javascript').sendFile(path.join(__dirname, 'public', 't.js'));
});
app.options('/t/c', (req, res) => {
    const host = attrOrigin(req);
    if (!attrHostOk(host)) return res.status(403).end();
    res.set({ 'Access-Control-Allow-Origin': req.get('origin'), 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Max-Age': '86400' });
    res.status(204).end();
});
app.post('/t/c', express.text({ type: () => true, limit: '24kb' }), async (req, res) => {
    const host = attrOrigin(req);
    if (!attrHostOk(host)) return res.status(403).end();
    if (req.get('origin')) res.set('Access-Control-Allow-Origin', req.get('origin'));
    const ip = String(req.get('x-forwarded-for') || req.ip || 'x').split(',')[0].trim();
    const n = (attrHits.get(ip) || 0) + 1; attrHits.set(ip, n);
    if (n > 120) return res.status(429).end();
    if (/bot|crawl|spider|headless/i.test(req.get('user-agent') || '')) return res.status(204).end();
    let body; try { body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; } catch (e) { return res.status(400).end(); }
    try { await attribution.collect(body); res.status(204).end(); } catch (e) { console.warn('[attribution] collect failed:', e.message); res.status(500).end(); }
});

app.use(express.static(path.join(__dirname, 'public')));
// SheetJS for the Ads download (Excel), served from our own origin, not a CDN.
app.get('/vendor/xlsx.full.min.js', (req, res) => res.set('Cache-Control', 'public, max-age=604800').sendFile(require.resolve('xlsx/dist/xlsx.full.min.js')));
app.use(express.json({ limit: '2mb' }));
// Personal data (lead names, emails, phones, deal titles...) never leaves the
// server in clear: every JSON response under /api is redacted to SHA-256 (see
// lib/pii.js). Excluded: login, the dashboard's own users and Proposal Studio
// (B2B documents that must carry the client's contact) and the Marketing Hub
// (events + social content, no lead data).
app.use('/api', redactJsonResponses({ exempt: /^\/api\/(login|me|users|proposals|proposal-library|proposal-archive|proposal-references|proposal-playbook|proposal-styles|proposal-brand|proposal-team-rules|hub|studio|b2b)(\/|$)/ }));

// ---------------------------------------------------------------------------
// Auth — one login per person, roles admin/editor (see lib/auth.js).
// ---------------------------------------------------------------------------
const { createAuth } = require('./lib/auth');
const { createStore } = require('./lib/proposals/store');
const proposalStore = createStore();
const auth = createAuth({ store: proposalStore });
const requireAuth = auth.requireAuth;
// Victor (editor) and Alejandro (admin) exist from the first boot; an admin
// sets their passwords in Admin → Users before they can sign in.
auth.ensureUsers([{ name: 'victor', role: 'editor' }, { name: 'alejandro', role: 'admin' }]).catch((e) => console.error('[auth]', e.message));

// ---------------------------------------------------------------------------
// Pipeline intelligence: reads the real conversation (AC notes + activities)
// behind each qualified lead, diagnoses where it's stuck, and powers the
// interactive Recommendations queue (actions write back to ActiveCampaign).
// See lib/pipeline/.
// ---------------------------------------------------------------------------
const { createPipelineStore } = require('./lib/pipeline/store');
const { createIntel } = require('./lib/pipeline/intel');
const { mountPipelineRoutes } = require('./lib/pipeline/routes');
const pipelineIntel = createIntel({
    client,
    store: createPipelineStore(),
    getRecords: () => cache.records,
    getLookups: () => lookups,
    callClaude: (args) => callClaude(args),
    isBusy: () => refreshing || !cache.records,
});
// Apply a change we just wrote to AC to the cached record, so the page shows
// it right away instead of after the next refresh.
function patchRecord(dealId, patch) {
    const rec = (cache.records || []).find((r) => String(r.id) === String(dealId));
    if (rec) Object.assign(rec, patch, { dealUpdatedAt: new Date().toISOString() });
    dataPatches++;
    return rec;
}
mountPipelineRoutes(app, {
    requireAuth, requireAdmin: auth.requireAdmin, intel: pipelineIntel, client,
    getRecords: () => cache.records, getLookups: () => lookups, patchRecord, acAppUrl: AC_APP_URL,
});
if (client) pipelineIntel.start();
const snapshotStore = createPipelineStore();
snapshotStore.getBlob('summary-all').then((b) => {
    if (b && b.data && !cache.records) { summarySnapshot = { gz: b.data, etag: b.meta.etag, generatedAt: b.meta.generatedAt }; console.log(`[summary] warm start from snapshot of ${b.meta.generatedAt} (${Math.round(b.data.length / 1024)} KB)`); }
}).catch((e) => console.warn('[summary] no snapshot:', e.message));
// Save a fresh snapshot after each successful pull (checked every minute; cheap when unchanged).
let lastSnapshotAt = 0;
setInterval(() => { if (cache.records && cache.at !== lastSnapshotAt && !refreshing) { lastSnapshotAt = cache.at; saveSummarySnapshot(); } }, 60 * 1000);
// ---------------------------------------------------------------------------
// Intelligence page. Sales tab: lead score → real enrollment + score journeys
// (lib/pipeline/scores.js). Marketing tab: sources/campaigns by lead quality,
// enrollments and cost (lib/marketing/intel.js). Both take the deal ids the
// page's filters show, so every number follows the filters.
// ---------------------------------------------------------------------------
const { createScoreJourneys } = require('./lib/pipeline/scores');
const marketingIntel = require('./lib/marketing/intel');
const intelStore = createPipelineStore();
const scoreJourneys = createScoreJourneys({
    store: intelStore, getRecords: () => cache.records, getEnrollments: () => enrollments.get(),
    // The Google Ads sync log dates each Good / Very Good a lead reached (history before score snapshots began).
    extraHistory: () => {
        const out = {};
        try {
            adsSync.logRows().forEach((x) => {
                if (!x.sentAt || !['uploaded', 'queued', 'failed'].includes(x.status)) return;
                if (x.basis === 'stage') return; // sent on its pipeline stage (Spain): not a rating a rep gave
                const sc = { very_good: 'Very Good', good: 'Good' }[x.tier]; if (!sc) return;
                (out[String(x.dealId)] || (out[String(x.dealId)] = [])).push([x.sentAt, sc]);
            });
        } catch (e) { /* ads sync not ready */ }
        return out;
    },
});
global.__scoreJourneys = scoreJourneys; // shared with the attribution machine (same enrollment truth)
app.get('/api/attribution/lead/:id', requireAuth, async (req, res) => {
    const r = (cache.records || []).find((x) => String(x.id) === String(req.params.id));
    if (!r) return res.status(404).json({ error: 'Lead not in the current data window' });
    try { res.json(await attribution.journey(r)); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/attribution/report', requireAuth, async (req, res) => {
    if (!cache.records) return res.status(503).json({ error: 'Data still loading', loading: true });
    try { await scoreJourneys.load(); res.json(await attribution.report(recordsFor(req.body))); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/attribution/share', requireAuth, async (req, res) => {
    if (!cache.records) return res.status(503).json({ error: 'Data still loading', loading: true });
    const b = req.body || {};
    try {
        await scoreJourneys.load();
        res.json(await attribution.share(recordsFor(b), {
            who: ['won', 'qualified', 'all'].includes(b.who) ? b.who : 'won',
            by: ['type', 'channel', 'source', 'campaign'].includes(b.by) ? b.by : 'channel',
            model: ['linear', 'first', 'last'].includes(b.model) ? b.model : 'linear',
        }));
    } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/attribution/status', requireAuth, async (req, res) => {
    const base = `${req.protocol}://${req.get('host')}`;
    let st = {}; try { st = await attribution.status(); } catch (e) { st = { error: e.message }; }
    res.json({ ...st, ga4: ga4Sync.status(), allowedHosts: ATTR_HOSTS, script: `${base}/t.js`, snippet: `<script async src="${base}/t.js"></script>` });
});
app.post('/api/attribution/sync', auth.requireAdmin, async (req, res) => {
    if (!ga4Sync.configured) return res.status(400).json({ error: 'Set GA_BQ_KEY and GA_BQ_PROJECT in Railway first' });
    if (!cache.records) return res.status(503).json({ error: 'Data still loading' });
    res.json(await ga4Sync.run());
});
// Keep 13 months of visits.
setInterval(() => { attribution.prune(400).catch((e) => console.warn('[attribution] prune failed:', e.message)); }, 24 * 3600 * 1000).unref();
let lastScoreSnapAt = 0;
setInterval(() => {
    if (cache.records && cache.at !== lastScoreSnapAt && !refreshing) {
        lastScoreSnapAt = cache.at;
        scoreJourneys.snapshot(cache.records).then((n) => { if (n) console.log(`[scores] ${n} score changes recorded`); }).catch((e) => console.warn('[scores]', e.message));
    }
}, 60 * 1000);
const recordsFor = (body) => {
    const b = body || {};
    const region = String(b.region || 'all');
    const only = Array.isArray(b.ids) ? new Set(b.ids.map(String)) : null;
    return (cache.records || []).filter((r) => (region === 'all' || r.region === region) && (!only || only.has(String(r.id))));
};
app.post('/api/pipeline/scores', requireAuth, async (req, res) => {
    if (!cache.records) return res.status(503).json({ error: 'Data still loading', loading: true });
    await scoreJourneys.load();
    res.json({ ...scoreJourneys.report(recordsFor(req.body)), enrollmentsLoading: !!enrollments.meta().loading });
});
app.post('/api/marketing/intel', requireAuth, (req, res) => {
    if (!cache.records) return res.status(503).json({ error: 'Data still loading', loading: true });
    const b = req.body || {};
    const prev = Array.isArray(b.prevIds) ? recordsFor({ region: b.region, ids: b.prevIds }) : [];
    res.json(marketingIntel.report({
        records: recordsFor(b), prevRecords: prev,
        dim: ['channel', 'source', 'campaign', 'medium'].includes(b.dim) ? b.dim : 'channel',
        enrollOf: scoreJourneys.matcher(), center: b.center || null,
    }));
});
app.post('/api/marketing/advice', requireAuth, async (req, res) => {
    const b = req.body || {};
    if (!b.report || !Array.isArray(b.report.rows)) return res.status(400).json({ error: 'report is required' });
    if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });
    try {
        const text = await callClaude({ system: marketingIntel.ADVICE_SYSTEM, messages: [{ role: 'user', content: marketingIntel.adviceContent({ region: b.region || 'all', period: b.period || '', report: b.report, lang: b.lang }) }], maxTokens: 900 });
        const rec = { text, at: new Date().toISOString(), user: req.user && req.user.name, region: b.region || 'all', period: b.period || '', dim: b.report.dim };
        await intelStore.put('advice', `mkt:${rec.region}:${rec.dim}`, rec).catch(() => {});
        res.json(rec);
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.get('/api/marketing/advice', requireAuth, async (req, res) => {
    const rec = await intelStore.get('advice', `mkt:${String(req.query.region || 'all')}:${String(req.query.dim || 'source')}`).catch(() => null);
    res.json(rec || {});
});

// Good / Very Good leads and enrollments -> Google Ads (via the n8n workflow), see lib/pipeline/ads-sync.js.
const { createAdsSync } = require('./lib/pipeline/ads-sync');
const adsSync = createAdsSync({ store: createPipelineStore(), getRecords: () => cache.records, getEnrollments: () => enrollments.get() });
app.get('/api/pipeline/ads-sync', requireAuth, (req, res) => res.json(adsSync.summary()));
app.get('/api/pipeline/ads-sync/log', requireAuth, (req, res) => res.json({ summary: adsSync.summary(), rows: adsSync.logRows() }));
app.post('/api/pipeline/ads-sync/retry', requireAuth, async (req, res) => {
    try { res.json({ retried: await adsSync.retry((req.body && req.body.keys) || []) }); adsSync.run().catch(() => {}); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/pipeline/ads-sync/run', requireAuth, async (req, res) => {
    try { await adsSync.run(); res.json(adsSync.summary()); } catch (e) { res.status(500).json({ error: e.message }); }
});
// n8n reports Google's answer for each upload. Not a user session: authenticated by the shared key.
app.post('/api/pipeline/ads-sync/result', async (req, res) => {
    if (!adsSync.checkKey(req.get('x-hub-key'))) return res.status(401).json({ error: 'bad key' });
    try { const row = await adsSync.recordResult(req.body || {}); res.json({ ok: true, status: row.status }); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
if (client) adsSync.start();

// The same Good / Very Good leads -> Meta (Conversions API via n8n), own log. lib/pipeline/ads-sync.js platform 'meta'.
const metaSync = createAdsSync({ store: createPipelineStore(), getRecords: () => cache.records, getEnrollments: () => enrollments.get(), platform: 'meta' });
app.get('/api/pipeline/meta-sync', requireAuth, (req, res) => res.json(metaSync.summary()));
app.get('/api/pipeline/meta-sync/log', requireAuth, (req, res) => res.json({ summary: metaSync.summary(), rows: metaSync.logRows() }));
app.post('/api/pipeline/meta-sync/retry', requireAuth, async (req, res) => {
    try { res.json({ retried: await metaSync.retry((req.body && req.body.keys) || []) }); metaSync.run().catch(() => {}); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/pipeline/meta-sync/run', requireAuth, async (req, res) => {
    try { await metaSync.run(); res.json(metaSync.summary()); } catch (e) { res.status(500).json({ error: e.message }); }
});
// n8n asks before sending anything to Meta: is this request really from the Hub (key) and is the
// deal + tier one the Hub just queued? So n8n stores no secret and a forged webhook call sends nothing.
app.post('/api/pipeline/meta-sync/verify', (req, res) => {
    if (!metaSync.checkKey(req.get('x-hub-key'))) return res.status(401).json({ ok: false, error: 'bad key' });
    const b = req.body || {};
    const row = metaSync.logRows().find((x) => x.key === `${b.deal_id}:${b.tier}`);
    res.json({ ok: !!row && ['queued', 'pending'].includes(row.status) });
});
app.post('/api/pipeline/meta-sync/result', async (req, res) => {
    if (!metaSync.checkKey(req.get('x-hub-key'))) return res.status(401).json({ error: 'bad key' });
    try { const row = await metaSync.recordResult(req.body || {}); res.json({ ok: true, status: row.status }); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
if (client) metaSync.start();

// Spain daily activity: Ringover calls (via n8n), offers by quality, sales, leads, enrollments,
// and the 21:00 Madrid Slack briefing. lib/pipeline/sales-activity.js
const { createSalesActivity, madridDay, addDays } = require('./lib/pipeline/sales-activity');
const salesActivity = createSalesActivity({
    store: createPipelineStore(), getRecords: () => cache.records, getEnrollments: () => enrollments.get(),
    // Stage changes of a deal (AC deal activities, d_stageid), as stage names: how an offer's feedback
    // stage is found once the deal has moved on.
    stageHistory: client ? async (dealId) => {
        const acts = await client.listDealActivities(dealId);
        const name = (id) => { const st = lookups.stagesById.get(String(id)); return st ? st.title : null; };
        return acts.filter((a) => a.dataType === 'd_stageid' || a.dataType === 'stage')
            .flatMap((a) => [{ at: a.cdate, stage: name(a.dataNewval) }, { at: a.cdate, stage: name(a.dataOldval) }])
            .filter((x) => x.stage);
    } : null,
});
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
app.get('/api/sales-activity', requireAuth, async (req, res) => {
    if (!cache.records) return res.status(503).json({ error: 'Data still loading', loading: true });
    const today = madridDay(Date.now());
    const to = isDay(req.query.to) ? req.query.to : today;
    const from = isDay(req.query.from) ? req.query.from : to;
    if (from > to || Date.parse(to) - Date.parse(from) > 120 * 864e5) return res.status(400).json({ error: 'Pick up to 120 days' });
    try { res.json({ ...(await salesActivity.report({ from, to })), status: salesActivity.status() }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/sales-activity/sync', auth.requireAdmin, async (req, res) => {
    try { res.json(await salesActivity.sync({ days: Math.min(60, Number((req.body || {}).days) || 7) })); } catch (e) { res.status(500).json({ error: e.message }); }
});
// Preview (send: false) or send now (admins) the briefing of a day.
app.post('/api/sales-activity/brief', auth.requireAdmin, async (req, res) => {
    const b = req.body || {};
    const day = isDay(b.day) ? b.day : madridDay(Date.now());
    try { res.json(b.send ? await salesActivity.sendBriefOnce(day) : await salesActivity.brief(day, { send: false })); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// n8n asks before answering or posting anything: the request carries the Hub's key, and a briefing
// must be one the Hub is sending right now. So n8n stores no secret.
app.post('/api/sales-activity/verify', (req, res) => {
    if (!salesActivity.checkKey(req.get('x-hub-key'))) return res.status(401).json({ ok: false });
    const b = req.body || {};
    res.json({ ok: b.kind === 'brief' ? salesActivity.isPendingBrief(b.day) : b.kind === 'morning' ? (morningBrief.isPending(b.day) || weeklyReport.isPending(b.day)) : true });
});
if (client) salesActivity.start();

// ---------------------------------------------------------------------------
// Other sources, both read-only (lib/sources/*):
//   Brevo  the AI Fluency / AI Flex funnel: lists + automation emails, joined
//          to CRM deals and enrollments by email. Own page ("AI Fluency funnel").
//   CDP    what the 4Geeks CDP knows about one lead, shown in the lead drawer.
// Each stays off until its key is set (BREVO_API_KEY, CDP_TOKEN).
// ---------------------------------------------------------------------------
const { createBrevo } = require('./lib/sources/brevo');
const { createCdp } = require('./lib/sources/cdp');
const brevo = createBrevo({ getRecords: () => cache.records, getEnrollments: () => enrollments.get() });
const cdp = createCdp();
app.get('/api/sources/brevo', requireAuth, (req, res) => {
    const v = brevo.view();
    if (req.query.summary) return res.json({ enabled: v.enabled, at: v.at, error: v.error, people: v.rows.length, lists: v.lists });
    res.json(v);
});
app.get('/api/sources/brevo/lead/:id', requireAuth, async (req, res) => {
    const rec = findRecord(req.params.id);
    if (!rec) return res.status(404).json({ error: 'Lead not in the current data window' });
    try { res.json(await brevo.personEmails(rec.email, String(rec.name || '').trim().split(/\s+/)[0])); } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/sources/brevo/refresh', requireAuth, (req, res) => { brevo.refresh(); res.json({ started: true }); });
app.get('/api/sources/cdp', requireAuth, async (req, res) => res.json(await cdp.status()));
app.get('/api/sources/cdp/lead/:id', requireAuth, async (req, res) => {
    if (!cdp.enabled) return res.json({ enabled: false });
    const rec = findRecord(req.params.id);
    if (!rec) return res.status(404).json({ error: 'Lead not in the current data window' });
    try { res.json({ enabled: true, ...(await cdp.person(rec.email)) }); } catch (e) { res.status(502).json({ error: e.message }); }
});
brevo.start();
cdp.start();

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  const r = await auth.login(username, password).catch(() => null);
  if (!r) return res.status(401).json({ error: 'Invalid credentials' });
  res.json({ success: true, token: r.token, user: r.user });
});

app.get('/api/me', requireAuth, (req, res) => res.json(req.user));

// Admin → Users
const wrapA = (fn) => (req, res) => fn(req, res).catch((e) => res.status(e.status || 500).json({ error: e.message }));
app.get('/api/users', auth.requireAdmin, wrapA(async (req, res) => res.json({ users: await auth.listUsers(), roles: auth.ROLES })));
app.post('/api/users', auth.requireAdmin, wrapA(async (req, res) => { await auth.saveUser(req.body || {}, req.user.name); res.json({ success: true }); }));
app.delete('/api/users/:name', auth.requireAdmin, wrapA(async (req, res) => { await auth.removeUser(req.params.name, req.user.name); res.json({ success: true }); }));

// B2B proposal builder (Proposal Studio).
require('./lib/proposals/routes').mountProposals(app, requireAuth, proposalStore);

// Marketing Hub: Events tracker (Luma) + Social organic calendar.
require('./lib/hub/routes').mountHub(app, requireAuth);

// Campaign Studio — Claude-designed graphics, carousels, motion videos and footage edits (lib/studio/).
require('./lib/studio/routes').mountStudio(app, requireAuth);

// B2B Pipeline — every organization the outreach agent finds and contacts, from
// first draft to profiles sent / proposal / won (lib/b2b/). The app is the source of truth.
require('./lib/b2b/routes').mountB2b(app, requireAuth, { requireAdmin: auth.requireAdmin });


app.get('/api/status', (req, res) => {
  res.json({
    ready: !!cache.records,
    refreshing,
    enriched: !!cache.enriched,
    fullyEnriched: !!cache.fullyEnriched,
    coverage: cache.coverage || null,
    progress: refreshProgress,
    recordCount: cache.records ? cache.records.length : 0,
    acStats: client ? client.stats : null,
    pagination: client ? client.paginationStats : null,
    lastUpdated: cache.at ? new Date(cache.at).toISOString() : null,
    dataWindowMonths: DATA_WINDOW_MONTHS,
    lastError,
  });
});

// Diagnostic: shows exactly what ActiveCampaign returns for a contact's
// engagement sub-resources. Use this to confirm email tracking end-to-end
// without deploying new code:
//   GET /api/diag/engagement/<contactId>   (header: x-dashboard-token)
app.get('/api/diag/engagement/:contactId', requireAuth, async (req, res) => {
  if (!client) return res.status(500).json({ error: 'AC_API_URL / AC_API_KEY not configured' });
  try {
    // The dashboard table shows DEAL ids, so accept either: try the id as a
    // contact, and if that fails resolve it as a deal and use its contact.
    let contactId = req.params.contactId;
    let resolvedFrom = 'contact';
    const asContact = await client._getSafe(`/api/3/contacts/${contactId}`);
    if (!asContact.ok) {
      const asDeal = await client._getSafe(`/api/3/deals/${contactId}`);
      if (asDeal.ok && asDeal.data?.deal?.contact) {
        contactId = asDeal.data.deal.contact;
        resolvedFrom = 'deal';
      } else {
        return res.status(404).json({ error: `${req.params.contactId} is neither a contact nor a deal id` });
      }
    }

    const probe = await client.probeContactEngagement(contactId);
    const engagement = await client.getContactEmailEngagement(contactId);
    res.json({
      resolvedFrom,
      contactId,
      probe,
      parsed: {
        sent: engagement.sent,
        opened: engagement.opened,
        clicked: engagement.clicked,
        bounced: engagement.bounced,
        openRate: engagement.openRate,
        clickRate: engagement.clickRate,
        lastEmailDate: engagement.lastEmailDate,
        unavailable: engagement.unavailable,
        sources: engagement.sources,
        eventCount: engagement.events.length,
        firstEvents: engagement.events.slice(0, 5),
      },
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Exhaustive scan: asks AC what sub-resources this contact actually has and
// probes each one, reporting which carry open/click data and under what field
// names. Accepts a deal id or a contact id.
//   GET /api/diag/engagement-scan/<id>?token=<dashboard token>
app.get('/api/diag/engagement-scan/:id', requireAuth, async (req, res) => {
  if (!client) return res.status(500).json({ error: 'AC_API_URL / AC_API_KEY not configured' });
  try {
    let contactId = req.params.id;
    let resolvedFrom = 'contact';
    const asContact = await client._getSafe(`/api/3/contacts/${contactId}`);
    if (!asContact.ok) {
      const asDeal = await client._getSafe(`/api/3/deals/${contactId}`);
      if (asDeal.ok && asDeal.data?.deal?.contact) {
        contactId = asDeal.data.deal.contact;
        resolvedFrom = 'deal';
      } else {
        return res.status(404).json({ error: `${req.params.id} is neither a contact nor a deal id` });
      }
    }
    const scan = await client.scanContactEngagementSources(contactId);
    res.json({ resolvedFrom, ...scan });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Wide scan: probes the contact's sub-resources, the DEAL's sub-resources,
// and account-level activity endpoints. Use when the AC UI shows engagement
// but the contact endpoints come back empty.
//   GET /api/diag/engagement-wide/<dealId>?token=<dashboard token>
app.get('/api/diag/engagement-wide/:id', requireAuth, async (req, res) => {
  if (!client) return res.status(500).json({ error: 'AC_API_URL / AC_API_KEY not configured' });
  try {
    let contactId = req.params.id;
    let dealId = null;
    const asDeal = await client._getSafe(`/api/3/deals/${req.params.id}`);
    if (asDeal.ok && asDeal.data?.deal?.contact) {
      dealId = req.params.id;
      contactId = asDeal.data.deal.contact;
    }
    const scan = await client.scanEngagementEverywhere(contactId, dealId);
    res.json(scan);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Determines whether /api/3/logs and /api/3/trackingLogs can be filtered per
// contact at all -- and verifies the returned rows actually belong to that
// contact, since an ignored filter returns 200 with the WRONG rows.
//   GET /api/diag/engagement-filters/<dealOrContactId>?token=<token>
app.get('/api/diag/engagement-filters/:id', requireAuth, async (req, res) => {
  if (!client) return res.status(500).json({ error: 'AC_API_URL / AC_API_KEY not configured' });
  try {
    let contactId = req.params.id;
    const asDeal = await client._getSafe(`/api/3/deals/${req.params.id}`);
    if (asDeal.ok && asDeal.data?.deal?.contact) contactId = asDeal.data.deal.contact;
    const probe = await client.probeEngagementFilters(contactId);
    res.json(probe);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// How much of ActiveCampaign's shared rate limit is THIS app using right now?
// No token required -- it exposes no CRM data, only our own call counts.
//   GET /api/load
app.get('/api/load', (req, res) => {
  if (!client) return res.status(500).json({ error: 'AC_API_URL / AC_API_KEY not configured' });
  res.json({
    ...client.getLoadReport(),
    refreshing,
    refreshIntervalSeconds: CACHE_TTL_SECONDS,
    enrichmentDisabled: DISABLE_ENRICHMENT,
    dataWindowMonths: DATA_WINDOW_MONTHS,
  });
});

// Lists the account's score definitions and this lead's values, so we can
// confirm the exact name/id of the engagement score before wiring it in.
//   GET /api/diag/scores/<dealId>?token=<token>
app.get('/api/diag/scores/:id', requireAuth, async (req, res) => {
  if (!client) return res.status(500).json({ error: 'AC_API_URL / AC_API_KEY not configured' });
  try {
    let contactId = req.params.id;
    let dealId = null;
    const asDeal = await client._getSafe(`/api/3/deals/${req.params.id}`);
    if (asDeal.ok && asDeal.data?.deal?.contact) {
      dealId = req.params.id;
      contactId = asDeal.data.deal.contact;
    }
    const [allScores, named] = await Promise.all([
      client.listScores(),
      client.getNamedScores(contactId, dealId),
    ]);
    res.json({
      dealId,
      contactId,
      // Every score defined on the account -- find the engagement one here.
      scoreDefinitions: allScores.map((s) => ({ id: s.id, name: s.name, status: s.status })),
      leadScores: named,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// /api/summary is ~17 MB of JSON (every lead in the window). Building it --
// redacting PII, serializing, gzipping -- used to happen on EVERY page load
// (~0.6 s before the first byte). Now it's built once per data version and
// served as pre-gzipped bytes with an ETag, so repeat loads are instant
// (304) and new loads skip the server work.
// The redacted payload is also saved to Postgres, so after a deploy or
// restart the dashboard opens immediately with the last data instead of
// waiting ~5 minutes for the first ActiveCampaign pull. It is the same
// hashed data the browser receives: no personal data in clear is stored.
const zlib = require('zlib');
let summaryCache = { key: null, gz: null, etag: null, generatedAt: null };
let summarySnapshot = null; // { gz, etag, generatedAt } restored at boot
let dataPatches = 0; // bumped by patchRecord() so actions show up on next load
function summaryKey(region) { return `${cache.at}:${dataPatches}:${region || 'all'}`; }
function buildSummary(region) {
    const key = summaryKey(region);
    if (summaryCache.key === key) return summaryCache;
    const records = region ? cache.records.filter((r) => r.region === region) : cache.records;
    const generatedAt = new Date(cache.at).toISOString();
    const body = redactPii({ records, generatedAt, cacheAgeSeconds: 0, dataWindowMonths: DATA_WINDOW_MONTHS, acAppUrl: AC_APP_URL }, { partials: true });
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(body)), { level: 6 });
    summaryCache = { key, gz, etag: `W/"${require('crypto').createHash('sha1').update(key).digest('hex').slice(0, 16)}"`, generatedAt };
    return summaryCache;
}
function sendSummary(req, res, built) {
    res.set('Cache-Control', 'private, no-cache');
    res.set('ETag', built.etag);
    res.set('Vary', 'Accept-Encoding');
    if (req.get('if-none-match') === built.etag) return res.status(304).end();
    res.type('application/json');
    if (/\bgzip\b/.test(req.get('accept-encoding') || '')) { res.set('Content-Encoding', 'gzip'); return res.end(built.gz); }
    return res.end(zlib.gunzipSync(built.gz));
}
async function saveSummarySnapshot() {
    try {
        const built = buildSummary();
        await snapshotStore.putBlob('summary-all', built.gz, { etag: built.etag, generatedAt: built.generatedAt });
    } catch (e) { console.warn('[summary] snapshot save failed:', e.message); }
}
app.get('/api/summary', requireAuth, (req, res) => {
  if (!client) return res.status(500).json({ error: 'AC_API_URL / AC_API_KEY not configured' });
  if (!cache.records) {
    if (summarySnapshot && !req.query.region) return sendSummary(req, res, summarySnapshot);
    return res.status(202).json({ ready: false, refreshing, lastError });
  }
  try { return sendSummary(req, res, buildSummary(req.query.region)); } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.post('/api/refresh', requireAuth, (req, res) => {
  refreshCache();
  refreshEnrollments();
  res.json({ started: true, refreshing: true });
});

// Enrollments: won deals in the enrollment pipelines, by conversion date.
// Each enrollment carries its lead's channel (paid / organic, incl. no-source leads via Google Analytics).
const { recordedChannel } = require('./lib/attribution/lead-channel');
function withChannels(rows) {
  const byId = new Map(); const byEmail = new Map();
  (cache.records || []).forEach((r) => { byId.set(String(r.id), r); if (r.email) byEmail.set(String(r.email).trim().toLowerCase(), r); });
  return rows.map((e) => {
    const lead = (e.id && byId.get(String(e.id))) || (e.email && byEmail.get(String(e.email).trim().toLowerCase())) || null;
    const c = lead && lead.channel ? { channel: lead.channel, channelType: lead.channelType, channelLabel: lead.channelLabel, channelBy: lead.channelBy } : (() => {
      const x = recordedChannel({ source: e.source, medium: e.medium, campaign: e.campaign });
      return { channel: x.channel, channelType: x.channelType, channelLabel: x.channelType !== 'Paid' && x.channelSource && x.channel !== 'Organic · no source' ? `${x.channel} · ${x.channelSource}` : x.channel, channelBy: x.channelBy };
    })();
    return { ...e, ...c, leadId: lead ? lead.id : null, leadScore: lead ? lead.admissionsScore || null : null };
  });
}
app.get('/api/enrollments', requireAuth, (req, res) => {
  const st = enrollments.get();
  res.json({ meta: enrollments.meta(), rows: withChannels(st.rows), acAppUrl: AC_APP_URL });
});
app.post('/api/enrollments/refresh', requireAuth, (req, res) => {
  refreshEnrollments();
  res.json({ started: true });
});

app.get('/api/schema', requireAuth, async (req, res) => {
  if (!client) return res.status(500).json({ error: 'AC_API_URL / AC_API_KEY not configured' });
  try {
    const [pipelines, stages, dealFields, contactFields] = await Promise.all([
      client.listPipelines(),
      client.listDealStages(),
      client.listDealCustomFieldMeta(),
      client.listContactCustomFieldMeta(),
      ]);
    res.json({ pipelines, stages, dealFields, contactFields });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------------------------------------------------------------------------
// Anthropic helper
// ---------------------------------------------------------------------------
async function callClaude({ system, messages, maxTokens = 1500, model, raw = false }) {
    // Last line of defence: no email in clear reaches the AI provider, whatever the caller sent.
    messages = (messages || []).map((m) => ({ ...m, content: typeof m.content === 'string' ? redactText(m.content, false) : redactPii(m.content) }));
    const r = await fetch(`${(process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '')}/v1/messages`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-api-key': process.env.ANTHROPIC_API_KEY,
            'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
            model: model || process.env.ANTHROPIC_MODEL || 'claude-sonnet-5',
            max_tokens: maxTokens,
            system,
            messages,
        }),
    });
    if (!r.ok) {
        const errText = await r.text();
        const err = new Error(`Anthropic API error (${r.status}): ${errText.slice(0, 300)}`);
        err.status = 502;
        throw err;
    }
    const data = await r.json();
    const text = (data.content || []).map((b) => b.text || '').join('\n').trim();
    return raw ? { text, stopReason: data.stop_reason || null } : text;
}

// Free-text "ask AI" panel. The client sends the question plus aggregated
// summaries of whatever is on screen: the filtered LEAD data (ActiveCampaign)
// and/or the ADS performance for the same region + period (4Geeks Center).
// `scope` says which of the two the person wants the answer grounded in.
app.post('/api/ask', requireAuth, async (req, res) => {
    if (!process.env.ANTHROPIC_API_KEY) {
        return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured on the server' });
    }
    const { question, context, history = [], adsData = {}, adsContext = null, scope = 'leads', lang = 'en' } = req.body || {};
    if (!question || typeof question !== 'string') {
        return res.status(400).json({ error: 'question is required' });
    }
    try {
        const useLeads = scope !== 'ads';
        const useAds = scope !== 'leads' && !!adsContext;
        let systemPrompt = 'You are a sharp, concise data analyst helping the 4Geeks Academy marketing, admissions and sales team. ';
        if (useLeads && useAds) {
            systemPrompt += 'You are given TWO datasets for the same region and period: (1) LEADS -- the ActiveCampaign deal pipeline currently filtered on the dashboard (counts, win/loss, breakdowns by source/campaign/owner/day, sample deals); (2) ADS -- paid media performance from 4Geeks Center (spend, impressions, clicks, CTR, CPC, leads, CPL, paid sales, CPA, revenue, ROAS by channel, campaign and day). Connect them when useful: e.g. which campaigns bring volume vs. quality, where spend is wasted, how ad-reported leads compare with pipeline outcomes. Note the two sources attribute differently (ads counts paid-attributed leads/sales; the pipeline counts all deals created), so flag mismatches instead of forcing them to agree. ';
        } else if (useAds) {
            systemPrompt += 'You are given ADS performance data from 4Geeks Center for the selected region and period (spend, impressions, clicks, CTR, CPC, leads, CPL, paid sales, CPA, revenue, ROAS by channel, campaign and day). ';
        } else {
            systemPrompt += 'You are given a JSON summary of the ActiveCampaign deals currently shown on the dashboard (already filtered) -- counts, win/loss, breakdowns by region/source/campaign/owner/day, and a sample of individual deals. ';
        }
        systemPrompt += 'Answer using ONLY the data provided. Cite concrete numbers and percentages. If the data cannot answer the question, say so plainly instead of guessing. Keep it tight: a short paragraph or a few bullet points, using simple markdown (bold, bullets). ';
        systemPrompt += lang === 'es' ? 'Answer in Spanish.' : 'Answer in English unless the question is written in another language.';
        if (Object.keys(adsData).length > 0) {
            systemPrompt += '\n\nThe user also uploaded manual ads exports; use them when relevant.';
        }

        const messages = [];
        if (Array.isArray(history)) {
            history.slice(-6).forEach((turn) => {
                if (turn.question && turn.answer) {
                    messages.push({ role: 'user', content: redactText(turn.question) });
                    messages.push({ role: 'assistant', content: redactText(turn.answer) });
                }
            });
        }
        let contentStr = `Question: ${redactText(question)}`;
        if (useLeads) contentStr += `\n\nLEADS data (JSON):\n${JSON.stringify(redactPii(context || {}))}`;
        if (useAds) contentStr += `\n\nADS performance data (JSON):\n${JSON.stringify(redactPii(adsContext))}`;
        if (Object.keys(adsData).length > 0) contentStr += `\n\nManual ads uploads:\n${JSON.stringify(redactPii(adsData)).slice(0, 40000)}`;
        messages.push({ role: 'user', content: contentStr });

        const answer = await callClaude({ system: systemPrompt, messages, maxTokens: 1500 });
        res.json({ answer });
    } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
    }
});

// ---------------------------------------------------------------------------
// Lead detail. Two cheap steps instead of one slow one:
//   1. The drawer renders INSTANTLY from the cached record the browser
//      already has (no request at all).
//   2. GET /api/lead/:id/engagement fetches only what the cache lacks (email
//      engagement + AC scores), in parallel, on the interactive lane, and is
//      cached for 10 minutes.
//   3. AI coaching is a separate call the rep triggers, so it never blocks
//      the rest of the drawer.
// ---------------------------------------------------------------------------
const leadEngagementCache = new Map(); // dealId -> { at, data }
const LEAD_ENGAGEMENT_TTL_MS = 10 * 60 * 1000;

function findRecord(dealId) {
    return (cache.records || []).find((r) => String(r.id) === String(dealId)) || null;
}

async function getLeadEngagement(dealId) {
    const hit = leadEngagementCache.get(String(dealId));
    if (hit && Date.now() - hit.at < LEAD_ENGAGEMENT_TTL_MS) return hit.data;
    return client.interactive(async () => {
        let rec = findRecord(dealId);
        let contactId = rec ? rec.contactId : null;
        if (!contactId) {
            const deal = await client.getDeal(dealId);
            contactId = deal ? deal.contact : null;
        }
        if (!contactId) throw Object.assign(new Error('Deal not found'), { status: 404 });
        const [email, scores] = await Promise.all([
            client.getContactEmailEngagement(contactId).catch(() => ({ unavailable: true, events: [] })),
            client.getNamedScores(contactId, dealId).catch(() => []),
        ]);
        const data = {
            dealId: String(dealId),
            contactId: String(contactId),
            emailsSent: email.sent ?? null,
            emailsOpened: email.opened ?? 0,
            emailOpenRate: Number(email.openRate || 0),
            linksClicked: email.clicked ?? 0,
            clickRate: Number(email.clickRate || 0),
            lastEmailDate: email.lastEmailDate ? String(email.lastEmailDate).slice(0, 10) : null,
            lastOpenDate: email.lastOpenDate ? String(email.lastOpenDate).slice(0, 10) : null,
            lastClickDate: email.lastClickDate ? String(email.lastClickDate).slice(0, 10) : null,
            totalOpens: email.totalOpens ?? null,
            totalClicks: email.totalClicks ?? null,
            appleMppOpens: !!email.appleMppOpens,
            trackingAvailable: !email.unavailable,
            engagementBasis: email.engagementBasis || 'per-contact',
            scores,
            timeline: (email.events || []).slice(0, 30),
        };
        leadEngagementCache.set(String(dealId), { at: Date.now(), data });
        if (leadEngagementCache.size > 2000) leadEngagementCache.delete(leadEngagementCache.keys().next().value);
        return data;
    });
}

app.get('/api/lead/:id', requireAuth, (req, res) => {
    const rec = findRecord(req.params.id);
    if (!rec) return res.status(404).json({ error: 'Lead not in the current data window' });
    res.json({ lead: rec });
});

app.get('/api/lead/:id/engagement', requireAuth, async (req, res) => {
    if (!client) return res.status(500).json({ error: 'AC_API_URL / AC_API_KEY not configured' });
    const t0 = Date.now();
    try {
        const data = await getLeadEngagement(req.params.id);
        res.json({ ...data, tookMs: Date.now() - t0 });
    } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
    }
});

// Lead Coach: AI coaching for one lead. Uses the cached record + cached
// engagement (fetched in parallel if missing) instead of re-pulling the deal,
// contact and custom fields one by one.
app.post('/api/lead-coach', requireAuth, async (req, res) => {
    if (!client) return res.status(500).json({ error: 'AC_API_URL / AC_API_KEY not configured' });
    if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured on the server' });
    const { leadId, question, lang = 'en' } = req.body || {};
    if (!leadId) return res.status(400).json({ error: 'leadId is required' });

    try {
        const rec = findRecord(leadId);
        if (!rec) return res.status(404).json({ error: 'Lead not in the current data window' });
        const engagement = await getLeadEngagement(leadId).catch(() => null);

        const leadProfile = {
            id: rec.id,
            course: rec.course,
            region: rec.region,
            dealValue: rec.dealValue,
            stage: rec.stage,
            dealStatus: rec.bucket,
            lostReasons: rec.reasons,
            owner: rec.assignTo,
            createdDate: rec.date,
            source: rec.source, medium: rec.medium, campaign: rec.campaign, location: rec.location,
            engagement,
            customFields: {
                admissionsScore: rec.admissionsScore,
                classification: rec.classification,
                conversationType: rec.admissionsConversationType,
                leadSentiment: rec.leadSentiment,
                dealQuality: rec.dealQuality,
                engagementBand: rec.scoreBand,
                feedback: rec.feedback,
                offerSentDate: rec.offerSentDate,
                wonDate: rec.wonDate,
                lostDate: rec.lostDate,
            },
        };

        const coachingSystem = `You are an expert sales coach helping 4Geeks Academy admissions reps close more deals. You are given a specific lead's profile including their email engagement, custom scoring, and interaction history.

Your job is to:
1. **Analyze** — Why does this lead matter right now? What signals suggest they're ready to move forward (or stuck)?
2. **Recommend** — What should the rep do next?
3. **Draft** — 2 personalized templates they can send TODAY: an EMAIL (max 100 words) and an SMS (under 160 characters).

THE LEAD'S QUALIFICATION is customFields.admissionsScore = the "Admission Code Test Score" set by the admissions team (e.g. Very Good, Good, No Feedback, Bad, Invalid Traffic, Fake Contact Details, Duplicate). Very Good / Good = qualified, push for the offer and enrollment. No Feedback = not yet qualified, get the qualification call done. Bad = low fit, be brief or suggest closing. Invalid Traffic / Fake Contact Details / Duplicate = not a real opportunity: recommend closing it as lost, do not draft sales templates beyond a short verification message.
If engagement.scores includes an email engagement score: below 0 = marked spam (switch channel), 0 = never engaged (don't reference past emails), 14+ = clicked a link (high intent).
engagement.emailsOpened / linksClicked are THIS lead's own opens and clicks (engagementBasis "per-contact"), with dates in engagement.timeline. A click is the strongest intent signal. If engagement.appleMppOpens is true, some opens may be automatic Apple Mail privacy pre-loads, so lean on clicks. If engagementBasis is "campaign-aggregate", opens/clicks are only inferred from campaign averages -- weak evidence.
${lang === 'es' ? 'Write the analysis in Spanish. Write the templates in the language the lead most likely speaks (Spanish for Spain/LATAM leads).' : 'Write the analysis in English. Write the templates in the language the lead most likely speaks (Spanish for Spain/LATAM leads).'}

FORMAT YOUR RESPONSE EXACTLY LIKE THIS (keep these English headings):

**Analysis:**
[2-3 sentences]

**Next Steps:**
- [Action 1]
- [Action 2]

**EMAIL TEMPLATE:**
Subject: [subject line]

[Email body]

**SMS TEMPLATE:**
[SMS text]`;

        // The lead's name, email and phone are not sent to the AI: templates carry {first_name}.
        const userContent = `Lead Profile:\n${JSON.stringify(redactPii(leadProfile), null, 2)}${question ? `\n\nRep question: ${redactText(question)}` : ''}\n\nPrivacy: the lead's name and contact details are not shared. In the templates write {first_name} where the name goes, and never print hashes.`;
        const coachingText = await callClaude({ system: coachingSystem, messages: [{ role: 'user', content: userContent }], maxTokens: 1500 });
        res.json({ lead: leadProfile, aiCoaching: { fullAnalysis: coachingText } });
    } catch (e) {
        console.error('[lead-coach] error:', e.message);
        res.status(e.status || 500).json({ error: e.message });
    }
});

// Diagnostic: confirms the deal custom-field rows are being read. Shows the
// key NAMES of side-loaded rows (no values) and how many deals in the window
// have each mapped deal field populated.
app.get('/api/diag/deal-fields', requireAuth, (req, res) => {
    const recs = cache.records || [];
    const filled = (f) => recs.filter((r) => r[f] != null && r[f] !== '' && !(Array.isArray(r[f]) && !r[f].length)).length;
    res.json({
        records: recs.length,
        sampleRowKeys: dealFieldSample,
        populated: {
            reasons: filled('reasons'), dealQuality: filled('dealQuality'), feedback: filled('feedback'),
            wonDate: filled('wonDate'), lostDate: filled('lostDate'), offerSentDate: filled('offerSentDate'),
            ownerNamed: recs.filter((r) => r.assignTo && !/^User #/.test(r.assignTo)).length,
        },
    });
});

// Lead Recommendations: Analyze leads and group by recommended action
app.post('/api/recommendations', requireAuth, async (req, res) => {
    if (!client) {
        return res.status(500).json({ error: 'AC_API_URL / AC_API_KEY not configured' });
    }
    if (!process.env.ANTHROPIC_API_KEY) {
        return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });
    }

    try {
        // Get filtered records from request body (dashboard sends filtered data)
        // If not provided, use full cache
        // The browser sends deal IDS, not full records: 16k records is ~10MB of
        // JSON, far past the 2mb body limit, so the old payload 413'd.
        const { ids, filteredRecords, lang = 'en' } = req.body || {};

        if (!cache.records) {
            return res.status(202).json({ ready: false, refreshing });
        }

        let records = cache.records;
        if (Array.isArray(ids) && ids.length) {
            const want = new Set(ids.map(String));
            records = cache.records.filter((r) => want.has(String(r.id)));
        } else if (Array.isArray(filteredRecords) && filteredRecords.length) {
            records = filteredRecords;
        }

        // Categorize leads by recommended action
        const today = new Date();
        const sevenDaysAgo = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const thirtyDaysAgo = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

        const recommendations = {
            needsContact: [], // Active deals, no recent activity (> 30 days), low engagement
            needsFollowUp: [], // Engaged (opened emails), no offer yet, good scores
            atRisk: [], // Active > 60 days, declining engagement
            readyToClose: [], // High scores, recent engagement, no won yet
            wonRecently: [], // Won in last 7 days
            lostNeedAnalysis: [], // Lost but no reason recorded
        };

        records.forEach((r) => {
            // Skip already won deals
            if (r.bucket === 'Won') {
                if (r.date && r.date >= sevenDaysAgo) {
                    recommendations.wonRecently.push(r);
                }
                return;
            }

            // Skip already lost deals with reasons
            if (r.bucket === 'Lost - Classified') return;

            // Lost without reason - needs analysis
            if (r.bucket === 'Lost - Unclassified') {
                recommendations.lostNeedAnalysis.push(r);
                return;
            }

            // Active deals - categorize by engagement & time
            const daysSinceCreated = r.date ? Math.floor((today - new Date(r.date)) / (1000 * 60 * 60 * 24)) : 999;
            const hasOffer = r.offerSentDate ? true : false;
            const engagementScore = Number(r.dealQuality) || 0;
            const recentlyEngaged = r.date && r.date >= thirtyDaysAgo;

            if (hasOffer && engagementScore >= 8 && recentlyEngaged) {
                // High engagement + offer sent + recent = ready to close
                recommendations.readyToClose.push(r);
            } else if (recentlyEngaged && !hasOffer && engagementScore >= 8) {
                // Engaged, good scores, no offer = needs follow-up with offer
                recommendations.needsFollowUp.push(r);
            } else if (daysSinceCreated > 60 && !recentlyEngaged) {
                // Old deal, no recent engagement = at risk
                recommendations.atRisk.push(r);
            } else if (!recentlyEngaged || daysSinceCreated > 30) {
                // No recent activity or aged = needs contact
                recommendations.needsContact.push(r);
            }
        });

        // Generate AI summary for each group using Claude
        const generateGroupSummary = async (groupName, leads) => {
            if (leads.length === 0) return null;

            const summary = {
                name: groupName,
                count: leads.length,
                leads: leads.slice(0, 25), // shown in the group list
                recommendation: '',
            };

            if (process.env.ANTHROPIC_API_KEY) {
                try {
                    const context = {
                        groupName,
                        count: leads.length,
                        sampleLeads: leads.slice(0, 3).map(l => ({
                            name: l.name,
                            email: l.email,
                            course: l.course,
                            admissionsScore: l.admissionsScore,
                            dealQuality: l.dealQuality,
                            lastActivity: l.date,
                            sentiment: l.leadSentiment,
                        })),
                    };

                    const prompts = {
                        needsContact: 'These leads have been in the pipeline but not engaged recently. What should the admissions team prioritize for outreach?',
                        needsFollowUp: 'These leads are engaged but havent received an offer yet. What should be sent to convert them?',
                        atRisk: 'These leads are at risk of being lost due to inactivity. What interventions would help re-engage them?',
                        readyToClose: 'These leads are highly engaged with offers sent. What final actions should close these deals?',
                        wonRecently: 'These deals were won recently. What should the success team do next?',
                        lostNeedAnalysis: 'These lost deals have no reason recorded. What common patterns might explain why they failed?',
                    };

                    const question = prompts[groupName] || 'What recommendations do you have for this group of leads?';

                    const r = await fetch(`${(process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '')}/v1/messages`, {
                        method: 'POST',
                        headers: {
                            'content-type': 'application/json',
                            'x-api-key': process.env.ANTHROPIC_API_KEY,
                            'anthropic-version': '2023-06-01',
                        },
                        body: JSON.stringify({
                            model: model || process.env.ANTHROPIC_MODEL || 'claude-sonnet-5',
                            max_tokens: 512,
                            system: 'You are an expert sales coach for 4Geeks Academy. Provide concise, actionable recommendations for admissions teams based on lead data. Be specific about next steps and priorities. Use at most 4 short bullet points. ' + (lang === 'es' ? 'Answer in Spanish.' : 'Answer in English.'),
                            messages: [{ role: 'user', content: `${question}\n\nLead Group Data (personal data hashed):\n${JSON.stringify(redactPii(context), null, 2)}` }],
                        }),
                    });

                    if (r.ok) {
                        const data = await r.json();
                        summary.recommendation = (data.content || []).map((b) => b.text || '').join('\n').trim();
                    }
                } catch (e) {
                    console.warn(`[recommendations] Claude error for ${groupName}: ${e.message}`);
                }
            }

            return summary;
        };

        // Generate summaries for all groups in parallel
        const summaries = await Promise.all([
            generateGroupSummary('needsContact', recommendations.needsContact),
            generateGroupSummary('needsFollowUp', recommendations.needsFollowUp),
            generateGroupSummary('atRisk', recommendations.atRisk),
            generateGroupSummary('readyToClose', recommendations.readyToClose),
            generateGroupSummary('wonRecently', recommendations.wonRecently),
            generateGroupSummary('lostNeedAnalysis', recommendations.lostNeedAnalysis),
        ]);

        res.json({
            summary: {
                totalDeals: records.length,
                active: records.filter(r => r.bucket === 'Active / Other').length,
                won: records.filter(r => r.bucket === 'Won').length,
                lost: records.filter(r => r.bucket.includes('Lost')).length,
            },
            groups: summaries.filter(Boolean),
        });
    } catch (e) {
        console.error('[recommendations] error:', e.message);
        res.status(500).json({ error: e.message });
    }
});

// Lead Notes: Save and retrieve notes/tags for each lead
app.post('/api/lead-notes', requireAuth, (req, res) => {
    const { leadId, contactId, notes, tags, emailSent, actions } = req.body || {};
    if (!contactId) {
        return res.status(400).json({ error: 'contactId is required' });
    }

    const key = String(contactId);
    if (!leadNotes[key]) {
        leadNotes[key] = { notes: '', tags: [], emailSent: false, actions: [], updatedAt: null };
    }

    // Update fields if provided
    if (notes !== undefined) leadNotes[key].notes = notes;
    if (Array.isArray(tags)) leadNotes[key].tags = tags;
    if (emailSent !== undefined) leadNotes[key].emailSent = emailSent;
    if (Array.isArray(actions)) leadNotes[key].actions = actions;
    leadNotes[key].updatedAt = new Date().toISOString();

    res.json({ success: true, data: leadNotes[key] });
});

app.get('/api/lead-notes/:contactId', requireAuth, (req, res) => {
    const { contactId } = req.params;
    const key = String(contactId);
    const data = leadNotes[key] || { notes: '', tags: [], emailSent: false, actions: [], updatedAt: null };
    res.json(data);
});

// Ads Data: Store uploaded ads file metadata and data
app.post('/api/ads-data', requireAuth, (req, res) => {
    const { sessionId = 'default', filename, data, platform } = req.body || {};
    if (!filename || !data) {
        return res.status(400).json({ error: 'filename and data are required' });
    }

    if (!sessionAdsData[sessionId]) {
        sessionAdsData[sessionId] = [];
    }

    sessionAdsData[sessionId].push({
        filename,
        platform: platform || 'unknown',
        data,
        uploadedAt: new Date().toISOString(),
    });

    res.json({ success: true, count: sessionAdsData[sessionId].length });
});

app.get('/api/ads-data/:sessionId', requireAuth, (req, res) => {
    const { sessionId = 'default' } = req.params;
    const files = sessionAdsData[sessionId] || [];
    res.json({ files, count: files.length });
});

app.delete('/api/ads-data/:sessionId', requireAuth, (req, res) => {
    const { sessionId = 'default' } = req.params;
    delete sessionAdsData[sessionId];
    res.json({ success: true });
});

// ---------------------------------------------------------------------------
// Live Ads Performance — consumed from 4Geeks Center (single source of truth)
// ---------------------------------------------------------------------------
// Instead of mounting Google/Meta/TikTok credentials and re-deriving spend/
// CPL/CPA/ROAS here (a second, drifting version of the truth), this proxies
// Center's public endpoint, which reuses the SAME functions that power
// Center's Marketing panels -> byte-for-byte parity. Server-to-server, the key
// stays server-side, never reaches the browser.
//   Center: GET /api/public/ads-performance?region=ES|US|LATAM|CL&start_date&end_date
//   Auth:   X-Api-Key header (Center setting `ads_api_key`)
const CENTER_ADS_URL = process.env.CENTER_ADS_URL || 'https://4geekscenter.duckdns.org/api/public/ads-performance';
const CENTER_ADS_API_KEY = process.env.CENTER_ADS_API_KEY || '';
const CENTER_ADS_TTL_MS = Number(process.env.CENTER_ADS_TTL_SECONDS || 600) * 1000;
// Demo payload is served ONLY when explicitly enabled (local preview), so a
// forgotten key in production never shows fake numbers -- it 503s loudly.
const ADS_DEMO = String(process.env.ADS_DEMO || '').toLowerCase() === '1' || String(process.env.ADS_DEMO || '').toLowerCase() === 'true';

// Our dashboard labels regions USA/Spain/LATAM; Center expects US/ES/LATAM/CL.
const REGION_TO_CENTER = { USA: 'US', Spain: 'ES', LATAM: 'LATAM', US: 'US', ES: 'ES', CL: 'CL', all: 'US' };
const CURRENCY_FOR = { ES: 'EUR', CL: 'CLP' };

const _adsCache = new Map();     // key -> { at, data }
const _adsLastGood = new Map();  // key -> normalized data (survives Center outages)

function _pickNum(obj, keys) {
  for (const k of keys) {
    const v = obj ? obj[k] : undefined;
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}
function _pickStr(obj, keys) {
  for (const k of keys) {
    const v = obj ? obj[k] : undefined;
    if (v !== undefined && v !== null && v !== '') return String(v);
  }
  return null;
}

// Map Center's payload (field names not pinned) onto one internal shape the
// frontend renders. If Center's real keys differ, adjust ONLY here.
function normalizeCenterAds(data, region) {
  const currency = data.currency || CURRENCY_FOR[region] || 'USD';
  const s = data.summary || {};
  // Real Center keys (verified 2026-09): total_cost, leads_total/deals, won,
  // cpl, cpa, roas, revenue. `conversions` is a different, inflated metric --
  // do NOT use it for "leads".
  const summary = {
    spend: _pickNum(s, ['total_cost', 'paid_cost', 'spend', 'gasto', 'cost']),
    leads: _pickNum(s, ['leads_total', 'deals', 'leads']),
    won: _pickNum(s, ['won', 'won_paid']),
    cpl: _pickNum(s, ['cpl', 'cost_per_lead']),
    cpa: _pickNum(s, ['cpa', 'cost_per_acquisition']),
    roas: _pickNum(s, ['roas']),
    revenue: _pickNum(s, ['revenue', 'ingresos']),
    revenueTotal: _pickNum(s, ['revenue_total']),
    impressions: _pickNum(s, ['impressions']),
    clicks: _pickNum(s, ['clicks']),
    ctr: _pickNum(s, ['avg_ctr', 'ctr']),
    cpc: _pickNum(s, ['avg_cpc', 'cpc']),
    conversions: _pickNum(s, ['conversions']),
    // Paid sales follow the attribution: in 'same' (Gen+Close) Center sends them as
    // won_paid_same; won_paid is always by close date, whatever the mode.
    wonPaid: _pickNum(s, data.sales_mode === 'same' ? ['won_paid_same', 'won_paid'] : ['won_paid']),
    activeCampaigns: _pickNum(s, ['active_campaigns']),
  };
  const channels = (Array.isArray(data.channels) ? data.channels : []).map((c) => ({
    name: _pickStr(c, ['channel', 'name', 'canal', 'platform']) || '—',
    spend: _pickNum(c, ['spend', 'gasto', 'cost']),
    impressions: _pickNum(c, ['impressions']),
    clicks: _pickNum(c, ['clicks']),
    leads: _pickNum(c, ['deals', 'leads', 'conversions']),
    won: _pickNum(c, ['won']),
    revenue: _pickNum(c, ['revenue', 'ingresos']),
    cpl: _pickNum(c, ['cpl']),
    cpa: _pickNum(c, ['cpa']),
    roas: _pickNum(c, ['roas']),
    conv: _pickNum(c, ['conversion']),
  })).filter((c) => (c.spend || 0) > 0 || (c.leads || 0) > 0 || (c.revenue || 0) > 0);
  const campaigns = (Array.isArray(data.campaigns) ? data.campaigns : []).map((c) => ({
    name: _pickStr(c, ['campaign', 'name', 'nombre']) || '—',
    channel: _pickStr(c, ['channel', 'canal', 'platform']),
    spend: _pickNum(c, ['spend', 'gasto', 'cost']),
    leads: _pickNum(c, ['leads', 'deals']),
    won: _pickNum(c, ['won']),
    revenue: _pickNum(c, ['revenue', 'ingresos']),
    cpl: _pickNum(c, ['cpl']),
    cpa: _pickNum(c, ['cpa']),
    roas: _pickNum(c, ['roas']),
  }));
  const daily = (Array.isArray(data.daily) ? data.daily : []).map((d) => ({
    date: _pickStr(d, ['day', 'date', 'fecha']),
    spend: _pickNum(d, ['spend', 'gasto', 'cost']),
    leads: _pickNum(d, ['deals', 'leads', 'conversions']),
  }));
  // Rich per-campaign table (matches Center's "Detalle por campaña" panel).
  // Its fields are already clean (campaign, channel, status, start_date, spend,
  // impressions, clicks, ctr, cpc, leads, cpl, won, cpa, revenue, roas) so we
  // pass them through as-is.
  const cp = data.campaigns_performance;
  const campaignsPerf = cp && typeof cp === 'object'
    ? { campaigns: Array.isArray(cp.campaigns) ? cp.campaigns : [], totals: cp.totals || null }
    : { campaigns: [], totals: null };
  return {
    region,
    currency,
    salesMode: data.sales_mode || null, // attribution Center actually applied (echo)
    summary,
    channels,
    campaigns,
    campaignsPerf,
    daily,
    landings: data.landings || null,
    leadProgress: data.lead_progress || null,
    emailFunnels: data.email_funnels || null,
    definitions: data.definitions || null,
    period: data.period || null,
    generatedAt: data.generatedAt || data.generated_at || null,
  };
}

// Sample (already in the internal shape) so the layout is visible in local
// preview before the key is wired. Never served in production unless ADS_DEMO.
function demoAdsPayload(region) {
  const currency = CURRENCY_FOR[region] || 'USD';
  const days = 14;
  const daily = Array.from({ length: days }, (_, i) => {
    const spend = 700 + ((i * 137) % 400);
    const leads = 14 + ((i * 7) % 18);
    return { date: `2026-08-${String(18 + i).padStart(2, '0')}`, spend, leads };
  });
  return {
    region,
    currency,
    summary: { spend: 12450, leads: 318, cpl: 39.2, cpa: 210, roas: 3.4, revenue: 42300 },
    channels: [
      { name: 'Google Ads', spend: 7200, leads: 190, cpl: 37.9, cpa: 205, roas: 3.6 },
      { name: 'Meta Ads', spend: 4100, leads: 98, cpl: 41.8, cpa: 220, roas: 3.1 },
      { name: 'TikTok Ads', spend: 1150, leads: 30, cpl: 38.3, cpa: 240, roas: 2.6 },
    ],
    campaigns: [
      { name: 'FS Web Dev — Search Brand', channel: 'Google Ads', spend: 2600, leads: 82, cpl: 31.7, cpa: 180, roas: 4.1 },
      { name: 'Bootcamp — Lookalike ES', channel: 'Meta Ads', spend: 1900, leads: 44, cpl: 43.2, cpa: 225, roas: 3.0 },
      { name: 'Data Science — Retarget', channel: 'Google Ads', spend: 1400, leads: 38, cpl: 36.8, cpa: 198, roas: 3.7 },
      { name: 'AI — Awareness', channel: 'TikTok Ads', spend: 1150, leads: 30, cpl: 38.3, cpa: 240, roas: 2.6 },
    ],
    daily,
    definitions: { note: 'DATOS DE EJEMPLO — conecta la clave de 4Geeks Center para ver datos reales.' },
    generatedAt: new Date().toISOString(),
  };
}

app.get('/api/ads-performance', requireAuth, async (req, res) => {
  const region = REGION_TO_CENTER[req.query.region] || String(req.query.region || 'US');
  let startDate = req.query.start_date || '';
  let endDate = req.query.end_date || '';
  // Center returns ALL history (since 2020) when no dates are given -- not what
  // a marketing view wants. Default to the last 90 days; the dashboard's
  // From/To filters override it.
  if (!startDate && !endDate) {
    const now = new Date();
    endDate = now.toISOString().slice(0, 10);
    startDate = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
  // Sales attribution, as Center's own toggle: 'same' = lead generated AND won in
  // the period (Gen+Close); anything else = Center's default 'close' (by won date).
  const salesMode = req.query.sales_mode === 'same' ? 'same' : 'close';
  const cacheKey = `${region}|${startDate}|${endDate}|${salesMode}`;

  // No key configured: show the layout with sample data locally, or 503 in prod.
  if (!CENTER_ADS_API_KEY) {
    if (ADS_DEMO) {
      return res.json({ ...demoAdsPayload(region), _cache: { demo: true, stale: false, ageSeconds: 0 } });
    }
    return res.status(503).json({
      error: 'CENTER_ADS_API_KEY no configurada. Añádela como variable de entorno (en Railway) para traer los datos en vivo de 4Geeks Center.',
      needsKey: true,
    });
  }

  const cached = _adsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CENTER_ADS_TTL_MS) {
    return res.json({ ...cached.data, _cache: { demo: false, stale: false, ageSeconds: Math.round((Date.now() - cached.at) / 1000) } });
  }

  const url = new URL(CENTER_ADS_URL);
  url.searchParams.set('region', region);
  if (startDate) url.searchParams.set('start_date', startDate);
  if (endDate) url.searchParams.set('end_date', endDate);
  if (salesMode === 'same') url.searchParams.set('sales_mode', 'same'); // 'close' = Center's default, sent as before

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const r = await fetch(url.toString(), {
      headers: { 'X-Api-Key': CENTER_ADS_API_KEY, Accept: 'application/json' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      const stale = _adsLastGood.get(cacheKey);
      if (stale) return res.json({ ...stale, _cache: { demo: false, stale: true, error: `Center ${r.status}` } });
      return res.status(r.status === 401 ? 502 : r.status).json({
        error: r.status === 401
          ? 'La CENTER_ADS_API_KEY es inválida para 4Geeks Center (401).'
          : `4Geeks Center devolvió ${r.status}: ${body.slice(0, 200)}`,
      });
    }
    const raw = await r.json();
    const data = normalizeCenterAds(raw, region);
    _adsCache.set(cacheKey, { at: Date.now(), data });
    _adsLastGood.set(cacheKey, data);
    res.json({ ...data, _cache: { demo: false, stale: false, ageSeconds: 0 } });
  } catch (e) {
    clearTimeout(timer);
    const stale = _adsLastGood.get(cacheKey);
    if (stale) return res.json({ ...stale, _cache: { demo: false, stale: true, error: e.message } });
    res.status(504).json({ error: `No se pudo contactar con 4Geeks Center: ${e.message}` });
  }
});

// ───────────────────────── 4G Press (press releases) ─────────────────────────
// Read-only summary of the press-release campaign that lives in 4G Press
// (https://4gpress.duckdns.org): KPIs, releases, pickups, per-country table and
// AI visibility. Server-to-server with a dedicated READ-ONLY key (4G Press env
// PRESS_PUBLIC_API_KEY), cached 10 min, last good payload served if 4G Press is
// down. Every signed-in user can see it; use auth.requireAdmin to restrict it.
const PRESS_API_URL = process.env.PRESS_API_URL || 'https://4gpress.duckdns.org/api/public/press-summary';
const PRESS_API_KEY = process.env.PRESS_API_KEY || '';
const PRESS_TTL_MS = Number(process.env.PRESS_TTL_SECONDS || 600) * 1000;
// Only these top-level fields are passed to the browser (4G Press already
// strips release bodies, notes and users; this keeps it that way).
const PRESS_FIELDS = ['generatedAt', 'appUrl', 'country', 'statuses', 'stats', 'byCountry', 'geo', 'radar', 'releases', 'pickups'];
const PRESS_RELEASE_FIELDS = ['id', 'headline', 'country', 'flag', 'lang', 'status', 'theme', 'platform', 'cost', 'target_date', 'sent_date', 'published_date', 'pickups', 'appearances', 'url'];
const PRESS_PICKUP_FIELDS = ['id', 'release_id', 'release_headline', 'outlet', 'url', 'kind', 'status', 'mentions', 'published_at', 'last_checked_at'];
const _pressPick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o && o[k] !== undefined ? o[k] : null]));
const _pressCache = new Map();     // country -> { at, data }
const _pressLastGood = new Map();  // country -> data

app.get('/api/press', requireAuth, async (req, res) => {
  const country = String(req.query.pais || '').trim().slice(0, 40);
  const cacheKey = country.toLowerCase();
  if (!PRESS_API_KEY) {
    return res.status(503).json({ error: 'PRESS_API_KEY is not set. Add it as an environment variable (in Railway) to show 4G Press live.', needsKey: true });
  }
  const cached = _pressCache.get(cacheKey);
  if (cached && Date.now() - cached.at < PRESS_TTL_MS) {
    return res.json({ ...cached.data, _cache: { stale: false, ageSeconds: Math.round((Date.now() - cached.at) / 1000) } });
  }
  const url = new URL(PRESS_API_URL);
  if (country) url.searchParams.set('pais', country);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const fallback = (error) => {
    const stale = _pressLastGood.get(cacheKey);
    return stale ? res.json({ ...stale, _cache: { stale: true, error } }) : null;
  };
  try {
    const r = await fetch(url.toString(), { headers: { 'X-Api-Key': PRESS_API_KEY, Accept: 'application/json' }, signal: controller.signal });
    clearTimeout(timer);
    if (!r.ok) {
      if (fallback(`4G Press ${r.status}`)) return;
      return res.status(r.status === 401 ? 502 : r.status).json({
        error: r.status === 401 ? 'PRESS_API_KEY was rejected by 4G Press (401).' : `4G Press returned ${r.status}.`,
      });
    }
    const raw = await r.json();
    if (!raw || typeof raw !== 'object' || !raw.stats || typeof raw.stats !== 'object' || !Array.isArray(raw.releases)) {
      throw new Error('unexpected response shape from 4G Press');
    }
    const data = Object.fromEntries(PRESS_FIELDS.map((f) => [f, raw[f] ?? null]));
    data.releases = raw.releases.map((x) => _pressPick(x, PRESS_RELEASE_FIELDS));
    data.pickups = (Array.isArray(raw.pickups) ? raw.pickups : []).map((x) => _pressPick(x, PRESS_PICKUP_FIELDS));
    _pressCache.set(cacheKey, { at: Date.now(), data });
    _pressLastGood.set(cacheKey, data);
    res.json({ ...data, _cache: { stale: false, ageSeconds: 0 } });
  } catch (e) {
    clearTimeout(timer);
    if (fallback(e.message)) return;
    res.status(504).json({ error: `Could not reach 4G Press: ${e.message}` });
  }
});

// ---------------------------------------------------------------------------
// Morning briefing (USA, Spain, LATAM): at 07:00 New York, yesterday's leads,
// quality (Good / Very Good, Spain's Strong feedback), enrollments and ad spend
// (yesterday + month to date, from 4Geeks Center) posted to Slack via n8n.
// lib/pipeline/morning-brief.js
async function centerAdSpend(region, from, to) {
  if (!CENTER_ADS_API_KEY) throw new Error('CENTER_ADS_API_KEY is not set');
  const code = REGION_TO_CENTER[region] || 'US';
  const url = new URL(CENTER_ADS_URL);
  url.searchParams.set('region', code);
  url.searchParams.set('start_date', from);
  url.searchParams.set('end_date', to);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const r = await fetch(url.toString(), { headers: { 'X-Api-Key': CENTER_ADS_API_KEY, Accept: 'application/json' }, signal: controller.signal });
    if (!r.ok) throw new Error(`4Geeks Center answered ${r.status}`);
    const data = normalizeCenterAds(await r.json(), code);
    return { currency: data.currency, total: data.summary.spend || 0, daily: data.daily };
  } finally { clearTimeout(timer); }
}
const { createMorningBrief } = require('./lib/pipeline/morning-brief');
const morningBrief = createMorningBrief({
  store: createPipelineStore(), getRecords: () => cache.records, getEnrollments: () => enrollments.get(),
  spainOffers: async (day) => (await salesActivity.report({ from: day, to: day })).total.offers,
  adSpend: centerAdSpend,
});
// Preview (send: false, default) or send now (admins) the morning briefing of a day (default yesterday).
app.post('/api/morning-brief', auth.requireAdmin, async (req, res) => {
  if (!cache.records) return res.status(503).json({ error: 'Data still loading', loading: true });
  const b = req.body || {};
  try { res.json(await morningBrief.brief(isDay(b.day) ? b.day : undefined, { send: !!b.send })); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.get('/api/morning-brief/status', auth.requireAdmin, (req, res) => res.json(morningBrief.status()));
if (client) morningBrief.start();

// ---------------------------------------------------------------------------
// Weekly lead quality & behavior report (USA, Spain, LATAM): Mondays 08:00
// New York, the week that just ended. Saved, posted to #lali-requests (same n8n
// workflow as the morning briefing) and emailed via Brevo. Opened in the Hub at
// Intelligence → Weekly report. lib/pipeline/weekly-report.js
// ---------------------------------------------------------------------------
const { createWeeklyReport } = require('./lib/pipeline/weekly-report');
const weeklyReport = createWeeklyReport({
  store: createPipelineStore(), getRecords: () => cache.records, getEnrollments: () => enrollments.get(),
  scores: scoreJourneys, intel: pipelineIntel,
  spainActivity: ({ from, to }) => salesActivity.report({ from, to }),
  callClaude: process.env.ANTHROPIC_API_KEY ? (args) => callClaude(args) : null,
});
// The saved report of a week (default: the latest), as HTML for the page; built on the fly if not saved yet.
app.get('/api/weekly-report', requireAuth, async (req, res) => {
  try {
    const weeks = await weeklyReport.weeks();
    const want = isDay(req.query.week) ? req.query.week : (weeks[weeks.length - 1] || weeklyReport.lastWeekOf(new Date().toISOString().slice(0, 10)));
    let rep = await weeklyReport.load(want);
    if (!rep) {
      if (!cache.records) return res.status(503).json({ error: 'Data still loading', loading: true });
      rep = await weeklyReport.build(want);
    }
    res.json({ week: rep.week, weeks, saved: weeks.includes(rep.week), generatedAt: rep.generatedAt, html: weeklyReport.pageHtml(rep) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Admins: preview (send: false) or build, save and send now ({ week, send: true }).
app.post('/api/weekly-report', auth.requireAdmin, async (req, res) => {
  if (!cache.records) return res.status(503).json({ error: 'Data still loading', loading: true });
  const b = req.body || {};
  try {
    if (b.send) return res.json(await weeklyReport.send(isDay(b.week) ? b.week : undefined, { slack: b.slack !== false, email: b.email !== false }));
    const rep = await weeklyReport.build(isDay(b.week) ? b.week : undefined);
    res.json({ week: rep.week, slack: weeklyReport.slackText(rep), findings: rep.findings });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// Questions about a week's report, answered by Claude from the saved report + the open leads behind its lists.
app.post('/api/weekly-report/ask', requireAuth, async (req, res) => {
  const b = req.body || {};
  try { res.json(await weeklyReport.ask({ week: isDay(b.week) ? b.week : undefined, question: b.question, history: b.history })); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.get('/api/weekly-report/status', auth.requireAdmin, (req, res) => res.json(weeklyReport.status()));
if (client) weeklyReport.start();

// ---------------------------------------------------------------------------
// Lali · Lead Manager: works each admissions rep's leads with them in a 1-1
// Slack channel, proposes ActiveCampaign updates they confirm with a click,
// and sends the 8:30 brief and 6:30pm recap. lib/leadmgr/
// ---------------------------------------------------------------------------
const { loadConfig: loadLeadMgrConfig } = require('./lib/leadmgr/config');
const { createLeadManager } = require('./lib/leadmgr/manager');
const { createSlack } = require('./lib/leadmgr/slack');
const { createBrain } = require('./lib/leadmgr/brain');
const { mountLeadManagerRoutes } = require('./lib/leadmgr/routes');
const leadMgrCfg = loadLeadMgrConfig();
const leadMgr = createLeadManager({
  cfg: { ...leadMgrCfg, acAppUrl: AC_APP_URL || leadMgrCfg.acAppUrl },
  store: createPipelineStore(),
  slack: createSlack({ token: leadMgrCfg.slackToken }),
  brain: createBrain({ callClaude: (args) => callClaude(args) }),
  client, intel: pipelineIntel,
  getRecords: () => cache.records, getLookups: () => lookups, patchRecord,
  calendar: (() => {
    // Reps' calendars through the GA service account (domain-wide delegation, calendar.readonly).
    if (!process.env.GA_BQ_KEY || process.env.LEADMGR_CALENDAR === 'off') return null;
    try { return require('./lib/leadmgr/calendar').createCalendar({ key: process.env.GA_BQ_KEY }); } catch (e) { console.warn('[leadmgr] calendar off:', e.message); return null; }
  })(),
  outreach: (() => {
    // Texts and emails to leads, sent as the rep after they click Send.
    const O = require('./lib/leadmgr/outreach');
    const out = {};
    if (process.env.JUSTCALL_API_KEY && process.env.JUSTCALL_API_SECRET) out.sms = O.createJustCall({ apiKey: process.env.JUSTCALL_API_KEY, apiSecret: process.env.JUSTCALL_API_SECRET });
    if (process.env.GA_BQ_KEY && process.env.LEADMGR_GMAIL === 'on') {
      try { out.email = O.createGmail({ key: process.env.GA_BQ_KEY }); } catch (e) { console.warn('[leadmgr] gmail off:', e.message); }
    }
    console.log(`[leadmgr] outreach: texts ${out.sms ? 'on (JustCall)' : 'off (set JUSTCALL_API_KEY and JUSTCALL_API_SECRET)'} · emails ${out.email ? 'on (Gmail)' : 'off (set LEADMGR_GMAIL=on after adding gmail.send to the delegation)'}`);
    return out;
  })(),
});
mountLeadManagerRoutes(app, { manager: leadMgr, cfg: leadMgrCfg, requireAdmin: auth.requireAdmin });
if (client) leadMgr.start();

app.listen(PORT, () => console.log(`4Geeks AC dashboard listening on :${PORT}`));
