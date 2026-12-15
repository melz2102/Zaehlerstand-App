#!/usr/bin/env node
/*
 * Zählerstand-Server – läuft komplett lokal, ohne Cloud, ohne Kosten, ohne npm-Pakete.
 *
 *  - liefert die App (index.html) und die Daten (daten.json) aus
 *  - erkennt Zählernummer + Stand auf Fotos:  1. Ollama (lokales Bildmodell)
 *                                            2. Tesseract (einfache Texterkennung) als Rückfall
 *  - speichert neue/geänderte/gelöschte Einträge in daten.json (damit alle Geräte dieselben Daten sehen)
 *
 * Start:  node server.js        (Port 3000, Einstellungen siehe unten / README.md)
 */
'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

const PORT = parseInt(process.env.PORT || '3000', 10);
const DIR = __dirname;
const DATA_FILE = process.env.DATA_FILE || path.join(DIR, 'daten', 'daten.json');
// Eine oder mehrere Ollama-Adressen, durch Komma getrennt; die erste erreichbare mit passendem Modell wird genutzt
// (z. B. erst der Gaming-PC mit Grafikkarte, danach das NAS selbst)
const OLLAMA_URLS = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').split(',').map(x => x.trim().replace(/\/$/, '')).filter(Boolean);
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'qwen2.5vl:7b';
const OLLAMA_TIMEOUT_MS = parseInt(process.env.OLLAMA_TIMEOUT_S || '600', 10) * 1000;
const ENGINE = (process.env.ENGINE || 'auto').toLowerCase(); // auto | ollama | tesseract
const MAX_BODY = 40 * 1024 * 1024;

/* ---------------------------------------------------------------- Daten */
let dataLock = Promise.resolve();
function withLock(fn) {
  const run = dataLock.then(fn, fn);
  dataLock = run.catch(() => {});
  return run;
}
async function loadData() {
  try {
    const d = JSON.parse(await fsp.readFile(DATA_FILE, 'utf8'));
    d.meters = Array.isArray(d.meters) ? d.meters : [];
    d.readings = Array.isArray(d.readings) ? d.readings : [];
    d.photos = d.photos && typeof d.photos === 'object' ? d.photos : {};
    d.deleted = Array.isArray(d.deleted) ? d.deleted : [];
    d.v = 1;
    return d;
  } catch (e) {
    return { v: 1, meters: [], readings: [], photos: {}, deleted: [] };
  }
}
async function saveData(d) {
  await fsp.mkdir(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(d));
  await fsp.rename(tmp, DATA_FILE); // atomar
  // einfache Sicherung pro Tag
  const bak = DATA_FILE.replace(/\.json$/, '') + '-' + new Date().toISOString().slice(0, 10) + '.bak.json';
  if (!fs.existsSync(bak)) fsp.copyFile(DATA_FILE, bak).catch(() => {});
}
function isId(x) { return typeof x === 'string' && x.length > 0 && x.length < 80; }

async function applySync(p) {
  return withLock(async () => {
    const d = await loadData();
    const gone = new Set(d.deleted);
    for (const id of (p.deleted || [])) {
      if (!isId(id)) continue;
      gone.add(id);
      const r = d.readings.find(x => x.id === id);
      if (r && r.photoId) delete d.photos[r.photoId];
    }
    d.deleted = [...gone];
    d.readings = d.readings.filter(r => !gone.has(r.id) && !gone.has(r.meterId));
    d.meters = d.meters.filter(m => !gone.has(m.id));
    for (const m of (p.meters || [])) {
      if (!m || !isId(m.id)) continue;
      const i = d.meters.findIndex(x => x.id === m.id);
      const clean = { id: m.id, name: String(m.name || '').slice(0, 200), unit: String(m.unit || '').slice(0, 20) };
      if (i >= 0) d.meters[i] = clean; else d.meters.push(clean);
    }
    for (const r of (p.readings || [])) {
      if (!r || !isId(r.id) || !isId(r.meterId) || typeof r.value !== 'number' || !isFinite(r.value)) continue;
      const i = d.readings.findIndex(x => x.id === r.id);
      if (i >= 0) d.readings[i] = r; else d.readings.push(r);
    }
    for (const [id, url] of Object.entries(p.photos || {})) {
      if (isId(id) && typeof url === 'string' && url.startsWith('data:image/')) d.photos[id] = url;
    }
    // Fotos ohne Eintrag aufräumen
    const used = new Set(d.readings.map(r => r.photoId).filter(Boolean));
    for (const id of Object.keys(d.photos)) if (!used.has(id)) delete d.photos[id];
    await saveData(d);
    return { meters: d.meters.length, readings: d.readings.length };
  });
}

/* ------------------------------------------------------------ Erkennung */
function buildPrompt(meters) {
  const list = meters.map(m => `- ${m.id}: ${m.name} (Einheit ${m.unit})`).join('\n');
  return `Das Foto zeigt einen oder zwei Zähler (Strom, Wärme, Wasser oder Gas). Lies die Zählernummer (Seriennummer) und den aktuellen Zählerstand ab und ordne sie einem dieser bekannten Zähler zu (die Seriennummer steht im Namen):
${list}
Regeln: Wert als Zahl mit Punkt als Dezimaltrenner, in der Einheit des Zählers. Wasserzähler: schwarze Ziffern plus rote Ziffern (Nachkommastellen in m³); bei Zählern mit Zeigerrädchen die Zeiger ignorieren und nur das Zahlenwerk lesen. Gaszähler: 5 Stellen vor dem Komma, 3 rote Nachkommastellen. Stromzähler mit rotem Kästchen: die rote letzte Ziffer ist 1/10 kWh. Wärmezähler: nur kWh-Anzeige übernehmen; zeigt das Display eine andere Einheit (z. B. m³), gib value null an. Zeigt das Foto zwei Zähler, gib zwei Einträge zurück. Passt die Seriennummer zu keinem bekannten Zähler, setze meterId null und trage die gelesene Nummer bei serial ein. Ist eine Ziffer nicht sicher lesbar, setze unsure true und erkläre es kurz in note.
Antworte NUR mit JSON: {"readings":[{"meterId":"m3"|null,"serial":"…","value":123.4|null,"unsure":false,"note":""}]}`;
}

function fetchJson(url, opts, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  return fetch(url, { ...opts, signal: ctl.signal })
    .then(async r => {
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
      return r.json();
    })
    .finally(() => clearTimeout(t));
}

async function ollamaStatusOne(url) {
  try {
    const j = await fetchJson(url + '/api/tags', {}, 2500);
    const names = (j.models || []).map(m => m.name);
    const base = OLLAMA_MODEL.split(':')[0];
    const has = names.some(n => n === OLLAMA_MODEL || n === OLLAMA_MODEL + ':latest' || (!OLLAMA_MODEL.includes(':') && n.startsWith(base + ':')));
    return { running: true, model: OLLAMA_MODEL, modelInstalled: has, url };
  } catch (e) {
    return { running: false, model: OLLAMA_MODEL, modelInstalled: false, url };
  }
}
async function ollamaStatus() {
  const all = await Promise.all(OLLAMA_URLS.map(ollamaStatusOne));
  return all.find(x => x.running && x.modelInstalled) || all.find(x => x.running) || all[0] || { running: false, model: OLLAMA_MODEL, modelInstalled: false };
}

function parseReadings(text, meters) {
  const mm = String(text).match(/\{[\s\S]*\}/);
  if (!mm) throw new Error('Antwort nicht lesbar');
  const d = JSON.parse(mm[0]);
  const arr = Array.isArray(d.readings) ? d.readings : (d && 'value' in d ? [d] : []);
  const ids = new Set(meters.map(m => m.id));
  return arr.map(x => {
    let v = x.value;
    if (typeof v === 'string') {
      let t = v.replace(/\s/g, '');
      if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
      v = parseFloat(t);
    }
    if (typeof v !== 'number' || !isFinite(v)) v = null;
    return {
      meterId: ids.has(x.meterId) ? x.meterId : null,
      serial: x.serial != null ? String(x.serial) : '',
      value: v,
      unsure: !!x.unsure,
      note: x.note ? String(x.note) : ''
    };
  });
}

async function recognizeOllama(url, b64, meters) {
  const j = await fetchJson(url + '/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      stream: false,
      format: 'json',
      options: { temperature: 0 },
      messages: [{ role: 'user', content: buildPrompt(meters), images: [b64] }]
    })
  }, OLLAMA_TIMEOUT_MS);
  const out = parseReadings(j.message && j.message.content, meters);
  // Ein lokales Modell kann sich bei Ziffern verlesen: immer zur Kontrolle markieren, wenn es sich nicht selbst als sicher einstuft
  return out;
}

function runTesseract(file, psm) {
  return new Promise((resolve, reject) => {
    execFile('tesseract', [file, 'stdout', '--psm', String(psm), '-l', 'eng'], { timeout: 120000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

function serialDigits(name) {
  // Seriennummer = letzte Ziffernfolge im Namen (Leerzeichen erlaubt: "22 151 402")
  const m = String(name).match(/(\d[\d ]{4,}\d)\s*\)?\s*$/);
  return m ? m[1].replace(/\s/g, '') : '';
}

async function recognizeTesseract(b64, meters) {
  const tmp = path.join(os.tmpdir(), 'zs-' + crypto.randomBytes(6).toString('hex') + '.jpg');
  await fsp.writeFile(tmp, Buffer.from(b64, 'base64'));
  try {
    let text = '';
    for (const psm of [11, 6]) {
      try { text += '\n' + await runTesseract(tmp, psm); } catch (e) { if (e.code === 'ENOENT') throw new Error('Tesseract ist nicht installiert'); }
    }
    const flat = text.replace(/[\s.,]/g, '');
    const hits = meters.filter(m => { const s = serialDigits(m.name); return s.length >= 6 && flat.includes(s); });
    // Zahlenkandidaten (ohne die Seriennummern selbst)
    const serials = meters.map(m => serialDigits(m.name)).filter(Boolean);
    const cands = [];
    for (const t of text.match(/\d[\d.,]{3,}\d|\d{4,}/g) || []) {
      const digits = t.replace(/\D/g, '');
      if (serials.some(s => digits.includes(s) || s.includes(digits))) continue;
      const v = parseFloat(t.replace(/\./g, '').replace(',', '.'));
      if (isFinite(v) && v > 0) cands.push(v);
    }
    const out = [];
    for (const m of hits.slice(0, 2)) {
      let value = null;
      if (typeof m.last === 'number') {
        // plausibel = nicht kleiner als der letzte Stand, und nicht absurd größer
        const ok = cands.filter(v => v >= m.last && v <= m.last * 1.25 + 10).sort((a, b) => a - b);
        if (ok.length) value = ok[0];
      }
      out.push({ meterId: m.id, serial: serialDigits(m.name), value, unsure: true,
        note: value == null ? 'Zähler per Seriennummer erkannt, Stand nicht lesbar (nur einfache Texterkennung)' : 'nur einfache Texterkennung – Ziffern bitte prüfen' });
    }
    if (!out.length) out.push({ meterId: null, serial: '', value: null, unsure: true, note: 'Keine bekannte Seriennummer erkannt' });
    return out;
  } finally {
    fsp.unlink(tmp).catch(() => {});
  }
}

async function recognize(image, meters) {
  const b64 = String(image).replace(/^data:image\/\w+;base64,/, '');
  if (!b64 || b64.length < 100) throw new Error('Kein Bild empfangen');
  const errors = [];
  if (ENGINE === 'auto' || ENGINE === 'ollama') {
    try {
      const st = await ollamaStatus();
      if (!st.running) throw new Error('Ollama nicht erreichbar (PC aus?)');
      if (!st.modelInstalled) throw new Error(`Modell ${OLLAMA_MODEL} fehlt (ollama pull ${OLLAMA_MODEL})`);
      return { engine: 'ollama:' + OLLAMA_MODEL, readings: await recognizeOllama(st.url, b64, meters) };
    } catch (e) {
      errors.push('Ollama: ' + e.message);
      if (ENGINE === 'ollama') throw new Error(errors.join(' | '));
    }
  }
  try {
    return { engine: 'tesseract', readings: await recognizeTesseract(b64, meters), warnings: errors };
  } catch (e) {
    errors.push('Tesseract: ' + e.message);
    throw new Error(errors.join(' | '));
  }
}

/* --------------------------------------------------------------- HTTP */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > MAX_BODY) { reject(new Error('Anfrage zu groß')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function send(res, code, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(code, { 'content-type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(isObj ? JSON.stringify(body) : body);
}

/* ------------------------------------------------- Warteschlange (Hintergrund-Erkennung) */
const JOBS_FILE = process.env.JOBS_FILE || path.join(path.dirname(DATA_FILE), 'jobs.json');
let jobs = [];
let working = false;
function loadJobs() {
  try { jobs = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8')); } catch (e) { jobs = []; }
  if (!Array.isArray(jobs)) jobs = [];
  for (const j of jobs) if (j.status === 'running') j.status = 'pending'; // nach Neustart weitermachen
}
let jobsSaving = Promise.resolve();
function saveJobs() {
  jobsSaving = jobsSaving.then(async () => {
    await fsp.mkdir(path.dirname(JOBS_FILE), { recursive: true });
    const tmp = JOBS_FILE + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(jobs));
    await fsp.rename(tmp, JOBS_FILE);
  }).catch(e => console.error('Warteschlange speichern:', e.message));
  return jobsSaving;
}
function lastValues(d) {
  const out = {};
  const sorted = [...d.readings].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.created || 0) - (b.created || 0)));
  for (const r of sorted) out[r.meterId] = r.value;
  return out;
}
async function runWorker() {
  if (working) return;
  working = true;
  try {
    for (;;) {
      const j = jobs.find(x => x.status === 'pending');
      if (!j) break;
      j.status = 'running'; j.started = Date.now();
      await saveJobs();
      const t0 = Date.now();
      try {
        const d = await loadData();
        const last = lastValues(d);
        const meters = d.meters.map(m => ({ id: m.id, name: m.name, unit: m.unit, last: last[m.id] }));
        const r = await recognize(j.image, meters);
        j.readings = r.readings; j.engine = r.engine; j.status = 'done'; j.error = null;
      } catch (e) {
        j.status = 'error'; j.error = e.message;
      }
      j.finished = Date.now();
      console.log(`[${new Date().toLocaleString('de-DE')}] Auftrag ${j.id}: ${j.status} (${j.engine || '-'}) in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
      await saveJobs();
    }
  } finally { working = false; }
}
const jobInfo = j => ({ id: j.id, date: j.date, status: j.status, created: j.created, engine: j.engine, error: j.error, count: Array.isArray(j.readings) ? j.readings.length : 0 });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, await fsp.readFile(path.join(DIR, 'index.html')), { 'content-type': 'text/html; charset=utf-8' });
    }
    if (req.method === 'GET' && url.pathname === '/daten.json') {
      const d = await loadData();
      d.serverSide = true;
      const body = JSON.stringify(d);
      const etag = '"' + crypto.createHash('sha1').update(body).digest('hex') + '"';
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag }); return res.end(); }
      return send(res, 200, body, { 'content-type': 'application/json; charset=utf-8', etag });
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const o = await ollamaStatus();
      let tess = false;
      await new Promise(r => execFile('tesseract', ['--version'], err => { tess = !err; r(); }));
      return send(res, 200, { ok: true, engine: ENGINE, ollama: o, tesseract: tess, queue: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/erkennen') {
      const p = JSON.parse(await readBody(req));
      const meters = (Array.isArray(p.meters) ? p.meters : []).filter(m => m && isId(m.id)).map(m => ({ id: m.id, name: String(m.name || ''), unit: String(m.unit || ''), last: typeof m.last === 'number' ? m.last : undefined }));
      const t0 = Date.now();
      const r = await recognize(p.image, meters);
      console.log(`[${new Date().toLocaleString('de-DE')}] Erkennung ${r.engine}: ${r.readings.length} Treffer in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      return send(res, 200, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/sync') {
      const r = await applySync(JSON.parse(await readBody(req)));
      return send(res, 200, { ok: true, ...r });
    }
    if (url.pathname === '/api/jobs' && req.method === 'POST') {
      const p = JSON.parse(await readBody(req));
      if (typeof p.image !== 'string' || !p.image.startsWith('data:image/')) throw new Error('Kein Bild empfangen');
      const date = /^\d{4}-\d\d-\d\d$/.test(p.date || '') ? p.date : new Date().toISOString().slice(0, 10);
      const j = { id: Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), date, status: 'pending', created: Date.now(), image: p.image };
      jobs.push(j);
      await saveJobs();
      runWorker();
      return send(res, 200, { id: j.id, waiting: jobs.filter(x => x.status === 'pending' || x.status === 'running').length });
    }
    if (url.pathname === '/api/jobs' && req.method === 'GET') {
      return send(res, 200, { jobs: jobs.map(jobInfo) });
    }
    const jm = url.pathname.match(/^\/api\/jobs\/([\w-]+)(\/retry)?$/);
    if (jm) {
      const j = jobs.find(x => x.id === jm[1]);
      if (!j) return send(res, 404, { error: 'Auftrag nicht gefunden' });
      if (req.method === 'GET' && !jm[2]) return send(res, 200, { ...jobInfo(j), image: j.image, readings: j.readings || [] });
      if (req.method === 'DELETE' && !jm[2]) { jobs = jobs.filter(x => x !== j); await saveJobs(); return send(res, 200, { ok: true }); }
      if (req.method === 'POST' && jm[2]) { j.status = 'pending'; j.error = null; await saveJobs(); runWorker(); return send(res, 200, { ok: true }); }
    }
    return send(res, 404, 'Nicht gefunden');
  } catch (e) {
    console.error('Fehler', req.method, url.pathname, e.message);
    return send(res, 500, { error: e.message });
  }
});
// Erststart: Startdaten übernehmen, falls noch keine Datei existiert
try {
  const seed = path.join(DIR, 'daten-start.json');
  if (!fs.existsSync(DATA_FILE) && fs.existsSync(seed)) {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.copyFileSync(seed, DATA_FILE);
    console.log('Startdaten übernommen:', DATA_FILE);
  }
} catch (e) { console.error('Startdaten konnten nicht kopiert werden:', e.message); }
loadJobs();
server.requestTimeout = 0; // lokale Modelle dürfen länger rechnen
server.listen(PORT, '0.0.0.0', async () => {
  const st = await ollamaStatus();
  console.log(`Zählerstand-Server läuft auf Port ${PORT}`);
  if (jobs.some(j => j.status === 'pending')) { console.log('Offene Aufträge in der Warteschlange: ' + jobs.filter(j => j.status === 'pending').length); runWorker(); }
  console.log(`Daten: ${DATA_FILE}`);
  console.log(`Erkennung: ${ENGINE} · Ollama ${st.running ? (st.modelInstalled ? 'bereit (' + st.model + ' @ ' + st.url + ')' : 'läuft, aber Modell ' + st.model + ' fehlt') : 'derzeit nicht erreichbar – Rückfall Tesseract'} · Adressen: ${OLLAMA_URLS.join(', ')}`);
});
