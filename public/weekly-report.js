'use strict';
/* Intelligence → Weekly report tab. The saved Monday report on lead quality and
   behavior (lib/pipeline/weekly-report.js), a week picker, and "Ask about this
   report": questions answered by Claude from that week's saved report plus the
   open leads behind its lists (POST /api/weekly-report/ask).
   Loaded after pipeline.js; uses dashboard.js helpers (api, esc, t) at call time. */

(function addWeeklyStrings() {
  const en = {
    in_weekly: 'Weekly report',
    wr_week: 'Week', wr_weekOf: 'Week of {w}', wr_preview: '(preview, not sent yet)', wr_loading: 'Loading the report…', wr_dataLoading: 'The Hub is still loading its data. Try again in a minute.', wr_failed: 'The report could not be loaded: {e}',
    wr_askTitle: 'Ask about this report', wr_askSub: 'Answers come only from this week\'s report and the open leads behind its lists. If the report doesn\'t cover something, it says so.',
    wr_askPh: 'e.g. Which Very Good leads should Eli call first? Why is LATAM\'s Good rate low? What changed vs last week?',
    wr_ask: 'Ask', wr_thinking: 'Reading the report…', wr_you: 'You', wr_ai: 'Report assistant', wr_clear: 'New conversation',
  };
  const es = {
    in_weekly: 'Reporte semanal',
    wr_week: 'Semana', wr_weekOf: 'Semana del {w}', wr_preview: '(vista previa, aún no enviado)', wr_loading: 'Cargando el reporte…', wr_dataLoading: 'El Hub aún está cargando sus datos. Prueba en un minuto.', wr_failed: 'No se pudo cargar el reporte: {e}',
    wr_askTitle: 'Pregunta sobre este reporte', wr_askSub: 'Las respuestas salen solo del reporte de esta semana y de los leads abiertos detrás de sus listas. Si el reporte no lo cubre, lo dice.',
    wr_askPh: 'p. ej. ¿A qué leads Very Good debe llamar Eli primero? ¿Por qué la tasa de Good en LATAM es baja? ¿Qué cambió vs la semana pasada?',
    wr_ask: 'Preguntar', wr_thinking: 'Leyendo el reporte…', wr_you: 'Tú', wr_ai: 'Asistente del reporte', wr_clear: 'Nueva conversación',
  };
  window.I18N.en = { ...window.I18N.en, ...en };
  window.I18N.es = { ...window.I18N.es, ...es };
})();

const WR = { week: new URLSearchParams(location.search).get('week') || null, chats: {} };

window.renderWeeklyReport = async function renderWeeklyReport(root) {
  root.innerHTML = `
    <style>
      .wr-bar{display:flex;align-items:center;gap:10px;justify-content:flex-end;margin:4px 0 -8px}
      .wr-bar select{font:inherit;font-size:13px;padding:6px 8px;border:1px solid var(--line,#D5DCE5);border-radius:8px;background:var(--surface,#fff);color:inherit}
      .wr-ask{max-width:1080px;margin:0 auto 40px;padding:0 20px}
      .wr-ask .card{background:#fff;color:#0B0B0F;border:1px solid #E3E8EF;border-left:4px solid #F5B93E;border-radius:14px;padding:20px}
      .wr-ask h2{font-size:20px;margin:0 0 4px;color:#0E1B2C}.wr-ask .sub{color:#6B7684;font-size:12.5px;margin:0 0 12px}
      .wr-ask textarea{width:100%;box-sizing:border-box;min-height:70px;font:inherit;font-size:14px;padding:10px;border:1px solid #D5DCE5;border-radius:10px;resize:vertical;background:#fff;color:#0B0B0F}
      .wr-ask .row{display:flex;gap:8px;justify-content:flex-end;margin-top:8px}
      .wr-ask button{font:inherit;font-weight:700;font-size:13px;border:0;border-radius:8px;padding:9px 14px;cursor:pointer}
      .wr-ask .go{background:#2381FF;color:#fff}.wr-ask .go[disabled]{opacity:.6;cursor:default}.wr-ask .ghost{background:#EFF6FF;color:#1D4ED8}
      .wr-msg{margin:12px 0 0;padding:12px 14px;border-radius:10px;font-size:14px;line-height:1.5;white-space:pre-wrap}
      .wr-msg.u{background:#EFF6FF}.wr-msg.a{background:#F8FAFC;border:1px solid #EEF1F5}.wr-msg.err{background:#FDF3D7}
      .wr-msg b.who{display:block;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#6B7684;margin-bottom:4px}
    </style>
    <div class="wr-bar"><label for="wr-week">${esc(t('wr_week'))}</label><select id="wr-week" aria-label="${esc(t('wr_week'))}"></select></div>
    <div id="wr-body"><div class="panel"><p class="panel-sub">${esc(t('wr_loading'))}</p></div></div>
    <div class="wr-ask" id="wr-ask" hidden>
      <div class="card">
        <h2>${esc(t('wr_askTitle'))}</h2>
        <p class="sub">${esc(t('wr_askSub'))}</p>
        <div id="wr-thread"></div>
        <textarea id="wr-q" maxlength="1000" placeholder="${esc(t('wr_askPh'))}"></textarea>
        <div class="row"><button class="ghost" id="wr-clear" type="button">${esc(t('wr_clear'))}</button><button class="go" id="wr-go" type="button">${esc(t('wr_ask'))}</button></div>
      </div>
    </div>`;
  const body = root.querySelector('#wr-body');
  const sel = root.querySelector('#wr-week');
  let d;
  try {
    const res = await api('/api/weekly-report' + (WR.week ? '?week=' + encodeURIComponent(WR.week) : ''));
    d = await res.json();
  } catch (e) { body.innerHTML = `<div class="panel"><p class="panel-sub">${esc(t('wr_failed', { e: e.message }))}</p></div>`; return; }
  if (d.error) { body.innerHTML = `<div class="panel"><p class="panel-sub">${esc(d.loading ? t('wr_dataLoading') : t('wr_failed', { e: d.error }))}</p></div>`; return; }
  WR.week = d.week;
  body.innerHTML = d.html; // built by the server from escaped data
  const weeks = (d.weeks || []).slice();
  if (!weeks.includes(d.week)) weeks.push(d.week);
  weeks.sort().reverse();
  sel.innerHTML = weeks.map((w) => `<option value="${esc(w)}">${esc(t('wr_weekOf', { w }))}${w === d.week && !d.saved ? ' ' + esc(t('wr_preview')) : ''}</option>`).join('');
  sel.value = d.week;
  sel.addEventListener('change', () => { WR.week = sel.value; window.renderWeeklyReport(root); });
  // In-page links (#usa, #actions…) scroll inside the Hub instead of changing the route.
  body.querySelectorAll('nav a[href^="#"]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); const el = body.querySelector(a.getAttribute('href')); if (el) el.scrollIntoView({ behavior: 'smooth' }); }));

  // ---- Ask about this report ----
  const ask = root.querySelector('#wr-ask'); ask.hidden = false;
  const thread = root.querySelector('#wr-thread');
  const q = root.querySelector('#wr-q');
  const go = root.querySelector('#wr-go');
  const chat = WR.chats[d.week] || (WR.chats[d.week] = []);
  const draw = () => {
    thread.replaceChildren(...chat.map((m) => {
      const div = document.createElement('div');
      div.className = 'wr-msg ' + (m.error ? 'err' : m.role === 'user' ? 'u' : 'a');
      const who = document.createElement('b'); who.className = 'who'; who.textContent = m.role === 'user' ? t('wr_you') : t('wr_ai');
      div.append(who, document.createTextNode(m.content));
      return div;
    }));
  };
  draw();
  const send = async () => {
    const question = q.value.trim();
    if (!question || go.disabled) return;
    const history = chat.filter((m) => !m.error).map((m) => ({ role: m.role, content: m.content }));
    chat.push({ role: 'user', content: question });
    q.value = ''; go.disabled = true; go.textContent = t('wr_thinking'); draw();
    try {
      const res = await api('/api/weekly-report/ask', { method: 'POST', body: { week: d.week, question, history } });
      const r = await res.json();
      if (r.error) throw new Error(r.error);
      chat.push({ role: 'assistant', content: r.answer });
    } catch (e) { chat.push({ role: 'assistant', content: e.message, error: true }); }
    go.disabled = false; go.textContent = t('wr_ask'); draw();
  };
  go.addEventListener('click', send);
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); });
  root.querySelector('#wr-clear').addEventListener('click', () => { chat.length = 0; draw(); });
};
