// ---------------------------------------------------------------------------
// Campaign Studio — rendering with headless Chromium + ffmpeg.
//
//   PNG     one page → exact-size screenshot
//   MP4     motion scenes: CSS animations are paused and stepped frame by frame
//           (deterministic, no dropped frames), then encoded with ffmpeg
//   footage the team's own video: trim, reframe to the format (crop or blurred
//           fill), animated overlay layers (hook, captions, lower thirds…) and
//           an animated end card, mixed with the original sound
//
// Pages are loaded on the Hub's own origin (/studio-assets/blank.html) so
// /brand, /studio-assets and /studio-files URLs resolve exactly as in the
// browser preview.
// ---------------------------------------------------------------------------
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { FORMATS } = require('./brand');

const FPS = Number(process.env.STUDIO_FPS || 30);
const ORIGIN = () => `http://127.0.0.1:${process.env.PORT || 3000}`;

function chromePath() {
  return [process.env.CHROMIUM_PATH, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']
    .find((p) => { if (!p) return false; try { fs.accessSync(p); return true; } catch (e) { return false; } });
}
function available() { return !!chromePath(); }

let browserP = null;
function browser() {
  if (!browserP) {
    const puppeteer = require('puppeteer-core');
    browserP = puppeteer.launch({
      executablePath: chromePath(), headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--font-render-hinting=none', '--hide-scrollbars'],
    }).then((b) => { b.on('disconnected', () => { browserP = null; }); return b; })
      .catch((e) => { browserP = null; throw e; });
  }
  return browserP;
}

// Renders run one at a time: Chromium and ffmpeg are heavy, and the Hub keeps serving.
let queue = Promise.resolve();
function enqueue(fn) { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; }

const clean = (html) => String(html || '')
  .replace(/<script[\s\S]*?<\/script>/gi, '')
  .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*')/gi, '')
  .replace(/\scontenteditable(="[^"]*")?/gi, '');

function shell(pageHtml, w, h, { transparent = false } = {}) {
  return `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/studio-assets/fonts.css">
<style>*,*::before,*::after{box-sizing:border-box}html,body{margin:0;padding:0;background:${transparent ? 'transparent' : '#fff'}}
body{width:${w}px;height:${h}px;overflow:hidden;font-family:Inter,Arial,sans-serif;-webkit-font-smoothing:antialiased;color:#0B0B0F}
#canvas{position:relative;width:${w}px;height:${h}px;overflow:hidden}img{max-width:none}</style></head>
<body><div id="canvas">${clean(pageHtml)}</div></body></html>`;
}

async function openPage(html, w, h, opts) {
  const b = await browser();
  const page = await b.newPage();
  await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 });
  await page.goto(`${ORIGIN()}/studio-assets/blank.html`, { waitUntil: 'load' });
  await page.setContent(shell(html, w, h, opts), { waitUntil: 'networkidle0', timeout: 30000 });
  await page.evaluate(() => document.fonts.ready);
  return page;
}

function dims(fmt) { const f = FORMATS[fmt]; if (!f) throw new Error(`Unknown format ${fmt}`); return f; }

async function png(pageHtml, fmt, file, { transparent = false, atSeconds = null } = {}) {
  const { w, h } = dims(fmt);
  const page = await openPage(pageHtml, w, h, { transparent });
  try {
    // For motion scenes, a still is taken once everything has animated in.
    await page.evaluate((ms) => document.getAnimations().forEach((a) => { a.pause(); a.currentTime = ms; }), atSeconds == null ? 60000 : atSeconds * 1000);
    await page.screenshot({ path: file, type: 'png', omitBackground: transparent, clip: { x: 0, y: 0, width: w, height: h } });
  } finally { await page.close(); }
}

// Steps the CSS animations of one page and writes JPG/PNG frames.
async function frames(pageHtml, fmt, seconds, dir, startIndex, { transparent = false } = {}) {
  const { w, h } = dims(fmt);
  const page = await openPage(pageHtml, w, h, { transparent });
  let i = startIndex;
  try {
    await page.evaluate(() => document.getAnimations().forEach((a) => a.pause()));
    const n = Math.max(1, Math.round(seconds * FPS));
    for (let f = 0; f < n; f++) {
      await page.evaluate((ms) => document.getAnimations().forEach((a) => { a.currentTime = ms; }), (f / FPS) * 1000);
      const p = path.join(dir, `f${String(i++).padStart(6, '0')}.${transparent ? 'png' : 'jpg'}`);
      await page.screenshot(transparent ? { path: p, type: 'png', omitBackground: true } : { path: p, type: 'jpeg', quality: 92 });
    }
  } finally { await page.close(); }
  return i;
}

function ff(args, timeout = 600000) {
  return new Promise((resolve, reject) => execFile('ffmpeg', ['-y', '-loglevel', 'error', ...args], { timeout, maxBuffer: 1 << 24 },
    (e, so, se) => (e ? reject(new Error(String(se || e.message).slice(0, 600))) : resolve())));
}
function probe(file) {
  return new Promise((resolve, reject) => execFile('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { timeout: 60000 },
    (e, so) => {
      if (e) return reject(e);
      try {
        const j = JSON.parse(so); const v = (j.streams || []).find((s) => s.codec_type === 'video');
        const rot = Number((v && (v.tags && v.tags.rotate)) || ((v && v.side_data_list || []).find((s) => s.rotation != null) || {}).rotation || 0);
        let w = v ? v.width : 0; let h = v ? v.height : 0; if (Math.abs(rot) === 90) [w, h] = [h, w];
        resolve({ duration: Number(j.format.duration) || 0, w, h, audio: (j.streams || []).some((s) => s.codec_type === 'audio') });
      } catch (err) { reject(err); }
    }));
}
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'studio-'));

// Motion design: scenes [{html, duration}] → MP4 (with a silent audio track so every platform accepts it).
async function motion(scenes, fmt, file) {
  const dir = tmpDir();
  try {
    let i = 0;
    for (const s of scenes) i = await frames(s.html, fmt, Math.min(20, Math.max(0.5, Number(s.duration) || 3)), dir, i);
    await ff(['-framerate', String(FPS), '-i', path.join(dir, 'f%06d.jpg'), '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
      '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-preset', 'veryfast', '-c:a', 'aac', '-movflags', '+faststart', file]);
    return { seconds: Math.round((i / FPS) * 10) / 10 };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Footage edit. layers: [{start, end, html}] in seconds of the EDITED timeline.
async function footage({ src, trimIn = 0, trimOut = null, fmt = 'story', fit = 'crop', layers = [], endCard = null, file }) {
  const { w, h } = dims(fmt);
  const info = await probe(src);
  const a = Math.max(0, Number(trimIn) || 0);
  const b = Math.min(info.duration, Number(trimOut) || info.duration);
  const D = Math.max(0.5, b - a);
  const dir = tmpDir();
  try {
    // 1) base clip: trimmed + reframed
    const base = path.join(dir, 'base.mp4');
    const reframe = fit === 'fill'
      ? `[0:v]split[a][b];[a]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=30:2[bg];[b]scale=${w}:${h}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=${FPS}[v]`
      : `[0:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1,fps=${FPS}[v]`;
    await ff(['-ss', String(a), '-t', String(D), '-i', src, ...(info.audio ? [] : ['-f', 'lavfi', '-t', String(D), '-i', 'anullsrc=r=44100:cl=stereo']),
      '-filter_complex', reframe, '-map', '[v]', '-map', info.audio ? '0:a' : '1:a', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
      '-c:a', 'aac', '-ar', '44100', '-ac', '2', base]);
    // 2) overlay layers, each an animated transparent PNG sequence placed at its start time
    let cur = base;
    const ls = layers.filter((l) => l && l.html && Number(l.end) > Number(l.start) && Number(l.start) < D).slice(0, 24);
    for (const [k, l] of ls.entries()) {
      const s = Math.max(0, Number(l.start)); const e = Math.min(D, Number(l.end));
      const ldir = path.join(dir, `l${k}`); fs.mkdirSync(ldir);
      await frames(l.html, fmt, e - s, ldir, 0, { transparent: true });
      const out = path.join(dir, `o${k}.mp4`);
      await ff(['-i', cur, '-framerate', String(FPS), '-i', path.join(ldir, 'f%06d.png'), '-filter_complex',
        `[1:v]setpts=PTS-STARTPTS+${s}/TB[l];[0:v][l]overlay=0:0:eof_action=pass:enable='between(t,${s},${e})'[v]`,
        '-map', '[v]', '-map', '0:a', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-c:a', 'copy', out]);
      fs.rmSync(ldir, { recursive: true, force: true });
      cur = out;
    }
    // 3) end card
    if (endCard && endCard.html) {
      const card = path.join(dir, 'card.mp4');
      await motion([{ html: endCard.html, duration: Number(endCard.duration) || 3 }], fmt, card);
      const list = path.join(dir, 'list.txt');
      // re-encode both to the same params, then concat
      const n1 = path.join(dir, 'n1.mp4'); const n2 = path.join(dir, 'n2.mp4');
      for (const [i, o] of [[cur, n1], [card, n2]]) await ff(['-i', i, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-r', String(FPS), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '44100', '-ac', '2', o]);
      fs.writeFileSync(list, `file '${n1}'\nfile '${n2}'\n`);
      await ff(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', file]);
    } else {
      await ff(['-i', cur, '-c', 'copy', '-movflags', '+faststart', file]);
    }
    const outInfo = await probe(file);
    return { seconds: Math.round(outInfo.duration * 10) / 10 };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// A poster frame from a video (for uploads).
async function posterFrame(src, file, at = 1) {
  await ff(['-ss', String(at), '-i', src, '-frames:v', '1', '-vf', 'scale=640:-2', file], 60000);
}

function zip(files, dest) {
  const JSZip = require('jszip');
  const z = new JSZip();
  files.forEach((f) => z.file(f.name, fs.readFileSync(f.path)));
  return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }).then((buf) => fs.writeFileSync(dest, buf));
}

module.exports = {
  available, enqueue, shell, clean, probe, posterFrame, zip, FPS,
  png: (...a) => enqueue(() => png(...a)),
  motion: (...a) => enqueue(() => motion(...a)),
  footage: (...a) => enqueue(() => footage(...a)),
};
