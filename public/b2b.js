'use strict';
/* B2B Pipeline — every organization the outreach agent finds and contacts, in one place:
   what we sent, what they answered, what we replied, meetings, profiles sent (GeekForce),
   proposals (Proposal Studio) and the outcome. The app is the source of truth.
   API: /api/b2b/* (lib/b2b/routes.js). Uses the dashboard globals
   $, $$, esc, icon, api, LANG, showToast, openDrawer, closeDrawers, go and the Hub helpers hubDrawer / hf / hubReadForm. */

const B2_STR = {
  en: {
    act: 'Act now', board: 'Board', all: 'All organizations', search: 'Search company, contact, role…', add: 'Add organization', importSheet: 'Import sheet',
    anyTrack: 'All tracks', anyStage: 'any', anyOwner: 'Anyone', noOwner: 'No owner', mine: 'Mine',
    k_orgs: 'Organizations', k_contacted: 'Contacted', k_replies: 'Replies', k_replyRate: 'reply rate', k_positive: 'Interested', k_meetings: 'Meetings', k_offers: 'Profiles / proposals out', k_won: 'Won', k_approval: 'Waiting for approval', k_unsent: 'approved, not sent',
    stage_prospect: 'Found', stage_drafted: 'Draft to approve', stage_approved: 'Approved, not sent', stage_contacted: 'Contacted', stage_followed_up: 'Followed up', stage_replied: 'Replied', stage_in_conversation: 'In conversation', stage_meeting: 'Meeting', stage_offer_out: 'Profiles / proposal out', stage_won: 'Won', stage_lost: 'Lost', stage_closed: 'Closed',
    offer_talent: 'Profiles sent', offer_other: 'Proposal sent', won_talent: 'Hired',
    track_talent: 'Talent (GeekForce)', track_4ai: '4Ai deployment', track_training: 'Team training', track_partnership: 'Partnership', track_investor: 'Investor',
    kind_company: 'Company', kind_recruiter: 'Recruiter', kind_investor: 'Investor', kind_institution: 'Institution',
    sent_positive: 'Positive', sent_neutral: 'Neutral', sent_negative: 'Negative', sent_unread: 'Unread (X Chat)',
    cr_no_reply: 'No reply', cr_bounced: 'Bounced', cr_no_channel: 'No way to reach', cr_draft_expired: 'Draft never approved', cr_do_not_contact: 'Do not contact', cr_duplicate: 'Duplicate', cr_other: 'Other',
    why_send_profiles: 'They said yes — send profiles', why_book_call: 'They want a call / partnership', why_move_forward: 'Interested — move it forward', why_unread_reply: 'Unread reply in X Chat', why_answer_reply: 'They replied — answer', why_meeting: 'Meeting', why_due: 'Next step due', why_chase_feedback: 'Profiles sent — ask for feedback', why_send_approved: 'Approved but never sent', why_inbound: 'New request from the website — reply today', why_engaged: 'Opened, clicked or visited — follow up now', why_follow_up_due: 'No reply yet — follow-up due',
    ev_form: 'Website form', ev_email_open: 'Opened the email', ev_email_click: 'Clicked a link', ev_site_visit: 'Visited the website', inbound: 'Inbound', opens: 'opens', clicks: 'clicks', visits: 'site visits', engagement: 'Engagement', engNote: 'Opens are a signal, not proof: some mail apps load images automatically. Clicks and visits are reliable.',
    queueEmpty: 'Nothing waiting on us. 🎉', lastTouch: 'last touch', ago: '{n}d ago', today: 'today', open: 'Open', more: '+{n} more', none: '—', closedLost: 'Closed & lost',
    stage: 'Stage', track: 'Track', kind: 'Type', owner: 'Owner', nextStep: 'Next step', nextDue: 'Due', sentiment: 'Their mood', closeReason: 'Why closed', value: 'Deal value (USD)', website: 'Website',
    contact: 'Contact', name: 'Name', title: 'Title', email: 'Email', x: 'X handle', roles: 'What they are hiring / need', location: 'Location', channel: 'Channel', email_ch: 'Email', x_dm: 'X DM',
    links: 'Links', source: 'Where we found them', careers: 'Careers / job post', slack: 'Slack thread', agentNotes: 'Agent notes', fit: 'Why it fits',
    log: 'Log what happened', logType: 'What happened', logText: 'Details (paste their message, what we sent, who joined…)', logAt: 'When', logBtn: 'Log it', save: 'Save', saved: 'Saved', cancel: 'Cancel', del: 'Delete', confirmDel: 'Delete this organization and its history?',
    ev_found: 'Found', ev_drafted: 'Draft posted', ev_approved: 'Approved', ev_contacted: 'First message sent', ev_followed_up: 'Follow-up sent', ev_reply: 'They replied', ev_our_reply: 'We replied', ev_meeting_booked: 'Meeting booked', ev_meeting_held: 'Meeting held', ev_profiles_sent: 'Profiles sent', ev_proposal_sent: 'Proposal sent', ev_interviewing: 'Interviewing our grads', ev_won: 'Won / hired', ev_lost: 'Lost', ev_note: 'Note', ev_stage_change: 'Stage changed', ev_import: 'Imported',
    timeline: 'History', proposal: 'Proposal', createProposal: 'Start a proposal in Proposal Studio', openProposal: 'Open proposal',
    importTitle: 'Import the outreach sheet', importSub: 'In Google Sheets: File → Download → Microsoft Excel (.xlsx), then drop it here. Reads the "Grok Ops" tab (and the contacted rows of "Jobs Tracking"). Safe to run again: nothing is duplicated and anything the team changed here is kept.', importJobs: 'Also import the older Jobs pipeline (contacted rows)', preview: 'Preview', runImport: 'Import', importing: 'Importing… (up to a minute)', importDone: '{c} new · {u} updated · {e} history entries',
    lastImport: 'Last import {d} by {b}', fileWarn: 'Storage: local file (DATABASE_URL is not set, so data is lost on redeploy).', empty: 'No organizations yet. Import the outreach sheet to start.',
    newOrg: 'New organization', orgName: 'Organization name', stageMoved: 'Moved to {s}', owners: 'Team (owners)', ownersSub: 'Comma-separated', page: 'Page {p} of {n}', count: '{n} organizations',
  },
  es: {
    act: 'Actuar ya', board: 'Tablero', all: 'Todas las organizaciones', search: 'Buscar empresa, contacto, rol…', add: 'Añadir organización', importSheet: 'Importar hoja',
    anyTrack: 'Todas las líneas', anyStage: 'todas', anyOwner: 'Cualquiera', noOwner: 'Sin responsable', mine: 'Mías',
    k_orgs: 'Organizaciones', k_contacted: 'Contactadas', k_replies: 'Respuestas', k_replyRate: 'tasa de respuesta', k_positive: 'Interesadas', k_meetings: 'Reuniones', k_offers: 'Perfiles / propuestas enviadas', k_won: 'Ganadas', k_approval: 'Esperando aprobación', k_unsent: 'aprobados, sin enviar',
    stage_prospect: 'Encontrada', stage_drafted: 'Borrador por aprobar', stage_approved: 'Aprobado, sin enviar', stage_contacted: 'Contactada', stage_followed_up: 'Seguimiento enviado', stage_replied: 'Respondió', stage_in_conversation: 'En conversación', stage_meeting: 'Reunión', stage_offer_out: 'Perfiles / propuesta enviada', stage_won: 'Ganada', stage_lost: 'Perdida', stage_closed: 'Cerrada',
    offer_talent: 'Perfiles enviados', offer_other: 'Propuesta enviada', won_talent: 'Contratado',
    track_talent: 'Talento (GeekForce)', track_4ai: 'Despliegue 4Ai', track_training: 'Formación de equipos', track_partnership: 'Alianza', track_investor: 'Inversor',
    kind_company: 'Empresa', kind_recruiter: 'Reclutador', kind_investor: 'Inversor', kind_institution: 'Institución',
    sent_positive: 'Positiva', sent_neutral: 'Neutral', sent_negative: 'Negativa', sent_unread: 'Sin leer (X Chat)',
    cr_no_reply: 'Sin respuesta', cr_bounced: 'Rebotó', cr_no_channel: 'Sin forma de contactar', cr_draft_expired: 'Borrador nunca aprobado', cr_do_not_contact: 'No contactar', cr_duplicate: 'Duplicada', cr_other: 'Otro',
    why_send_profiles: 'Dijeron que sí — enviar perfiles', why_book_call: 'Quieren una llamada / alianza', why_move_forward: 'Interesados — avanzar', why_unread_reply: 'Respuesta sin leer en X Chat', why_answer_reply: 'Respondieron — contestar', why_meeting: 'Reunión', why_due: 'Próximo paso vencido', why_chase_feedback: 'Perfiles enviados — pedir feedback', why_send_approved: 'Aprobado pero nunca enviado', why_inbound: 'Nueva solicitud desde la web — responder hoy', why_engaged: 'Abrió, hizo clic o visitó — hacer seguimiento ya', why_follow_up_due: 'Sin respuesta — toca seguimiento',
    ev_form: 'Formulario web', ev_email_open: 'Abrió el email', ev_email_click: 'Hizo clic en un enlace', ev_site_visit: 'Visitó la web', inbound: 'Entrante', opens: 'aperturas', clicks: 'clics', visits: 'visitas', engagement: 'Interacción', engNote: 'Las aperturas son una señal, no una prueba: algunas apps de correo cargan las imágenes solas. Clics y visitas son fiables.',
    queueEmpty: 'Nada pendiente de nuestro lado. 🎉', lastTouch: 'último contacto', ago: 'hace {n}d', today: 'hoy', open: 'Abrir', more: '+{n} más', none: '—', closedLost: 'Cerradas y perdidas',
    stage: 'Etapa', track: 'Línea', kind: 'Tipo', owner: 'Responsable', nextStep: 'Próximo paso', nextDue: 'Fecha', sentiment: 'Su tono', closeReason: 'Motivo de cierre', value: 'Valor (USD)', website: 'Web',
    contact: 'Contacto', name: 'Nombre', title: 'Cargo', email: 'Email', x: 'Usuario de X', roles: 'Qué buscan / necesitan', location: 'Ubicación', channel: 'Canal', email_ch: 'Email', x_dm: 'DM de X',
    links: 'Enlaces', source: 'Dónde la encontramos', careers: 'Empleo / oferta', slack: 'Hilo de Slack', agentNotes: 'Notas del agente', fit: 'Por qué encaja',
    log: 'Registrar lo que pasó', logType: 'Qué pasó', logText: 'Detalles (pega su mensaje, lo que enviamos, quién asistió…)', logAt: 'Cuándo', logBtn: 'Registrar', save: 'Guardar', saved: 'Guardado', cancel: 'Cancelar', del: 'Eliminar', confirmDel: '¿Eliminar esta organización y su historial?',
    ev_found: 'Encontrada', ev_drafted: 'Borrador publicado', ev_approved: 'Aprobado', ev_contacted: 'Primer mensaje enviado', ev_followed_up: 'Seguimiento enviado', ev_reply: 'Respondieron', ev_our_reply: 'Contestamos', ev_meeting_booked: 'Reunión agendada', ev_meeting_held: 'Reunión hecha', ev_profiles_sent: 'Perfiles enviados', ev_proposal_sent: 'Propuesta enviada', ev_interviewing: 'Entrevistando a nuestros grads', ev_won: 'Ganada / contratado', ev_lost: 'Perdida', ev_note: 'Nota', ev_stage_change: 'Cambio de etapa', ev_import: 'Importado',
    timeline: 'Historial', proposal: 'Propuesta', createProposal: 'Empezar una propuesta en Proposal Studio', openProposal: 'Abrir propuesta',
    importTitle: 'Importar la hoja de outreach', importSub: 'En Google Sheets: Archivo → Descargar → Microsoft Excel (.xlsx) y suéltalo aquí. Lee la pestaña "Grok Ops" (y las filas contactadas de "Jobs Tracking"). Se puede repetir: no duplica nada y respeta lo que el equipo cambió aquí.', importJobs: 'Importar también el pipeline antiguo de Jobs (filas contactadas)', preview: 'Vista previa', runImport: 'Importar', importing: 'Importando… (hasta un minuto)', importDone: '{c} nuevas · {u} actualizadas · {e} entradas de historial',
    lastImport: 'Última importación {d} por {b}', fileWarn: 'Almacenamiento: archivo local (no hay DATABASE_URL, se pierde al redeplegar).', empty: 'Aún no hay organizaciones. Importa la hoja de outreach para empezar.',
    newOrg: 'Nueva organización', orgName: 'Nombre de la organización', stageMoved: 'Movida a {s}', owners: 'Equipo (responsables)', ownersSub: 'Separados por comas', page: 'Página {p} de {n}', count: '{n} organizaciones',
  },
};
const b2 = (k, vars) => { let s = (B2_STR[LANG] || B2_STR.en)[k] ?? B2_STR.en[k] ?? k; if (vars) Object.entries(vars).forEach(([a, v]) => { s = s.split(`{${a}}`).join(v); }); return s; };
const b2Stage = (s, track) => (s === 'offer_out' && track ? b2(track === 'talent' ? 'offer_talent' : 'offer_other') : s === 'won' && track === 'talent' ? b2('won_talent') : b2('stage_' + s));

const B2 = { view: 'act', q: '', track: 'all', owner: 'all', meta: null, orgs: [], queue: [], page: 1, sort: 'last_touch' };
const B2_BOARD = ['drafted', 'approved', 'contacted', 'followed_up', 'replied', 'in_conversation', 'meeting', 'offer_out', 'won'];
const B2_STAGE_CLASS = { replied: 'b2-hot', in_conversation: 'b2-hot', meeting: 'b2-hot', offer_out: 'b2-good', won: 'b2-good', lost: 'b2-bad', closed: 'b2-mute', approved: 'b2-warn', drafted: 'b2-warn' };

async function b2Json(url, opts) {
  const r = await api(url, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}
const b2Days = (d) => { if (!d) return null; return Math.max(0, Math.round((Date.now() - new Date(d + 'T12:00:00').getTime()) / 86400000)); };
const b2Ago = (d) => { const n = b2Days(d); return n === null ? '—' : n === 0 ? b2('today') : b2('ago', { n }); };
const b2Pill = (o) => `<span class="b2-stage ${B2_STAGE_CLASS[o.stage] || ''}">${esc(b2Stage(o.stage, o.track))}</span>`;
const b2Eng = (e) => { if (!e) return ''; const p = [e.opens && `👁 ${e.opens}`, e.clicks && `🔗 ${e.clicks}`, e.visits && `🌐 ${e.visits}`].filter(Boolean); return p.length ? `<span class="b2-eng" title="${esc(`${e.opens || 0} ${b2('opens')} · ${e.clicks || 0} ${b2('clicks')} · ${e.visits || 0} ${b2('visits')}`)}">${p.join(' ')}</span>` : ''; };
const b2Track = (t) => `<span class="b2-track t-${esc(t)}">${esc(b2('track_' + t))}</span>`;

async function renderB2b(el) {
  el.innerHTML = '<div class="panel"><div class="skeleton" style="height:220px"></div></div>';
  try {
    const [meta, data] = await Promise.all([b2Json('/api/b2b/meta'), b2Json('/api/b2b/orgs')]);
    B2.meta = meta; B2.orgs = data.orgs; B2.queue = data.queue;
    b2Draw(el);
    const deep = new URLSearchParams(location.search).get('org');
    if (deep && B2.orgs.some((o) => o.id === deep)) b2Open(el, deep);
  } catch (e) { el.innerHTML = `<div class="panel state-card">${icon('alert')}<p>${esc(e.message)}</p></div>`; }
}
window.renderB2b = renderB2b;
async function b2Reload(el) { const d = await b2Json('/api/b2b/orgs'); B2.orgs = d.orgs; B2.queue = d.queue; b2Draw(el); }

function b2Filtered() {
  const q = B2.q.trim().toLowerCase();
  return B2.orgs.filter((o) => (B2.track === 'all' || o.track === B2.track)
    && (B2.owner === 'all' || (B2.owner === '' ? !o.owner : o.owner === B2.owner))
    && (!q || [o.name, o.contact.name, o.contact.title, o.roles, o.location, o.next_step].join(' ').toLowerCase().includes(q)));
}

function b2Kpis(rows) {
  const n = (f) => rows.filter(f).length;
  const reached = ['contacted', 'followed_up', 'replied', 'in_conversation', 'meeting', 'offer_out', 'won', 'lost'];
  const contacted = n((o) => reached.includes(o.stage) || (o.stage === 'closed' && o.close_reason === 'no_reply'));
  const replies = n((o) => ['replied', 'in_conversation', 'meeting', 'offer_out', 'won', 'lost'].includes(o.stage));
  const positive = n((o) => ['in_conversation', 'meeting', 'offer_out', 'won'].includes(o.stage));
  const pct = contacted ? Math.round((100 * replies) / contacted) : 0;
  return `<div class="kpis hub-kpis b2-kpis">
    <div class="kpi"><div class="k-lbl">${icon('briefcase')}${esc(b2('k_orgs'))}</div><div class="k-val">${rows.length.toLocaleString()}</div><div class="k-sub">${esc(b2('k_contacted'))}: ${contacted.toLocaleString()}</div></div>
    <div class="kpi hl-blue"><div class="k-lbl">${icon('chat')}${esc(b2('k_replies'))}</div><div class="k-val">${replies}</div><div class="k-sub">${pct}% ${esc(b2('k_replyRate'))}</div></div>
    <div class="kpi"><div class="k-lbl">${icon('star')}${esc(b2('k_positive'))}</div><div class="k-val">${positive}</div><div class="k-sub">${esc(b2('k_meetings'))}: ${n((o) => o.stage === 'meeting')}</div></div>
    <div class="kpi"><div class="k-lbl">${icon('send')}${esc(b2('k_offers'))}</div><div class="k-val">${n((o) => o.stage === 'offer_out')}</div><div class="k-sub">${esc(b2('k_won'))}: ${n((o) => o.stage === 'won')}</div></div>
    <div class="kpi"><div class="k-lbl">${icon('clock')}${esc(b2('k_approval'))}</div><div class="k-val">${n((o) => o.stage === 'drafted')}</div><div class="k-sub">${n((o) => o.stage === 'approved')} ${esc(b2('k_unsent'))}</div></div>
  </div>`;
}

function b2Draw(el) {
  const m = B2.meta; const rows = b2Filtered();
  const seg = (key, opts, cur) => `<div class="seg seg-sm" data-seg="${key}">${opts.map(([v, l]) => `<button data-v="${esc(v)}" class="${v === cur ? 'active' : ''}">${esc(l)}</button>`).join('')}</div>`;
  const li = m.last_import;
  el.innerHTML = `
    ${m.storage === 'file' ? `<div class="ps-warn">${icon('alert')}<span>${esc(b2('fileWarn'))}</span></div>` : ''}
    ${b2Kpis(rows)}
    <div class="hub-toolbar">
      ${seg('view', [['act', `${b2('act')} · ${B2.queue.filter((x) => rows.some((o) => o.id === x.id)).length}`], ['board', b2('board')], ['all', b2('all')]], B2.view)}
      <select class="ps-select" data-sel="track"><option value="all">${esc(b2('anyTrack'))}</option>${m.tracks.map((t) => `<option value="${t}" ${B2.track === t ? 'selected' : ''}>${esc(b2('track_' + t))}</option>`).join('')}</select>
      <select class="ps-select" data-sel="owner"><option value="all">${esc(b2('owner'))}: ${esc(b2('anyOwner'))}</option><option value="" ${B2.owner === '' ? 'selected' : ''}>${esc(b2('noOwner'))}</option>${m.owners.map((t) => `<option value="${esc(t)}" ${B2.owner === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
      <div class="fb-search b2-search">${icon('search')}<input type="search" id="b2-q" placeholder="${esc(b2('search'))}" value="${esc(B2.q)}"></div>
      <span class="hub-spacer"></span>
      ${li ? `<span class="muted hub-small">${esc(b2('lastImport', { d: new Date(li.at).toLocaleDateString(), b: li.by }))}</span>` : ''}
      <button class="btn ghost sm" id="b2-import">${icon('upload')}${esc(b2('importSheet'))}</button>
      <button class="btn primary sm" id="b2-add">${icon('briefcase')}${esc(b2('add'))}</button>
    </div>
    <div id="b2-body"></div>`;
  const body = $('#b2-body', el);
  if (!B2.orgs.length) body.innerHTML = `<div class="panel state-card">${icon('inbox')}<p>${esc(b2('empty'))}</p></div>`;
  else if (B2.view === 'board') b2Board(body, rows);
  else if (B2.view === 'all') b2Table(body, rows);
  else b2Act(body, rows);

  $$('[data-seg] button', el).forEach((b) => b.addEventListener('click', () => { B2[b.closest('[data-seg]').dataset.seg] = b.dataset.v; B2.page = 1; b2Draw(el); }));
  $$('[data-sel]', el).forEach((s) => s.addEventListener('change', () => { B2[s.dataset.sel] = s.value; B2.page = 1; b2Draw(el); }));
  let t; $('#b2-q', el).addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { B2.q = e.target.value; B2.page = 1; const pos = e.target.selectionStart; b2Draw(el); const i = $('#b2-q', el); i.focus(); i.setSelectionRange(pos, pos); }, 250); });
  $('#b2-import', el).addEventListener('click', () => b2ImportDrawer(el));
  $('#b2-add', el).addEventListener('click', () => b2NewDrawer(el));
  $$('[data-org]', el).forEach((c) => c.addEventListener('click', (e) => { if (e.target.closest('select,button.b2-q-btn')) return; b2Open(el, c.dataset.org); }));
  $$('select[data-owner-for]', el).forEach((s) => s.addEventListener('change', async () => {
    try { await b2Json(`/api/b2b/orgs/${s.dataset.ownerFor}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ owner: s.value }) }); const o = B2.orgs.find((x) => x.id === s.dataset.ownerFor); if (o) o.owner = s.value; showToast(b2('saved')); } catch (e) { showToast(e.message); }
  }));
}

function b2OwnerSelect(o) {
  return `<select class="ps-select b2-owner" data-owner-for="${o.id}"><option value="">${esc(b2('noOwner'))}</option>${B2.meta.owners.map((x) => `<option ${o.owner === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>`;
}

function b2Act(body, rows) {
  const ids = new Set(rows.map((o) => o.id)); const by = Object.fromEntries(B2.orgs.map((o) => [o.id, o]));
  const items = B2.queue.filter((x) => ids.has(x.id));
  if (!items.length) { body.innerHTML = `<div class="panel state-card">${icon('check')}<p>${esc(b2('queueEmpty'))}</p></div>`; return; }
  const groups = {}; items.forEach((x) => (groups[x.why] = groups[x.why] || []).push(by[x.id]));
  const order = ['inbound', 'send_profiles', 'book_call', 'move_forward', 'engaged', 'answer_reply', 'unread_reply', 'meeting', 'due', 'chase_feedback', 'send_approved', 'follow_up_due'];
  body.innerHTML = order.filter((w) => groups[w]).map((w) => `
    <div class="panel b2-group"><div class="panel-head"><h3>${esc(b2('why_' + w))} <span class="count-tag">${groups[w].length}</span></h3></div>
      <div class="b2-cards">${groups[w].map((o) => `
        <div class="b2-card" data-org="${o.id}">
          <div class="b2-card-top"><b class="b2-name">${esc(o.name)}</b>${b2Pill(o)}</div>
          <div class="b2-card-sub">${o.inbound ? `<span class="b2-stage b2-hot">${esc(b2('inbound'))}</span>` : ''}${b2Track(o.track)}${b2Eng(o.eng)}${o.contact.name ? `<span>${icon('user')}${esc(o.contact.name)}${o.contact.title ? ` · ${esc(o.contact.title)}` : ''}</span>` : ''}</div>
          ${o.next_step ? `<div class="b2-next">${icon('flag')}<span>${esc(o.next_step)}</span></div>` : ''}
          <div class="b2-card-foot"><span class="muted">${icon('clock')}${esc(b2('lastTouch'))} ${esc(b2Ago(o.last_touch_at))}${o.next_due ? ` · ${esc(b2('nextDue'))} ${esc(o.next_due)}` : ''}</span>${b2OwnerSelect(o)}</div>
        </div>`).join('')}</div></div>`).join('');
}

function b2Board(body, rows) {
  const MAX = 40;
  const col = (s) => { const list = rows.filter((o) => o.stage === s).sort((a, b) => String(b.last_touch_at).localeCompare(String(a.last_touch_at)));
    return `<div class="b2-col"><div class="b2-col-h">${esc(b2('stage_' + s))}<span class="count-tag">${list.length}</span></div>
      ${list.slice(0, MAX).map((o) => `<div class="b2-mini" data-org="${o.id}"><b>${esc(o.name)} ${b2Eng(o.eng)}</b><span class="muted">${esc(b2('track_' + o.track))} · ${esc(b2Ago(o.last_touch_at))}${o.owner ? ` · ${esc(o.owner)}` : ''}</span></div>`).join('')}
      ${list.length > MAX ? `<div class="b2-more" data-more="${s}">${esc(b2('more', { n: list.length - MAX }))}</div>` : ''}</div>`; };
  const exits = {}; rows.filter((o) => ['lost', 'closed'].includes(o.stage)).forEach((o) => { const k = o.stage === 'lost' ? 'stage_lost' : 'cr_' + (o.close_reason || 'other'); exits[k] = (exits[k] || 0) + 1; });
  body.innerHTML = `<div class="b2-board">${['prospect', ...B2_BOARD].map(col).join('')}</div>
    <div class="panel b2-exits"><b>${esc(b2('closedLost'))}:</b> ${Object.entries(exits).map(([k, v]) => `<span class="badge b-other">${esc(b2(k))} · ${v}</span>`).join(' ') || '—'}</div>`;
  $$('[data-more]', body).forEach((b) => b.addEventListener('click', () => { B2.view = 'all'; B2.q = ''; B2.stageFilter = b.dataset.more; b2Draw(body.closest('.view')); }));
}

function b2Table(body, rows) {
  const SZ = 100;
  let list = rows.slice();
  if (B2.stageFilter) list = list.filter((o) => o.stage === B2.stageFilter);
  list.sort((a, b) => String(b.last_touch_at || '').localeCompare(String(a.last_touch_at || '')));
  const pages = Math.max(1, Math.ceil(list.length / SZ)); B2.page = Math.min(B2.page, pages);
  const slice = list.slice((B2.page - 1) * SZ, B2.page * SZ);
  body.innerHTML = `<div class="panel">
    <div class="panel-head"><h3>${esc(b2('count', { n: list.length.toLocaleString() }))}${B2.stageFilter ? ` · ${esc(b2('stage_' + B2.stageFilter))} <button class="btn ghost sm" id="b2-clear-stage">${icon('x')}</button>` : ''}</h3>
      <select class="ps-select" id="b2-stage-f"><option value="">${esc(b2('stage'))}: ${esc(b2('anyStage'))}</option>${B2.meta.stages.map((s) => `<option value="${s}" ${B2.stageFilter === s ? 'selected' : ''}>${esc(b2('stage_' + s))}</option>`).join('')}</select></div>
    <div class="tablewrap"><table class="b2-table"><thead><tr><th>${esc(b2('name'))}</th><th>${esc(b2('track'))}</th><th>${esc(b2('stage'))}</th><th>${esc(b2('contact'))}</th><th>${esc(b2('owner'))}</th><th>${esc(b2('lastTouch'))}</th><th>${esc(b2('nextStep'))}</th></tr></thead>
    <tbody>${slice.map((o) => `<tr class="clickable" data-org="${o.id}"><td><b>${esc(o.name)}</b> ${b2Eng(o.eng)}<div class="muted hub-small">${esc(o.roles)}</div></td><td>${esc(b2('track_' + o.track))}</td><td>${b2Pill(o)}${o.stage === 'closed' && o.close_reason ? `<div class="muted hub-small">${esc(b2('cr_' + o.close_reason))}</div>` : ''}</td><td>${esc(o.contact.name || '—')}<div class="muted hub-small">${esc(o.contact.title)}</div></td><td>${esc(o.owner || '—')}</td><td>${esc(b2Ago(o.last_touch_at))}</td><td class="hub-wrap">${esc(o.next_step || '')}</td></tr>`).join('')}</tbody></table></div>
    ${pages > 1 ? `<div class="pager"><button class="btn ghost sm" id="b2-prev" ${B2.page <= 1 ? 'disabled' : ''}>‹</button><span>${esc(b2('page', { p: B2.page, n: pages }))}</span><button class="btn ghost sm" id="b2-next" ${B2.page >= pages ? 'disabled' : ''}>›</button></div>` : ''}
  </div>`;
  const el = body.closest('.view');
  $('#b2-stage-f', body).addEventListener('change', (e) => { B2.stageFilter = e.target.value; B2.page = 1; b2Draw(el); });
  if ($('#b2-clear-stage', body)) $('#b2-clear-stage', body).addEventListener('click', () => { B2.stageFilter = ''; b2Draw(el); });
  if ($('#b2-prev', body)) $('#b2-prev', body).addEventListener('click', () => { B2.page--; b2Draw(el); });
  if ($('#b2-next', body)) $('#b2-next', body).addEventListener('click', () => { B2.page++; b2Draw(el); });
}

// ---------------- one organization ----------------
async function b2Open(el, id) {
  let d;
  try { d = await b2Json(`/api/b2b/orgs/${id}`); } catch (e) { showToast(e.message); return; }
  const o = d.org; const m = B2.meta; const c = o.contact || {}; const L = o.links || {};
  const opt = (list, pre) => list.map((x) => [x, b2(pre + x)]);
  const link = (label, url) => (url ? `<a class="b2-link" href="${esc(/^https?:/.test(url) ? url : 'https://' + url)}" target="_blank" rel="noopener">${icon('external')}${esc(label)}</a>` : '');
  const quick = ['reply', 'our_reply', 'meeting_booked', 'meeting_held', o.track === 'talent' ? 'profiles_sent' : 'proposal_sent', 'won', 'lost', 'note'];
  const dr = hubDrawer(`<div class="dr-head"><div class="dr-titles"><h2>${esc(o.name)}</h2><div class="lead-meta">${b2Pill(o)}${b2Track(o.track)}<span class="badge b-other">${esc(b2('kind_' + (o.kind || 'company')))}</span>${o.website ? link(o.website.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''), o.website) : ''}</div></div><button class="icon-btn" data-close>${icon('x')}</button></div>
  <div class="dr-body hub-form" id="b2-form">
    ${o.eng ? `<div class="b2-engbox"><b>${esc(b2('engagement'))}</b><span>👁 ${o.eng.opens || 0} ${esc(b2('opens'))}</span><span>🔗 ${o.eng.clicks || 0} ${esc(b2('clicks'))}</span><span>🌐 ${o.eng.visits || 0} ${esc(b2('visits'))}</span><small class="muted">${esc(b2('engNote'))}</small></div>` : ''}
    <div class="b2-log panel-inset">
      <div class="b2-sec-h">${icon('note')}${esc(b2('log'))}</div>
      <div class="b2-quick">${quick.map((q) => `<button class="btn ghost sm" data-quick="${q}">${esc(b2('ev_' + q))}</button>`).join('')}</div>
      <div class="hub-grid" id="b2-log-form" hidden>
        ${hf('type', b2('logType'), 'note', { opts: m.event_types.filter((x) => !['stage_change', 'import', 'found', 'form', 'email_open', 'email_click', 'site_visit'].includes(x)).map((x) => [x, b2('ev_' + x)]) })}
        ${hf('at', b2('logAt'), new Date().toISOString().slice(0, 10), { type: 'date' })}
        <div class="hub-f full" id="b2-sent-wrap" hidden>${hf('sentiment', b2('sentiment'), 'positive', { opts: opt(m.sentiments, 'sent_') })}</div>
        ${hf('text', b2('logText'), '', { rows: 4, full: true })}
        ${hf('next_step', b2('nextStep'), o.next_step || '', { full: true })}
        <div class="hub-f full b2-right"><button class="btn primary sm" id="b2-log-go">${icon('check')}${esc(b2('logBtn'))}</button></div>
      </div>
    </div>
    <div class="b2-sec-h">${icon('target')}${esc(b2('stage'))} & ${esc(b2('nextStep'))}</div>
    <div class="hub-grid" id="b2-edit">
      ${hf('stage', b2('stage'), o.stage, { opts: m.stages.map((s) => [s, b2Stage(s, o.track)]) })}
      ${hf('owner', b2('owner'), o.owner || '', { opts: [['', b2('noOwner')], ...m.owners.map((x) => [x, x])] })}
      ${hf('next_step', b2('nextStep'), o.next_step || '', { full: true, rows: 2 })}
      ${hf('next_due', b2('nextDue'), o.next_due || '', { type: 'date' })}
      ${hf('sentiment', b2('sentiment'), o.sentiment || '', { opts: [['', '—'], ...opt(m.sentiments, 'sent_')] })}
      ${hf('track', b2('track'), o.track, { opts: opt(m.tracks, 'track_') })}
      ${hf('kind', b2('kind'), o.kind || 'company', { opts: opt(m.kinds, 'kind_') })}
      ${o.stage === 'closed' ? hf('close_reason', b2('closeReason'), o.close_reason || '', { opts: [['', '—'], ...opt(m.close_reasons, 'cr_')] }) : ''}
      ${o.track !== 'talent' ? hf('value', b2('value'), o.value || '', { type: 'number' }) : ''}
    </div>
    <div class="b2-sec-h">${icon('user')}${esc(b2('contact'))}</div>
    <div class="hub-grid">
      ${hf('contact.name', b2('name'), c.name)}${hf('contact.title', b2('title'), c.title)}
      ${hf('contact.email', b2('email'), c.email)}${hf('contact.x', b2('x'), c.x)}
      ${hf('website', b2('website'), o.website)}${hf('location', b2('location'), o.location)}
      ${hf('roles', b2('roles'), o.roles, { rows: 2, full: true })}
    </div>
    ${c.emails && c.emails !== c.email ? `<div class="muted hub-small">${esc(c.emails)}</div>` : ''}
    <div class="b2-links">${link(b2('source'), L.source)}${link(b2('careers'), L.careers)}${(L.slack || []).map((s, i) => link(`${b2('slack')}${L.slack.length > 1 ? ' ' + (i + 1) : ''}`, s)).join('')}</div>
    ${o.track !== 'talent' || o.proposal_id ? `<div class="b2-sec-h">${icon('briefcase')}${esc(b2('proposal'))}</div><div>${o.proposal_id ? `<button class="btn ghost sm" id="b2-open-prop">${icon('external')}${esc(b2('openProposal'))}</button>` : `<button class="btn ghost sm" id="b2-new-prop">${icon('sparkle')}${esc(b2('createProposal'))}</button>`}</div>` : ''}
    <div class="b2-sec-h">${icon('clock')}${esc(b2('timeline'))}</div>
    <div class="b2-tl">${d.events.slice().reverse().map((e) => `<div class="b2-ev ev-${esc(e.type)}"><div class="b2-ev-h"><b>${esc(e.type === 'stage_change' ? b2('stageMoved', { s: b2Stage(e.to, o.track) }) : b2('ev_' + e.type))}</b>${e.sentiment ? `<span class="b2-stage">${esc(b2('sent_' + e.sentiment))}</span>` : ''}<span class="muted">${esc(new Date(e.at).toLocaleDateString(LANG === 'es' ? 'es-ES' : 'en-US', { day: 'numeric', month: 'short', year: 'numeric' }))} · ${esc(e.by || '')}</span></div>${e.text ? `<div class="b2-ev-t">${esc(e.text)}</div>` : ''}${e.slack ? link(b2('slack'), e.slack) : ''}</div>`).join('')}</div>
    ${o.fit_notes ? `<details class="b2-details"><summary>${esc(b2('fit'))}</summary><div class="b2-ev-t">${esc(o.fit_notes)}</div></details>` : ''}
    ${o.agent_notes ? `<details class="b2-details"><summary>${esc(b2('agentNotes'))} · ${esc(o.agent_status || '')}</summary><div class="b2-ev-t">${esc(o.agent_notes)}</div></details>` : ''}
  </div>
  <div class="dr-foot">${window.__isAdmin ? `<button class="btn ghost sm" id="b2-del">${icon('x')}${esc(b2('del'))}</button>` : '<span></span>'}<div class="ps-actions" style="margin:0"><button class="btn ghost" data-close>${esc(b2('cancel'))}</button><button class="btn primary" id="b2-save">${icon('check')}${esc(b2('save'))}</button></div></div>`);

  const logForm = $('#b2-log-form', dr);
  const syncSent = () => { $('#b2-sent-wrap', dr).hidden = $('[data-f="type"]', logForm).value !== 'reply'; };
  $$('[data-quick]', dr).forEach((b) => b.addEventListener('click', () => { logForm.hidden = false; $('[data-f="type"]', logForm).value = b.dataset.quick; syncSent(); $('[data-f="text"]', logForm).focus(); }));
  $('[data-f="type"]', logForm).addEventListener('change', syncSent);
  $('#b2-log-go', dr).addEventListener('click', async () => {
    const f = hubReadForm(logForm);
    if (f.type !== 'reply') delete f.sentiment;
    if (f.next_step === (o.next_step || '')) delete f.next_step;
    try { await b2Json(`/api/b2b/orgs/${o.id}/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(f) }); showToast(b2('saved')); await b2Reload(el); b2Open(el, o.id); } catch (e) { showToast(e.message); }
  });
  $('#b2-save', dr).addEventListener('click', async () => {
    const f = hubReadForm($('#b2-form', dr));
    delete f.type; delete f.at; delete f.text;
    // the log form shares field names: keep only the edit block's values
    Object.assign(f, hubReadForm($('#b2-edit', dr)));
    try { await b2Json(`/api/b2b/orgs/${o.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(f) }); showToast(b2('saved')); closeDrawers(); await b2Reload(el); } catch (e) { showToast(e.message); }
  });
  if ($('#b2-del', dr)) $('#b2-del', dr).addEventListener('click', async () => { if (!confirm(b2('confirmDel'))) return; await b2Json(`/api/b2b/orgs/${o.id}`, { method: 'DELETE' }); closeDrawers(); b2Reload(el); });
  if ($('#b2-open-prop', dr)) $('#b2-open-prop', dr).addEventListener('click', () => { closeDrawers(); window.openProposal(o.proposal_id); });
  if ($('#b2-new-prop', dr)) $('#b2-new-prop', dr).addEventListener('click', async () => {
    try {
      const context = [o.roles && `What they need: ${o.roles}`, o.fit_notes && `Why it fits: ${o.fit_notes}`, c.name && `Contact: ${c.name}${c.title ? `, ${c.title}` : ''}`, o.location && `Location: ${o.location}`].filter(Boolean).join('\n');
      const p = await b2Json('/api/proposals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client: o.name, country: 'USA', language: 'en', currency: 'USD', intake: { context, contact_name: c.name || '', contact_title: c.title || '' } }) });
      await b2Json(`/api/b2b/orgs/${o.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proposal_id: p.id }) });
      await b2Json(`/api/b2b/orgs/${o.id}/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'note', text: `Proposal started in Proposal Studio` }) });
      closeDrawers(); window.openProposal(p.id);
    } catch (e) { showToast(e.message); }
  });
}

function b2NewDrawer(el) {
  const m = B2.meta;
  const dr = hubDrawer(`<div class="dr-head"><div class="dr-titles"><h2>${esc(b2('newOrg'))}</h2></div><button class="icon-btn" data-close>${icon('x')}</button></div>
  <div class="dr-body hub-form"><div class="hub-grid" id="b2-new">
    ${hf('name', b2('orgName'), '', { full: true })}
    ${hf('track', b2('track'), 'talent', { opts: m.tracks.map((t) => [t, b2('track_' + t)]) })}
    ${hf('stage', b2('stage'), 'prospect', { opts: m.stages.map((s) => [s, b2('stage_' + s)]) })}
    ${hf('contact.name', b2('name'), '')}${hf('contact.title', b2('title'), '')}
    ${hf('contact.email', b2('email'), '')}${hf('website', b2('website'), '')}
    ${hf('owner', b2('owner'), '', { opts: [['', b2('noOwner')], ...m.owners.map((x) => [x, x])] })}
    ${hf('next_step', b2('nextStep'), '', { full: true })}
  </div>
  <div class="b2-sec-h">${icon('user')}${esc(b2('owners'))}</div>
  <label class="hub-f full"><span>${esc(b2('ownersSub'))}</span><input type="text" id="b2-owners" value="${esc(m.owners.join(', '))}"></label>
  </div>
  <div class="dr-foot"><span></span><div class="ps-actions" style="margin:0"><button class="btn ghost" data-close>${esc(b2('cancel'))}</button><button class="btn primary" id="b2-create">${icon('check')}${esc(b2('save'))}</button></div></div>`);
  $('#b2-create', dr).addEventListener('click', async () => {
    try {
      const owners = $('#b2-owners', dr).value.split(',').map((x) => x.trim()).filter(Boolean);
      if (owners.join(',') !== m.owners.join(',')) B2.meta.owners = (await b2Json('/api/b2b/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ owners }) })).owners;
      const f = hubReadForm($('#b2-new', dr));
      if (f.name) { const o = await b2Json('/api/b2b/orgs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(f) }); closeDrawers(); await b2Reload(el); b2Open(el, o.id); } else { closeDrawers(); b2Draw(el); }
    } catch (e) { showToast(e.message); }
  });
}

function b2ImportDrawer(el) {
  let file = null;
  const dr = hubDrawer(`<div class="dr-head"><div class="dr-titles"><h2>${esc(b2('importTitle'))}</h2></div><button class="icon-btn" data-close>${icon('x')}</button></div>
  <div class="dr-body"><p class="muted">${esc(b2('importSub'))}</p>
    <label class="upload-zone b2-drop" id="b2-drop">${icon('upload')}<span id="b2-file">.xlsx / .csv</span><input type="file" id="b2-input" accept=".xlsx,.csv" hidden></label>
    <label class="b2-check"><input type="checkbox" id="b2-jobs" checked> ${esc(b2('importJobs'))}</label>
    <div id="b2-imp-out"></div></div>
  <div class="dr-foot"><span></span><div class="ps-actions" style="margin:0"><button class="btn ghost" id="b2-preview" disabled>${esc(b2('preview'))}</button><button class="btn primary" id="b2-run" disabled>${icon('upload')}${esc(b2('runImport'))}</button></div></div>`);
  const pick = (f) => { file = f; $('#b2-file', dr).textContent = f ? `${f.name} · ${(f.size / 1048576).toFixed(1)} MB` : '.xlsx / .csv'; $('#b2-preview', dr).disabled = $('#b2-run', dr).disabled = !f; };
  $('#b2-input', dr).addEventListener('change', (e) => pick(e.target.files[0]));
  const drop = $('#b2-drop', dr);
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); pick(e.dataTransfer.files[0]); });
  const run = async (dry) => {
    const out = $('#b2-imp-out', dr); out.innerHTML = `<p class="muted"><span class="spinner"></span> ${esc(b2('importing'))}</p>`;
    $('#b2-run', dr).disabled = $('#b2-preview', dr).disabled = true;
    try {
      const qs = `?dry=${dry ? 1 : 0}&jobs=${$('#b2-jobs', dr).checked ? 1 : 0}`;
      const s = await b2Json('/api/b2b/import' + qs, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: await file.arrayBuffer() });
      out.innerHTML = `<div class="panel-inset b2-imp-sum">
        ${dry ? '' : `<p><b>${esc(b2('importDone', { c: s.created, u: s.updated, e: s.events }))}</b></p>`}
        <p>${esc(b2('count', { n: s.organizations }))} · ${Object.entries(s.by_track).map(([k, v]) => `${esc(b2('track_' + k))} ${v}`).join(' · ')}</p>
        <div class="b2-stage-list">${B2.meta.stages.filter((x) => s.by_stage[x]).map((x) => `<span class="badge b-other">${esc(b2('stage_' + x))} · ${s.by_stage[x]}</span>`).join(' ')}</div></div>`;
      if (!dry) { await b2Reload(el); B2.meta = await b2Json('/api/b2b/meta'); }
    } catch (e) { out.innerHTML = `<div class="ps-warn">${icon('alert')}<span>${esc(e.message)}</span></div>`; }
    $('#b2-run', dr).disabled = $('#b2-preview', dr).disabled = !file;
  };
  $('#b2-preview', dr).addEventListener('click', () => run(true));
  $('#b2-run', dr).addEventListener('click', () => run(false));
}
