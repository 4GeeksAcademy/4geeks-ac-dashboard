'use strict';
/* Campaign Studio — graphics, carousels, animated videos and edits of our own
   footage, designed by Claude inside the 4Geeks brand system.
   Every piece keeps its history: feedback creates a new version from the
   current one (never from scratch), text can be edited by hand, any version can
   be restored, and approved pieces + "remember" feedback teach future designs.
   API: /api/studio/* (lib/studio/routes.js). Uses the dashboard globals
   $, $$, esc, icon, api, LANG, showToast. */

const ST_STR = {
  en: {
    projects: 'Projects', assets: 'Assets', learnings: 'Learnings', newPiece: 'Create something', search: 'Search projects',
    all: 'All', empty: 'Nothing here yet. Create your first piece: a graphic, a carousel, an animated video, or an edit of a video you recorded.',
    whatNeed: 'What do you need?', graphic: 'Graphic', carousel: 'Carousel', motion: 'Animated video', footage: 'Edit our video',
    graphicSub: 'Ads, posts, banners, covers', carouselSub: '5-8 slides that tell a story', motionSub: 'Motion graphics, 10-20 s', footageSub: 'Hook, captions, titles, end card',
    title: 'Name (optional)', market: 'Market & language', channels: 'Where it will run', format: 'Format', brief: 'What do you want? Describe it like you would to a designer',
    briefPh: 'e.g. Ad for AI Engineering in the USA for career changers. Push the free Foundation Sprint, starts every 2 weeks. Energetic, show real students.',
    exact: 'Exact text to use word for word (optional)', exactPh: 'If you already have the headline or copy, paste it here and Claude keeps it exactly',
    program: 'Program / offer', offer: 'Promo (only if real)', cta: 'Call to action', url: 'Link to show', look: 'Look', surprise: 'Surprise me (a different look per option)',
    options: 'Options', slides: 'Slides', seconds: 'Seconds', refs: 'References (optional)', refsSub: 'Pick images Claude should take inspiration from — a post you like, a competitor ad, a layout.',
    uploadVideo: 'Upload the video', uploading: 'Uploading… {p}%', trim: 'Trim', from: 'From (s)', to: 'To (s)', fit: 'Reframe', crop: 'Crop to fill', fill: 'Fit with blurred background',
    transcript: 'What is said (paste the transcript or the key lines, with times if you have them)', transcriptPh: '0:00 Most people think AI will replace them…\n0:04 …', speaker: 'Speaker name and role (for the lower third)', captions: 'Add captions',
    generate: 'Design it', generating: 'Claude is designing… (about a minute per option)', cancel: 'Cancel', back: 'All projects',
    status: 'Status', draft: 'Draft', review: 'In review', approved: 'Approved', published: 'Published', archived: 'Archived',
    moreOptions: 'More options', comments: 'Comments', commentPh: 'Leave a note for the team…', send: 'Send',
    feedback: 'What should change?', feedbackPh: 'e.g. bigger headline, use the rooftop photo, make the CTA yellow, Spanish from Spain, less text on slide 3…',
    thisPage: 'Only this slide', remember: 'Remember this for future designs', apply: 'Apply', versions: 'Versions', viewing: 'Viewing v{n}', restore: 'Restore this version', current: 'current',
    editText: 'Edit text', saveText: 'Save text', variation: 'Variation', adapt: 'Other sizes', adaptGo: 'Adapt', export: 'Export', exporting: 'Rendering…', approve: 'We like it', approvedTip: 'Approved designs teach future designs', fav: 'Favorite', del: 'Delete', confirmDel: 'Delete this? It cannot be undone.',
    downloads: 'Downloads', copy: 'Copy for the post / ad', copied: 'Copied', noCopy: 'No copy yet. Ask for it in the feedback ("write the captions").', play: 'Play', pause: 'Pause', page: 'Slide', scene: 'Scene',
    error: 'Something went wrong', retry: 'Try again', layers: 'Overlay layers', endCard: 'End card', layerTimes: 'Timing (seconds)', saveLayers: 'Save timing', start: 'Start', end: 'End',
    upload: 'Upload', uploadSub: 'Photos, faces, events, screenshots and videos the team can use. Describe each so Claude knows when to use it.', describe: 'Describe it (who / what / where)', builtIn: 'Built-in 4Geeks photos',
    rulesTitle: 'Team rules', rulesSub: 'Claude follows these in every new design and revision. Tick "Remember" when you give feedback and the rule is added here automatically.', addRule: 'Add rule', rulePh: 'e.g. Never put text over faces', playbook: 'Playbook — what works for us', playbookPh: 'e.g. Carousels with student stories get 3× saves. Real photos beat illustrations on Meta. Spanish posts: tú, never usted.', save: 'Save', saved: 'Saved',
    noAI: 'Claude is not configured (ANTHROPIC_API_KEY).', noRender: 'The renderer is not installed yet, so PNG/MP4 export is off. Previews still work.', noVolume: 'Exports and uploads are stored on the server disk without a volume (STUDIO_DIR), so they are lost on redeploy.',
    by: 'by', optionsN: '{n} options', slackNote: 'Need something quick? /campaign in Slack still works.', pickFormats: 'Pick the sizes', dur: 'Duration (s)', busy: 'Working…', open: 'Open',
  },
  es: {
    projects: 'Proyectos', assets: 'Recursos', learnings: 'Aprendizajes', newPiece: 'Crear algo', search: 'Buscar proyectos',
    all: 'Todos', empty: 'Aún no hay nada. Crea tu primera pieza: un gráfico, un carrusel, un vídeo animado o una edición de un vídeo que grabaste.',
    whatNeed: '¿Qué necesitas?', graphic: 'Gráfico', carousel: 'Carrusel', motion: 'Vídeo animado', footage: 'Editar nuestro vídeo',
    graphicSub: 'Ads, posts, banners, portadas', carouselSub: '5-8 slides que cuentan una historia', motionSub: 'Motion graphics, 10-20 s', footageSub: 'Hook, subtítulos, títulos, cierre',
    title: 'Nombre (opcional)', market: 'Mercado e idioma', channels: 'Dónde se publicará', format: 'Formato', brief: '¿Qué quieres? Descríbelo como se lo contarías a un diseñador',
    briefPh: 'p. ej. Ad de AI Engineering en España para gente que quiere cambiar de carrera. Empuja el Foundation Sprint gratis. Con energía y alumnos reales.',
    exact: 'Texto exacto a usar tal cual (opcional)', exactPh: 'Si ya tienes el titular o el copy, pégalo aquí y Claude lo mantiene exacto',
    program: 'Programa / oferta', offer: 'Promo (solo si es real)', cta: 'Llamada a la acción', url: 'Enlace a mostrar', look: 'Estilo', surprise: 'Sorpréndeme (un estilo distinto por opción)',
    options: 'Opciones', slides: 'Slides', seconds: 'Segundos', refs: 'Referencias (opcional)', refsSub: 'Elige imágenes en las que Claude debe inspirarse: un post que te gusta, un ad de la competencia, un layout.',
    uploadVideo: 'Sube el vídeo', uploading: 'Subiendo… {p}%', trim: 'Recortar', from: 'Desde (s)', to: 'Hasta (s)', fit: 'Encuadre', crop: 'Recortar para llenar', fill: 'Encajar con fondo difuminado',
    transcript: 'Qué se dice (pega la transcripción o las frases clave, con tiempos si los tienes)', transcriptPh: '0:00 La mayoría piensa que la IA le va a reemplazar…\n0:04 …', speaker: 'Nombre y cargo de quien habla (para el rótulo)', captions: 'Añadir subtítulos',
    generate: 'Diséñalo', generating: 'Claude está diseñando… (cerca de un minuto por opción)', cancel: 'Cancelar', back: 'Todos los proyectos',
    status: 'Estado', draft: 'Borrador', review: 'En revisión', approved: 'Aprobado', published: 'Publicado', archived: 'Archivado',
    moreOptions: 'Más opciones', comments: 'Comentarios', commentPh: 'Deja una nota para el equipo…', send: 'Enviar',
    feedback: '¿Qué hay que cambiar?', feedbackPh: 'p. ej. titular más grande, usa la foto de la azotea, CTA en amarillo, español de España, menos texto en la slide 3…',
    thisPage: 'Solo esta slide', remember: 'Recordar para futuros diseños', apply: 'Aplicar', versions: 'Versiones', viewing: 'Viendo v{n}', restore: 'Restaurar esta versión', current: 'actual',
    editText: 'Editar texto', saveText: 'Guardar texto', variation: 'Variación', adapt: 'Otros tamaños', adaptGo: 'Adaptar', export: 'Exportar', exporting: 'Renderizando…', approve: 'Nos gusta', approvedTip: 'Los diseños aprobados enseñan a los futuros', fav: 'Favorito', del: 'Eliminar', confirmDel: '¿Eliminar? No se puede deshacer.',
    downloads: 'Descargas', copy: 'Copy para el post / ad', copied: 'Copiado', noCopy: 'Aún no hay copy. Pídelo en el feedback ("escribe los textos").', play: 'Reproducir', pause: 'Pausa', page: 'Slide', scene: 'Escena',
    error: 'Algo salió mal', retry: 'Reintentar', layers: 'Capas sobre el vídeo', endCard: 'Cierre', layerTimes: 'Tiempos (segundos)', saveLayers: 'Guardar tiempos', start: 'Inicio', end: 'Fin',
    upload: 'Subir', uploadSub: 'Fotos, caras, eventos, capturas y vídeos que el equipo puede usar. Descríbelos para que Claude sepa cuándo usarlos.', describe: 'Descríbelo (quién / qué / dónde)', builtIn: 'Fotos 4Geeks incluidas',
    rulesTitle: 'Reglas del equipo', rulesSub: 'Claude las sigue en cada diseño y revisión. Marca "Recordar" al dar feedback y la regla se añade aquí sola.', addRule: 'Añadir regla', rulePh: 'p. ej. Nunca pongas texto sobre las caras', playbook: 'Playbook — lo que nos funciona', playbookPh: 'p. ej. Los carruseles con historias de alumnos tienen 3× guardados. Fotos reales mejor que ilustraciones en Meta. En español: tú, nunca usted.', save: 'Guardar', saved: 'Guardado',
    noAI: 'Claude no está configurado (ANTHROPIC_API_KEY).', noRender: 'El renderizador aún no está instalado: la exportación PNG/MP4 está desactivada. Las vistas previas funcionan.', noVolume: 'Las exportaciones y subidas se guardan en el disco del servidor sin volumen (STUDIO_DIR) y se pierden al redeplegar.',
    by: 'por', optionsN: '{n} opciones', slackNote: '¿Algo rápido? /campaign en Slack sigue funcionando.', pickFormats: 'Elige los tamaños', dur: 'Duración (s)', busy: 'Trabajando…', open: 'Abrir',
  },
};
const sx = (k, vars) => { let s = (ST_STR[LANG] || ST_STR.en)[k] ?? ST_STR.en[k] ?? k; if (vars) Object.entries(vars).forEach(([a, b]) => { s = s.split(`{${a}}`).join(b); }); return s; };
const STS = { tab: 'projects', meta: null, list: [], q: '', kind: 'all', project: null, sel: null, viewV: null, page: 0, poll: null, assets: [], settings: null, form: null, editing: false, players: [] };

async function sj(url, opts) {
  const r = await api(url, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}
const stVer = (d, n) => (d.versions || []).find((v) => v.n === (n || d.current)) || (d.versions || [])[(d.versions || []).length - 1] || null;
const fmtOf = (f) => (STS.meta && STS.meta.formats[f]) || { w: 1080, h: 1080, label: f };
const ago = (iso) => { if (!iso) return ''; const s = (Date.now() - new Date(iso)) / 1000; if (s < 60) return LANG === 'es' ? 'ahora' : 'now'; if (s < 3600) return `${Math.round(s / 60)} min`; if (s < 86400) return `${Math.round(s / 3600)} h`; return new Date(iso).toLocaleDateString(LANG === 'es' ? 'es-ES' : 'en-US', { day: 'numeric', month: 'short' }); };

// ---------- the page shell (same as lib/studio/render.js) ----------
function stDoc(html, w, h, { transparent = false, editable = false } = {}) {
  const clean = String(html || '').replace(/<script[\s\S]*?<\/script>/gi, '');
  return `<!doctype html><html><head><meta charset="utf-8"><base href="${location.origin}/"><link rel="stylesheet" href="/studio-assets/fonts.css">
<style>*,*::before,*::after{box-sizing:border-box}html,body{margin:0;padding:0;background:${transparent ? 'transparent' : '#fff'}}
body{width:${w}px;height:${h}px;overflow:hidden;font-family:Inter,Arial,sans-serif;-webkit-font-smoothing:antialiased;color:#0B0B0F}
#canvas{position:relative;width:${w}px;height:${h}px;overflow:hidden;outline:none}img{max-width:none}
${editable ? '#canvas [data-ed]:hover{outline:3px dashed #2381FF;outline-offset:4px;cursor:text}' : ''}</style></head>
<body><div id="canvas"${editable ? ' contenteditable="true" spellcheck="false"' : ''}>${clean}</div></body></html>`;
}
// A scaled, sandboxed iframe of one page. box = the element to fill (width-driven).
function stFrame(html, fmt, { maxW = 360, maxH = 520, transparent = false, editable = false, cls = '' } = {}) {
  const f = fmtOf(fmt); const s = Math.min(maxW / f.w, maxH / f.h);
  return `<div class="st-frame ${cls}" style="width:${Math.round(f.w * s)}px;height:${Math.round(f.h * s)}px"><iframe sandbox="allow-same-origin" scrolling="no" style="width:${f.w}px;height:${f.h}px;transform:scale(${s})" srcdoc="${esc(stDoc(html, f.w, f.h, { transparent, editable }))}"></iframe></div>`;
}

// ---------- entry ----------
async function renderStudio(el) {
  el.innerHTML = '<div class="panel"><div class="skeleton" style="height:240px"></div></div>';
  try {
    if (!STS.meta) STS.meta = await sj('/api/studio/meta');
    if (STS.project) return stOpen(el, STS.project.id);
    await stLoadList(); stDraw(el);
  } catch (e) { el.innerHTML = `<div class="panel state-card">${icon('alert')}<p>${esc(e.message)}</p></div>`; }
}
window.renderStudio = renderStudio;
async function stLoadList() { STS.list = (await sj('/api/studio/projects')).items; }
function stStopPolling() { if (STS.poll) { clearTimeout(STS.poll); STS.poll = null; } }
function stStopPlayers() { STS.players.forEach((p) => p.stop()); STS.players = []; }

function stWarnings() {
  const m = STS.meta; const w = [];
  if (!m.ai) w.push(sx('noAI'));
  if (!m.render) w.push(sx('noRender'));
  if (m.render && !m.persistentFiles) w.push(sx('noVolume'));
  return w.map((t) => `<div class="ps-warn">${icon('alert')}<span>${esc(t)}</span></div>`).join('');
}

function stDraw(el) {
  stStopPlayers(); stStopPolling();
  const seg = (key, opts, cur) => `<div class="seg seg-sm" data-seg="${key}">${opts.map(([v, l]) => `<button data-v="${esc(v)}" class="${v === cur ? 'active' : ''}">${esc(l)}</button>`).join('')}</div>`;
  el.innerHTML = `${stWarnings()}
    <div class="hub-toolbar">
      ${seg('tab', [['projects', sx('projects')], ['assets', sx('assets')], ['learnings', sx('learnings')]], STS.tab)}
      ${STS.tab === 'projects' ? `${seg('kind', [['all', sx('all')], ...Object.keys(STS.meta.kinds).map((k) => [k, sx(k)])], STS.kind)}<input type="search" id="st-q" placeholder="${esc(sx('search'))}" value="${esc(STS.q)}" style="width:200px">` : ''}
      <span class="hub-spacer"></span>
      <span class="muted hub-small">${esc(sx('slackNote'))}</span>
      <button class="btn yellow sm" id="st-new">${icon('plus')}${esc(sx('newPiece'))}</button>
    </div>
    <div id="st-body"></div>`;
  $$('[data-seg]', el).forEach((g) => $$('button', g).forEach((b) => b.addEventListener('click', () => { STS[g.dataset.seg] = b.dataset.v; stDraw(el); })));
  const q = $('#st-q', el); if (q) q.addEventListener('input', (e) => { STS.q = e.target.value; stGallery($('#st-body', el), el); });
  $('#st-new', el).addEventListener('click', () => stNewForm(el));
  const body = $('#st-body', el);
  if (STS.tab === 'projects') stGallery(body, el);
  else if (STS.tab === 'assets') stAssetsTab(body);
  else stLearnings(body);
}

function stGallery(body, el) {
  const rows = STS.list.filter((p) => (STS.kind === 'all' || p.kind === STS.kind) && (!STS.q || (p.title || '').toLowerCase().includes(STS.q.toLowerCase())));
  if (!rows.length) { body.innerHTML = `<div class="panel state-card st-empty">${icon('sparkle')}<p>${esc(sx('empty'))}</p><button class="btn yellow" id="st-new2">${icon('plus')}${esc(sx('newPiece'))}</button></div>`; $('#st-new2', body).addEventListener('click', () => stNewForm(el)); return; }
  body.innerHTML = `<div class="st-grid">${rows.map((p) => `
    <button class="st-card" data-id="${esc(p.id)}">
      <div class="st-thumb">${p.thumb ? `<img src="${esc(p.thumb)}" alt="" loading="lazy">` : `<span class="st-thumb-ph">${icon(p.kind === 'footage' || p.kind === 'motion' ? 'play' : 'sparkle')}</span>`}${p.busy ? `<span class="st-busy-dot">${esc(sx('busy'))}</span>` : ''}</div>
      <div class="st-card-body"><div class="st-card-title">${esc(p.title || '—')}</div>
        <div class="st-card-meta"><span class="badge plain b-neutral">${esc(sx(p.kind))}</span><span>${esc(p.market || '')}</span><span>${esc(fmtOf(p.format).label.split(' · ')[0])}</span><span class="badge st-s-${esc(p.status)}">${esc(sx(p.status || 'draft'))}</span></div>
        <div class="muted hub-small">${esc(sx('optionsN', { n: p.designs }))} · ${esc(p.updated_by || p.created_by || '')} · ${esc(ago(p.updated_at))}</div></div>
    </button>`).join('')}</div>`;
  $$('.st-card', body).forEach((c) => c.addEventListener('click', () => stOpen(el, c.dataset.id)));
  if (rows.some((p) => p.busy)) STS.poll = setTimeout(async () => { if (state.view !== 'studio' || STS.project) return; await stLoadList(); stGallery(body, el); }, 5000);
}

// ---------- new piece ----------
const ST_LOOK_LABEL = { house_white: '4Geeks house · white', house_blue: '4Geeks house · blue', house_yellow: '4Geeks house · yellow', motion: 'Motion (navy/blue/yellow)', proposal: 'Editorial / B2B', photo: 'Real photo', native: 'Native / UGC', playful: 'Playful', seasonal: 'Seasonal' };
async function stNewForm(el, kind = null) {
  stStopPlayers(); stStopPolling();
  STS.project = null;
  if (!STS.assets.length) { try { STS.assets = (await sj('/api/studio/assets')).items; } catch (e) {} }
  const f = STS.form = STS.form && STS.form.kind === kind ? STS.form : { kind, market: 'USA', channels: [], format: '', look: 'surprise', options: kind === 'graphic' ? 3 : 2, brief: { references: [] } };
  const m = STS.meta;
  const tiles = ['graphic', 'carousel', 'motion', 'footage'].map((k) => `<button class="st-tile ${f.kind === k ? 'on' : ''}" data-kind="${k}">${icon(k === 'graphic' ? 'sparkle' : k === 'carousel' ? 'grouped' : k === 'motion' ? 'play' : 'upload')}<b>${esc(sx(k))}</b><span>${esc(sx(k + 'Sub'))}</span></button>`).join('');
  if (!f.kind) {
    el.innerHTML = `<div class="hub-toolbar"><button class="btn ghost sm" id="st-back">← ${esc(sx('back'))}</button></div>
      <div class="panel"><h2 class="st-h2">${esc(sx('whatNeed'))}</h2><div class="st-tiles">${tiles}</div></div>`;
    $('#st-back', el).addEventListener('click', () => { STS.form = null; stDraw(el); });
    $$('.st-tile', el).forEach((t) => t.addEventListener('click', () => { STS.form = null; stNewForm(el, t.dataset.kind); }));
    return;
  }
  const defFmt = () => f.format || (f.kind === 'footage' || f.kind === 'motion' ? 'story' : f.kind === 'carousel' ? 'portrait' : ((m.channels[f.channels[0]] || {}).formats || ['square'])[0]);
  const imgs = STS.assets.filter((a) => a.kind === 'image');
  const vids = STS.assets.filter((a) => a.kind === 'video');
  const footageAsset = f.kind === 'footage' && f.brief.footage ? STS.assets.find((a) => a.id === f.brief.footage) : null;
  el.innerHTML = `<div class="hub-toolbar"><button class="btn ghost sm" id="st-back">← ${esc(sx('back'))}</button></div>
    <div class="panel"><div class="st-tiles st-tiles-sm">${tiles}</div></div>
    <div class="panel st-form ps-form">
      ${f.kind === 'footage' ? `
      <div class="st-field"><label>${esc(sx('uploadVideo'))}</label>
        <div class="st-row"><input type="file" id="st-vfile" accept="video/*"><span id="st-vprog" class="muted"></span></div>
        ${vids.length ? `<div class="st-pick">${vids.map((a) => `<button class="st-pick-item ${f.brief.footage === a.id ? 'on' : ''}" data-vid="${esc(a.id)}">${a.poster ? `<img src="${esc(a.poster)}">` : icon('play')}<span>${esc(a.name)} · ${Math.round((a.info || {}).duration || 0)}s</span></button>`).join('')}</div>` : ''}
        ${footageAsset ? `<div class="st-row st-trim"><video src="${esc(footageAsset.url)}" controls preload="metadata" class="st-vprev"></video><div>
          <label>${esc(sx('trim'))}</label><div class="st-row"><input type="number" step="0.1" min="0" id="st-tin" value="${esc(f.brief.trimIn || 0)}" placeholder="${esc(sx('from'))}"><input type="number" step="0.1" min="0" id="st-tout" value="${esc(f.brief.trimOut || Math.round(((footageAsset.info || {}).duration || 0) * 10) / 10)}" placeholder="${esc(sx('to'))}"></div>
          <label>${esc(sx('fit'))}</label><select id="st-fit"><option value="crop" ${f.brief.fit !== 'fill' ? 'selected' : ''}>${esc(sx('crop'))}</option><option value="fill" ${f.brief.fit === 'fill' ? 'selected' : ''}>${esc(sx('fill'))}</option></select>
          <label class="st-check"><input type="checkbox" id="st-captions" ${f.brief.captions ? 'checked' : ''}> ${esc(sx('captions'))}</label></div></div>` : ''}
      </div>` : ''}
      <div class="st-cols">
        <div class="st-field"><label>${esc(sx('market'))}</label><div class="seg seg-sm" id="st-market">${m.markets.map((x) => `<button data-v="${x}" class="${f.market === x ? 'active' : ''}">${x}</button>`).join('')}</div></div>
        <div class="st-field"><label>${esc(sx('format'))}</label><select id="st-format">${Object.entries(m.formats).map(([k, v]) => `<option value="${k}" ${defFmt() === k ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}</select></div>
        ${f.kind !== 'footage' ? `<div class="st-field"><label>${esc(sx('options'))}</label><select id="st-opts">${[1, 2, 3, 4].map((n) => `<option ${Number(f.options) === n ? 'selected' : ''}>${n}</option>`).join('')}</select></div>` : ''}
        ${f.kind === 'carousel' ? `<div class="st-field"><label>${esc(sx('slides'))}</label><input type="text" id="st-slides" value="${esc(f.brief.slides || '6')}"></div>` : ''}
        ${f.kind === 'motion' ? `<div class="st-field"><label>${esc(sx('seconds'))}</label><input type="text" id="st-secs" value="${esc(f.brief.seconds || '15')}"></div>` : ''}
      </div>
      <div class="st-field"><label>${esc(sx('channels'))}</label><div class="st-chips">${Object.entries(m.channels).map(([k, c]) => `<button class="st-chip ${f.channels.includes(k) ? 'on' : ''}" data-ch="${k}">${esc(c.label)}</button>`).join('')}</div></div>
      <div class="st-field"><label>${esc(sx('brief'))}</label><textarea id="st-msg" rows="4" placeholder="${esc(sx('briefPh'))}">${esc(f.brief.message || '')}</textarea></div>
      ${f.kind === 'footage' ? `<div class="st-field"><label>${esc(sx('transcript'))}</label><textarea id="st-trans" rows="4" placeholder="${esc(sx('transcriptPh'))}">${esc(f.brief.transcript || '')}</textarea></div>
        <div class="st-field"><label>${esc(sx('speaker'))}</label><input type="text" id="st-speaker" value="${esc(f.brief.speaker || '')}" placeholder="Marcelo Ricigliano · CEO, 4Geeks"></div>` : ''}
      <div class="st-field"><label>${esc(sx('exact'))}</label><textarea id="st-exact" rows="2" placeholder="${esc(sx('exactPh'))}">${esc(f.brief.exactText || '')}</textarea></div>
      <div class="st-cols">
        <div class="st-field"><label>${esc(sx('program'))}</label><input type="text" id="st-program" value="${esc(f.brief.program || '')}" placeholder="AI Engineering · AI Fluency · AI for Professionals…"></div>
        <div class="st-field"><label>${esc(sx('offer'))}</label><input type="text" id="st-offer" value="${esc(f.brief.offer || '')}"></div>
        <div class="st-field"><label>${esc(sx('cta'))}</label><input type="text" id="st-cta" value="${esc(f.brief.cta || '')}"></div>
        <div class="st-field"><label>${esc(sx('url'))}</label><input type="text" id="st-url" value="${esc(f.brief.url || '')}" placeholder="4geeks.com/…"></div>
      </div>
      ${f.kind !== 'footage' ? `<div class="st-field"><label>${esc(sx('look'))}</label><div class="st-chips"><button class="st-chip ${f.look === 'surprise' ? 'on' : ''}" data-look="surprise">${esc(sx('surprise'))}</button>${Object.keys(m.looks).map((k) => `<button class="st-chip ${f.look === k ? 'on' : ''}" data-look="${k}" title="${esc(m.looks[k])}">${esc(ST_LOOK_LABEL[k] || k)}</button>`).join('')}</div></div>` : ''}
      <div class="st-field"><label>${esc(sx('refs'))}</label><div class="muted hub-small">${esc(sx('refsSub'))}</div>
        <div class="st-pick">${imgs.map((a) => `<button class="st-pick-item ${f.brief.references.includes(a.id) ? 'on' : ''}" data-ref="${esc(a.id)}" title="${esc(a.description || a.name)}"><img src="${esc(a.url)}" loading="lazy"></button>`).join('')}
          <label class="st-pick-item st-pick-up">${icon('upload')}<input type="file" id="st-reffile" accept="image/*" hidden></label></div></div>
      <div class="st-field"><label>${esc(sx('title'))}</label><input type="text" id="st-title" value="${esc(f.title || '')}"></div>
      <div class="st-actions"><button class="btn yellow" id="st-go">${icon('sparkle')}${esc(sx('generate'))}</button><span id="st-go-msg" class="muted"></span></div>
    </div>`;
  const read = () => {
    const v = (id) => { const x = $(id, el); return x ? x.value : undefined; };
    f.format = v('#st-format'); f.options = Number(v('#st-opts')) || f.options; f.title = v('#st-title');
    Object.assign(f.brief, { message: v('#st-msg'), exactText: v('#st-exact'), program: v('#st-program'), offer: v('#st-offer'), cta: v('#st-cta'), url: v('#st-url') });
    if ($('#st-slides', el)) f.brief.slides = v('#st-slides');
    if ($('#st-secs', el)) f.brief.seconds = v('#st-secs');
    if ($('#st-trans', el)) { f.brief.transcript = v('#st-trans'); f.brief.speaker = v('#st-speaker'); }
    if ($('#st-tin', el)) { f.brief.trimIn = Number(v('#st-tin')) || 0; f.brief.trimOut = Number(v('#st-tout')) || null; f.brief.fit = v('#st-fit'); f.brief.captions = $('#st-captions', el).checked; }
  };
  $('#st-back', el).addEventListener('click', () => { read(); stDraw(el); });
  $$('.st-tile', el).forEach((t) => t.addEventListener('click', () => { read(); if (t.dataset.kind !== f.kind) { const keep = f.brief; STS.form = null; stNewForm(el, t.dataset.kind).then(() => { Object.assign(STS.form.brief, keep, { footage: null }); }); } }));
  $$('#st-market button', el).forEach((b) => b.addEventListener('click', () => { f.market = b.dataset.v; $$('#st-market button', el).forEach((x) => x.classList.toggle('active', x === b)); }));
  $$('[data-ch]', el).forEach((b) => b.addEventListener('click', () => {
    read(); const k = b.dataset.ch; f.channels = f.channels.includes(k) ? f.channels.filter((x) => x !== k) : [...f.channels, k];
    if (f.kind === 'graphic' && f.channels.length === 1) f.format = m.channels[k].formats[0];
    stNewForm(el, f.kind);
  }));
  $$('[data-look]', el).forEach((b) => b.addEventListener('click', () => { f.look = b.dataset.look; $$('[data-look]', el).forEach((x) => x.classList.toggle('on', x === b)); }));
  $$('[data-ref]', el).forEach((b) => b.addEventListener('click', () => { const id = b.dataset.ref; f.brief.references = f.brief.references.includes(id) ? f.brief.references.filter((x) => x !== id) : [...f.brief.references, id]; b.classList.toggle('on'); }));
  $$('[data-vid]', el).forEach((b) => b.addEventListener('click', () => { read(); f.brief.footage = b.dataset.vid; f.brief.trimIn = 0; f.brief.trimOut = null; stNewForm(el, f.kind); }));
  const rf = $('#st-reffile', el); if (rf) rf.addEventListener('change', async () => { read(); const a = await stUpload(rf.files[0]); if (a) { STS.assets.unshift(a); f.brief.references.push(a.id); stNewForm(el, f.kind); } });
  const vf = $('#st-vfile', el); if (vf) vf.addEventListener('change', async () => { read(); const a = await stUpload(vf.files[0], (p) => { $('#st-vprog', el).textContent = sx('uploading', { p }); }); if (a) { STS.assets.unshift(a); f.brief.footage = a.id; f.brief.trimIn = 0; f.brief.trimOut = Math.round(((a.info || {}).duration || 0) * 10) / 10; stNewForm(el, f.kind); } });
  $('#st-go', el).addEventListener('click', async () => {
    read();
    const btn = $('#st-go', el); btn.disabled = true; $('#st-go-msg', el).textContent = sx('generating');
    try {
      const p = await sj('/api/studio/projects', { method: 'POST', body: { title: f.title, kind: f.kind, format: f.format, market: f.market, channels: f.channels, look: f.look, options: f.options, brief: f.brief } });
      STS.form = null; stOpen(el, p.id, p);
    } catch (e) { btn.disabled = false; $('#st-go-msg', el).textContent = e.message; }
  });
}

// Raw upload with progress (XHR: fetch has no upload progress).
function stUpload(file, onProgress, description = '') {
  if (!file) return Promise.resolve(null);
  return new Promise((resolve) => {
    const x = new XMLHttpRequest();
    x.open('POST', '/api/studio/assets');
    x.setRequestHeader('x-dashboard-token', authToken || '');
    x.setRequestHeader('x-file-name', encodeURIComponent(file.name));
    if (description) x.setRequestHeader('x-description', encodeURIComponent(description));
    x.setRequestHeader('content-type', file.type || 'application/octet-stream');
    x.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100)); };
    x.onload = () => { let d = {}; try { d = JSON.parse(x.responseText); } catch (e) {} if (x.status >= 300) { showToast(d.error || `Upload failed (${x.status})`); resolve(null); } else resolve(d); };
    x.onerror = () => { showToast('Upload failed'); resolve(null); };
    x.send(file);
  });
}

// ---------- project workspace ----------
async function stOpen(el, id, preloaded) {
  stStopPlayers(); stStopPolling();
  try {
    STS.project = preloaded || await sj(`/api/studio/projects/${id}`);
    if (!STS.assets.length) { try { STS.assets = (await sj('/api/studio/assets')).items; } catch (e) {} }
    if (!STS.sel || !STS.project.designs.some((d) => d.id === STS.sel)) STS.sel = (STS.project.designs[0] || {}).id || null;
    STS.viewV = null; STS.page = 0; STS.editing = false;
    stProject(el);
  } catch (e) { el.innerHTML = `<div class="panel state-card">${icon('alert')}<p>${esc(e.message)}</p></div>`; }
}
function stSchedulePoll(el) {
  stStopPolling();
  const busy = STS.project && STS.project.designs.some((d) => d.busy);
  if (!busy) return;
  STS.poll = setTimeout(async () => {
    if (state.view !== 'studio' || !STS.project) return;
    try {
      const p = await sj(`/api/studio/projects/${STS.project.id}`);
      const before = JSON.stringify(STS.project.designs.map((d) => [d.id, d.busy, d.current, d.error, (d.exports || []).length]));
      STS.project = p;
      if (JSON.stringify(p.designs.map((d) => [d.id, d.busy, d.current, d.error, (d.exports || []).length])) !== before && !STS.editing) stProject(el);
      else stSchedulePoll(el);
    } catch (e) { stSchedulePoll(el); }
  }, 3000);
}
async function stAct(el, url, body, method = 'POST') {
  try { STS.project = await sj(url, { method, body }); stProject(el); return STS.project; } catch (e) { showToast(e.message); return null; }
}

function stProject(el) {
  stStopPlayers();
  const p = STS.project; const m = STS.meta;
  const d = p.designs.find((x) => x.id === STS.sel) || p.designs[0];
  const base = `/api/studio/projects/${p.id}`;
  el.innerHTML = `${stWarnings()}
    <div class="hub-toolbar">
      <button class="btn ghost sm" id="st-back">← ${esc(sx('back'))}</button>
      <input type="text" class="st-title-in" id="st-ptitle" value="${esc(p.title)}">
      <span class="badge plain b-neutral">${esc(sx(p.kind))}</span><span class="muted hub-small">${esc(p.market)} · ${esc((p.channels || []).map((c) => (m.channels[c] || {}).label || c).join(', '))}</span>
      <span class="hub-spacer"></span>
      <select class="ps-select" id="st-pstatus">${['draft', 'review', 'approved', 'published', 'archived'].map((s) => `<option value="${s}" ${p.status === s ? 'selected' : ''}>${esc(sx(s))}</option>`).join('')}</select>
      ${p.kind !== 'footage' ? `<button class="btn ghost sm" id="st-more">${icon('plus')}${esc(sx('moreOptions'))}</button>` : ''}
      <button class="btn ghost sm" id="st-pdel" title="${esc(sx('del'))}">${icon('x')}</button>
    </div>
    <div class="st-strip">${p.designs.map((x) => {
      const v = stVer(x);
      const prev = x.thumb ? `<img src="${esc(x.thumb)}">` : (v && v.pages && v.pages[0]) ? stFrame(v.pages[0].html, x.format, { maxW: 120, maxH: 150 }) : p.poster ? `<img src="${esc(p.poster)}">` : `<span class="st-thumb-ph">${icon('sparkle')}</span>`;
      return `<button class="st-opt ${x.id === (d && d.id) ? 'on' : ''}" data-sel="${esc(x.id)}"><div class="st-opt-prev">${prev}${x.busy ? '<span class="st-spin"></span>' : ''}</div>
        <div class="st-opt-name">${x.approved ? '<span class="st-ok">✓</span>' : ''}${x.favorite ? '★ ' : ''}${esc(x.name || '')}</div><div class="muted hub-small">${esc(fmtOf(x.format).label.split(' · ')[0])}${v ? ` · v${v.n}` : ''}</div></button>`;
    }).join('')}</div>
    <div id="st-editor"></div>
    <div class="panel st-comments"><h3>${esc(sx('comments'))}</h3>
      ${(p.comments || []).map((c) => `<div class="st-comment"><b>${esc(c.by)}</b> <span class="muted hub-small">${esc(ago(c.at))}</span><div>${esc(c.text)}</div></div>`).join('')}
      <div class="st-row"><input type="text" id="st-cmt" placeholder="${esc(sx('commentPh'))}" style="flex:1"><button class="btn ghost sm" id="st-cmt-go">${esc(sx('send'))}</button></div></div>`;
  $('#st-back', el).addEventListener('click', async () => { STS.project = null; STS.sel = null; await stLoadList(); stDraw(el); });
  $('#st-ptitle', el).addEventListener('change', (e) => sj(base, { method: 'PATCH', body: { title: e.target.value } }).catch((er) => showToast(er.message)));
  $('#st-pstatus', el).addEventListener('change', (e) => sj(base, { method: 'PATCH', body: { status: e.target.value } }).then((pp) => { STS.project = pp; }).catch((er) => showToast(er.message)));
  const more = $('#st-more', el); if (more) more.addEventListener('click', () => stAct(el, `${base}/more`, { n: 2 }));
  $('#st-pdel', el).addEventListener('click', async () => { if (!confirm(sx('confirmDel'))) return; await sj(base, { method: 'DELETE' }); STS.project = null; await stLoadList(); stDraw(el); });
  $$('[data-sel]', el).forEach((b) => b.addEventListener('click', () => { STS.sel = b.dataset.sel; STS.viewV = null; STS.page = 0; STS.editing = false; stProject(el); }));
  const cmt = async () => { const v = $('#st-cmt', el).value.trim(); if (v) await stAct(el, `${base}/comments`, { text: v, design: d && d.id }); };
  $('#st-cmt-go', el).addEventListener('click', cmt); $('#st-cmt', el).addEventListener('keydown', (e) => { if (e.key === 'Enter') cmt(); });
  if (d) (p.kind === 'footage' ? stFootageEditor : stDesignEditor)($('#st-editor', el), el, p, d);
  stSchedulePoll(el);
}

function stVersionsBlock(d, viewing) {
  return `<div class="st-versions"><h3>${esc(sx('versions'))}</h3>${[...(d.versions || [])].reverse().map((v) => `
    <button class="st-ver ${v.n === viewing ? 'on' : ''}" data-ver="${v.n}"><b>v${v.n}</b>${v.n === d.current ? ` <span class="ytag">${esc(sx('current'))}</span>` : ''}<span class="st-ver-note">${esc(v.note || '')}</span><span class="muted hub-small">${esc(v.by || '')} · ${esc(ago(v.at))}</span></button>`).join('')}</div>`;
}
function stCopyBlock(d) {
  const c = d.copy || {};
  const keys = Object.keys(c);
  if (!keys.length) return `<div class="st-copy"><h3>${esc(sx('copy'))}</h3><p class="muted hub-small">${esc(sx('noCopy'))}</p></div>`;
  return `<div class="st-copy"><h3>${esc(sx('copy'))}</h3>${keys.map((k) => {
    const x = c[k] || {}; const lbl = (STS.meta.channels[k] || {}).label || k;
    const rows = [['headline', x.headline], ['primary_text', x.primary_text], ['caption', x.caption], ['cta', x.cta], ['hashtags', Array.isArray(x.hashtags) ? x.hashtags.map((h) => (String(h).startsWith('#') ? h : `#${h}`)).join(' ') : x.hashtags]].filter((r) => r[1]);
    return `<div class="st-copy-ch"><div class="st-copy-lbl">${esc(lbl)}</div>${rows.map(([n, v]) => `<button class="st-copy-row" data-copy="${esc(v)}"><span class="muted hub-small">${esc(n.replace('_', ' '))}</span><span>${esc(v)}</span></button>`).join('')}</div>`;
  }).join('')}</div>`;
}
function stExportsBlock(d) {
  if (!(d.exports || []).length) return '';
  const e = d.exports[0];
  return `<div class="st-exports"><h3>${esc(sx('downloads'))} · v${e.version}</h3><div class="st-row st-wrap">${e.files.map((f) => `<a class="btn ghost sm" href="${esc(f.url)}" download target="_blank" rel="noopener">${icon('download')}${esc(f.type.toUpperCase())}${f.page ? ` ${f.page}` : ''}${f.label ? ` ${f.label}` : ''}${f.seconds ? ` · ${f.seconds}s` : ''}</a>`).join('')}</div>
    ${e.files.filter((f) => f.type === 'mp4').map((f) => `<video src="${esc(f.url)}#t=0.5" controls preload="metadata" class="st-out-video"></video>`).join('')}</div>`;
}
function stBindCommon(box, el, p, d, base) {
  $$('[data-ver]', box).forEach((b) => b.addEventListener('click', () => { STS.viewV = Number(b.dataset.ver) === d.current ? null : Number(b.dataset.ver); STS.page = 0; stProject(el); }));
  const rs = $('#st-restore', box); if (rs) rs.addEventListener('click', () => { const n = STS.viewV; STS.viewV = null; stAct(el, `${base}/restore`, { n }); });
  $$('[data-copy]', box).forEach((b) => b.addEventListener('click', () => { navigator.clipboard.writeText(b.dataset.copy).then(() => showToast(sx('copied'))); }));
  const ap = $('#st-approve', box); if (ap) ap.addEventListener('click', () => stAct(el, base, { approved: !d.approved }, 'PATCH'));
  const fv = $('#st-fav', box); if (fv) fv.addEventListener('click', () => stAct(el, base, { favorite: !d.favorite }, 'PATCH'));
  const dl = $('#st-del', box); if (dl) dl.addEventListener('click', () => { if (confirm(sx('confirmDel'))) { STS.sel = null; stAct(el, base, null, 'DELETE'); } });
  const ex = $('#st-export', box); if (ex) ex.addEventListener('click', () => stAct(el, `${base}/export`, {}));
  const nm = $('#st-dname', box); if (nm) nm.addEventListener('change', (e) => sj(base, { method: 'PATCH', body: { name: e.target.value } }).then((pp) => { STS.project = pp; }));
  const fb = $('#st-fb-go', box);
  if (fb) fb.addEventListener('click', () => {
    const text = $('#st-fb', box).value.trim(); if (!text) return;
    const only = $('#st-only', box); const rem = $('#st-remember', box);
    STS.viewV = null;
    stAct(el, `${base}/feedback`, { text, pageIndex: only && only.checked ? STS.page : null, remember: rem && rem.checked });
  });
}

function stDesignEditor(box, el, p, d) {
  const base = `/api/studio/projects/${p.id}/designs/${d.id}`;
  const viewing = STS.viewV || d.current;
  const v = stVer(d, viewing);
  const f = fmtOf(d.format);
  const pages = (v && v.pages) || [];
  if (STS.page >= pages.length) STS.page = 0;
  const isMotion = p.kind === 'motion';
  const maxW = Math.min(560, (box.clientWidth || 900) * 0.5); const maxH = 620;
  const busy = d.busy ? `<div class="st-busy"><span class="st-spin"></span>${esc(d.busy)}</div>` : '';
  const err = d.error ? `<div class="ps-warn">${icon('alert')}<span>${esc(d.error)}</span></div>` : '';
  if (!v) {
    box.innerHTML = `<div class="panel st-ed">${busy || err || `<div class="st-busy">${esc(sx('busy'))}</div>`}${d.error ? `<button class="btn ghost sm" id="st-del">${esc(sx('del'))}</button>` : ''}</div>`;
    const dl = $('#st-del', box); if (dl) dl.addEventListener('click', () => { STS.sel = null; stAct(el, base, null, 'DELETE'); });
    return;
  }
  const otherFormats = Object.keys(STS.meta.formats).filter((k) => k !== d.format);
  box.innerHTML = `<div class="panel st-ed">${err}${busy}
    <div class="st-ed-grid">
      <div class="st-stage">
        <div class="st-stage-head"><input type="text" id="st-dname" class="st-dname" value="${esc(d.name || '')}"><span class="muted hub-small">${esc(d.angle || '')}${d.look ? ` · ${esc(ST_LOOK_LABEL[d.look] || d.look)}` : ''} · ${esc(f.label)}</span></div>
        ${viewing !== d.current ? `<div class="st-viewing">${esc(sx('viewing', { n: viewing }))} <button class="btn soft sm" id="st-restore">${esc(sx('restore'))}</button></div>` : ''}
        <div id="st-canvas" class="st-canvas">${stFrame(pages[STS.page].html, d.format, { maxW, maxH, editable: STS.editing })}</div>
        ${pages.length > 1 ? `<div class="st-pages">${isMotion ? `<button class="btn ghost sm" id="st-play">${icon('play')}${esc(sx('play'))}</button>` : ''}${pages.map((pg, i) => `<button class="st-pg ${i === STS.page ? 'on' : ''}" data-pg="${i}">${isMotion ? `${esc(sx('scene'))} ${i + 1}${pg.duration ? ` · ${pg.duration}s` : ''}` : i + 1}</button>`).join('')}</div>` : (isMotion ? `<div class="st-pages"><button class="btn ghost sm" id="st-play">${icon('play')}${esc(sx('play'))}</button></div>` : '')}
        <div class="st-row st-wrap st-tools">
          ${viewing === d.current ? `<button class="btn ${STS.editing ? 'yellow' : 'ghost'} sm" id="st-edit">${icon('note')}${esc(STS.editing ? sx('saveText') : sx('editText'))}</button>` : ''}
          <button class="btn ghost sm" id="st-var" ${d.busy ? 'disabled' : ''}>${icon('sparkle')}${esc(sx('variation'))}</button>
          <button class="btn ghost sm" id="st-adapt-t">${icon('grouped')}${esc(sx('adapt'))}</button>
          <button class="btn ${d.approved ? 'soft' : 'ghost'} sm" id="st-approve" title="${esc(sx('approvedTip'))}">${icon('check')}${esc(sx('approve'))}</button>
          <button class="btn ghost sm" id="st-fav">${icon('star')}</button>
          <button class="btn primary sm" id="st-export" ${d.busy || !STS.meta.render ? 'disabled' : ''}>${icon('download')}${esc(sx('export'))}</button>
          <button class="btn ghost sm" id="st-del" title="${esc(sx('del'))}">${icon('x')}</button>
        </div>
        <div class="st-adapt" id="st-adapt" hidden><span class="muted hub-small">${esc(sx('pickFormats'))}</span>${otherFormats.map((k) => `<label class="st-check"><input type="checkbox" value="${k}"> ${esc(STS.meta.formats[k].label)}</label>`).join('')}<button class="btn soft sm" id="st-adapt-go">${esc(sx('adaptGo'))}</button></div>
        ${stExportsBlock(d)}
      </div>
      <div class="st-side">
        <div class="st-fb"><h3>${esc(sx('feedback'))}</h3>
          <textarea id="st-fb" rows="4" placeholder="${esc(sx('feedbackPh'))}" ${d.busy ? 'disabled' : ''}></textarea>
          <div class="st-row st-wrap">${pages.length > 1 ? `<label class="st-check"><input type="checkbox" id="st-only"> ${esc(sx('thisPage'))} (${STS.page + 1})</label>` : ''}<label class="st-check"><input type="checkbox" id="st-remember"> ${esc(sx('remember'))}</label><span class="hub-spacer"></span><button class="btn yellow sm" id="st-fb-go" ${d.busy ? 'disabled' : ''}>${icon('send')}${esc(sx('apply'))}</button></div>
        </div>
        ${stVersionsBlock(d, viewing)}
        ${stCopyBlock(d)}
      </div>
    </div></div>`;
  stBindCommon(box, el, p, d, base);
  $$('[data-pg]', box).forEach((b) => b.addEventListener('click', () => { if (STS.editing) return; STS.page = Number(b.dataset.pg); stProject(el); }));
  const ed = $('#st-edit', box);
  if (ed) ed.addEventListener('click', async () => {
    if (!STS.editing) { STS.editing = true; stProject(el); return; }
    const fr = $('#st-canvas iframe', box); const c = fr && fr.contentDocument && fr.contentDocument.getElementById('canvas');
    STS.editing = false;
    if (!c) return stProject(el);
    const html = c.innerHTML;
    const next = pages.map((pg, i) => (i === STS.page ? { ...pg, html } : pg));
    await stAct(el, `${base}/edit`, { pages: next });
  });
  const vr = $('#st-var', box); if (vr) vr.addEventListener('click', async () => { const pp = await stAct(el, `${base}/variation`, {}); if (pp) { STS.sel = pp.designs[pp.designs.length - 1].id; stProject(el); } });
  $('#st-adapt-t', box).addEventListener('click', () => { const a = $('#st-adapt', box); a.hidden = !a.hidden; });
  $('#st-adapt-go', box).addEventListener('click', () => { const fm = $$('#st-adapt input:checked', box).map((i) => i.value); if (fm.length) stAct(el, `${base}/adapt`, { formats: fm }); });
  const pl = $('#st-play', box);
  if (pl) pl.addEventListener('click', () => {
    if (STS.players.length) { stStopPlayers(); pl.innerHTML = `${icon('play')}${esc(sx('play'))}`; return; }
    pl.innerHTML = `${icon('xcircle')}${esc(sx('pause'))}`;
    let i = 0; let tm = null; const fr = () => $('#st-canvas iframe', box);
    const show = () => {
      if (!fr()) return; STS.page = i;
      fr().srcdoc = stDoc(pages[i].html, f.w, f.h);
      $$('[data-pg]', box).forEach((b) => b.classList.toggle('on', Number(b.dataset.pg) === i));
      tm = setTimeout(() => { i = (i + 1) % pages.length; show(); }, (pages[i].duration || 3) * 1000);
    };
    show();
    STS.players.push({ stop: () => clearTimeout(tm) });
  });
}

// ---------- footage editor ----------
function stFootageEditor(box, el, p, d) {
  const base = `/api/studio/projects/${p.id}/designs/${d.id}`;
  const viewing = STS.viewV || d.current;
  const v = stVer(d, viewing);
  const src = STS.assets.find((a) => a.id === p.brief.footage);
  const f = fmtOf(d.format);
  const busy = d.busy ? `<div class="st-busy"><span class="st-spin"></span>${esc(d.busy)}</div>` : '';
  const err = d.error ? `<div class="ps-warn">${icon('alert')}<span>${esc(d.error)}</span></div>` : '';
  const s = Math.min(380 / f.w, 640 / f.h); const W = Math.round(f.w * s); const H = Math.round(f.h * s);
  const tin = Number(p.brief.trimIn) || 0; const tout = Number(p.brief.trimOut) || ((src && src.info && src.info.duration) || 0);
  const layers = (v && v.layers) || [];
  box.innerHTML = `<div class="panel st-ed">${err}${busy}
    <div class="st-ed-grid">
      <div class="st-stage">
        ${viewing !== d.current && v ? `<div class="st-viewing">${esc(sx('viewing', { n: viewing }))} <button class="btn soft sm" id="st-restore">${esc(sx('restore'))}</button></div>` : ''}
        <div class="st-vstage" style="width:${W}px;height:${H}px">
          ${src ? `<video id="st-v" src="${esc(src.url)}#t=${tin}" preload="auto" playsinline style="object-fit:${p.brief.fit === 'fill' ? 'contain' : 'cover'}"></video>` : '<div class="st-busy">Video missing</div>'}
          <div id="st-ov">${layers.map((l, i) => `<div class="st-ovl" data-l="${i}" hidden><iframe sandbox="allow-same-origin" scrolling="no" style="width:${f.w}px;height:${f.h}px;transform:scale(${s})"></iframe></div>`).join('')}
          ${v && v.endCard ? `<div class="st-ovl st-endc" data-end hidden><iframe sandbox="allow-same-origin" scrolling="no" style="width:${f.w}px;height:${f.h}px;transform:scale(${s})"></iframe></div>` : ''}</div>
        </div>
        <div class="st-row st-wrap st-tools"><button class="btn ghost sm" id="st-vplay">${icon('play')}${esc(sx('play'))}</button><span class="muted hub-small" id="st-vt"></span>
          <span class="hub-spacer"></span>
          <button class="btn ${d.approved ? 'soft' : 'ghost'} sm" id="st-approve" title="${esc(sx('approvedTip'))}">${icon('check')}${esc(sx('approve'))}</button>
          <button class="btn primary sm" id="st-export" ${d.busy || !STS.meta.render || !v ? 'disabled' : ''}>${icon('download')}${esc(sx('export'))}</button></div>
        <div class="st-row st-wrap st-trimrow"><label>${esc(sx('trim'))}</label><input type="number" step="0.1" id="st-tin" value="${tin}"><input type="number" step="0.1" id="st-tout" value="${tout}">
          <select id="st-fit"><option value="crop" ${p.brief.fit !== 'fill' ? 'selected' : ''}>${esc(sx('crop'))}</option><option value="fill" ${p.brief.fit === 'fill' ? 'selected' : ''}>${esc(sx('fill'))}</option></select><button class="btn ghost sm" id="st-trim-save">${esc(sx('save'))}</button></div>
        ${stExportsBlock(d)}
      </div>
      <div class="st-side">
        <div class="st-fb"><h3>${esc(sx('feedback'))}</h3>
          <textarea id="st-fb" rows="4" placeholder="${esc(sx('feedbackPh'))}" ${d.busy ? 'disabled' : ''}></textarea>
          <div class="st-row st-wrap"><label class="st-check"><input type="checkbox" id="st-remember"> ${esc(sx('remember'))}</label><span class="hub-spacer"></span><button class="btn yellow sm" id="st-fb-go" ${d.busy ? 'disabled' : ''}>${icon('send')}${esc(sx('apply'))}</button></div>
        </div>
        ${v ? `<div class="st-layers"><h3>${esc(sx('layers'))} · ${esc(sx('layerTimes'))}</h3>${layers.map((l, i) => `<div class="st-layer"><span>${esc(l.name || `Layer ${i + 1}`)}</span><input type="number" step="0.1" data-ls="${i}" value="${l.start}"><input type="number" step="0.1" data-le="${i}" value="${l.end}"><button class="icon-btn" data-ldel="${i}">${icon('x')}</button></div>`).join('')}
          ${v.endCard ? `<div class="st-layer"><span>${esc(sx('endCard'))}</span><input type="number" step="0.5" id="st-ecd" value="${v.endCard.duration || 3}"><button class="icon-btn" id="st-ecdel">${icon('x')}</button></div>` : ''}
          <button class="btn ghost sm" id="st-lsave">${esc(sx('saveLayers'))}</button></div>` : ''}
        ${stVersionsBlock(d, viewing)}
        ${stCopyBlock(d)}
      </div>
    </div></div>`;
  stBindCommon(box, el, p, d, base);
  $('#st-trim-save', box).addEventListener('click', () => stAct(el, base, { trim: { in: $('#st-tin', box).value, out: $('#st-tout', box).value, fit: $('#st-fit', box).value } }, 'PATCH'));
  const ls = $('#st-lsave', box);
  if (ls) {
    let drop = new Set(); let dropEnd = false;
    $$('[data-ldel]', box).forEach((b) => b.addEventListener('click', () => { drop.add(Number(b.dataset.ldel)); b.closest('.st-layer').style.opacity = 0.35; }));
    const ecdel = $('#st-ecdel', box); if (ecdel) ecdel.addEventListener('click', () => { dropEnd = true; ecdel.closest('.st-layer').style.opacity = 0.35; });
    ls.addEventListener('click', () => {
      const next = layers.map((l, i) => ({ ...l, start: Number($(`[data-ls="${i}"]`, box).value), end: Number($(`[data-le="${i}"]`, box).value) })).filter((l, i) => !drop.has(i));
      const ec = v.endCard && !dropEnd ? { ...v.endCard, duration: Number(($('#st-ecd', box) || {}).value) || v.endCard.duration } : null;
      stAct(el, `${base}/edit`, { layers: next, endCard: ec, note: 'Timing edited by hand' });
    });
  }
  // live preview: overlays follow the video's clock (edited timeline = currentTime - trimIn)
  const video = $('#st-v', box); if (!video || !v) return;
  const ovs = $$('.st-ovl[data-l]', box); const endEl = $('.st-ovl[data-end]', box);
  const shown = new Set(); let raf = null; let endTimer = null;
  const showLayer = (i, on) => {
    const o = ovs[i]; if (!o) return;
    if (on && !shown.has(i)) { shown.add(i); o.hidden = false; $('iframe', o).srcdoc = stDoc(layers[i].html, f.w, f.h, { transparent: true }); }
    if (!on && shown.has(i)) { shown.delete(i); o.hidden = true; $('iframe', o).srcdoc = ''; }
  };
  const tick = () => {
    const t = video.currentTime - tin;
    $('#st-vt', box).textContent = `${Math.max(0, t).toFixed(1)}s / ${(tout - tin).toFixed(1)}s`;
    layers.forEach((l, i) => showLayer(i, t >= l.start && t < l.end));
    if (video.currentTime >= tout && !video.paused) {
      video.pause(); layers.forEach((l, i) => showLayer(i, false));
      if (endEl && v.endCard) { endEl.hidden = false; $('iframe', endEl).srcdoc = stDoc(v.endCard.html, f.w, f.h); endTimer = setTimeout(() => { endEl.hidden = true; }, (v.endCard.duration || 3) * 1000); }
    }
    if (!video.paused) raf = requestAnimationFrame(tick);
  };
  const btn = $('#st-vplay', box);
  btn.addEventListener('click', () => {
    if (video.paused) {
      if (endEl) endEl.hidden = true; clearTimeout(endTimer);
      if (video.currentTime < tin || video.currentTime >= tout - 0.05) video.currentTime = tin;
      video.play(); btn.innerHTML = `${icon('xcircle')}${esc(sx('pause'))}`; raf = requestAnimationFrame(tick);
    } else { video.pause(); btn.innerHTML = `${icon('play')}${esc(sx('play'))}`; }
  });
  video.addEventListener('pause', () => { btn.innerHTML = `${icon('play')}${esc(sx('play'))}`; cancelAnimationFrame(raf); });
  STS.players.push({ stop: () => { video.pause(); cancelAnimationFrame(raf); clearTimeout(endTimer); } });
}

// ---------- assets ----------
async function stAssetsTab(body) {
  body.innerHTML = '<div class="panel"><div class="skeleton" style="height:180px"></div></div>';
  STS.assets = (await sj('/api/studio/assets')).items;
  body.innerHTML = `<div class="panel"><div class="st-row"><h3 style="margin:0">${esc(sx('assets'))}</h3><span class="hub-spacer"></span><label class="btn yellow sm">${icon('upload')}${esc(sx('upload'))}<input type="file" id="st-aup" accept="image/*,video/*" multiple hidden></label></div>
    <p class="muted hub-small">${esc(sx('uploadSub'))}</p><div id="st-aprog" class="muted hub-small"></div>
    <div class="st-agrid">${STS.assets.map((a) => `<div class="st-asset">${a.kind === 'video' ? `<img src="${esc(a.poster || '')}"><span class="st-vbadge">${icon('play')}${Math.round((a.info || {}).duration || 0)}s</span>` : `<img src="${esc(a.url)}" loading="lazy">`}
      <input type="text" data-adesc="${esc(a.id)}" value="${esc(a.description || '')}" placeholder="${esc(sx('describe'))}"><div class="st-row"><span class="muted hub-small">${esc(a.name)}</span><span class="hub-spacer"></span><button class="icon-btn" data-adel="${esc(a.id)}">${icon('x')}</button></div></div>`).join('')}</div></div>
    <div class="panel"><h3>${esc(sx('builtIn'))}</h3><div class="st-agrid">${STS.meta.photos.map((ph) => `<div class="st-asset"><img src="/studio-assets/photos/${esc(ph.id)}.jpg" loading="lazy"><div class="muted hub-small">${esc(ph.description)}</div></div>`).join('')}</div></div>`;
  $('#st-aup', body).addEventListener('change', async (e) => {
    for (const file of e.target.files) { const a = await stUpload(file, (p) => { $('#st-aprog', body).textContent = `${file.name} · ${sx('uploading', { p })}`; }); if (a) STS.assets.unshift(a); }
    stAssetsTab(body);
  });
  $$('[data-adesc]', body).forEach((i) => i.addEventListener('change', () => sj(`/api/studio/assets/${i.dataset.adesc}`, { method: 'PATCH', body: { description: i.value } }).then(() => showToast(sx('saved'))).catch((er) => showToast(er.message))));
  $$('[data-adel]', body).forEach((b) => b.addEventListener('click', async () => { if (!confirm(sx('confirmDel'))) return; await sj(`/api/studio/assets/${b.dataset.adel}`, { method: 'DELETE' }); stAssetsTab(body); }));
}

// ---------- learnings ----------
async function stLearnings(body) {
  body.innerHTML = '<div class="panel"><div class="skeleton" style="height:180px"></div></div>';
  const s = STS.settings = await sj('/api/studio/settings');
  const rules = (s.rules || []).map((r) => (typeof r === 'string' ? { text: r } : r));
  body.innerHTML = `<div class="panel"><h3>${esc(sx('rulesTitle'))}</h3><p class="muted hub-small">${esc(sx('rulesSub'))}</p>
    <div id="st-rules">${rules.map((r, i) => `<div class="st-rule"><input type="text" data-rule="${i}" value="${esc(r.text)}">${r.by ? `<span class="muted hub-small">${esc(r.by)}</span>` : ''}<button class="icon-btn" data-rdel="${i}">${icon('x')}</button></div>`).join('')}</div>
    <div class="st-row"><input type="text" id="st-rnew" placeholder="${esc(sx('rulePh'))}" style="flex:1"><button class="btn ghost sm" id="st-radd">${icon('plus')}${esc(sx('addRule'))}</button></div></div>
    <div class="panel"><h3>${esc(sx('playbook'))}</h3><textarea id="st-pb" rows="8" style="width:100%" placeholder="${esc(sx('playbookPh'))}">${esc(s.playbook || '')}</textarea>
    <div class="st-actions"><button class="btn yellow sm" id="st-lsave2">${esc(sx('save'))}</button></div></div>`;
  const collect = () => ({ rules: $$('[data-rule]', body).map((i, k) => ({ ...rules[k], text: i.value.trim() })).filter((r) => r.text), playbook: $('#st-pb', body).value });
  const save = async (extra) => { const b = collect(); if (extra) b.rules.push({ text: extra }); await sj('/api/studio/settings', { method: 'PUT', body: b }); showToast(sx('saved')); stLearnings(body); };
  $('#st-radd', body).addEventListener('click', () => { const t = $('#st-rnew', body).value.trim(); if (t) save(t); });
  $('#st-lsave2', body).addEventListener('click', () => save());
  $$('[data-rdel]', body).forEach((b) => b.addEventListener('click', () => { b.closest('.st-rule').querySelector('input').value = ''; save(); }));
}
