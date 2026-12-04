// ---------------------------------------------------------------------------
// Campaign Studio — the 4Geeks design system Claude designs with.
//
// Unlike Lali's /campaign (fixed templates), the Studio lets Claude design each
// piece freely as HTML/CSS. What keeps it on brand is this file: tokens, logos,
// photos, the house looks the team already publishes, motion rules and the
// copy rules from the brand kit. Change the brand here and every new design,
// revision and adaptation picks it up.
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const brandKit = require('../proposals/brand-kit');

const FORMATS = {
  square: { w: 1080, h: 1080, label: 'Square 1:1 · 1080×1080', use: 'IG/FB feed, Meta ads, LinkedIn, WhatsApp' },
  portrait: { w: 1080, h: 1350, label: 'Portrait 4:5 · 1080×1350', use: 'IG feed, carousels' },
  story: { w: 1080, h: 1920, label: 'Vertical 9:16 · 1080×1920', use: 'Stories, Reels, TikTok, Shorts' },
  landscape: { w: 1200, h: 628, label: 'Link ad 1.91:1 · 1200×628', use: 'Meta link ads, LinkedIn, Google Display, email headers' },
  wide: { w: 1920, h: 1080, label: 'Wide 16:9 · 1920×1080', use: 'YouTube, slides, event screens, webinar covers' },
};

const CHANNELS = {
  meta_ads: { label: 'Meta ads (FB/IG)', formats: ['square', 'story', 'landscape'] },
  ig_organic: { label: 'Instagram organic', formats: ['portrait', 'story'] },
  tiktok: { label: 'TikTok', formats: ['story'] },
  linkedin: { label: 'LinkedIn', formats: ['square', 'landscape'] },
  google: { label: 'Google Display / PMax', formats: ['square', 'landscape'] },
  youtube: { label: 'YouTube', formats: ['wide', 'story'] },
  email: { label: 'Email (Brevo)', formats: ['landscape'] },
  whatsapp: { label: 'WhatsApp', formats: ['square', 'story'] },
};

const KINDS = {
  graphic: 'Single graphic',
  carousel: 'Carousel (5-8 slides)',
  motion: 'Animated video (motion graphics, 10-20 s)',
  footage: 'Edit a video we recorded',
};

const MARKETS = {
  USA: 'English (US)',
  Spain: 'Spanish from Spain (tú/vosotros)',
  LATAM: 'Neutral Latin American Spanish (tú/ustedes)',
};

// The looks the team already publishes. The team picks one, or "surprise".
const LOOKS = {
  house_white: '4Geeks house, white: light gray #F3F4F6 background, big UPPERCASE heavy (900) headline set as stacked text strips where the key words sit on solid blue (#2381FF) strips with white text; yellow #FFC23D pill label; white rounded cards with soft shadow (some with macOS window dots); small dotted-grid patches in two corners; the 4Geeks head icon small in a corner.',
  house_blue: '4Geeks house, blue: solid #1E7BFF background, white UPPERCASE 900 headline with key words on yellow #FFC23D strips (ink text); white pill; white cards; dotted patches in white at 35%; all-white logo.',
  house_yellow: '4Geeks house, yellow: solid #FDB52E background, ink UPPERCASE 900 headline on white strips with key words on blue strips (white text); white pill; white cards; dark #2B2B2B panel for contrast.',
  motion: '4Geeks motion graphics: navy #0E1B2C base with brand blue #2381FF and yellow #F5B93E accents, bold kinetic type (Inter 800-900), elements that slide, scale and pop in with snappy easing, counters that count up, blue/yellow shapes that wipe across, logo end card.',
  proposal: '4Geeks B2B / editorial: white page, ink headline with ONE italic blue key phrase, yellow touches (yellow badge, yellow number circles, one solid yellow key strip), pastel blue data cards, one solid blue panel; calm, premium, stats-first.',
  photo: 'Real-photo led: a real 4Geeks photo (full-bleed or in a rounded card) with a short punchy overlay headline, a yellow tag and the logo; feels human and native to the feed.',
  native: 'Native / UGC: looks like an organic post, tweet, chat, notification or terminal window rather than an ad; minimal brand, logo small.',
  playful: 'Playful: pale blue #EFF6FF background, chunky ink outlines, sticker-like yellow and blue shapes, rounded 32px corners, meme energy but on brand.',
  seasonal: 'Seasonal (only when the brief is seasonal): Black Friday (black + yellow), Christmas/holiday (navy + red), Halloween (black + orange), summer — still with the 4Geeks logo and type.',
};

const PHOTOS = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '../../public/studio-assets/photos/photos.json'), 'utf8')); } catch (e) { return []; }
})();

const LOGOS = [
  { url: '/brand/4geeks-logo-dark.png', use: 'on white / light backgrounds (wordmark 1522×326, keep aspect)' },
  { url: '/brand/4geeks-logo-white.png', use: 'on navy / dark backgrounds' },
  { url: '/brand/4geeks-logo-allwhite.png', use: 'on brand-blue backgrounds (the blue "k" would vanish)' },
  { url: '/brand/4geeks-head-dark.png', use: 'head icon only, for corners and badges on light backgrounds' },
  { url: '/brand/4geeks-head-white.png', use: 'head icon only, on dark or blue backgrounds' },
];

function designRules() {
  const T = brandKit.TOKENS;
  return `4GEEKS BRAND SYSTEM
Colors (use these, nothing off-brand): blue ${T.blue} (the brand color), blue-deep ${T['blue-deep']}, blue-tint ${T['blue-tint']}, blue-soft ${T['blue-soft']}, ink ${T.ink}, body ${T.body}, gray ${T['bg-gray']}, border ${T.border}, yellow/amber ${T.amber} (house yellow #FFC23D / #FDB52E), amber-soft ${T['amber-soft']}, navy ${T.navy}, on-blue ${T['on-blue']}, red ${T.red} (warnings and seasonal only).
Type: font-family Inter (weights 400/500/700/800/900, italic available) for everything. Optional accents: 'JetBrains Mono' for code/terminal touches, 'DM Serif Display' for an editorial italic accent. No other fonts.
Yellow is an accent: badges, pills, number circles, one key strip, CTA on blue. Blue carries headlines' key word.
Logos (always include exactly one logo or the head icon, sized so it reads but never dominates; on vertical formats keep it out of the top 220px and bottom 300px safe areas):
${LOGOS.map((l) => `- ${l.url} — ${l.use}`).join('\n')}
The website domain is 4geeks.com (never 4geeksacademy.com).

THE LOOKS THE TEAM PUBLISHES
${Object.entries(LOOKS).map(([k, v]) => `- ${k}: ${v}`).join('\n')}

COPY
${brandKit.promptRules().map((r) => `- ${r}`).join('\n')}
- Sell the dream, the ROI and the greatness behind it: a new career, a better salary path, being the one who builds with AI. Concrete outcomes over features.
- Never invent prices, discounts, deadlines, scholarships, stats or testimonials. Use only what the brief or the team gives you. If the team gives exact text, use it word for word.
- Headlines are short (ideally ≤ 8 words). Every graphic has one clear message and, for ads, one CTA.

DESIGN QUALITY (look designed by a senior human designer, not by AI)
- Strong hierarchy: one dominant element, generous margins (≥ 64px on 1080-wide canvases), aligned to a grid.
- Big type: headlines 90-160px on 1080-wide canvases; body text never below 28px; nothing a phone cannot read.
- No generic AI tropes: no purple gradients, no glassmorphism blobs, no random emoji rows, no stock-like icons everywhere, no centered-everything sameness.
- Real photos when they help (below). Crop with object-fit:cover and object-position at the photo's focus point.
- Leave platform safe areas clear on 9:16 (top 220px, bottom 300px) for UI overlays.`;
}

function assetCatalog(uploads = []) {
  const photos = PHOTOS.map((p) => `- /studio-assets/photos/${p.id}.jpg (${p.orientation}, focus ${p.focus}) — ${p.description}`);
  const up = uploads.filter((a) => a.kind === 'image').map((a) => `- ${a.url} (${a.w || '?'}×${a.h || '?'}) — ${a.description || a.name}`);
  return `PHOTOS YOU MAY USE (real 4Geeks photos; use the exact URL)
${photos.join('\n')}${up.length ? `\nTEAM UPLOADS (photos, faces, events, screenshots)\n${up.join('\n')}` : ''}`;
}

const HTML_CONTRACT = `HOW TO WRITE A DESIGN
Each page is one HTML fragment that is placed inside <div id="canvas"> of exactly W×H pixels (given below). Start the fragment with one <style> block, then the markup.
- Position everything inside the canvas (use a root element with width:100%;height:100%;position:relative). Nothing may overflow or be cut off.
- Only HTML + CSS. No <script>, no external URLs, no web fonts other than the ones listed; images only from the URLs listed in this prompt. Inline SVG is welcome for shapes, icons and illustrations.
- Scope your CSS to classes you invent (prefix them, e.g. .p1-title) so pages never clash.
- Mark editable text naturally (h1, h2, p, span) — the team edits text directly in the app.`;

const MOTION_CONTRACT = `MOTION (animated pages)
Each page is a SCENE with a duration in seconds (attribute duration on <page>). Animate with CSS @keyframes only:
- Every animation starts at 0s (use animation-delay for staging) and must finish before the scene ends; use animation-fill-mode:both so the first frame is the "before" state and the end holds.
- Use transform/opacity/clip-path/width animations; snappy easing (cubic-bezier(.2,.9,.2,1)), staggered entrances, kinetic type, count-like reveals. No infinite animations except subtle loops.
- First scene = the hook within 1 second. Last scene = logo + CTA end card.
- Total 10-20 s unless the brief says otherwise; 4-7 scenes.`;

module.exports = { FORMATS, CHANNELS, KINDS, MARKETS, LOOKS, PHOTOS, LOGOS, designRules, assetCatalog, HTML_CONTRACT, MOTION_CONTRACT };
