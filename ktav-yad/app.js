// מפענח כתבי יד תורני – כל הקוד רץ בדפדפן. המפתח נשמר רק אצל המשתמש.
'use strict';

/* ---------- עזרים ---------- */
const $ = (id) => document.getElementById(id);
function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escXml(s) { return escHtml(s); }
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
}
const uid = () => Math.random().toString(36).slice(2, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('on'), 2600); }
function setStatus(msg) { $('status').textContent = msg; }
function setProg(frac) { $('prog').style.width = Math.round(Math.max(0, Math.min(1, frac)) * 100) + '%'; }
function clip(s, n) { s = typeof s === 'string' ? s : ''; return s.length > n ? s.slice(0, n) : s; }
function download(name, data, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type: type || 'text/plain;charset=utf-8' });
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast('הועתק'); }
  catch { const ta = el('textarea'); ta.value = t; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('הועתק'); }
}

/* ---------- אחסון מקומי עם אימות ---------- */
function lsGet(key, fallback, validate) {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return fallback;
    const v = JSON.parse(raw);
    return validate && !validate(v) ? fallback : v;
  } catch { return fallback; }
}
function lsSet(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { toast('האחסון המקומי מלא'); } }

const DEFAULT_SETTINGS = {
  modelRead: '', modelLine: '', modelTorah: '', optLine: true, optAdj: true, optTorah: true, optSefaria: true,
  temp: 0, thinkRead: 'low', thinkTorah: 'high', conc: 4, priceIn: 2, priceOut: 12, usdIls: 3.7, rememberKey: false,
};
function loadSettings() {
  const s = lsGet('htr.settings', {}, (v) => v && typeof v === 'object');
  const out = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (typeof s[k] === typeof DEFAULT_SETTINGS[k]) out[k] = typeof s[k] === 'string' ? clip(s[k], 200) : s[k];
  }
  out.conc = Math.max(1, Math.min(10, Math.round(out.conc) || 4));
  return out;
}
let settings = loadSettings();
let apiKey = settings.rememberKey ? clip(lsGet('htr.key', '', (v) => typeof v === 'string'), 200) : '';

function validProfile(p) { return p && typeof p === 'object' && typeof p.id === 'string' && typeof p.name === 'string'; }
function sanitizeProfile(p) {
  return {
    id: clip(p.id, 40), name: clip(p.name, 80), notes: clip(p.notes || '', 4000),
    corrections: Array.isArray(p.corrections) ? p.corrections.filter((c) => c && typeof c.from === 'string' && typeof c.to === 'string')
      .slice(0, 500).map((c) => ({ from: clip(c.from, 80), to: clip(c.to, 80), count: Math.max(1, Number(c.count) || 1) })) : [],
    history: Array.isArray(p.history) ? p.history.filter((h) => h && typeof h.cer === 'number').slice(-200)
      .map((h) => ({ date: clip(String(h.date || ''), 30), page: clip(String(h.page || ''), 120), cer: h.cer, wer: Number(h.wer) || 0, lines: Number(h.lines) || 0 })) : [],
  };
}
let profiles = (lsGet('htr.profiles', [], Array.isArray) || []).filter(validProfile).map(sanitizeProfile);
if (!profiles.length) profiles = [sanitizeProfile({ id: uid(), name: 'הרב לייבל', notes: '' })];
let currentProfileId = clip(lsGet('htr.curProfile', profiles[0].id, (v) => typeof v === 'string'), 40);
if (!profiles.some((p) => p.id === currentProfileId)) currentProfileId = profiles[0].id;
const curProfile = () => profiles.find((p) => p.id === currentProfileId) || profiles[0];
function saveProfiles() { lsSet('htr.profiles', profiles); lsSet('htr.curProfile', currentProfileId); }

let usage = lsGet('htr.usage', null, (v) => v && typeof v === 'object' && typeof v.inTok === 'number') || { inTok: 0, outTok: 0, calls: 0, since: new Date().toISOString().slice(0, 10), log: [] };
if (!Array.isArray(usage.log)) usage.log = [];
function saveUsage() { usage.log = usage.log.slice(-300); lsSet('htr.usage', usage); }

/* ---------- הפרויקט (נשמר ב־IndexedDB) ---------- */
let project = { title: '', context: '', pages: [] };
const DB = {
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('htr-db', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  },
  async get(k) { const db = await this.open(); return new Promise((res) => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); }); },
  async set(k, v) { const db = await this.open(); return new Promise((res, rej) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); },
};
let saveTimer = null;
function scheduleSave() {
  $('saveState').textContent = 'שומר…';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try { await DB.set('project', project); $('saveState').textContent = 'נשמר בדפדפן'; }
    catch { $('saveState').textContent = 'השמירה בדפדפן נכשלה – כדאי לשמור לקובץ'; }
  }, 600);
}
function sanitizeProject(p) {
  if (!p || typeof p !== 'object' || !Array.isArray(p.pages)) return null;
  const pages = p.pages.filter((pg) => pg && typeof pg.img === 'string' && pg.img.startsWith('data:image/')).map((pg) => ({
    id: clip(pg.id || uid(), 40), name: clip(pg.name || 'עמוד', 200), img: pg.img, w: Number(pg.w) || 0, h: Number(pg.h) || 0,
    status: ['new', 'busy', 'done', 'error'].includes(pg.status) ? (pg.status === 'busy' ? 'new' : pg.status) : 'new',
    finished: !!pg.finished, error: clip(pg.error || '', 500),
    lines: Array.isArray(pg.lines) ? pg.lines.filter((l) => l && typeof l === 'object').map((l) => ({
      id: clip(l.id || uid(), 40), box: Array.isArray(l.box) && l.box.length === 4 ? l.box.map((n) => Math.max(0, Math.min(1000, Number(n) || 0))) : [0, 0, 1000, 1000],
      kind: ['main', 'margin', 'insert', 'heading'].includes(l.kind) ? l.kind : 'main',
      a: clip(l.a || '', 2000), b: clip(l.b || '', 2000), adj: clip(l.adj || '', 2000), proposed: clip(l.proposed || '', 2000),
      final: typeof l.final === 'string' ? clip(l.final, 2000) : null, confirmed: !!l.confirmed,
      unc: Array.isArray(l.unc) ? l.unc.filter((n) => Number.isInteger(n)).slice(0, 200) : [], flags: Array.isArray(l.flags) ? l.flags.filter((f) => typeof f === 'string').map((f) => clip(f, 200)).slice(0, 10) : [],
    })) : [],
    torah: pg.torah && typeof pg.torah === 'object' ? pg.torah : null,
  }));
  return { title: clip(p.title || '', 200), context: clip(p.context || '', 4000), pages };
}

/* ---------- Gemini ---------- */
const API = 'https://generativelanguage.googleapis.com/v1beta/';
// מודלים שלא קוראים טקסט ותמונה (יצירת תמונות, דיבור, רובוטיקה וכד')
const bad = /image|banana|tts|transcribe|robotics|computer-use|customtools|embedding|live|audio|veo|imagen/i;
function modelPath(m) { return m.startsWith('models/') ? m : 'models/' + m; }
function thinkingConfig(model, level) {
  if (/gemini-3/i.test(model)) return { thinkingLevel: level === 'high' ? 'high' : 'low' };
  if (/2\.5/.test(model)) return { thinkingBudget: level === 'high' ? -1 : (/flash/i.test(model) ? 0 : 128) };
  return null;
}
function recordUsage(meta, what) {
  if (!meta) return;
  const inT = Number(meta.promptTokenCount) || 0;
  const outT = (Number(meta.candidatesTokenCount) || 0) + (Number(meta.thoughtsTokenCount) || 0);
  usage.inTok += inT; usage.outTok += outT; usage.calls += 1;
  usage.log.push({ t: new Date().toISOString(), what, inT, outT });
  saveUsage();
  return { inT, outT };
}
function costUSD(inT, outT) { return inT / 1e6 * settings.priceIn + outT / 1e6 * settings.priceOut; }

async function gemini(model, parts, { json = null, temperature = 0, think = 'low', image = false, what = '' } = {}) {
  if (!apiKey) throw new Error('חסר מפתח API – הכנס אותו בלשונית ההגדרות');
  if (!model) throw new Error('לא נבחר מודל – לחץ "טען את רשימת המודלים" בהגדרות');
  let useMedia = image, useThink = true;
  for (let attempt = 0; attempt < 5; attempt++) {
    const gen = { temperature };
    if (useMedia) gen.mediaResolution = 'MEDIA_RESOLUTION_HIGH';
    const tc = useThink ? thinkingConfig(model, think) : null;
    if (tc) gen.thinkingConfig = tc;
    if (json) { gen.responseMimeType = 'application/json'; gen.responseSchema = json; }
    const body = { contents: [{ role: 'user', parts }], generationConfig: gen };
    let r;
    try {
      r = await fetch(API + modelPath(model) + ':generateContent', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body), referrerPolicy: 'strict-origin',
      });
    } catch (e) { if (attempt < 4) { await sleep(2000 * (attempt + 1)); continue; } throw new Error('אין חיבור לגוגל'); }
    if (r.status === 429 || r.status >= 500) { await sleep(3000 * (attempt + 1)); continue; }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = String(data?.error?.message || r.status);
      if (r.status === 400 && useMedia && /media/i.test(msg)) { useMedia = false; continue; }
      if (r.status === 400 && useThink && /think/i.test(msg)) { useThink = false; continue; }
      throw new Error('שגיאה מגוגל: ' + clip(msg, 300));
    }
    const u = recordUsage(data.usageMetadata, what);
    const cand = data.candidates?.[0];
    const text = (cand?.content?.parts || []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('').trim();
    if (!text) {
      if (attempt < 2) continue;
      throw new Error('המודל לא החזיר טקסט' + (cand?.finishReason ? ' (' + cand.finishReason + ')' : ''));
    }
    if (json) {
      try { return { data: JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')), usage: u }; }
      catch { if (attempt < 2) continue; throw new Error('המודל החזיר תשובה לא תקינה'); }
    }
    return { text, usage: u };
  }
  throw new Error('גוגל עמוס כרגע – נסה שוב בעוד כמה דקות');
}

async function loadModels() {
  if (!apiKey) { toast('הכנס קודם מפתח API'); return; }
  $('modelsState').textContent = 'טוען…';
  try {
    const r = await fetch(API + 'models?pageSize=300', { headers: { 'x-goog-api-key': apiKey }, referrerPolicy: 'strict-origin' });
    const data = await r.json();
    if (!r.ok) throw new Error(data?.error?.message || r.status);
    // רק מודלים שקוראים טקסט ותמונה (לא יצירת תמונות, דיבור, רובוטיקה וכד')
    const list = (data.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent') && /gemini-\d/i.test(m.name) && !bad.test(m.name + ' ' + (m.displayName || '')))
      .map((m) => ({ id: String(m.name), label: String(m.displayName || m.name) }));
    const ver = (id) => { const v = /gemini-(\d+(?:\.\d+)?)/.exec(id); return v ? parseFloat(v[1]) : 0; };
    const tier = (id) => (/pro/.test(id) ? 0 : /flash/.test(id) && !/lite/.test(id) ? 1 : 2);
    const named = (id) => (/gemini-\d+(?:\.\d+)?-(pro|flash)/.test(id) ? 0 : 1); // שמות קוד ניסיוניים בסוף
    list.sort((a, b) => named(a.id) - named(b.id) || tier(a.id) - tier(b.id) || ver(b.id) - ver(a.id) || b.id.localeCompare(a.id));
    lsSet('htr.models', list.slice(0, 80));
    fillModels(list);
    $('modelsState').textContent = list.length + ' מודלים נטענו';
  } catch (e) { $('modelsState').textContent = 'הטעינה נכשלה: ' + clip(String(e.message || e), 200); }
}
function fillModels(list) {
  const flash = list.find((m) => /flash/.test(m.id) && !/lite/.test(m.id)) || list[0];
  for (const key of ['modelRead', 'modelLine', 'modelTorah']) {
    const sel = $(key); sel.textContent = '';
    for (const m of list) sel.append(el('option', { value: m.id, text: m.label + ' (' + m.id.replace('models/', '') + ')' }));
    const def = key === 'modelLine' ? flash : list[0];
    if (settings[key] && list.some((m) => m.id === settings[key])) sel.value = settings[key];
    else if (def) { sel.value = def.id; settings[key] = def.id; }
  }
  lsSet('htr.settings', settings);
}

/* ---------- תמונות ---------- */
function loadImage(src) { return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('התמונה לא נטענה')); i.src = src; }); }
async function normalizeImage(srcCanvasOrImg, enhance) {
  const w0 = srcCanvasOrImg.naturalWidth || srcCanvasOrImg.width, h0 = srcCanvasOrImg.naturalHeight || srcCanvasOrImg.height;
  const scale = Math.min(1, 3000 / Math.max(w0, h0));
  const w = Math.round(w0 * scale), h = Math.round(h0 * scale);
  const c = el('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); ctx.drawImage(srcCanvasOrImg, 0, 0, w, h);
  if (enhance) {
    const id = ctx.getImageData(0, 0, w, h), d = id.data;
    const hist = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) { const g = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0; d[i] = g; hist[g]++; }
    const total = w * h; let acc = 0, lo = 0, hi = 255;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc > total * 0.01) { lo = i; break; } }
    acc = 0; for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc > total * 0.01) { hi = i; break; } }
    lo = Math.min(lo, hi - 120); // דף עם מעט דיו: לא להפוך את הנייר לשחור
    const span = Math.max(60, hi - lo);
    for (let i = 0; i < d.length; i += 4) { const v = Math.max(0, Math.min(255, ((d[i] - lo) * 255) / span)); d[i] = d[i + 1] = d[i + 2] = v; }
    ctx.putImageData(id, 0, 0);
  }
  return { img: c.toDataURL('image/jpeg', 0.9), w, h };
}
let pdfjs = null;
async function pdfToCanvases(file) {
  if (!pdfjs) { pdfjs = await import('./vendor/pdf.min.mjs'); pdfjs.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs'; }
  const doc = await pdfjs.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise;
  const out = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp0 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: Math.min(4, 2600 / Math.max(vp0.width, vp0.height)) });
    const c = el('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    out.push({ canvas: c, name: file.name + ' – עמוד ' + i });
  }
  return out;
}
async function addFiles(files) {
  const enhance = $('enhance').checked;
  let n = 0;
  for (const f of files) {
    try {
      if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) {
        setStatus('ממיר PDF: ' + f.name);
        for (const { canvas, name } of await pdfToCanvases(f)) { const r = await normalizeImage(canvas, enhance); project.pages.push(newPage(name, r)); n++; }
      } else if (f.type.startsWith('image/')) {
        const url = URL.createObjectURL(f);
        const im = await loadImage(url); URL.revokeObjectURL(url);
        const r = await normalizeImage(im, enhance); project.pages.push(newPage(f.name || 'תמונה מודבקת', r)); n++;
      }
    } catch (e) { toast('לא הצלחתי לפתוח את ' + f.name); }
  }
  setStatus(n ? 'נוספו ' + n + ' עמודים. לחץ "פענח".' : 'לא נוספו עמודים');
  renderPages(); scheduleSave();
}
function newPage(name, r) { return { id: uid(), name: clip(name, 200), img: r.img, w: r.w, h: r.h, status: 'new', finished: false, error: '', lines: [], torah: null }; }

async function cropLine(page, box, padY = 0.35, padX = 0.02) {
  const im = await getPageImage(page);
  const [y0, x0, y1, x1] = box.map((v) => v / 1000);
  const lh = Math.max(0.01, y1 - y0);
  const top = Math.max(0, y0 - lh * padY), bot = Math.min(1, y1 + lh * padY);
  const left = Math.max(0, x0 - padX), right = Math.min(1, x1 + padX);
  const sx = left * page.w, sy = top * page.h, sw = Math.max(4, (right - left) * page.w), sh = Math.max(4, (bot - top) * page.h);
  const c = el('canvas'); c.width = Math.round(sw); c.height = Math.round(sh);
  c.getContext('2d').drawImage(im, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.92);
}
const imgCache = new Map();
async function getPageImage(page) {
  if (!imgCache.has(page.id)) imgCache.set(page.id, await loadImage(page.img));
  return imgCache.get(page.id);
}
const b64 = (dataUrl) => dataUrl.split(',')[1];

/* ---------- השוואת קריאות ---------- */
const NIKUD = /[֑-ׇ]/g;
function normTok(t) { return t.replace(NIKUD, '').replace(/[.,:;!?"'״׳()\[\]{}⟦⟧\-–—־]/g, ''); }
function toks(s) { return String(s || '').trim().split(/\s+/).filter(Boolean); }
function lcsMatch(a, b) { // מחזיר זוגות אינדקסים תואמים
  const n = a.length, m = b.length;
  const na = a.map(normTok), nb = b.map(normTok);
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    dp[i][j] = na[i] === nb[j] && na[i] !== '' ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const pairs = []; let i = 0, j = 0;
  while (i < n && j < m) {
    if (na[i] === nb[j] && na[i] !== '') { pairs.push([i, j]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++;
  }
  return pairs;
}
function diffOps(a, b) {
  const pairs = lcsMatch(a, b); const ops = []; let i = 0, j = 0;
  for (const [pi, pj] of [...pairs, [a.length, b.length]]) {
    if (pi > i || pj > j) ops.push({ eq: false, a: a.slice(i, pi), b: b.slice(j, pj) });
    if (pi < a.length) ops.push({ eq: true, a: [a[pi]], b: [b[pj]] });
    i = pi + 1; j = pj + 1;
  }
  return ops;
}
function mergeAB(aStr, bStr) {
  const out = [];
  for (const op of diffOps(toks(aStr), toks(bStr))) {
    if (op.eq) { out.push(op.b[0]); continue; }
    const aRun = op.a.join(' '), bRun = op.b.join(' ');
    let pick = bRun;
    if (!bRun) pick = aRun;
    else if (/\[\?\]/.test(bRun) && aRun && !/\[\?\]/.test(aRun)) pick = aRun;
    if (pick) out.push(pick);
  }
  return out.join(' ');
}
function uncertainIdx(proposed, readings) {
  const p = toks(proposed); const ok = p.map(() => true);
  for (const r of readings) {
    if (!r) continue;
    const matched = new Set(lcsMatch(p, toks(r)).map(([i]) => i));
    p.forEach((_, i) => { if (!matched.has(i)) ok[i] = false; });
  }
  p.forEach((t, i) => { if (/\[\?\]/.test(t)) ok[i] = false; });
  return ok.map((v, i) => (v ? -1 : i)).filter((i) => i >= 0);
}
function loopSuspect(s) {
  const t = toks(s); if (t.length > 40) return true;
  const grams = new Map();
  for (let i = 0; i + 3 <= t.length; i++) { const g = t.slice(i, i + 3).join(' '); grams.set(g, (grams.get(g) || 0) + 1); if (grams.get(g) >= 3) return true; }
  return false;
}

/* ---------- ההנחיות למודל ---------- */
function profileHints() {
  const p = curProfile(); const parts = [];
  if (p.notes.trim()) parts.push('Notes about this writer\'s hand:\n' + p.notes.trim());
  const top = [...p.corrections].sort((x, y) => y.count - x.count).slice(0, 40);
  if (top.length) parts.push('Known misreadings of this hand (earlier machine reading → correct reading as confirmed by the editor). Keep them in mind but still follow the ink:\n' + top.map((c) => `"${c.from}" → "${c.to}"`).join('\n'));
  return parts.join('\n\n');
}
function contextBlock() {
  const ctx = project.context.trim();
  return (ctx ? 'What this document is about: ' + ctx + '\n\n' : '') + profileHints();
}
const RULES = `Rules:
- Transcribe exactly what is written, letter by letter. INK OVER CONTEXT: never replace a written word with a more expected one, never complete a verse, Talmudic passage or quotation from memory, never correct the writer's spelling, grammar, or abbreviations.
- Keep abbreviations exactly as written (with ״ ׳ or dots as they appear). Do not expand them.
- Keep the writer's own punctuation. Do not add punctuation.
- If a word cannot be read with confidence, write your best reading followed by [?]. If it is completely illegible, write [?] alone. Never guess silently.
- Crossed-out text goes inside ⟦ ⟧.`;

function pagePrompt() {
  return `You are an expert reader of Hebrew handwriting, specialised in rabbinic manuscripts (Torah novellae, notes on the weekly parsha, halachic notes, letters of rabbis). Transcribe the handwritten page in the image.
${RULES}
- Every physical line of writing is a separate item, in reading order (right to left, top to bottom).
- Marginal notes are separate items with kind "margin"; interlinear or arrow-marked insertions are separate items with kind "insert", placed right after the line they belong to. Titles: kind "heading". Everything else: "main".
- Ignore archive stamps, folio numbers added later, and scanning artefacts.
- box: bounding box of the written line as [ymin, xmin, ymax, xmax], normalised to 0-1000. Boxes must tightly cover the ink of that line only.

${contextBlock()}`;
}
function linePrompt() {
  return `The image is a crop from a handwritten Hebrew rabbinic manuscript. Transcribe ONLY the single line of writing that runs through the vertical centre of the image. Ignore parts of other lines cut at the top or bottom edge.
${RULES}
Return JSON {"text": "..."} with the transcription of that one line only – no explanations, no reasoning.

${contextBlock()}`;
}
function adjPrompt(a, b) {
  return `The image shows one handwritten line from a Hebrew rabbinic manuscript (the line through the vertical centre). Two independent readings disagree:
A: ${a}
B: ${b}
Look closely at the ink word by word, especially where they differ. Output the exact transcription of that line – it may agree with A, with B, or with neither.
${RULES}
Return JSON {"text": "..."} with the line only – no explanations.

${contextBlock()}`;
}
function torahPrompt(lines) {
  return `You are a learned editor of Torah literature. Below is a machine transcription of a handwritten rabbinic manuscript, line by line (numbered). It may contain reading errors.
Tasks:
1. quotes: every quotation or close paraphrase of Tanakh, Mishna, Talmud, Midrash, Rashi or other Rishonim/Acharonim. Give line (the line number where it starts), as_written (exact words as they appear in the transcription, may span lines – join them with a space), source_he (the reference in Hebrew, e.g. בראשית כח, י), and sefaria_ref (the exact English reference as used on Sefaria, e.g. "Genesis 28:10", "Berakhot 5a", "Rashi on Genesis 28:10:1"; empty if unsure).
2. abbreviations: every abbreviation/acronym (ראשי תיבות, קיצורים) with its most likely expansion in this context and confidence (high/medium/low).
3. conjectures: places where the transcribed text seems to be a misreading given the context (a word that makes no sense, a quotation that differs from its source in a way that looks like a reading error, a broken sentence). Give line, written (the words as transcribed), suggestion (what probably stands there), reason (one short Hebrew sentence), basis and confidence. basis = "source" when the writer is clearly quoting or closely citing a specific verse / Chazal / Rishon and the transcribed words deviate from that source's wording in a way that looks like a reading error (the suggestion restores the source wording); otherwise basis = "context". confidence = "high" only when you are sure. Only propose when there is a real reason. Do NOT propose stylistic or grammatical improvements – only possible misreadings.
Write source_he, expansion and reason in Hebrew.

${project.context.trim() ? 'What this document is about: ' + project.context.trim() + '\n\n' : ''}Transcription:
${lines.map((l, i) => `${i + 1}: ${l}`).join('\n')}`;
}
const TEXT_SCHEMA = { type: 'OBJECT', properties: { text: { type: 'STRING' } }, required: ['text'] };
const PAGE_SCHEMA = {
  type: 'OBJECT', properties: {
    lines: { type: 'ARRAY', items: { type: 'OBJECT', properties: {
      box: { type: 'ARRAY', items: { type: 'INTEGER' } },
      kind: { type: 'STRING', enum: ['main', 'margin', 'insert', 'heading'] },
      text: { type: 'STRING' } }, required: ['box', 'text'] } },
  }, required: ['lines'],
};
const TORAH_SCHEMA = {
  type: 'OBJECT', properties: {
    quotes: { type: 'ARRAY', items: { type: 'OBJECT', properties: { line: { type: 'INTEGER' }, as_written: { type: 'STRING' }, source_he: { type: 'STRING' }, sefaria_ref: { type: 'STRING' } }, required: ['line', 'as_written', 'source_he'] } },
    abbreviations: { type: 'ARRAY', items: { type: 'OBJECT', properties: { line: { type: 'INTEGER' }, abbr: { type: 'STRING' }, expansion: { type: 'STRING' }, confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] } }, required: ['line', 'abbr', 'expansion'] } },
    conjectures: { type: 'ARRAY', items: { type: 'OBJECT', properties: { line: { type: 'INTEGER' }, written: { type: 'STRING' }, suggestion: { type: 'STRING' }, reason: { type: 'STRING' }, basis: { type: 'STRING', enum: ['source', 'context'] }, confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] } }, required: ['line', 'written', 'suggestion', 'reason', 'basis', 'confidence'] } },
  }, required: ['quotes', 'abbreviations', 'conjectures'],
};

/* ---------- ספריא ---------- */
function flatText(t) { return Array.isArray(t) ? t.map(flatText).join(' ') : typeof t === 'string' ? t : ''; }
function cleanSource(s) { return s.replace(/־/g, ' ').replace(/<[^>]*>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\{[^}]*\}/g, ' ').replace(/\s+/g, ' ').trim(); }
async function sefariaText(ref) {
  const r = await fetch('https://www.sefaria.org/api/v3/texts/' + encodeURIComponent(ref) + '?version=hebrew&return_format=text_only', { referrerPolicy: 'no-referrer' });
  if (!r.ok) throw new Error('not found');
  const d = await r.json();
  const v = (d.versions || [])[0];
  const txt = cleanSource(flatText(v?.text));
  if (!txt) throw new Error('empty');
  return txt;
}
function bestWindow(quote, source) {
  const q = toks(quote), s = toks(source);
  if (!q.length || !s.length) return { score: 0, window: '' };
  const L = Math.min(s.length, q.length + 2); let best = { score: 0, window: '' };
  for (let st = 0; st <= Math.max(0, s.length - L); st++) {
    const win = s.slice(st, st + L); const m = lcsMatch(q, win).length / q.length;
    if (m > best.score) best = { score: m, window: win.join(' ') };
    if (m === 1) break;
  }
  if (s.length < L) best = { score: lcsMatch(q, s).length / q.length, window: s.join(' ') };
  return best;
}
async function verifyQuotes(quotes) {
  const cache = new Map();
  for (const q of quotes) {
    if (!q.sefaria_ref) { q.check = 'none'; continue; }
    try {
      if (!cache.has(q.sefaria_ref)) cache.set(q.sefaria_ref, await sefariaText(q.sefaria_ref));
      const { score, window } = bestWindow(q.as_written, cache.get(q.sefaria_ref));
      q.score = Math.round(score * 100); q.source = clip(window, 600);
      q.check = score >= 0.85 ? 'ok' : score >= 0.5 ? 'partial' : 'miss';
    } catch { q.check = 'fail'; }
  }
}

/* ---------- תהליך הפענוח של עמוד ---------- */
async function pool(items, limit, fn) {
  let i = 0; const workers = Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } });
  await Promise.all(workers);
}
let running = false;
async function processPage(page, idx, total) {
  page.status = 'busy'; page.error = ''; renderPages();
  const mR = settings.modelRead, mT = settings.modelTorah || settings.modelRead;
  const tag = `עמוד ${idx + 1} מתוך ${total}`;
  const base = idx / total, step = 1 / total;
  try {
    setStatus(tag + ': קריאה א – העמוד כולו…'); setProg(base + step * 0.05);
    const pr = await gemini(mR, [{ text: pagePrompt() }, { inlineData: { mimeType: 'image/jpeg', data: b64(page.img) } }],
      { json: PAGE_SCHEMA, temperature: settings.temp, think: settings.thinkRead, image: true, what: 'קריאת עמוד' });
    const raw = Array.isArray(pr.data?.lines) ? pr.data.lines : [];
    page.lines = raw.filter((l) => typeof l.text === 'string').map((l) => {
      let box = Array.isArray(l.box) && l.box.length === 4 ? l.box.map((n) => Math.max(0, Math.min(1000, Number(n) || 0))) : [0, 0, 1000, 1000];
      if (box[0] > box[2]) box = [box[2], box[1], box[0], box[3]];
      if (box[1] > box[3]) box = [box[0], box[3], box[2], box[1]];
      const a = clip(l.text.trim(), 2000);
      return { id: uid(), box, kind: ['main', 'margin', 'insert', 'heading'].includes(l.kind) ? l.kind : 'main', a, b: '', adj: '', proposed: a, final: null, confirmed: false, unc: [], flags: loopSuspect(a) ? ['חשד שהמודל חזר על עצמו'] : [] };
    });
    renderPages();
    if (settings.optLine && page.lines.length) {
      let done = 0;
      await pool(page.lines, settings.conc, async (ln) => {
        const crop = await cropLine(page, ln.box);
        try {
          const r = await gemini(settings.modelLine || mR, [{ text: linePrompt() }, { inlineData: { mimeType: 'image/jpeg', data: b64(crop) } }], { json: TEXT_SCHEMA, temperature: settings.temp, think: 'low', image: true, what: 'קריאת שורה' });
          ln.b = clip(String(r.data?.text || '').split('\n')[0].trim(), 2000);
          if (loopSuspect(ln.b)) ln.flags.push('חשד שהמודל חזר על עצמו (קריאה ב)');
        } catch (e) { ln.flags.push('קריאה ב נכשלה'); }
        done++; setStatus(`${tag}: קריאה ב – שורה ${done} מתוך ${page.lines.length}`); setProg(base + step * (0.1 + 0.45 * done / page.lines.length));
      });
      for (const ln of page.lines) { ln.proposed = ln.b ? mergeAB(ln.a, ln.b) : ln.a; ln.unc = uncertainIdx(ln.proposed, [ln.a, ln.b]); }
      if (settings.optAdj) {
        const disputed = page.lines.filter((l) => l.b && l.unc.length);
        let d2 = 0;
        await pool(disputed, settings.conc, async (ln) => {
          const crop = await cropLine(page, ln.box);
          try {
            const r = await gemini(mR, [{ text: adjPrompt(ln.a, ln.b) }, { inlineData: { mimeType: 'image/jpeg', data: b64(crop) } }], { json: TEXT_SCHEMA, temperature: settings.temp, think: settings.thinkRead, image: true, what: 'הכרעה' });
            ln.adj = clip(String(r.data?.text || '').split('\n')[0].trim(), 2000);
            if (ln.adj && !loopSuspect(ln.adj)) { ln.proposed = ln.adj; ln.unc = uncertainIdx(ln.proposed, [ln.a, ln.b]); }
          } catch { ln.flags.push('ההכרעה נכשלה'); }
          d2++; setStatus(`${tag}: הכרעה – ${d2} מתוך ${disputed.length} שורות חלוקות`); setProg(base + step * (0.55 + 0.25 * d2 / Math.max(1, disputed.length)));
        });
      }
    } else {
      for (const ln of page.lines) ln.unc = uncertainIdx(ln.proposed, []);
    }
    renderPages(); scheduleSave();
    if (settings.optTorah && page.lines.length) await runTorah(page, tag);
    page.status = 'done';
    setProg(base + step);
  } catch (e) {
    page.status = 'error'; page.error = clip(String(e.message || e), 500);
  }
  renderPages(); scheduleSave();
}
async function runTorah(page, tag = '') {
  if (!apiKey) { toast('חסר מפתח API – הדבק אותו בהגדרות וסמן "לזכור"'); switchTab('settings'); return; }
  const mT = settings.modelTorah || settings.modelRead;
  setStatus(tag + ': שכבה תורנית – ציטוטים, ראשי תיבות והצעות…');
  try {
    const lines = page.lines.map((l) => l.final ?? l.proposed);
    const r = await gemini(mT, [{ text: torahPrompt(lines) }], { json: TORAH_SCHEMA, temperature: 0.2, think: settings.thinkTorah, what: 'שכבה תורנית' });
    const n = page.lines.length; const okLine = (x) => Number.isInteger(x) && x >= 1 && x <= n;
    const t = {
      quotes: (r.data.quotes || []).filter((q) => okLine(q.line) && typeof q.as_written === 'string').slice(0, 80).map((q) => ({ line: q.line, as_written: clip(q.as_written, 600), source_he: clip(q.source_he || '', 120), sefaria_ref: clip(q.sefaria_ref || '', 120), check: '' })),
      abbreviations: (r.data.abbreviations || []).filter((a) => okLine(a.line) && typeof a.abbr === 'string').slice(0, 150).map((a) => ({ line: a.line, abbr: clip(a.abbr, 40), expansion: clip(a.expansion || '', 200), confidence: ['high', 'medium', 'low'].includes(a.confidence) ? a.confidence : 'medium' })),
      conjectures: (r.data.conjectures || []).filter((c) => okLine(c.line) && typeof c.written === 'string').slice(0, 80).map((c) => ({ line: c.line, written: clip(c.written, 200), suggestion: clip(c.suggestion || '', 200), reason: clip(c.reason || '', 300), basis: c.basis === 'source' ? 'source' : 'context', confidence: ['high', 'medium', 'low'].includes(c.confidence) ? c.confidence : 'medium', applied: false })),
    };
    if (settings.optSefaria && t.quotes.length) { setStatus(tag + ': בודק ציטוטים מול ספריא…'); await verifyQuotes(t.quotes); }
    applySourceFixes(page, t);
    page.torah = t;
  } catch (e) { // שומרים את התוצאות הקודמות אם היו
    const prev = page.torah && Array.isArray(page.torah.quotes) ? page.torah : { quotes: [], abbreviations: [], conjectures: [] };
    page.torah = { ...prev, error: clip(String(e.message || e), 300) };
  }
}
// תיקון מובהק לפי פסוק או מקור מצוטט: מוחל מעצמו, ונשאר מסומן עם אפשרות ביטול
function applySourceFixes(page, t) {
  for (const c of t.conjectures) {
    if (c.basis !== 'source' || c.confidence !== 'high' || !c.written || !c.suggestion) continue;
    const ln = page.lines[c.line - 1];
    if (!ln || ln.final != null || !ln.proposed.includes(c.written)) continue;
    ln.proposed = ln.proposed.replace(c.written, c.suggestion);
    ln.unc = uncertainIdx(ln.proposed, [ln.a, ln.b]);
    c.applied = true;
  }
}
async function runPages(pages) {
  if (running) return;
  if (!apiKey) { toast('חסר מפתח API'); switchTab('settings'); return; }
  if (!settings.modelRead) { toast('בחר מודל בהגדרות'); switchTab('settings'); return; }
  running = true; $('runAll').disabled = true; setProg(0);
  const u0 = { i: usage.inTok, o: usage.outTok };
  for (let i = 0; i < pages.length; i++) await processPage(pages[i], i, pages.length);
  const c = costUSD(usage.inTok - u0.i, usage.outTok - u0.o);
  setStatus(`הסתיים. עלות הריצה: $${c.toFixed(3)} (כ־${(c * settings.usdIls * 100).toFixed(1)} אגורות)`);
  setProg(1); running = false; $('runAll').disabled = false; renderCosts();
}

/* ---------- למידה מתיקונים ---------- */
function learnFrom(proposed, final) {
  const p = curProfile(); let added = 0;
  for (const op of diffOps(toks(proposed), toks(final))) {
    if (op.eq || !op.a.length || !op.b.length || op.a.length > 3 || op.b.length > 3) continue;
    const from = op.a.join(' ').replace(/\[\?\]/g, '').trim(), to = op.b.join(' ');
    if (!from || from === to || normTok(from) === normTok(to)) continue;
    const ex = p.corrections.find((c) => c.from === from && c.to === to);
    if (ex) ex.count++; else p.corrections.push({ from: clip(from, 80), to: clip(to, 80), count: 1 });
    added++;
  }
  if (added) { p.corrections = p.corrections.slice(-500); saveProfiles(); }
}
function editDistance(a, b) {
  const n = a.length, m = b.length; if (!n) return m; if (!m) return n;
  let prev = new Uint32Array(m + 1), cur = new Uint32Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) { cur[0] = i; for (let j = 1; j <= m; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); [prev, cur] = [cur, prev]; }
  return prev[m];
}
function normForScore(s, strip) {
  s = String(s || '');
  if (strip) s = s.replace(NIKUD, '').replace(/[.,:;!?"'״׳()\[\]{}⟦⟧\-–—־]/g, '');
  return s.replace(/\s+/g, ' ').trim();
}
function score(hyp, ref, strip = true) {
  const h = normForScore(hyp, strip), r = normForScore(ref, strip);
  const cer = r.length ? editDistance([...h], [...r]) / r.length : 0;
  const wer = r ? editDistance(h.split(' '), r.split(' ')) / r.split(' ').length : 0;
  return { cer, wer };
}

/* ---------- טקסט סופי וייצוא ---------- */
function lineText(l) { return l.final ?? l.proposed; }
function pageFinalText(page) {
  return page.lines.map((l) => {
    const t = lineText(l);
    if (l.kind === 'margin') return '[בגליון: ' + t + ']';
    if (l.kind === 'insert') return '[הוספה: ' + t + ']';
    return t;
  }).join('\n');
}
function pageXml(page) {
  const now = new Date().toISOString();
  const imgName = page.name.replace(/[^\w֐-׿.-]+/g, '_').replace(/\.(png|jpe?g|webp|pdf)$/i, '') + '.jpg';
  const lines = page.lines.map((l, i) => {
    const [y0, x0, y1, x1] = l.box; const X0 = Math.round(x0 / 1000 * page.w), X1 = Math.round(x1 / 1000 * page.w), Y0 = Math.round(y0 / 1000 * page.h), Y1 = Math.round(y1 / 1000 * page.h);
    const pts = `${X0},${Y0} ${X1},${Y0} ${X1},${Y1} ${X0},${Y1}`;
    return `      <TextLine id="l${i + 1}"><Coords points="${pts}"/><Baseline points="${X0},${Y1} ${X1},${Y1}"/><TextEquiv><Unicode>${escXml(lineText(l))}</Unicode></TextEquiv></TextLine>`;
  }).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<PcGts xmlns="http://schema.primaresearch.org/PAGE/gts/pagecontent/2013-07-15">
  <Metadata><Creator>htr-torah</Creator><Created>${now}</Created><LastChange>${now}</LastChange></Metadata>
  <Page imageFilename="${escXml(imgName)}" imageWidth="${page.w}" imageHeight="${page.h}">
    <TextRegion id="r1"><Coords points="0,0 ${page.w},0 ${page.w},${page.h} 0,${page.h}"/>
${lines}
    </TextRegion>
  </Page>
</PcGts>`;
  return { xml, imgName };
}

/* ---------- תצוגה ---------- */
function switchTab(name) {
  for (const b of $('nav').querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === name);
  for (const s of document.querySelectorAll('section.tab')) s.classList.toggle('on', s.id === 'tab-' + name);
  if (name === 'costs') renderCosts();
  if (name === 'profile') renderProfile();
  if (name === 'bench') renderBenchSel();
}
function renderPages() {
  const wrap = $('pages'); wrap.textContent = '';
  project.pages.forEach((page, pi) => wrap.append(renderPage(page, pi)));
}
function statusPill(page) {
  if (page.status === 'busy') return el('span', { class: 'pill mid', text: 'בעבודה…' });
  if (page.status === 'error') return el('span', { class: 'pill bad', text: 'שגיאה' });
  if (page.status === 'done') {
    const unc = page.lines.filter((l) => l.unc.length && l.final == null && !l.confirmed).length;
    if (page.finished) return el('span', { class: 'pill ok', text: 'גמור' });
    return el('span', { class: unc ? 'pill mid' : 'pill ok', text: unc ? unc + ' שורות לבדיקה' : 'מוכן לבדיקה' });
  }
  return el('span', { class: 'pill', text: 'חדש' });
}
function renderPage(page, pi) {
  const card = el('div', { class: 'card', id: 'page-' + page.id });
  const head = el('div', { class: 'pagehead' },
    el('h3', { text: `עמוד ${pi + 1}: ${page.name}` }), statusPill(page),
    el('button', { class: 'btn sm', disabled: running, onclick: () => runPages([page]), text: page.status === 'new' ? 'פענח' : 'פענח מחדש' }),
    page.lines.length ? el('button', { class: 'btn alt sm', disabled: running, onclick: async () => { running = true; await runTorah(page, 'עמוד ' + (pi + 1)); running = false; setStatus('השכבה התורנית עודכנה'); renderPages(); scheduleSave(); }, text: 'שכבה תורנית מחדש' }) : null,
    page.lines.length ? el('button', { class: 'btn alt sm', onclick: () => copyText(pageFinalText(page)), text: 'העתק טקסט סופי' }) : null,
    page.lines.length ? el('button', { class: 'btn alt sm', onclick: () => download(page.name.replace(/\.[^.]+$/, '') + '.txt', pageFinalText(page)), text: 'הורד טקסט' }) : null,
    page.lines.length ? el('button', { class: 'btn alt sm', onclick: () => exportTraining(page), text: 'ייצוא לאימון' }) : null,
    page.lines.length ? el('button', { class: page.finished ? 'btn alt sm' : 'btn green sm', onclick: () => finishPage(page), text: page.finished ? 'בטל "גמור"' : 'סמן כגמור' }) : null,
    el('button', { class: 'btn alt sm', disabled: running, onclick: () => { if (confirm('להסיר את העמוד מהפרויקט?')) { project.pages = project.pages.filter((p) => p !== page); imgCache.delete(page.id); renderPages(); scheduleSave(); } }, text: 'הסר' }),
  );
  card.append(head);
  if (page.error) card.append(el('div', { class: 'note c', text: 'שגיאה: ' + page.error }));
  const tw = el('details', {}, el('summary', { text: 'תמונת העמוד עם סימון השורות' }));
  const cv = el('canvas'); tw.append(el('div', { class: 'thumbwrap' }, cv));
  tw.addEventListener('toggle', () => { if (tw.open) drawOverlay(page, cv); });
  card.append(tw);
  if (page.torah?.error) card.append(el('div', { class: 'note c', text: 'השכבה התורנית נכשלה: ' + page.torah.error }));
  if (page.torah && (page.torah.quotes.length || page.torah.conjectures.length || page.torah.abbreviations.length)) card.append(torahSummary(page));
  const lines = el('div', { class: 'lines' });
  page.lines.forEach((ln, li) => lines.append(renderLine(page, ln, li)));
  card.append(lines);
  return card;
}
async function drawOverlay(page, cv) {
  const im = await getPageImage(page); cv.width = page.w; cv.height = page.h;
  const ctx = cv.getContext('2d'); ctx.drawImage(im, 0, 0);
  ctx.lineWidth = Math.max(2, page.w / 600); ctx.font = `${Math.max(14, page.w / 70)}px Assistant`;
  page.lines.forEach((l, i) => {
    const [y0, x0, y1, x1] = l.box; const X = x0 / 1000 * page.w, Y = y0 / 1000 * page.h, W = (x1 - x0) / 1000 * page.w, H = (y1 - y0) / 1000 * page.h;
    ctx.strokeStyle = l.unc.length && l.final == null ? 'rgba(162,68,31,.85)' : 'rgba(47,93,80,.8)'; ctx.strokeRect(X, Y, W, H);
    ctx.fillStyle = 'rgba(107,62,31,.9)'; ctx.fillText(String(i + 1), Math.min(page.w - 30, X + W + 4), Y + H * 0.8);
  });
}
function torahSummary(page) {
  const t = page.torah;
  const okq = t.quotes.filter((q) => q.check === 'ok').length, badq = t.quotes.filter((q) => q.check === 'partial' || q.check === 'miss').length;
  return el('div', { class: 'hint', style: 'margin:6px 0 10px' },
    `שכבה תורנית: ${t.quotes.length} ציטוטים (${okq} תואמים לספריא, ${badq} עם הבדלים), ${t.abbreviations.length} ראשי תיבות, ${t.conjectures.filter((c) => c.applied).length} תיקונים לפי המקור שהוחלו, ${t.conjectures.filter((c) => !c.applied).length} הצעות מסברא. ההערות מופיעות מתחת לכל שורה.`);
}
function renderLine(page, ln, li) {
  const row = el('div', { class: 'ln' + (ln.confirmed || ln.final != null ? ' done' : '') });
  const img = el('img', { class: 'crop', alt: 'שורה ' + (li + 1) });
  cropLine(page, ln.box, 0.15, 0.01).then((u) => { img.src = u; });
  img.addEventListener('click', () => { img.classList.toggle('big'); if (img.classList.contains('big')) cropLine(page, ln.box, 0.9, 0.03).then((u) => { img.src = u; }); else cropLine(page, ln.box, 0.15, 0.01).then((u) => { img.src = u; }); });
  const right = el('div', {}, el('div', { class: 'num' }, 'שורה ' + (li + 1), ln.kind !== 'main' ? el('span', { class: 'kind', text: { margin: 'גליון', insert: 'הוספה', heading: 'כותרת' }[ln.kind] }) : null), img);
  const left = el('div');
  const txt = el('div', { class: 'txt', title: 'לחץ כדי לערוך' });
  const shown = lineText(ln);
  if (ln.final != null) txt.textContent = ln.final;
  else {
    const unc = new Set(ln.unc);
    toks(shown).forEach((t, i) => { if (i) txt.append(' '); txt.append(unc.has(i) ? el('span', { class: 'u', text: t }) : t); });
  }
  const tools = el('div', { class: 'tools' });
  const openEditor = (prefill) => {
    if (left.querySelector('.ed')) return;
    const ta = el('textarea', { dir: 'rtl' }); ta.value = prefill ?? lineText(ln);
    const ed = el('div', { class: 'ed' }, ta, el('div', { class: 'tools' },
      el('button', { class: 'btn green sm', text: 'שמור', onclick: () => {
        const v = ta.value.replace(/\s+/g, ' ').trim();
        if (v !== ln.proposed) learnFrom(ln.proposed, v);
        ln.final = v === ln.proposed ? null : v; ln.confirmed = true; renderPages(); scheduleSave();
      } }),
      el('button', { class: 'btn alt sm', text: 'בטל', onclick: () => ed.remove() }),
      ln.a ? el('button', { class: 'btn alt sm', text: 'קריאה א', onclick: () => { ta.value = ln.a; } }) : null,
      ln.b ? el('button', { class: 'btn alt sm', text: 'קריאה ב', onclick: () => { ta.value = ln.b; } }) : null,
      ln.adj ? el('button', { class: 'btn alt sm', text: 'ההכרעה', onclick: () => { ta.value = ln.adj; } }) : null,
    ));
    left.insertBefore(ed, tools.nextSibling); ta.focus();
  };
  txt.addEventListener('click', () => openEditor());
  tools.append(
    el('button', { class: 'btn alt sm', text: 'תיקון', onclick: () => openEditor() }),
    !(ln.confirmed || ln.final != null) ? el('button', { class: 'btn alt sm', text: 'נכון ✓', onclick: () => { ln.confirmed = true; renderPages(); scheduleSave(); } }) : null,
    el('button', { class: 'btn alt sm', text: 'העתק', onclick: () => copyText(lineText(ln)) }),
  );
  left.append(txt, tools);
  if (ln.b && (ln.unc.length || ln.a !== ln.b)) {
    const det = el('details', { class: 'alts' }, el('summary', { text: 'הקריאות שהתקבלו' }),
      el('div', {}, 'א (העמוד כולו): ', ln.a), el('div', {}, 'ב (שורה לבד): ', ln.b), ln.adj ? el('div', {}, 'הכרעה: ', ln.adj) : null);
    left.append(det);
  }
  for (const f of ln.flags) left.append(el('div', { class: 'note c', text: f }));
  row.append(right, left);
  const notes = lineNotes(page, ln, li, openEditor);
  if (notes.childNodes.length) row.append(notes);
  return row;
}
function lineNotes(page, ln, li, openEditor) {
  const box = el('div', { class: 'notes' }); const t = page.torah; if (!t) return box;
  const n = li + 1;
  for (const q of t.quotes.filter((q) => q.line === n)) {
    const lab = { ok: el('span', { class: 'pill ok', text: 'תואם לספריא' }), partial: el('span', { class: 'pill mid', text: `תואם חלקית (${q.score}%)` }), miss: el('span', { class: 'pill bad', text: 'לא נמצא במקור שצוין' }), fail: el('span', { class: 'pill', text: 'ספריא לא החזירה טקסט' }), none: el('span', { class: 'pill', text: 'לא אומת' }), '': null }[q.check || ''];
    const nd = el('div', { class: 'note q' }, 'ציטוט: ', el('b', { text: q.source_he || q.sefaria_ref }), ' ', lab);
    if (q.source && q.check !== 'ok') nd.append(el('div', { class: 'src' }, 'בספריא: ', q.source));
    box.append(nd);
  }
  const ab = t.abbreviations.filter((a) => a.line === n);
  if (ab.length) box.append(el('div', { class: 'note a' }, 'ראשי תיבות: ', ab.map((a, i) => [i ? ' · ' : '', el('b', { text: a.abbr }), ' = ', a.expansion, a.confidence === 'low' ? ' (?)' : ''])));
  for (const c of t.conjectures.filter((c) => c.line === n)) {
    if (c.applied) {
      box.append(el('div', { class: 'note q' }, 'תוקן לפי המקור: ', el('b', { text: c.written }), ' ← ', el('b', { text: c.suggestion }), ' – ', c.reason, ' ',
        el('button', { class: 'btn alt sm', text: 'בטל את התיקון', onclick: () => { if (ln.final == null) { ln.proposed = ln.proposed.replace(c.suggestion, c.written); ln.unc = uncertainIdx(ln.proposed, [ln.a, ln.b]); } c.applied = false; c.basis = 'context'; renderPages(); scheduleSave(); } })));
      continue;
    }
    box.append(el('div', { class: 'note c' }, 'הצעה מסברא: ', el('b', { text: c.written }), ' ← ', el('b', { text: c.suggestion }), ' – ', c.reason, ' ',
      el('button', { class: 'btn alt sm', text: 'החל בעורך', onclick: () => openEditor(lineText(ln).replace(c.written, c.suggestion)) })));
  }
  return box;
}
function finishPage(page) {
  if (page.finished) { page.finished = false; renderPages(); scheduleSave(); return; }
  const machine = page.lines.map((l) => l.proposed).join('\n'), fin = page.lines.map(lineText).join('\n');
  const s = score(machine, fin);
  const p = curProfile();
  p.history.push({ date: new Date().toISOString().slice(0, 10), page: (project.title ? project.title + ' – ' : '') + page.name, cer: s.cer, wer: s.wer, lines: page.lines.length });
  saveProfiles(); page.finished = true; renderPages(); scheduleSave();
  toast(`העמוד סומן. שינית ${(s.cer * 100).toFixed(1)}% מהאותיות שהתוכנה הציעה`);
}
function exportTraining(page) {
  const { xml, imgName } = pageXml(page);
  download(imgName.replace(/\.jpg$/, '.xml'), xml, 'application/xml');
  fetch(page.img).then((r) => r.blob()).then((b) => download(imgName, b));
}

function renderProfile() {
  const p = curProfile();
  $('profName').value = p.name; $('profNotes').value = p.notes;
  const corr = $('profCorr'); corr.textContent = '';
  if (!p.corrections.length) corr.append(el('p', { class: 'hint', text: 'עדיין אין תיקונים. הם נאספים מעצמם כשאתה מתקן שורות.' }));
  else {
    const tb = el('table', {}, el('tr', {}, el('th', { text: 'התוכנה קראה' }), el('th', { text: 'הנכון' }), el('th', { text: 'פעמים' }), el('th', { text: '' })));
    [...p.corrections].sort((a, b) => b.count - a.count).forEach((c) => tb.append(el('tr', {}, el('td', { text: c.from }), el('td', { text: c.to }), el('td', { text: String(c.count) }),
      el('td', {}, el('button', { class: 'btn alt sm', text: 'מחק', onclick: () => { p.corrections = p.corrections.filter((x) => x !== c); saveProfiles(); renderProfile(); } })))));
    corr.append(tb);
  }
  const hist = $('profHist'); hist.textContent = '';
  if (!p.history.length) hist.append(el('p', { class: 'hint', text: 'עוד לא סומנו עמודים כגמורים.' }));
  else {
    const tb = el('table', {}, el('tr', {}, el('th', { text: 'תאריך' }), el('th', { text: 'עמוד' }), el('th', { text: 'שורות' }), el('th', { text: 'אותיות ששונו' }), el('th', { text: 'מילים ששונו' })));
    [...p.history].reverse().forEach((h) => tb.append(el('tr', {}, el('td', { text: h.date }), el('td', { text: h.page }), el('td', { text: String(h.lines) }), el('td', { text: (h.cer * 100).toFixed(1) + '%' }), el('td', { text: (h.wer * 100).toFixed(1) + '%' }))));
    hist.append(tb);
  }
}
function renderProfileSel() {
  const sel = $('profileSel'); sel.textContent = '';
  for (const p of profiles) sel.append(el('option', { value: p.id, text: p.name }));
  sel.value = currentProfileId;
}
function renderBenchSel() {
  const sel = $('benchPage'); const v = sel.value; sel.textContent = '';
  project.pages.forEach((p, i) => { if (p.lines.length) sel.append(el('option', { value: p.id, text: `עמוד ${i + 1}: ${p.name}` })); });
  if (v) sel.value = v;
}
function runBench() {
  const page = project.pages.find((p) => p.id === $('benchPage').value);
  const gt = $('benchGT').value; const strip = $('benchStrip').checked; const out = $('benchOut'); out.textContent = '';
  if (!page || !gt.trim()) { out.append(el('p', { class: 'hint', text: 'בחר עמוד והדבק את הפענוח הנכון.' })); return; }
  const rows = [
    ['קריאה א (העמוד כולו)', page.lines.map((l) => l.a).join('\n')],
    ['קריאה ב (שורה לבד)', page.lines.some((l) => l.b) ? page.lines.map((l) => l.b || l.a).join('\n') : null],
    ['ההצעה של התוכנה (אחרי הכרעה)', page.lines.map((l) => l.proposed).join('\n')],
    ['אחרי התיקונים שלך', page.lines.map(lineText).join('\n')],
  ];
  const tb = el('table', {}, el('tr', {}, el('th', { text: 'שלב' }), el('th', { text: 'שגיאות באותיות' }), el('th', { text: 'שגיאות במילים' })));
  for (const [name, txt] of rows) { if (txt == null) continue; const s = score(txt, gt, strip); tb.append(el('tr', {}, el('td', { text: name }), el('td', { text: (s.cer * 100).toFixed(2) + '%' }), el('td', { text: (s.wer * 100).toFixed(2) + '%' }))); }
  out.append(tb, el('p', { class: 'hint', text: 'מתחת ל־1% באותיות – הגהה קלה. 1–3% – דורש קריאה צמודה. מעל 5% – כדאי לשפר את פרופיל הכותב או את איכות הסריקה.' }));
}
function renderCosts() {
  const c = costUSD(usage.inTok, usage.outTok);
  const out = $('costOut'); out.textContent = '';
  const pagesDone = usage.log.filter((l) => l.what === 'קריאת עמוד').length || 0;
  out.append(
    el('p', {}, `מאז ${usage.since}: ${usage.calls} פניות לגוגל, ${usage.inTok.toLocaleString()} טוקנים נכנסים ו־${usage.outTok.toLocaleString()} יוצאים (כולל חשיבה).`),
    el('p', {}, el('b', { text: `סך הכול: $${c.toFixed(3)} ≈ ₪${(c * settings.usdIls).toFixed(2)}` })),
    pagesDone ? el('p', {}, `בממוצע לעמוד: ≈ ₪${(c * settings.usdIls / pagesDone).toFixed(3)} (${pagesDone} עמודים)`) : null,
    el('p', { class: 'hint', text: 'החשבון כאן הוא הערכה לפי המחירים שבהגדרות. החיוב האמיתי מופיע ב־Google AI Studio תחת Usage / Billing. תקרת ההוצאה החודשית נקבעת שם.' }),
  );
  const byWhat = {};
  for (const l of usage.log) { byWhat[l.what] = byWhat[l.what] || { n: 0, c: 0 }; byWhat[l.what].n++; byWhat[l.what].c += costUSD(l.inT, l.outT); }
  const tb = el('table', {}, el('tr', {}, el('th', { text: 'שלב' }), el('th', { text: 'פניות' }), el('th', { text: 'עלות (₪)' })));
  for (const [w, v] of Object.entries(byWhat)) tb.append(el('tr', {}, el('td', { text: w || 'אחר' }), el('td', { text: String(v.n) }), el('td', { text: (v.c * settings.usdIls).toFixed(3) })));
  if (usage.log.length) out.append(el('p', { class: 'hint', text: 'פירוט (300 הפניות האחרונות):' }), tb);
}

/* ---------- חיבור הממשק ---------- */
function bindSettings() {
  $('apiKey').value = apiKey;
  $('rememberKey').checked = settings.rememberKey;
  const ids = ['optLine', 'optAdj', 'optTorah', 'optSefaria', 'temp', 'thinkRead', 'thinkTorah', 'conc', 'priceIn', 'priceOut', 'usdIls'];
  for (const id of ids) {
    const e = $(id);
    if (e.type === 'checkbox') e.checked = settings[id]; else e.value = settings[id];
    e.addEventListener('change', () => {
      if (e.type === 'checkbox') settings[id] = e.checked;
      else if (e.type === 'number') { const v = Number(e.value); if (Number.isFinite(v)) settings[id] = v; }
      else settings[id] = e.value;
      settings.conc = Math.max(1, Math.min(10, Math.round(settings.conc) || 4));
      lsSet('htr.settings', settings);
    });
  }
  $('apiKey').addEventListener('change', () => { apiKey = $('apiKey').value.trim(); if (settings.rememberKey) lsSet('htr.key', apiKey); });
  $('rememberKey').addEventListener('change', () => {
    settings.rememberKey = $('rememberKey').checked; lsSet('htr.settings', settings);
    if (settings.rememberKey) lsSet('htr.key', apiKey); else localStorage.removeItem('htr.key');
  });
  for (const id of ['modelRead', 'modelLine', 'modelTorah']) $(id).addEventListener('change', () => { settings[id] = $(id).value; lsSet('htr.settings', settings); });
  const models = lsGet('htr.models', [], Array.isArray).filter((m) => m && typeof m.id === 'string' && typeof m.label === 'string').filter((m) => !bad.test(m.id + ' ' + m.label)).map((m) => ({ id: clip(m.id, 120), label: clip(m.label, 120) }));
  if (models.length) fillModels(models);
  $('loadModels').addEventListener('click', loadModels);
}
function bindWork() {
  const drop = $('drop'), fi = $('fileIn');
  drop.addEventListener('click', () => fi.click());
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') fi.click(); });
  fi.addEventListener('change', () => { addFiles([...fi.files]); fi.value = ''; });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); addFiles([...e.dataTransfer.files]); });
  document.addEventListener('paste', (e) => {
    if (e.target && /^(TEXTAREA|INPUT)$/.test(e.target.tagName)) return;
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  $('runAll').addEventListener('click', () => { const ps = project.pages.filter((p) => p.status === 'new' || p.status === 'error'); if (!ps.length) toast('אין עמודים חדשים. אפשר לפענח מחדש עמוד בודד.'); else runPages(ps); });
  $('copyAll').addEventListener('click', () => copyText(project.pages.filter((p) => p.lines.length).map(pageFinalText).join('\n\n')));
  $('projTitle').addEventListener('input', () => { project.title = clip($('projTitle').value, 200); scheduleSave(); });
  $('projContext').addEventListener('input', () => { project.context = clip($('projContext').value, 4000); scheduleSave(); });
  $('profileSel').addEventListener('change', () => { currentProfileId = $('profileSel').value; saveProfiles(); });
  $('exportProj').addEventListener('click', () => download((project.title || 'פרויקט פענוח') + '.json', JSON.stringify(project), 'application/json'));
  $('importProjBtn').addEventListener('click', () => $('importProj').click());
  $('importProj').addEventListener('change', async () => {
    const f = $('importProj').files[0]; $('importProj').value = ''; if (!f) return;
    try { const p = sanitizeProject(JSON.parse(await f.text())); if (!p) throw 0; project = p; imgCache.clear(); syncProjFields(); renderPages(); scheduleSave(); toast('הפרויקט נטען'); }
    catch { toast('הקובץ לא תקין'); }
  });
  $('newProj').addEventListener('click', () => {
    if (!confirm('לפתוח פרויקט חדש? הפרויקט הנוכחי יימחק מהדפדפן (כדאי לשמור קודם לקובץ).')) return;
    project = { title: '', context: '', pages: [] }; imgCache.clear(); syncProjFields(); renderPages(); scheduleSave(); setStatus('');
  });
}
function bindProfile() {
  $('profName').addEventListener('change', () => { curProfile().name = clip($('profName').value.trim() || 'כותב', 80); saveProfiles(); renderProfileSel(); });
  $('profNotes').addEventListener('change', () => { curProfile().notes = clip($('profNotes').value, 4000); saveProfiles(); });
  $('profNew').addEventListener('click', () => { const p = sanitizeProfile({ id: uid(), name: 'כותב חדש', notes: '' }); profiles.push(p); currentProfileId = p.id; saveProfiles(); renderProfileSel(); renderProfile(); });
  $('profDel').addEventListener('click', () => {
    if (profiles.length < 2) { toast('חייב להישאר לפחות כותב אחד'); return; }
    if (!confirm('למחוק את הכותב ואת כל מה שנלמד עליו?')) return;
    profiles = profiles.filter((p) => p.id !== currentProfileId); currentProfileId = profiles[0].id; saveProfiles(); renderProfileSel(); renderProfile();
  });
  $('profExport').addEventListener('click', () => download('פרופיל ' + curProfile().name + '.json', JSON.stringify(curProfile(), null, 1), 'application/json'));
  $('profImportBtn').addEventListener('click', () => $('profImport').click());
  $('profImport').addEventListener('change', async () => {
    const f = $('profImport').files[0]; $('profImport').value = ''; if (!f) return;
    try { const raw = JSON.parse(await f.text()); if (!validProfile(raw)) throw 0; const p = sanitizeProfile(raw); p.id = uid(); profiles.push(p); currentProfileId = p.id; saveProfiles(); renderProfileSel(); renderProfile(); toast('הפרופיל יובא'); }
    catch { toast('הקובץ לא תקין'); }
  });
  $('benchRun').addEventListener('click', runBench);
  $('costReset').addEventListener('click', () => { if (!confirm('לאפס את מונה העלויות?')) return; usage = { inTok: 0, outTok: 0, calls: 0, since: new Date().toISOString().slice(0, 10), log: [] }; saveUsage(); renderCosts(); });
}
function syncProjFields() { $('projTitle').value = project.title; $('projContext').value = project.context; }

async function init() {
  for (const b of $('nav').querySelectorAll('button')) b.addEventListener('click', () => switchTab(b.dataset.tab));
  bindSettings(); bindWork(); bindProfile(); renderProfileSel();
  try { const saved = sanitizeProject(await DB.get('project')); if (saved) project = saved; } catch { /* אין שמירה קודמת */ }
  syncProjFields(); renderPages();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && saveTimer) { clearTimeout(saveTimer); saveTimer = null; DB.set('project', project).catch(() => {}); } });
  if (!apiKey) setStatus('כדי להתחיל: הכנס מפתח API בלשונית ההגדרות ולחץ "טען את רשימת המודלים".');
}
init();
