// ---------------------------------------------------------------------------
// Campaign Studio — Claude as the designer.
//
// Claude writes each design as HTML/CSS pages (free layout, not templates),
// inside the 4Geeks design system from brand.js. Every revision sends the
// CURRENT design back with the team's feedback, so nothing starts from
// scratch: Claude changes what was asked and keeps the rest.
//
// Output format (tags, not JSON — HTML inside JSON breaks too easily):
//   <design name="..." angle="..." look="...">
//     <page duration="3">…html…</page> …
//   </design>
//   <copy>{ "meta_ads": {"headline": "...", ...}, ... }</copy>
//   <note>one line on what changed / why</note>
// ---------------------------------------------------------------------------
const fs = require('fs');
const B = require('./brand');
const { filePath } = require('./store');

const MODEL = () => process.env.STUDIO_MODEL || 'claude-opus-5-5';

// Designs are long (every page's HTML + CSS + inline SVG + copy). A carousel of
// 6-8 slides or a 6-scene motion piece used to run past the old 24k limit, the
// reply was cut before </design> and the whole design was thrown away.
// Now: a much larger limit, streamed (no long silent request), and if Claude
// still stops at the limit we ask it to carry on from where it stopped.
const MAX_TOKENS = () => Number(process.env.STUDIO_MAX_TOKENS) || 64000;
const MAX_CONTINUATIONS = 2;

async function callOnce({ system, messages, maxTokens }) {
  const r = await fetch(`${(process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '')}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL(), max_tokens: maxTokens, system, messages, stream: true }),
  });
  if (!r.ok) { const e = new Error(`Anthropic API error (${r.status}): ${(await r.text()).slice(0, 300)}`); e.status = 502; throw e; }
  let text = ''; let stop = null; let buf = '';
  const handle = (line) => {
    if (!line.startsWith('data:')) return;
    let ev; try { ev = JSON.parse(line.slice(5).trim()); } catch (e) { return; }
    if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') text += ev.delta.text;
    else if (ev.type === 'message_delta' && ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason;
    else if (ev.type === 'error') { const e = new Error(`Anthropic API error: ${(ev.error && ev.error.message) || 'stream error'}`); e.status = 502; throw e; }
  };
  const decoder = new TextDecoder();
  for await (const chunk of r.body) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let i; while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
  }
  if (buf.trim()) handle(buf.trim());
  return { text, stop };
}

async function claude({ system, content, maxTokens = MAX_TOKENS(), continueIfCut = true }) {
  if (!process.env.ANTHROPIC_API_KEY) { const e = new Error('ANTHROPIC_API_KEY not configured on the server'); e.status = 500; throw e; }
  const messages = [{ role: 'user', content }];
  let { text, stop } = await callOnce({ system, messages, maxTokens });
  for (let n = 0; continueIfCut && stop === 'max_tokens' && n < MAX_CONTINUATIONS; n++) {
    console.warn(`[studio] Claude hit max_tokens (${text.length} chars) — asking it to continue (${n + 1}/${MAX_CONTINUATIONS})`);
    messages.push({ role: 'assistant', content: text });
    messages.push({ role: 'user', content: 'Your reply was cut off by the length limit. Continue EXACTLY where it stopped — the very next character — with no preamble and without repeating anything already written.' });
    const more = await callOnce({ system, messages, maxTokens });
    text += more.text; stop = more.stop;
    messages.splice(-2, 2);
  }
  if (stop === 'max_tokens') console.warn('[studio] Claude hit max_tokens even after continuing');
  return text;
}

const attr = (s, name) => { const m = String(s).match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i')); return m ? m[1] : ''; };
function parseDesign(text) {
  const t = String(text || '');
  // A reply cut off before </design> still has its finished pages: keep them
  // rather than losing the whole design.
  const d = t.match(/<design\b([^>]*)>([\s\S]*?)<\/design>/i) || t.match(/<design\b([^>]*)>([\s\S]*)$/i);
  if (!d) throw new Error('Claude did not return a design (no <design> block in the reply)');
  const pages = [...d[2].matchAll(/<page\b([^>]*)>([\s\S]*?)<\/page>/gi)].map((m) => ({ html: m[2].trim(), duration: Number(attr(m[1], 'duration')) || null }));
  if (!pages.length) throw new Error('Claude returned a design with no pages');
  let copy = null;
  const c = t.match(/<copy>([\s\S]*?)<\/copy>/i);
  if (c) { try { const j = c[1].trim().replace(/^```(?:json)?/i, '').replace(/```$/, ''); copy = JSON.parse(j.slice(j.indexOf('{'), j.lastIndexOf('}') + 1)); } catch (e) { copy = null; } }
  const n = t.match(/<note>([\s\S]*?)<\/note>/i);
  return { name: attr(d[1], 'name'), angle: attr(d[1], 'angle'), look: attr(d[1], 'look'), pages, copy, note: n ? n[1].trim() : '' };
}
function parseLayers(text) {
  const t = String(text || '');
  const layers = [...t.matchAll(/<layer\b([^>]*)>([\s\S]*?)<\/layer>/gi)].map((m) => ({
    name: attr(m[1], 'name'), start: Number(attr(m[1], 'start')) || 0, end: Number(attr(m[1], 'end')) || 0, html: m[2].trim(),
  })).filter((l) => l.end > l.start);
  const e = t.match(/<endcard\b([^>]*)>([\s\S]*?)<\/endcard>/i);
  let copy = null; const c = t.match(/<copy>([\s\S]*?)<\/copy>/i);
  if (c) { try { const j = c[1]; copy = JSON.parse(j.slice(j.indexOf('{'), j.lastIndexOf('}') + 1)); } catch (err) { copy = null; } }
  const n = t.match(/<note>([\s\S]*?)<\/note>/i);
  if (!layers.length && !e) throw new Error('Claude returned no overlay layers');
  return { layers, endCard: e ? { html: e[2].trim(), duration: Number(attr(e[1], 'duration')) || 3 } : null, copy, note: n ? n[1].trim() : '' };
}

function learnings(settings) {
  const rules = (settings && settings.rules || []).map((r) => (typeof r === 'string' ? r : r.text)).filter(Boolean);
  const pb = settings && settings.playbook;
  return `${rules.length ? `\nTEAM RULES (learned from past feedback; always follow)\n${rules.map((r) => `- ${r}`).join('\n')}` : ''}${pb ? `\nPLAYBOOK (what works for us)\n${pb}` : ''}`;
}
function examplesBlock(examples = []) {
  if (!examples.length) return '';
  return `\nAPPROVED DESIGNS THE TEAM LIKED (match this level of craft and feel; never copy their text):\n${examples.map((e) => `<example look="${e.look || ''}" format="${e.format}">\n${e.pages.slice(0, 2).map((p) => p.html).join('\n<!-- next page -->\n').slice(0, 9000)}\n</example>`).join('\n')}`;
}
function system({ settings, assets, motion, examples }) {
  return `You are the senior art director, motion designer and performance copywriter of 4Geeks Academy, an AI-first tech school. You design finished, publish-ready marketing pieces for the 4Geeks marketing team inside their Campaign Studio. The team reviews your work in the app, asks for changes, and exports PNG/MP4.

${B.designRules()}

${B.assetCatalog(assets)}

${B.HTML_CONTRACT}
${motion ? `\n${B.MOTION_CONTRACT}` : ''}
${learnings(settings)}
${examplesBlock(examples)}`;
}

function briefText(p) {
  const b = p.brief || {};
  const fmt = B.FORMATS[p.format] || B.FORMATS.square;
  return [
    `WHAT: ${B.KINDS[p.kind] || p.kind}`,
    `FORMAT: ${p.format} — canvas ${fmt.w}×${fmt.h}px (${fmt.use})`,
    `MARKET / LANGUAGE: ${p.market || 'USA'} — write ALL copy in ${B.MARKETS[p.market] || B.MARKETS.USA}`,
    (p.channels || []).length ? `CHANNELS: ${(p.channels || []).map((c) => (B.CHANNELS[c] || {}).label || c).join(', ')}` : '',
    b.program ? `PROGRAM / OFFER: ${b.program}` : '',
    b.goal ? `GOAL: ${b.goal}` : '',
    b.audience ? `AUDIENCE: ${b.audience}` : '',
    b.message ? `THE REQUEST, IN THE TEAM'S WORDS: ${b.message}` : '',
    b.exactText ? `EXACT TEXT TO USE WORD FOR WORD (do not rewrite, translate or shorten it):\n${b.exactText}` : '',
    b.offer ? `OFFER / PROMO (exactly as written): ${b.offer}` : 'OFFER / PROMO: none — do not invent discounts, prices or deadlines',
    b.cta ? `CALL TO ACTION: ${b.cta}` : '',
    b.url ? `LINK / URL TO SHOW: ${b.url}` : '',
    p.kind === 'carousel' ? `SLIDES: ${b.slides || '5-8'} — slide 1 is the hook, the last one the CTA; every slide is a page.` : '',
    p.kind === 'motion' ? `LENGTH: about ${b.seconds || 15} seconds in total.` : '',
  ].filter(Boolean).join('\n');
}

const COPY_SPEC = (channels) => `After the design, write the post/ad copy for each channel as <copy>{ ... }</copy> JSON, keys = ${JSON.stringify(channels && channels.length ? channels : ['meta_ads'])}, each {"headline": str, "primary_text": str, "caption": str, "cta": str, "hashtags": [str]} (short, native to that platform, same language as the design).`;

function refImageBlocks(refs = []) {
  return refs.slice(0, 4).map((a) => {
    try {
      const buf = fs.readFileSync(filePath(a.rel));
      if (buf.length > 4.5 * 1024 * 1024) return null;
      const mt = /\.png$/i.test(a.rel) ? 'image/png' : /\.webp$/i.test(a.rel) ? 'image/webp' : /\.gif$/i.test(a.rel) ? 'image/gif' : 'image/jpeg';
      return { type: 'image', source: { type: 'base64', media_type: mt, data: buf.toString('base64') } };
    } catch (e) { return null; }
  }).filter(Boolean);
}

async function generate({ project, settings, assets, examples, option, of, look, avoid = [] }) {
  const refs = (assets || []).filter((a) => (project.brief && project.brief.references || []).includes(a.id));
  const content = [
    ...refImageBlocks(refs),
    { type: 'text', text: `${refs.length ? 'The images above are REFERENCES the team attached (style, layout or content to take inspiration from).\n\n' : ''}BRIEF
${briefText(project)}

You are designing OPTION ${option} of ${of}. Each option takes a genuinely different creative angle (e.g. aspiration, ROI/salary, fear of being left behind, social proof, myth-busting, native/UGC, bold statement).
LOOK for this option: ${look === 'surprise' || !look ? 'your choice — pick the look that best fits this option' : `${look} — ${B.LOOKS[look] || look}`}.
${avoid.length ? `Other options already use these angles/headlines; do something clearly different: ${avoid.join(' | ')}` : ''}

Return:
<design name="short name" angle="the angle in 3-6 words" look="look key">
${project.kind === 'motion' ? '<page duration="2.5">scene html</page> (one per scene)' : project.kind === 'carousel' ? '<page>slide html</page> (one per slide)' : '<page>html</page>'}
</design>
${COPY_SPEC(project.channels)}` },
  ];
  return parseDesign(await claude({ system: system({ settings, assets, motion: project.kind === 'motion', examples }), content }));
}

function designBlock(pages, kind) {
  return `<design>\n${pages.map((p, i) => `<page${kind === 'motion' ? ` duration="${p.duration || 3}"` : ''}><!-- page ${i + 1} -->\n${p.html}\n</page>`).join('\n')}\n</design>`;
}

async function revise({ project, design, pages, feedback, pageIndex = null, settings, assets, history = [] }) {
  const refs = (assets || []).filter((a) => (feedback.references || []).includes(a.id));
  const content = [
    ...refImageBlocks(refs),
    { type: 'text', text: `BRIEF (for context)
${briefText({ ...project, format: design.format })}

CURRENT DESIGN (version the team is looking at):
${designBlock(pages, project.kind)}
${history.length ? `\nEARLIER FEEDBACK ALREADY APPLIED (keep honoring it):\n${history.slice(-8).map((h) => `- ${h}`).join('\n')}` : ''}

THE TEAM'S FEEDBACK NOW${pageIndex != null ? ` (about page ${pageIndex + 1})` : ''}:
${feedback.text}
${refs.length ? '(The attached images are references for this change.)' : ''}

Apply exactly this feedback. Keep everything the team did not ask to change — same layout, copy, colors, images and animation — unless the feedback requires it. You may add or remove pages only if asked.
Return the full updated design in the same format, then <note>one short line saying what you changed</note>.
${feedback.copy ? COPY_SPEC(project.channels) : ''}` },
  ];
  return parseDesign(await claude({ system: system({ settings, assets, motion: project.kind === 'motion' }), content }));
}

async function adapt({ project, pages, fromFmt, toFmt, settings, assets }) {
  const f = B.FORMATS[toFmt];
  const content = [{ type: 'text', text: `BRIEF (for context)
${briefText({ ...project, format: toFmt })}

This design was made for ${fromFmt} (${B.FORMATS[fromFmt].w}×${B.FORMATS[fromFmt].h}). Re-lay it out for ${toFmt}: canvas ${f.w}×${f.h}px (${f.use}).
Keep the same message, copy, look, photos and (for motion) the same scenes and timing. Recompose for the new shape — do not just scale or letterbox it.

${designBlock(pages, project.kind)}

Return the adapted design in the same format, then <note>one line</note>.` }];
  return parseDesign(await claude({ system: system({ settings, assets, motion: project.kind === 'motion' }), content }));
}

// Footage: overlay layers on top of the team's video.
const LAYER_CONTRACT = `HOW TO WRITE OVERLAY LAYERS
The team's video plays underneath. You add animated layers on top, each <layer name="..." start="s" end="s">html</layer> with times in seconds of the edited video (0 = first frame after the trim).
- Each layer is an HTML fragment (one <style> + markup) on a TRANSPARENT canvas of the video's size. Do NOT paint a background over the whole canvas: the person on camera must stay visible. Place text in the safe areas (on 9:16: not in the top 220px or bottom 300px; keep faces clear — usually the middle third holds the face).
- Animate with CSS @keyframes starting at 0s (that is the layer's own start), fill-mode both; entrances 0.2-0.5 s, snappy easing; a short exit near the end is welcome.
- Typical layers: a HOOK title in the first 0-3 s (taken from a line the person actually says, if a transcript is given), keyword pop-ups when they say something key, lower third with the speaker's name/role, stat counters, captions (if asked), progress bar.
- Optional end card: <endcard duration="3">html</endcard> — a full-frame animated 4Geeks card (logo + CTA), opaque background allowed.
Text on video needs contrast: use solid blue/yellow/white strips or pills behind text, never thin text directly over footage.`;

async function footageLayers({ project, info, settings, assets, current = null, feedback = null }) {
  const f = B.FORMATS[project.format] || B.FORMATS.story;
  const b = project.brief || {};
  const D = Math.max(0.5, (Number(b.trimOut) || info.duration) - (Number(b.trimIn) || 0));
  const content = [{ type: 'text', text: `BRIEF
${briefText(project)}
VIDEO: ${D.toFixed(1)} s after trim, canvas ${f.w}×${f.h}px.
${b.transcript ? `WHAT IS SAID IN THE VIDEO (transcript / key lines, with times if given):\n${b.transcript}` : 'No transcript was given: keep layers about the message in the brief, and do not invent quotes.'}
${b.speaker ? `SPEAKER: ${b.speaker}` : ''}
${b.captions ? 'The team wants CAPTIONS: add caption layers covering the speech in the transcript (2-6 words each, bold, centered in the lower-middle safe area).' : ''}
${current ? `\nCURRENT LAYERS (the version the team is looking at):\n${current.layers.map((l) => `<layer name="${l.name}" start="${l.start}" end="${l.end}">${l.html}</layer>`).join('\n')}${current.endCard ? `\n<endcard duration="${current.endCard.duration}">${current.endCard.html}</endcard>` : ''}\n\nTHE TEAM'S FEEDBACK NOW:\n${feedback}\nApply exactly this feedback and keep everything else.` : '\nDesign the overlay layers now.'}

Return the layers (and the end card if there is one), then <note>one line</note>${current ? '' : `, then ${COPY_SPEC(project.channels)}`}` }];
  const sys = `${system({ settings, assets, motion: true })}\n\n${LAYER_CONTRACT}`;
  return parseLayers(await claude({ system: sys, content }));
}

// Turn a piece of feedback into a standing rule, when the team ticks "remember".
async function toRule(text) {
  const out = await claude({ system: 'You turn design feedback from a marketing team into one short, general, reusable rule for future designs. Reply with the rule only, one sentence, in English.', content: [{ type: 'text', text }], maxTokens: 200, continueIfCut: false });
  return out.trim().replace(/^["-]\s*/, '').slice(0, 300);
}

module.exports = { generate, revise, adapt, footageLayers, toRule, parseDesign, parseLayers, briefText, claude };
