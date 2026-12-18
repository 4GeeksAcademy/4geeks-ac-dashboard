'use strict';
// ---------------------------------------------------------------------------
// Lali's fixed messages to reps, in English and Spanish. A rep with
// lang: 'es' (Spain and LATAM) gets Spanish; everyone else English.
// Leadership messages (brief, recap, scorecard, escalations) stay in English.
// Notes written to ActiveCampaign are always English (see brain.js).
// ---------------------------------------------------------------------------
const pl = (n, one, many) => (n === 1 ? one : many);

const en = {
  // morning list
  morningHeader: (name, n, total, more) => `☀️ Good morning ${name}! *${n} leads* for today${total > n ? ` (${total} on your list, ${more} more in the Hub)` : ''}.`,
  tierCounts: (c, L) => `🔴 ${L.top}: ${c.top} · 🟡 ${L.push}: ${c.push} · ⚪ ${L.revive}: ${c.revive}`,
  apptsToday: (list) => `📅 Appointments today: ${list}`,
  answerInThreads: 'Answer in each lead\'s thread — no need to tag me. I\'ll suggest the ActiveCampaign update and you confirm with one click.',
  morningEmpty: (name) => `☀️ Good morning ${name}! No Good / Very Good leads waiting on you today. I'll ping you when a new one comes in.`,
  tiers: { top: 'Highest priority', push: 'Next tier', revive: 'Worth a call (older contact)' },
  // check-in
  checkinDone: (name) => `🙌 ${name}, every lead I asked about today has an answer. Thanks!`,
  checkinOpen: (name, n) => `Before you log off, ${name}: ${n} ${pl(n, 'lead', 'leads')} still ${pl(n, 'needs', 'need')} an answer in ${pl(n, 'its thread', 'their threads')}:\n`,
  openThread: 'open thread',
  // commands / errors
  listNow: 'Your list right now:',
  listEmpty: 'No Good / Very Good leads waiting on you right now.',
  whichLead: 'Got it — which lead is this about? Answer inside the lead\'s thread (or start with their first name) so I file it in the right place.',
  leadGone: 'I can\'t find this lead in the current data any more (closed or moved). Nothing to update.',
  aiFailed: '⚠️ I couldn\'t process that just now. Your message is saved here; I\'ll try again on your next message.',
  // proposals
  saveTitle: 'Save to ActiveCampaign?',
  sensitiveNote: '_⚠️ changes data that marketing uses (stage, score or lost) — please double-check._',
  shadowNote: '_Shadow mode: confirming will not write anything._',
  btnSave: '✅ Save', btnReject: '✏️ Not right',
  propGone: '⏱️ This proposal is no longer available.',
  onlyOwner: (name) => `Only ${name || 'the rep'} or a team lead can confirm this one.`,
  propExpired: '⏱️ This proposal expired. Tell me again in the thread if it still applies.',
  propRejected: (who) => `✏️ ${who} said this isn't right — nothing was saved. Tell me what's correct in this thread and I'll redo it.`,
  saved: (who) => `✅ Saved to ActiveCampaign by ${who}`,
  confirmedShadow: (who) => `👀 Confirmed (shadow mode) by ${who}`,
  notWritten: 'not written (shadow mode)',
  // appointments
  apptReminder: (what, n, at, ctx) => `⏰ ${what || 'Call'} with ${n} at ${at}.${ctx ? ` Context: ${ctx}` : ''}`,
  apptHappened: (what, n) => `Did the ${what || 'call'} with ${n} happen? What came out of it, and what's next?`,
  checkBack: (n) => `Checking back on ${n}: any news?`,
  nextStepQ: (n) => `What's the next step with ${n}, and when?`,
  // new leads
  scored: (s) => `Scored *${s}*.`,
  slaNow: (m) => `⚡ Leads called within ${m} minutes convert far better: call now, then tell me here how it went.`,
  slaLater: (at) => `⚡ Call first thing at ${at}, then tell me here how it went.`,
  newLead: (n) => `🆕 *New lead assigned: ${n}*`,
  moreAssigned: (k) => `…and ${k} more leads were just assigned to you. They're in ActiveCampaign; the Good / Very Good ones will be on your morning list.`,
  speedNudge: (who, n, m) => `⏱️ ${who} ${n} came in ${m} min ago and I don't see a call or text yet. Every minute counts: can you call now?`,
  // ladder
  ladder1: (who, k) => `🔔 ${who} ${k} ${pl(k, 'lead is', 'leads are')} still waiting for your answer:\n`,
  ladder2: (who) => `🔔🔔 ${who} second reminder. If these stay unanswered I'll flag them to Marcelo and Valentina:\n`,
  // signals
  callSeen: (n, at, mins) => `📞 I see a call with ${n} at ${at}${mins ? ` (${mins} min)` : ''}. What came out of it, and what's the next step?`,
  how: { texted: 'texted', missed: 'called and nobody picked up', called: 'called' },
  inbound: (n, how, at, who, quietDays) => `${quietDays ? `🔥 ${n} is back after ${quietDays} days of silence and ` : `💬 ${n} `}${how} at ${at}. ${who} call back now while they're warm.`,
  signalNudge: (who, n, how, m) => `⏱️ ${who} ${n} ${how} ${m} min ago and I don't see a reply yet. Can someone get back to them now?`,
  emailClick: (n, what, at, who) => `🔥 ${n} just ${what} (${at}). ${who} they're looking right now: call or text while it's fresh.`,
  clickedLink: 'clicked a link in an email',
  emailOpens: (n, k, last, who) => `👀 ${n} has opened our emails ${k} times today (last: ${last || 'an email'}). ${who} good moment for a call.`,
  // calendar
  calCancelled: (n, what, when, who) => `📅 ${n} cancelled the ${what} on ${when}. ${who} can you rebook it today?`,
  calMoved: (n, what, when) => `📅 ${n}'s ${what} moved to ${when}. I'll remind you 15 minutes before.`,
  calBooked: (n, what, when) => `📅 ${n} booked a ${what} for ${when}. I'll remind you 15 minutes before and ask how it went after.`,
  kinds: { call: 'call', meeting: 'meeting', 'info session': 'info session', other: 'meeting' },
  // no-show recovery
  rec0: (n) => `🔁 Did ${n} rebook? If not, a short text now works best: _"Hi ${n}, sorry we missed each other! Would later today or tomorrow work better? Here's my calendar: …"_`,
  recLast: (n, d) => `🔁 Last recovery try for ${n} (day ${d} after the no-show). Any answer? If not, should we park them for a later cohort or close as lost?`,
  recMid: (n, d) => `🔁 Day ${d} after ${n}'s no-show: any reply? Try a different channel than last time (call, text, WhatsApp or email).`,
  // closing
  closeOld: (n, d) => `💰 ${n} got the offer ${d} days ago and hasn't enrolled. Is this still alive? What would close it this week, or should we close it as lost?`,
  closeFin: (n, d) => `💰 ${n} got the offer ${d} ${pl(d, 'day', 'days')} ago. Where's the financing at, and what's missing to enroll?`,
  closePaper: (n, d) => `💰 ${n} got the offer ${d} ${pl(d, 'day', 'days')} ago. Signed the agreement and paid the registration? If not, what's holding it?`,
  closeAny: (n, d) => `💰 ${n} got the offer ${d} ${pl(d, 'day', 'days')} ago. Have they reacted? What's blocking the enrollment, and when do you talk next?`,
  noNextStep: (n) => `📌 ${n} has no next step on the calendar. What's the move, and when?`,
  enrolled: (n) => `🎉 ${n} is enrolled! Great work.`,
  // lead thread (agenda.js)
  notScored: 'not scored', touchedToday: 'touched today', lastTouch: (d) => `last touch ${d}d ago`, waitingUs: '*waiting on us*', waitingThem: 'waiting on them', suggested: 'Suggested',
  next: { call: 'Call', sms: 'Text', email: 'Email', whatsapp: 'WhatsApp', send_offer: 'Send the offer', send_financing: 'Send financing', book_call: 'Book a call', close_lost: 'Consider closing as lost', wait: 'Wait' },
  when: { today: 'today', this_week: 'this week', next_week: 'next week', later: 'later' },
  q: {
    reachedOut: (n, when) => `${n} reached out last${when ? ` (${when})` : ''} and is waiting on us. Has anyone answered? What's the plan today?`,
    afterCall: (n) => `The last thing on ${n}'s record is a call. What came out of it, and what's the next step?`,
    financing: (n) => `Where is ${n}'s financing at: approved, pending or declined? What's missing?`,
    paperwork: (n) => `Has ${n} signed the enrollment agreement and paid the registration? If not, what's holding it?`,
    offer: (n) => `${n} has the offer. Have they reacted to it? When are you talking next?`,
    decision: (n) => `${n} is deciding. What would get them to yes, and when is the next touch?`,
    notReached: (n) => `Have you been able to reach ${n} yet? When is the next attempt?`,
    generic: (n) => `What's the next step with ${n}, and when?`,
  },
  // first look (firstlook.js)
  fl: {
    none: '⚪ *First look:* not enough history to say. _Not scored yet — your call after you talk to them._',
    basis: { campaign: 'this campaign', source: 'this source', course: 'this course', market: 'this market overall' },
    verdict: { promising: '🟢 Looks promising', average: '🟡 Looks average', below: '🔴 Below average', unknown: '⚪ No clear signal' },
    line: (v, rate, n, basis, vs) => `${v} — *first look:* ${rate} of ${n} past leads from ${basis} were scored Good+${vs}.`,
    vs: (region, base) => ` (${region} average ${base})`,
    engagement: (e) => ` Email engagement: ${e}.`,
    tail: ' _Not scored yet — your call after you talk to them._',
  },
};

const es = {
  morningHeader: (name, n, total, more) => `☀️ ¡Buenos días ${name}! *${n} ${pl(n, 'lead', 'leads')}* para hoy${total > n ? ` (${total} en tu lista, ${more} más en el Hub)` : ''}.`,
  tierCounts: (c, L) => `🔴 ${L.top}: ${c.top} · 🟡 ${L.push}: ${c.push} · ⚪ ${L.revive}: ${c.revive}`,
  apptsToday: (list) => `📅 Citas de hoy: ${list}`,
  answerInThreads: 'Responde en el hilo de cada lead, no hace falta etiquetarme. Te propongo la actualización en ActiveCampaign y la confirmas con un clic.',
  morningEmpty: (name) => `☀️ ¡Buenos días ${name}! Hoy no tienes leads Good / Very Good pendientes. Te aviso cuando entre uno nuevo.`,
  tiers: { top: 'Máxima prioridad', push: 'Siguiente nivel', revive: 'Vale la pena llamar (contacto antiguo)' },
  checkinDone: (name) => `🙌 ${name}, todos los leads por los que pregunté hoy tienen respuesta. ¡Gracias!`,
  checkinOpen: (name, n) => `Antes de desconectarte, ${name}: ${n} ${pl(n, 'lead todavía necesita', 'leads todavía necesitan')} respuesta en su hilo:\n`,
  openThread: 'abrir hilo',
  listNow: 'Tu lista ahora mismo:',
  listEmpty: 'Ahora mismo no tienes leads Good / Very Good pendientes.',
  whichLead: 'Entendido. ¿De qué lead se trata? Responde dentro del hilo del lead (o empieza con su nombre) para guardarlo en el lugar correcto.',
  leadGone: 'Ya no encuentro este lead en los datos actuales (cerrado o movido). No hay nada que actualizar.',
  aiFailed: '⚠️ No pude procesar eso ahora. Tu mensaje queda guardado aquí; lo intento de nuevo con tu próximo mensaje.',
  saveTitle: '¿Guardar en ActiveCampaign?',
  sensitiveNote: '_⚠️ cambia datos que usa marketing (etapa, score o perdido): revísalo bien._',
  shadowNote: '_Modo prueba: confirmar no escribe nada._',
  btnSave: '✅ Guardar', btnReject: '✏️ No es correcto',
  propGone: '⏱️ Esta propuesta ya no está disponible.',
  onlyOwner: (name) => `Solo ${name || 'el asesor'} o un líder del equipo puede confirmar esto.`,
  propExpired: '⏱️ Esta propuesta caducó. Vuelve a contármelo en el hilo si todavía aplica.',
  propRejected: (who) => `✏️ ${who} dijo que no es correcto: no se guardó nada. Cuéntame en este hilo qué es lo correcto y lo rehago.`,
  saved: (who) => `✅ Guardado en ActiveCampaign por ${who}`,
  confirmedShadow: (who) => `👀 Confirmado (modo prueba) por ${who}`,
  notWritten: 'no escrito (modo prueba)',
  apptReminder: (what, n, at, ctx) => `⏰ ${what ? what[0].toUpperCase() + what.slice(1) : 'Llamada'} con ${n} a las ${at}.${ctx ? ` Contexto: ${ctx}` : ''}`,
  apptHappened: (what, n) => `¿Se hizo la ${what || 'llamada'} con ${n}? ¿Qué salió y cuál es el siguiente paso?`,
  checkBack: (n) => `Retomo lo de ${n}: ¿alguna novedad?`,
  nextStepQ: (n) => `¿Cuál es el siguiente paso con ${n} y cuándo?`,
  scored: (s) => `Score: *${s}*.`,
  slaNow: (m) => `⚡ Los leads que se llaman en los primeros ${m} minutos convierten mucho mejor: llama ya y cuéntame aquí cómo fue.`,
  slaLater: (at) => `⚡ Llámalo a primera hora (${at}) y cuéntame aquí cómo fue.`,
  newLead: (n) => `🆕 *Nuevo lead asignado: ${n}*`,
  moreAssigned: (k) => `…y te acaban de asignar ${k} leads más. Están en ActiveCampaign; los Good / Very Good aparecerán en tu lista de la mañana.`,
  speedNudge: (who, n, m) => `⏱️ ${who} ${n} entró hace ${m} min y todavía no veo llamada ni mensaje. Cada minuto cuenta: ¿puedes llamar ya?`,
  ladder1: (who, k) => `🔔 ${who} ${k} ${pl(k, 'lead sigue', 'leads siguen')} esperando tu respuesta:\n`,
  ladder2: (who) => `🔔🔔 ${who} segundo recordatorio. Si siguen sin respuesta, se los paso a Marcelo y Valentina:\n`,
  callSeen: (n, at, mins) => `📞 Veo una llamada con ${n} a las ${at}${mins ? ` (${mins} min)` : ''}. ¿Qué salió y cuál es el siguiente paso?`,
  how: { texted: 'escribió', missed: 'llamó y nadie contestó', called: 'llamó' },
  inbound: (n, how, at, who, quietDays) => `${quietDays ? `🔥 ${n} volvió después de ${quietDays} días en silencio y ` : `💬 ${n} `}${how} a las ${at}. ${who} devuélvele el contacto ya, ahora que está caliente.`,
  signalNudge: (who, n, how, m) => `⏱️ ${who} ${n} ${how} hace ${m} min y todavía no veo respuesta. ¿Alguien puede contestarle ya?`,
  emailClick: (n, what, at, who) => `🔥 ${n} acaba de ${what} (${at}). ${who} lo está mirando ahora mismo: llama o escribe mientras está fresco.`,
  clickedLink: 'hacer clic en un enlace de un email',
  emailOpens: (n, k, last, who) => `👀 ${n} abrió nuestros emails ${k} veces hoy (último: ${last || 'un email'}). ${who} buen momento para llamar.`,
  calCancelled: (n, what, when, who) => `📅 ${n} canceló la ${what} del ${when}. ${who} ¿puedes reagendarla hoy?`,
  calMoved: (n, what, when) => `📅 La ${what} con ${n} se movió al ${when}. Te aviso 15 minutos antes.`,
  calBooked: (n, what, when) => `📅 ${n} agendó una ${what} para el ${when}. Te aviso 15 minutos antes y después te pregunto cómo fue.`,
  kinds: { call: 'llamada', meeting: 'reunión', 'info session': 'sesión informativa', other: 'reunión' },
  rec0: (n) => `🔁 ¿${n} volvió a agendar? Si no, un mensaje corto ahora funciona mejor: _"¡Hola ${n}! Siento que no pudimos hablar. ¿Te viene mejor más tarde hoy o mañana? Aquí tienes mi calendario: …"_`,
  recLast: (n, d) => `🔁 Último intento de recuperación con ${n} (día ${d} después de no presentarse). ¿Alguna respuesta? Si no, ¿lo dejamos para otra cohorte o lo cerramos como perdido?`,
  recMid: (n, d) => `🔁 Día ${d} después de que ${n} no se presentó: ¿alguna respuesta? Prueba otro canal distinto al de la última vez (llamada, SMS, WhatsApp o email).`,
  closeOld: (n, d) => `💰 ${n} recibió la oferta hace ${d} días y no se ha matriculado. ¿Sigue vivo? ¿Qué lo cerraría esta semana, o lo cerramos como perdido?`,
  closeFin: (n, d) => `💰 ${n} recibió la oferta hace ${d} ${pl(d, 'día', 'días')}. ¿Cómo va la financiación y qué falta para matricularse?`,
  closePaper: (n, d) => `💰 ${n} recibió la oferta hace ${d} ${pl(d, 'día', 'días')}. ¿Firmó el acuerdo y pagó la reserva? Si no, ¿qué lo frena?`,
  closeAny: (n, d) => `💰 ${n} recibió la oferta hace ${d} ${pl(d, 'día', 'días')}. ¿Ha reaccionado? ¿Qué bloquea la matrícula y cuándo vuelven a hablar?`,
  noNextStep: (n) => `📌 ${n} no tiene ningún siguiente paso agendado. ¿Cuál es el movimiento y cuándo?`,
  enrolled: (n) => `🎉 ¡${n} se matriculó! Gran trabajo.`,
  notScored: 'sin score', touchedToday: 'contactado hoy', lastTouch: (d) => `último contacto hace ${d}d`, waitingUs: '*esperando por nosotros*', waitingThem: 'esperando por el lead', suggested: 'Sugerido',
  next: { call: 'Llamar', sms: 'SMS', email: 'Email', whatsapp: 'WhatsApp', send_offer: 'Enviar la oferta', send_financing: 'Enviar financiación', book_call: 'Agendar llamada', close_lost: 'Valorar cerrarlo como perdido', wait: 'Esperar' },
  when: { today: 'hoy', this_week: 'esta semana', next_week: 'la próxima semana', later: 'más adelante' },
  q: {
    reachedOut: (n, when) => `${n} fue quien escribió último${when ? ` (${when})` : ''} y está esperando por nosotros. ¿Alguien le respondió? ¿Cuál es el plan hoy?`,
    afterCall: (n) => `Lo último en el registro de ${n} es una llamada. ¿Qué salió y cuál es el siguiente paso?`,
    financing: (n) => `¿Cómo va la financiación de ${n}: aprobada, pendiente o rechazada? ¿Qué falta?`,
    paperwork: (n) => `¿${n} firmó el acuerdo de matrícula y pagó la reserva? Si no, ¿qué lo frena?`,
    offer: (n) => `${n} tiene la oferta. ¿Ha reaccionado? ¿Cuándo vuelven a hablar?`,
    decision: (n) => `${n} está decidiendo. ¿Qué haría falta para el sí y cuándo es el próximo contacto?`,
    notReached: (n) => `¿Pudiste contactar a ${n}? ¿Cuándo es el próximo intento?`,
    generic: (n) => `¿Cuál es el siguiente paso con ${n} y cuándo?`,
  },
  fl: {
    none: '⚪ *Primera impresión:* no hay suficiente historial para decirlo. _Aún sin score: tú decides después de hablar con él._',
    basis: { campaign: 'esta campaña', source: 'esta fuente', course: 'este curso', market: 'este mercado en general' },
    verdict: { promising: '🟢 Pinta bien', average: '🟡 Normal', below: '🔴 Por debajo de la media', unknown: '⚪ Sin señal clara' },
    line: (v, rate, n, basis, vs) => `${v} — *primera impresión:* el ${rate} de ${n} leads anteriores de ${basis} tuvieron score Good+${vs}.`,
    vs: (region, base) => ` (media de ${region}: ${base})`,
    engagement: (e) => ` Interacción con emails: ${e}.`,
    tail: ' _Aún sin score: tú decides después de hablar con él._',
  },
};

const LANGS = { en, es };
/** Strings for a rep (or a language code). */
function T(repOrLang) {
  const lang = typeof repOrLang === 'string' ? repOrLang : repOrLang && repOrLang.lang;
  return LANGS[lang] || en;
}

module.exports = { T, en, es };
