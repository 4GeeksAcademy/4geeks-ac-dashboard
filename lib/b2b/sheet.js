// ---------------------------------------------------------------------------
// B2B Pipeline — read the outreach sheet as uploaded by the team:
// an .xlsx (File → Download → Microsoft Excel) or a .csv of one tab.
// Small dependency-free reader: jszip (already used) + the sheet XML.
// Returns { tabName: [ {header: value, ...}, ... ] } with the first row as headers.
// ---------------------------------------------------------------------------
const JSZip = require('jszip');

const decode = (s) => String(s)
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&amp;/g, '&');
// Text of an <si> / <is> node: every <t> run joined (rich text has several).
const runs = (xml) => decode((xml.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g) || []).map((t) => t.replace(/^<t(?:\s[^>]*)?>/, '').replace(/<\/t>$/, '')).join(''));
const colIndex = (ref) => { let n = 0; for (const ch of ref.replace(/\d+/g, '')) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };

function rowsToObjects(grid) {
  const header = (grid[0] || []).map((h) => String(h === undefined || h === null ? '' : h).trim());
  const out = [];
  for (let i = 1; i < grid.length; i++) {
    const r = grid[i] || [];
    if (!r.some((v) => v !== undefined && v !== null && String(v).trim() !== '')) { out.push(null); continue; }
    const o = {}; header.forEach((h, j) => { if (h) o[h] = r[j] === undefined ? null : r[j]; });
    out.push(o);
  }
  return out; // index i → sheet row i + 2 (nulls keep row numbers aligned)
}

async function readXlsx(buf, { only } = {}) {
  const zip = await JSZip.loadAsync(buf);
  const file = (p) => zip.file(p) && zip.file(p).async('string');
  const shared = [];
  const ss = await file('xl/sharedStrings.xml');
  if (ss) for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(runs(m[1]));
  const wb = await file('xl/workbook.xml');
  const rels = (await file('xl/_rels/workbook.xml.rels')) || '';
  const target = {}; for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) { const id = (m[0].match(/Id="([^"]+)"/) || [])[1]; const t = (m[0].match(/Target="([^"]+)"/) || [])[1]; if (id && t) target[id] = t.replace(/^\/?(xl\/)?/, 'xl/'); }
  const out = {};
  for (const m of (wb || '').matchAll(/<sheet\b[^>]*>/g)) {
    const name = decode((m[0].match(/name="([^"]*)"/) || [])[1] || '');
    const rid = (m[0].match(/r:id="([^"]+)"/) || [])[1];
    if (only && !only.includes(name)) continue;
    const xml = await file(target[rid]);
    if (!xml) continue;
    const grid = [];
    for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const rn = Number((rm[1].match(/\br="(\d+)"/) || [])[1]) - 1;
      const cells = [];
      for (const cm of (rm[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cm[1]; const inner = cm[2] || '';
        const ref = (attrs.match(/\br="([A-Z]+\d+)"/) || [])[1];
        const t = (attrs.match(/\bt="([^"]+)"/) || [])[1];
        const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        let val = null;
        if (t === 's') val = shared[Number(v)];
        else if (t === 'inlineStr') val = runs(inner);
        else if (t === 'b') val = v === '1';
        else if (t === 'str' || t === 'e') val = v === undefined ? null : decode(v);
        else if (v !== undefined) val = Number(v);
        cells[ref ? colIndex(ref) : cells.length] = val;
      }
      grid[rn >= 0 ? rn : grid.length] = cells;
    }
    for (let i = 0; i < grid.length; i++) if (!grid[i]) grid[i] = [];
    out[name] = rowsToObjects(grid);
  }
  return out;
}

// RFC 4180 CSV (quoted fields, "" escapes, newlines inside quotes).
function readCsv(text) {
  const grid = []; let row = []; let f = ''; let q = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; continue; }
    if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(f); grid.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f !== '' || row.length) { row.push(f); grid.push(row); }
  return rowsToObjects(grid);
}

const isZip = (buf) => buf && buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b;

module.exports = { readXlsx, readCsv, isZip };
