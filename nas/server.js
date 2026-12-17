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

// Abrechnung nach Parteien: Posten = Summe von Zählern mit Vorzeichen und Anteil in Prozent
function cleanBilling(b) {
  if (!b || typeof b !== 'object' || !Array.isArray(b.parties)) return null;
  const txt = (v, n) => String(v == null ? '' : v).slice(0, n);
  const money = v => (typeof v === 'number' && isFinite(v) && v >= 0 && v < 1e7 ? Math.round(v * 100) / 100 : undefined);
  const parties = b.parties.slice(0, 8).filter(x => x && isId(x.id)).map(x => ({
    id: x.id, name: txt(x.name, 60), advance: money(x.advance), fixed: money(x.fixed),
    baseShare: typeof x.baseShare === 'number' && x.baseShare >= 0 && x.baseShare <= 100 ? x.baseShare : undefined, // Anteil am Wärme-Grundanteil (%)
    items: (Array.isArray(x.items) ? x.items : []).slice(0, 15).filter(i => i && isId(i.id)).map(i => {
      const o = { id: i.id, label: txt(i.label, 60), terms: (Array.isArray(i.terms) ? i.terms : []).slice(0, 12).filter(t => t && isId(t.meterId)).map(t => ({
        meterId: t.meterId, sign: t.sign === -1 ? -1 : 1, share: Math.max(0, Math.min(100, Number(t.share) || 0)),
      })) };
      if (typeof i.price === 'number' && isFinite(i.price) && i.price >= 0 && i.price < 1e6) o.price = i.price;
      if (i.noCost) o.noCost = true; // zahlt die Partei selbst: nur Verbrauch zeigen
      if (i.kind === 'wwsplit') { // Warmwasser-Energie nach Warmwassermenge aufteilen
        o.kind = 'wwsplit'; o.side = i.side === 'other' ? 'other' : 'own';
        for (const k of ['energy', 'warm', 'cold', 'main', 'total']) if (isId(i[k])) o[k] = i[k];
        if (typeof i.ratio === 'number' && i.ratio > 0 && i.ratio <= 100) o.ratio = i.ratio; // fester Warmwasseranteil der anderen Partei (%)
      }
      return o;
    }),
  }));
  const out = { parties };
  // Wärmeerzeugung: Holzvergaser (Einkäufe) + Gas-Reserve; Wärmepreis = Brennstoffkosten ÷ kWh am Gesamtzähler
  const h = b.heat;
  if (h && typeof h === 'object' && isId(h.main)) {
    const num = (v, lo, hi) => (typeof v === 'number' && isFinite(v) && v >= lo && v <= hi ? v : undefined);
    out.heat = { main: h.main, gasMeter: isId(h.gasMeter) ? h.gasMeter : undefined, gasPrice: num(h.gasPrice, 0, 100), gasKwh: num(h.gasKwh, 1, 20),
      kwhPerSrm: num(h.kwhPerSrm, 100, 5000), kwhBuche: num(h.kwhBuche, 100, 5000), kwhFichte: num(h.kwhFichte, 100, 5000), fixPct: num(h.fixPct, 0, 100) };
    const sh = h.shelly;
    if (sh && typeof sh === 'object') {
      const devices = (Array.isArray(sh.devices) ? sh.devices : []).slice(0, 12).filter(x => x && isId(x.id) && shellyHostOk(x.host)).map(x => ({
        id: x.id, name: txt(x.name, 40), host: String(x.host).trim(), ch: Math.max(0, Math.min(3, parseInt(x.ch, 10) || 0)) }));
      out.heat.shelly = { devices, price: num(sh.price, 0, 5), inMeter: isId(sh.inMeter) ? sh.inMeter : undefined };
    }
    // Heizungsstrom: selbst abgelesene Zähler; je Zähler gemeinsam (im Wärmepreis) oder direkt einer Partei
    const el = h.elec;
    if (el && typeof el === 'object') out.heat.elec = { price: num(el.price, 0, 5), inMeter: isId(el.inMeter) ? el.inMeter : undefined,
      meters: (Array.isArray(el.meters) ? el.meters : []).slice(0, 12).filter(x => x && isId(x.meterId)).map(x => ({ meterId: x.meterId, to: isId(x.to) ? x.to : 'all' })) }; // fester Anteil der Wärmekosten (leer = alles nach Verbrauch)
  }
  if (Array.isArray(b.fuel)) out.fuel = b.fuel.slice(0, 300).filter(f => f && isId(f.id)).map(f => ({
    id: f.id, date: /^\d{4}-\d\d-\d\d$/.test(f.date) ? f.date : undefined, year: /^\d{4}$/.test(String(f.year)) ? String(f.year) : undefined,
    srm: typeof f.srm === 'number' && f.srm >= 0 && f.srm < 1e5 ? f.srm : undefined, cost: money(f.cost), note: txt(f.note, 80),
    wood: ['buche', 'fichte'].includes(f.wood) ? f.wood : undefined, // Holzart (leer = gemischt)
    pal: typeof f.pal === 'number' && f.pal > 0 && f.pal < 1e4 ? f.pal : undefined, // Anzahl Paletten
    palSrm: typeof f.palSrm === 'number' && f.palSrm > 0 && f.palSrm < 1e3 ? f.palSrm : undefined, // Schüttraummeter je Palette
    palPrice: money(f.palPrice), // Preis je Palette
  }));
  // Heizungsstrom je Jahr und Verbraucher (selbst angegeben oder aus Leistung × Laufzeit berechnet)
  if (Array.isArray(b.elecYear)) out.elecYear = b.elecYear.slice(0, 200).filter(e => e && isId(e.id) && /^\d{4}$/.test(String(e.year))).map(e => {
    const n = (v, hi) => (typeof v === 'number' && isFinite(v) && v >= 0 && v <= hi ? v : undefined);
    return { id: e.id, year: String(e.year), name: txt(e.name, 60), kwh: n(e.kwh, 1e6), to: isId(e.to) ? e.to : 'all', w: n(e.w, 1e5), h: n(e.h, 24), days: n(e.days, 366), auto: e.auto ? true : undefined };
  });
  return out;
}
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
      if (typeof m.price === 'number' && isFinite(m.price) && m.price >= 0 && m.price < 1e6) clean.price = m.price;
      if (Array.isArray(m.keywords)) clean.keywords = m.keywords.map(k => String(k).trim().slice(0, 30)).filter(k => k.length >= 4).slice(0, 5);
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
    if (p.billing !== undefined) d.billing = cleanBilling(p.billing);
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
Regeln: Wert als Zahl mit Punkt als Dezimaltrenner, in der Einheit des Zählers. Wasserzähler: schwarze Ziffern plus rote Ziffern (Nachkommastellen in m³); bei Zählern mit Zeigerrädchen die Zeiger ignorieren und nur das Zahlenwerk lesen. Gaszähler: 5 Stellen vor dem Komma, 3 rote Nachkommastellen. Stromzähler mit rotem Kästchen: die rote letzte Ziffer ist 1/10 kWh. Wärmezähler: nur kWh-Anzeige übernehmen; zeigt das Display eine andere Einheit (z. B. m³), gib value null an. Zeigt das Foto zwei Zähler, gib zwei Einträge zurück. Ist die Seriennummer nicht lesbar, ordne den Zähler anhand von Hersteller, Bauart und Farbe zu (Kaltwasser: blaues Zifferblatt, Warmwasser: rotes Zifferblatt) und setze unsure true. Passt die Seriennummer zu keinem bekannten Zähler, setze meterId null und trage die gelesene Nummer bei serial ein. Ist eine Ziffer nicht sicher lesbar, setze unsure true und erkläre es kurz in note.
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


/* ------------------------------------------------------------------ Schnelle Erkennung: RapidOCR + Plausibilität */
// OCR_URL zeigt auf den kleinen OCR-Dienst (Container "ocr"). Er liefert die Textzeilen eines Fotos in 1–5 s.
// Aus den Zahlen wird der Wert gewählt, der zu den vorhandenen Ablesungen passt (zwischen vorigem und nächstem Stand bzw.
// im üblichen Verbrauch). Passt keiner eindeutig, entscheidet wie bisher das große Modell.
const OCR_URL = (process.env.OCR_URL || '').replace(/\/+$/, '');
async function ocrLines(b64) {
  const r = await fetch(OCR_URL + '/ocr', { method: 'POST', body: Buffer.from(b64, 'base64'), headers: { 'content-type': 'application/octet-stream' }, signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error('OCR-Dienst antwortet mit ' + r.status);
  return (await r.json()).lines || [];
}
const decimalsOf = v => { const t = String(v); return t.includes('.') ? t.split('.')[1].length : 0; };
// Zahlenkandidaten aus den Textzeilen (auch zwei aufeinanderfolgende Ziffernblöcke zusammen, z. B. schwarze + rote Rollen)
function numberTokens(lines, sv) {
  const toks = [];
  const blocks = [];
  for (const l of lines) {
    const t = String(l.text).replace(/(?<=\d)[Oo](?=\d|\b)/g, '0').replace(/(?<=\b|\d)[Oo](?=\d)/g, '0');
    for (const mm of t.matchAll(/\d+(?:[ .,]\d+)*/g)) {
      const g = mm[0];
      const digits = g.replace(/\D/g, '');
      if (digits.length < 3) { blocks.push(null); continue; }
      if (sv && sv.length >= 6 && (digits.includes(sv) || sv.includes(digits) && digits.length >= 6)) { blocks.push(null); continue; }
      // Einheit direkt dahinter (m³, kWh …, aber nicht m³/h = Durchfluss) -> sehr wahrscheinlich das Zählwerk
      const unit = /^\s?(m³|m3|m|kwh|mwh|wh|gj)(?![a-z0-9\/]|\s*\/)/i.test(t.slice(mm.index + g.length));
      toks.push({ digits, sep: /[.,]/.test(g) ? g : null, unit });
      blocks.push(digits);
    }
  }
  for (let i = 0; i + 1 < blocks.length; i++) if (blocks[i] && blocks[i + 1] && blocks[i + 1].length <= 3) toks.push({ digits: blocks[i] + blocks[i + 1], joined: true });
  return toks;
}
function plausibleWindow(d, meterId, date) {
  const rs = d.readings.filter(r => r.meterId === meterId && typeof r.value === 'number' && !r.reset).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const before = rs.filter(r => r.date <= date), after = rs.filter(r => r.date > date);
  const P = before[before.length - 1], N = after[0];
  if (!P) {
    // Foto älter als die erste Ablesung: nur nach oben begrenzt (späterer Stand), deshalb strenger auswählen (siehe pickValue)
    if (!N) return null;
    return { lower: 0, upper: N.value, expected: N.value, dec: Math.max(0, ...rs.slice(0, 6).map(r => decimalsOf(r.value))), back: true };
  }
  const days = Math.max(1, (Date.parse(date) - Date.parse(P.date)) / 864e5);
  // Verbrauch pro Tag: zuletzt (für den erwarteten Wert) und der höchste im letzten Jahr (Heizung im Winter!) für die Obergrenze
  let rate = 0, rmax = 0, last = P;
  for (let i = before.length - 2; i >= 0; i--) {
    const r = before[i], dd = (Date.parse(last.date) - Date.parse(r.date)) / 864e5;
    if ((Date.parse(date) - Date.parse(r.date)) / 864e5 > 400) break;
    if (dd < 20) continue;
    const q = Math.max(0, (last.value - r.value) / dd);
    if (!rate) rate = q;
    rmax = Math.max(rmax, q); last = r;
  }
  const exp = rate * days;
  const upper = N ? N.value : P.value + Math.max(rmax * days * 2, exp * 3, Math.max(1, Math.abs(P.value) * 0.02));
  const dec = Math.max(0, ...rs.slice(-6).map(r => decimalsOf(r.value)));
  return { lower: P.value, upper, expected: P.value + exp, dec };
}
function pickValue(lines, meter, date, d) {
  const w = plausibleWindow(d, meter.id, date);
  if (!w) return null;
  const sv = serialDigits(meter.name);
  const cands = [];
  for (const t of numberTokens(lines, sv)) {
    const n = parseInt(t.digits, 10);
    if (!isFinite(n)) continue;
    for (let k = 0; k <= 3; k++) {
      const v = n / Math.pow(10, k);
      if (v < w.lower - 1e-9 || v > w.upper + 1e-9) continue;
      cands.push({ v: Math.round(v * 1000) / 1000, k, len: t.digits.length, joined: !!t.joined, unit: !!t.unit });
    }
  }
  if (w.back) {
    // ohne früheren Stand nur Zahlen mit Einheit direkt dahinter (z. B. "00154 m³"), längste zuerst; sonst das große Modell fragen
    const u = cands.filter(c => c.unit && c.k === w.dec).sort((a, b) => b.len - a.len);
    if (!u.length) return null;
    return { value: u[0].v, unsure: true, note: 'Schnell gelesen (Texterkennung) – Foto vor der ersten Ablesung, bitte prüfen' };
  }
  if (!cands.length) return null;
  // bevorzugt: übliche Nachkommastellen dieses Zählers, dann nahe am erwarteten Stand, dann mehr Ziffern
  cands.sort((a, b) => (Math.abs(a.k - w.dec) - Math.abs(b.k - w.dec)) || (Math.abs(a.v - w.expected) - Math.abs(b.v - w.expected)) || (b.len - a.len));
  const best = cands[0];
  const rivals = new Set(cands.filter(c => c.k === best.k).map(c => c.v));
  return { value: best.v, unsure: rivals.size > 1 || best.k !== w.dec, note: 'Schnell gelesen (Texterkennung)' + (rivals.size > 1 ? ' – mehrere passende Zahlen, bitte prüfen' : best.k !== w.dec ? ' – Nachkommastellen bitte prüfen' : '') };
}
async function recognizeFast(b64, meterIds, date) {
  if (!OCR_URL || !meterIds || !meterIds.length || !date) return null;
  const d = await loadData();
  const lines = await ocrLines(b64);
  let meter = meterIds.length === 1 ? d.meters.find(m => m.id === meterIds[0]) : null;
  if (!meter) { // ganzes Foto: Zähler über die Nummer bestimmen, nur wenn genau einer zu sehen ist
    const { serialHits } = matchPhoto(d.meters.filter(m => meterIds.includes(m.id)), lines.map(l => ({ t: l.text })));
    if (serialHits.length !== 1) return null;
    meter = serialHits[0].m;
  }
  const r = pickValue(lines, meter, date, d);
  return r ? [{ meterId: meter.id, serial: '', value: r.value, unsure: r.unsure, note: r.note }] : null;
}

async function recognize(image, meters, opts = {}) {
  const b64 = String(image).replace(/^data:image\/\w+;base64,/, '');
  if (!b64 || b64.length < 100) throw new Error('Kein Bild empfangen');
  const errors = [];
  if (OCR_URL && opts.date) {
    try {
      const fr = await recognizeFast(b64, meters.map(m => m.id), opts.date);
      if (fr) return { engine: 'ocr', readings: fr };
    } catch (e) { errors.push('Schnell-Erkennung: ' + e.message); }
  }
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
function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > max) { reject(new Error('Anfrage zu groß')); req.destroy(); } else chunks.push(c); });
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
        const ms = j.onlyMeter ? meters.filter(m => m.id === j.onlyMeter) : Array.isArray(j.meterIds) ? meters.filter(m => j.meterIds.includes(m.id)) : meters;
        // Vorab gelesen (Texterkennung auf dem ganzen Foto bei der Suche)? Dann kein Modell nötig.
        const r = Array.isArray(j.preset) && j.preset.length ? { engine: 'ocr', readings: j.preset } : await recognize(j.image, ms.length ? ms : meters, { date: j.date });
        // Automatisch gefundene Fotos, deren Stände schon erfasst sind, gar nicht erst zur Prüfung vorlegen
        if (j.source && r.readings.length && r.readings.every(x => x.meterId && hasReading(d, x.meterId, j.date))) j.drop = true;
        j.readings = r.readings; j.engine = r.engine; j.status = 'done'; j.error = null;
      } catch (e) {
        j.status = 'error'; j.error = e.message;
      }
      if (j.drop) { jobs = jobs.filter(x => x !== j); scan.dups++; console.log(`[${new Date().toLocaleString('de-DE')}] Auftrag ${j.id}: schon erfasst, übersprungen`); await saveJobs(); continue; }
      j.finished = Date.now();
      console.log(`[${new Date().toLocaleString('de-DE')}] Auftrag ${j.id}: ${j.status} (${j.engine || '-'}) in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
      await saveJobs();
    }
  } finally { working = false; }
}

/* ------------------------------------------------------------------ Foto-Ordner beobachten */
// Sucht in einem (nur lesend eingebundenen) Foto-Ordner nach Zählerfotos. Vorfilter: Texterkennung findet eine bekannte Seriennummer.
// Treffer kommen als Auftrag in die normale Warteschlange und erscheinen später in der Prüfliste.
const PHOTO_DIR = process.env.PHOTO_DIR || '';
const PHOTO_SINCE = /^\d{4}-\d\d-\d\d$/.test(process.env.PHOTO_SINCE || '') ? process.env.PHOTO_SINCE : '2025-01-01';
const PHOTO_SCAN_MIN = Math.max(1, parseInt(process.env.PHOTO_SCAN_MIN || '10', 10));
const SCAN_FILE = process.env.SCAN_FILE || path.join(path.dirname(DATA_FILE), 'fotoscan.json');
const IMMICH_URL = (process.env.IMMICH_URL || '').replace(/\/+$/, '');
const IMMICH_API_KEY = process.env.IMMICH_API_KEY || '';
const IMMICH_ON = !!(IMMICH_URL && IMMICH_API_KEY);
const IMMICH_ALBUM = process.env.IMMICH_ALBUM === undefined ? 'Zähler' : process.env.IMMICH_ALBUM;
const IMMICH_ARCHIVE = process.env.IMMICH_ARCHIVE !== '0';
// Zusätzlich über die Bildsuche von Immich (sieht aus wie ein Zähler) Kandidaten holen und mit der eigenen Texterkennung prüfen –
// Immichs eigene Texterkennung übersieht Nummern oft. Nur mit OCR_URL. Je Suchbegriff höchstens IMMICH_SMART_MAX Fotos.
const IMMICH_SMART = (process.env.IMMICH_SMART === undefined ? 'Zähler|Wasserzähler|Stromzähler|Wärmezähler mit Display|Gaszähler' : process.env.IMMICH_SMART).split('|').map(x => x.trim()).filter(Boolean);
const IMMICH_SMART_MAX = Math.max(0, parseInt(process.env.IMMICH_SMART_MAX || '300', 10) || 0);
const scan = { source: IMMICH_ON ? 'immich' : 'ordner', error: null, enabled: !!PHOTO_DIR || IMMICH_ON, running: false, total: 0, remaining: 0, checked: 0, hits: 0, dups: 0, errors: 0, lastRun: null, current: '' };
let scanState = { done: {} };
try { scanState = JSON.parse(fs.readFileSync(SCAN_FILE, 'utf8')); if (!scanState.done) scanState = { done: {} }; } catch (e) {}
if (!scanState.immich) scanState.immich = {};
const scanMap = () => (IMMICH_ON ? scanState.immich : scanState.done);
scan.checked = Object.keys(scanMap()).length;
scan.hits = Object.values(scanMap()).filter(x => x === 1).length;
scan.dups = Object.values(scanMap()).filter(x => x === 3).length;
async function saveScan() {
  await fsp.mkdir(path.dirname(SCAN_FILE), { recursive: true });
  const tmp = SCAN_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(scanState));
  await fsp.rename(tmp, SCAN_FILE);
}
async function listPhotos(dir, rel, out) {
  let ents;
  try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    if (e.name.startsWith('@') || e.name.startsWith('.') || e.name === 'Thumbs.db') continue; // QNAP-Systemordner (@Recycle, @Recently-Snapshot …)
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) await listPhotos(path.join(dir, e.name), r, out);
    else if (/\.(jpe?g)$/i.test(e.name)) {
      const m = e.name.match(/^(\d{4})-(\d\d)-(\d\d)/);
      let date = m ? `${m[1]}-${m[2]}-${m[3]}` : null;
      if (!date) { try { date = (await fsp.stat(path.join(dir, e.name))).mtime.toISOString().slice(0, 10); } catch (er) { continue; } }
      if (date >= PHOTO_SINCE) out.push({ rel: r, date });
    }
  }
}
const run = (cmd, args, timeout = 180000) => new Promise((resolve, reject) => {
  execFile('nice', ['-n', '19', cmd, ...args], { timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, OMP_THREAD_LIMIT: '1' } }, (err, stdout) => err ? reject(err) : resolve(stdout));
});
// ImageMagick (7 = "magick", 6 = "convert"): dreht Fotos richtig (EXIF), verkleinert sie und schneidet Zähler aus
let IM = null;
async function detectMagick() {
  for (const c of ['magick', 'convert']) {
    try { await new Promise((ok, no) => execFile(c, ['-version'], err => err ? no(err) : ok())); IM = c; return; } catch (e) {}
  }
  console.warn('ImageMagick fehlt: Fotos werden ohne Drehen/Ausschnitt geprüft (weniger Treffer bei Hochformat-Fotos)');
}
async function imSize(file) {
  const out = await run(...(IM === 'magick' ? ['magick', ['identify', '-format', '%w %h', file]] : ['identify', ['-format', '%w %h', file]]), 30000);
  const [w, h] = out.trim().split(/\s+/).map(Number);
  return { w, h };
}
function parseTsv(t) {
  const words = [];
  for (const line of t.split('\n').slice(1)) {
    const c = line.split('\t');
    if (c.length < 12 || c[0] !== '5') continue;
    const txt = c[11].trim();
    if (txt) words.push({ x: +c[6], y: +c[7], w: +c[8], h: +c[9], t: txt });
  }
  return words;
}
// Rahmen um die Seriennummer (auch wenn sie in mehrere Wörter zerlegt ist)
function findSerialBox(words, sv) {
  for (let i = 0; i < words.length; i++) {
    for (let n = 1; n <= 3 && i + n <= words.length; n++) {
      const grp = words.slice(i, i + n);
      const cat = grp.map(w => w.t).join('').replace(/[^0-9A-Za-z]/g, '');
      if (cat.length >= sv.length && cat.length <= sv.length + 3 && hasSerial(cat, sv)) {
        const x0 = Math.min(...grp.map(w => w.x)), y0 = Math.min(...grp.map(w => w.y));
        const x1 = Math.max(...grp.map(w => w.x + w.w)), y1 = Math.max(...grp.map(w => w.y + w.h));
        return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      }
    }
  }
  return null;
}
// Seriennummer im Text, ein verlesenes Zeichen wird toleriert
function hasSerial(flat, s) {
  if (s.length < 7) return flat.includes(s);
  for (let i = 0; i + s.length <= flat.length; i++) {
    let bad = 0;
    for (let k = 0; k < s.length && bad < 2; k++) if (flat[i + k] !== s[k]) bad++;
    if (bad < 2) return true;
  }
  return false;
}
const hasJob = (meterId, date) => jobs.some(j => j.date === date && (j.onlyMeter === meterId || (Array.isArray(j.meterIds) && j.meterIds.includes(meterId))));
// Erkennungswörter je Zähler (z. B. Hersteller), falls die Seriennummer auf dem Foto nicht lesbar ist.
// Eigene Wörter aus der App, sonst Wörter mit mind. 5 Buchstaben in der Klammer des Namens ("Aquamess", "Optiline", "Honeywell").
function meterKeywords(m) {
  if (Array.isArray(m.keywords)) return m.keywords.map(k => String(k).toLowerCase().replace(/[^a-z0-9äöü]/g, '')).filter(k => k.length >= 4);
  const generic = /^(strom|wasser|wärme|waerme|kaltwasser|warmwasser|hauptzähler|zähler|zaehler|heizung|garten|wohnung|ferienwohnung|keller|haupt)$/i;
  return (String(m.name).match(/[A-Za-zÄÖÜäöü]{5,}/g) || []).filter(w => !generic.test(w)).map(k => k.toLowerCase());
}
const normTxt = t => String(t || '').toLowerCase().replace(/[^a-z0-9äöü]/g, '');
// items: [{ t, box }] (box in beliebiger Einheit). Liefert Treffer über Seriennummer und, wo die fehlt, über Erkennungswörter.
function matchPhoto(meters, items) {
  const flat = normTxt(items.map(i => i.t).join(''));
  const serialHits = [], kwHits = [];
  const all = meters.map(m => serialDigits(m.name)).filter(x => x.length >= 6);
  // Ein Zeichen Abweichung erlauben, aber nicht, wenn die gelesene Zahl genau die Nummer eines anderen Zählers ist (16015433 vs. 16015436)
  const fuzzy = new Map(); // gelesene, leicht abweichende Zahl -> Zähler, auf die sie passt
  const serialIn = (sv, m) => {
    if (flat.includes(sv)) return true;
    if (sv.length < 7) return false;
    for (let i = 0; i + sv.length <= flat.length; i++) {
      const sub = flat.slice(i, i + sv.length);
      let bad = 0; for (let k = 0; k < sv.length && bad < 2; k++) if (sub[k] !== sv[k]) bad++;
      if (bad < 2 && !all.some(o => o !== sv && sub === o)) { const g = fuzzy.get(sub) || []; g.push({ m, sv }); fuzzy.set(sub, g); return 'fuzzy'; }
    }
    return false;
  };
  for (const m of meters) {
    const sv = serialDigits(m.name);
    const si = sv.length >= 6 ? serialIn(sv, m) : false;
    if (si === 'fuzzy') continue; // wird unten entschieden
    if (sv.length >= 6 && (si || (sv.length >= 8 && new RegExp('(^|\\D)' + sv.slice(-6) + '(\\D|$)').test(items.map(i => normTxt(i.t)).join(' '))))) { serialHits.push({ m, sv }); continue; }
    for (const kw of meterKeywords(m)) {
      if (hasSerial(flat, kw)) {
        const it = items.find(i => i.box && hasSerial(normTxt(i.t), kw));
        kwHits.push({ m, kw, box: it ? it.box : null }); break;
      }
    }
  }
  for (const [sub, g] of fuzzy) {
    if (g.length === 1) serialHits.push(g[0]);
    else for (const x of g) kwHits.push({ m: x.m, kw: 'nr:' + sub, box: null }); // z. B. 1601543B: Modell entscheidet anhand des ganzen Fotos
  }
  return { serialHits, kwHits };
}
// Plant die Aufträge: Seriennummer -> Ausschnitt für genau diesen Zähler; ein Erkennungswort für nur einen Zähler -> Ausschnitt;
// mehrere Zähler mit demselben Wort (z. B. Kalt-/Warmwasser) -> ganzes Foto, das Modell ordnet zu.
function planTargets(serialHits, kwHits, boxOf) {
  const targets = serialHits.map(x => ({ ids: [x.m.id], box: boxOf(x.sv) }));
  const groups = new Map();
  for (const x of kwHits) { const g = groups.get(x.kw) || []; g.push(x); groups.set(x.kw, g); }
  for (const g of groups.values()) targets.push(g.length === 1 ? { ids: [g[0].m.id], box: g[0].box } : { ids: g.map(x => x.m.id), box: null });
  return targets;
}
function presetsFrom(lines, ids, d, date) {
  const out = {};
  if (!lines || !lines.length) return out;
  for (const id of ids) {
    const m = d.meters.find(x => x.id === id); if (!m) continue;
    const r = pickValue(lines, m, date, d);
    if (r) out[id] = { meterId: id, serial: '', value: r.value, unsure: r.unsure, note: r.note };
  }
  return out;
}
async function queueTargets({ work, date, source, extra, targets, tmps, label, presets = {} }) {
  let n = 0; const fullIds = [];
  for (const t of targets) {
    let imgFile = null;
    if (IM && t.box) {
      imgFile = path.join(os.tmpdir(), 'zs-crop-' + crypto.randomBytes(6).toString('hex') + '.jpg'); tmps.push(imgFile);
      try { await cropAround(work, t.box, imgFile); } catch (e) { imgFile = null; }
    }
    if (!imgFile) { fullIds.push(...t.ids); continue; }
    await pushJob(imgFile, { date, source, ...extra, ...(t.ids.length === 1 ? { onlyMeter: t.ids[0], ...(presets[t.ids[0]] ? { preset: [presets[t.ids[0]]] } : {}) } : { meterIds: t.ids }) }, label, true); n++;
  }
  if (fullIds.length) {
    const ids = [...new Set(fullIds)];
    const pre = ids.map(id => presets[id]).filter(Boolean);
    await pushJob(work, { date, source, ...extra, ...(ids.length === 1 ? { onlyMeter: ids[0] } : { meterIds: ids }), ...(pre.length === ids.length ? { preset: pre } : {}) }, label, false); n++;
  }
  return n;
}
async function pushJob(file, o, label, cropped) {
  const buf = await fsp.readFile(file);
  const j = { id: Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), status: 'pending', created: Date.now(), image: 'data:image/jpeg;base64,' + buf.toString('base64'), ...o };
  jobs.push(j); await saveJobs(); runWorker();
  console.log(`[${new Date().toLocaleString('de-DE')}] Zählerfoto ${label}: ${o.source} (${(o.onlyMeter ? [o.onlyMeter] : o.meterIds).join(', ')}${cropped ? ', Ausschnitt' : ', ganzes Foto'})`);
}

const hasReading = (d, meterId, date) => d.readings.some(r => r.meterId === meterId && Math.abs(Date.parse(r.date) - Date.parse(date)) <= 864e5);
async function cropAround(img, box, outFile) {
  const { w: W, h: H } = await imSize(img);
  // lange Seite der Nummer zählt (steht oft hochkant); mindestens die halbe Fotobreite, damit die Anzeige mit drauf ist
  const side = Math.round(Math.min(Math.max(Math.max(box.w, box.h) * 6, Math.min(W, H) * 0.5, 600), Math.min(W, H)));
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  const x0 = Math.round(Math.max(0, Math.min(W - side, cx - side / 2))), y0 = Math.round(Math.max(0, Math.min(H - side, cy - side / 2)));
  await run(IM, [img, '-crop', `${side}x${side}+${x0}+${y0}`, '+repage', '-resize', '1280x1280', '-quality', '90', outFile], 60000);
}
async function scanPhotos() {
  if (!PHOTO_DIR || scan.running) return;
  scan.running = true;
  try {
    if (IM === null) await detectMagick();
    const all = [];
    await listPhotos(PHOTO_DIR, '', all);
    const todo = all.filter(f => !(f.rel in scanState.done)).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)); // neueste zuerst
    scan.total = all.length; scan.remaining = todo.length;
    if (todo.length) console.log(`[${new Date().toLocaleString('de-DE')}] Foto-Ordner: ${all.length} Fotos ab ${PHOTO_SINCE}, davon ${todo.length} noch ungeprüft`);
    let n = 0;
    for (const f of todo) {
      scan.current = f.rel;
      const tmps = [];
      try {
        const file = path.join(PHOTO_DIR, f.rel);
        let work = file;
        if (IM) {
          work = path.join(os.tmpdir(), 'zs-scan-' + crypto.randomBytes(6).toString('hex') + '.jpg'); tmps.push(work);
          await run(IM, [file, '-auto-orient', '-resize', '2400x2400>', '-quality', '92', work], 120000);
        }
        const d = await loadData();
        let words = parseTsv(await run('tesseract', [work, 'stdout', '--psm', '11', '-l', 'eng', 'tsv']));
        let { serialHits, kwHits } = matchPhoto(d.meters, words.map(w => ({ t: w.t, box: w })));
        if (IM && !serialHits.length && !kwHits.length) {
          // Foto liegt quer, ohne dass das Handy es vermerkt hat: gedreht noch einmal lesen
          for (const deg of ['90', '270']) {
            const rot = path.join(os.tmpdir(), 'zs-rot-' + crypto.randomBytes(6).toString('hex') + '.jpg'); tmps.push(rot);
            await run(IM, [work, '-rotate', deg, '-quality', '92', rot], 60000);
            const w2 = parseTsv(await run('tesseract', [rot, 'stdout', '--psm', '11', '-l', 'eng', 'tsv']));
            const m2 = matchPhoto(d.meters, w2.map(w => ({ t: w.t, box: w })));
            if (m2.serialHits.length || m2.kwHits.length) { work = rot; words = w2; ({ serialHits, kwHits } = m2); break; }
          }
        }
        const fresh = x => !hasReading(d, x.m.id, f.date) && !hasJob(x.m.id, f.date);
        let state = 0;
        if (serialHits.length || kwHits.length) {
          const targets = planTargets(serialHits.filter(fresh), kwHits.filter(fresh), sv => findSerialBox(words, sv));
          if (!targets.length) { state = 3; scan.dups++; }
          else {
            let presets = {};
            if (OCR_URL) { try { presets = presetsFrom(await ocrLines((await fsp.readFile(work)).toString('base64')), targets.flatMap(t => t.ids), d, f.date); } catch (e) {} }
            await queueTargets({ work, date: f.date, source: f.rel, extra: {}, targets, tmps, label: 'gefunden', presets }); state = 1; scan.hits++;
          }
        }
        scanState.done[f.rel] = state;
        scan.checked++;
      } catch (e) {
        if (e.code === 'ENOENT' && /tesseract/.test(e.message || '')) { console.warn('Foto-Ordner: Tesseract fehlt'); break; }
        scanState.done[f.rel] = 2; scan.errors++; // nicht endlos wiederholen
      } finally { for (const t of tmps) fsp.unlink(t).catch(() => {}); }
      scan.remaining--;
      if (++n % 20 === 0) await saveScan();
    }
    await saveScan();
    scan.current = ''; scan.lastRun = Date.now();
  } catch (e) {
    console.warn('Foto-Ordner:', e.message);
  } finally { scan.running = false; }
}


/* ------------------------------------------------------------------ Immich: Zählerfotos über die Texterkennung (OCR) von Immich finden */
async function immichApi(method, p, body, raw) {
  const r = await fetch(IMMICH_URL + '/api' + p, {
    method, headers: { 'x-api-key': IMMICH_API_KEY, 'accept': raw ? '*/*' : 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(raw ? 300000 : 60000),
  });
  if (!r.ok) {
    let msg = ''; try { msg = (await r.json()).message; } catch (e) {}
    const err = new Error(`Immich ${method} ${p}: ${r.status}${msg ? ' ' + msg : ''}`); err.status = r.status; throw err;
  }
  if (raw) return Buffer.from(await r.arrayBuffer());
  const t = await r.text(); return t ? JSON.parse(t) : null;
}
// Suchbegriffe je Zähler: Seriennummer am Stück und, falls im Namen mit Leerzeichen geschrieben, auch so
function meterQueries(m) {
  const sv = serialDigits(m.name);
  const raw = (String(m.name).match(/(\d[\d ]{4,}\d)\s*\)?\s*$/) || [])[1] || sv;
  // Erkennungswörter zusätzlich gekürzt suchen: Immich vergleicht unscharf, "aquam" findet auch verlesenes "aquamoss"
  const kws = meterKeywords(m);
  const q = [...(sv.length >= 6 ? [sv, raw.trim()] : []), ...kws, ...kws.filter(k => k.length >= 7).map(k => k.slice(0, 5))];
  return q.length ? { sv, queries: [...new Set(q)] } : null;
}
async function immichSearchOcr(text) {
  const out = []; let cursor;
  for (let i = 0; i < 20; i++) { // höchstens 20 Seiten à 250
    const body = { filter: { ocr: { matches: text }, takenAt: { gte: PHOTO_SINCE + 'T00:00:00.000Z' } }, size: 250, withExif: true };
    if (cursor) body.cursor = cursor;
    let res;
    try { res = await immichApi('POST', '/search/metadata', body); }
    catch (e) {
      if (e.status !== 400 || i) throw e; // ältere Immich-Versionen kennen "filter" noch nicht
      res = await immichApi('POST', '/search/metadata', { ocr: text, takenAfter: PHOTO_SINCE + 'T00:00:00.000Z', size: 250, withExif: true });
      out.push(...((res.assets && res.assets.items) || [])); break;
    }
    out.push(...((res.assets && res.assets.items) || []));
    cursor = res.assets && res.assets.nextCursor;
    if (!cursor) break;
  }
  return out;
}
const assetDate = a => {
  const s = a.localDateTime || (a.exifInfo && a.exifInfo.dateTimeOriginal) || a.fileCreatedAt || '';
  return /^\d{4}-\d\d-\d\d/.test(s) ? s.slice(0, 10) : null;
};
// Rahmen (0–1) um die Seriennummer aus den OCR-Boxen von Immich
function ocrBoxFor(ocr, sv) {
  const norm = t => String(t || '').replace(/[^0-9A-Za-z]/g, '');
  const boxOf = list => {
    const xs = list.flatMap(o => [o.x1, o.x2, o.x3, o.x4]), ys = list.flatMap(o => [o.y1, o.y2, o.y3, o.y4]);
    const x0 = Math.min(...xs), y0 = Math.min(...ys);
    return { x: x0, y: y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0 };
  };
  const whole = ocr.filter(o => hasSerial(norm(o.text), sv));
  if (whole.length) return boxOf([whole[0]]);
  const parts = ocr.filter(o => { const t = norm(o.text); return t.length >= 3 && /\d/.test(t) && sv.includes(t); });
  return parts.length ? boxOf(parts) : null;
}
let immichAlbumId = null;
async function immichFile(assetIds) {
  if (!assetIds.length) return;
  try {
    if (IMMICH_ALBUM) {
      if (!immichAlbumId) {
        const list = await immichApi('GET', '/albums?name=' + encodeURIComponent(IMMICH_ALBUM));
        const own = (list || []).find(a => a.albumName === IMMICH_ALBUM);
        immichAlbumId = own ? own.id : (await immichApi('POST', '/albums', { albumName: IMMICH_ALBUM, description: 'Automatisch von der Zählerstand-App gefüllt' })).id;
      }
      await immichApi('PUT', `/albums/${immichAlbumId}/assets`, { ids: assetIds });
    }
    if (IMMICH_ARCHIVE) await immichApi('PUT', '/assets', { ids: assetIds, visibility: 'archive' });
  } catch (e) { console.warn('Immich Album/Archiv:', e.message); }
}
async function immichSearchSmart(query) {
  const out = [];
  for (let page = 1; out.length < IMMICH_SMART_MAX && page <= 20; page++) {
    const res = await immichApi('POST', '/search/smart', { query, page, size: Math.min(100, IMMICH_SMART_MAX), takenAfter: PHOTO_SINCE + 'T00:00:00.000Z', withExif: true, type: 'IMAGE' });
    const items = (res && res.assets && res.assets.items) || [];
    out.push(...items);
    if (!items.length || !(res.assets && res.assets.nextPage)) break;
  }
  return out.slice(0, IMMICH_SMART_MAX);
}
let immichThumbOk = null;
// Foto aus Immich mit der eigenen Texterkennung lesen; Rückgabe im Format von Immichs OCR (x1..y4, 0–1)
async function immichOwnOcr(id, tmps) {
  let buf = null, orig = null;
  if (immichThumbOk !== false) {
    try { buf = await immichApi('GET', `/assets/${id}/thumbnail?size=preview`, null, true); immichThumbOk = true; }
    catch (e) { if (e.status === 401 || e.status === 403) immichThumbOk = false; else throw e; } // Schlüssel ohne "asset.view": Original laden
  }
  if (!buf) {
    orig = path.join(os.tmpdir(), 'zs-im-' + crypto.randomBytes(6).toString('hex')); tmps.push(orig);
    await fsp.writeFile(orig, await immichApi('GET', `/assets/${id}/original`, null, true));
    if (IM) { const j = orig + '.ocr.jpg'; tmps.push(j); await run(IM, [orig + '[0]', '-auto-orient', '-resize', '2000x2000>', '-quality', '90', j], 120000); buf = await fsp.readFile(j); }
    else buf = await fsp.readFile(orig);
  }
  let lines;
  try { lines = await ocrLines(buf.toString('base64')); }
  catch (e) { const err = new Error('Texterkennung (Container „ocr“) nicht erreichbar – neuer Versuch beim nächsten Durchlauf'); err.ocrDown = true; throw err; }
  return { orig, ocr: lines.map(l => { const [x0, y0, x1, y1] = l.box || [0, 0, 0, 0]; return { text: l.text, x1: x0, y1: y0, x2: x1, y2: y0, x3: x1, y3: y1, x4: x0, y4: y1 }; }) };
}
async function scanImmich() {
  if (!IMMICH_ON || scan.running) return;
  scan.running = true;
  try {
    if (IM === null) await detectMagick();
    const d0 = await loadData();
    const cands = new Map(); // assetId -> { a, meters: [] }
    for (const m of d0.meters) {
      const q = meterQueries(m); if (!q) continue;
      for (const text of q.queries) {
        for (const a of await immichSearchOcr(text)) {
          if (a.type && a.type !== 'IMAGE') continue;
          if (a.id in scanState.immich && scanState.immich[a.id] !== 2) continue;
          const c = cands.get(a.id) || { a, meters: [] };
          if (!c.meters.some(x => x.m.id === m.id)) c.meters.push({ m, sv: q.sv });
          cands.set(a.id, c);
        }
      }
    }
    const nOcr = cands.size;
    let smartErr = null;
    if (OCR_URL && IMMICH_SMART_MAX) {
      for (const query of IMMICH_SMART) {
        let list = [];
        try { list = await immichSearchSmart(query); }
        catch (e) { if (e.status === 401 || e.status === 403) throw e; smartErr = e.message; break; }
        for (const a of list) {
          if (a.type && a.type !== 'IMAGE') continue;
          if ((a.id in scanState.immich && scanState.immich[a.id] !== 2) || cands.has(a.id)) continue;
          cands.set(a.id, { a, meters: [], smart: true });
        }
      }
      if (smartErr) console.warn('Immich-Bildsuche:', smartErr);
    }
    scan.remaining = cands.size; scan.total = Object.keys(scanState.immich).length + cands.size; scan.error = null;
    if (cands.size) console.log(`[${new Date().toLocaleString('de-DE')}] Immich: ${nOcr} neue Fotos mit Zählernummer, ${cands.size - nOcr} weitere aus der Bildsuche zum Prüfen (ab ${PHOTO_SINCE})`);
    const toFile = [];
    for (const [id, c] of cands) {
      scan.current = c.a.originalFileName || id;
      const tmps = [];
      let state = 0;
      try {
        const date = assetDate(c.a);
        if (!date || date < PHOTO_SINCE) { scanState.immich[id] = 0; scan.remaining--; continue; }
        // Bildschirmfotos (z. B. von dieser App mit den Zählernummern) sind keine Zählerfotos
        if (/\.png$/i.test(c.a.originalFileName || '') || /screenshot|bildschirmfoto/i.test(c.a.originalFileName || '') || c.a.originalMimeType === 'image/png') { scanState.immich[id] = 0; scan.remaining--; continue; }
        let ocr, origFile = null;
        if (c.smart) ({ ocr, orig: origFile } = await immichOwnOcr(id, tmps));
        else ocr = (await immichApi('GET', `/assets/${id}/ocr`)) || [];
        const d = await loadData();
        // Immich sucht unscharf: selbst nachprüfen (Seriennummer oder Erkennungswort, höchstens ein Zeichen Abweichung)
        const nb = o => { const xs = [o.x1, o.x2, o.x3, o.x4], ys = [o.y1, o.y2, o.y3, o.y4]; const x0 = Math.min(...xs), y0 = Math.min(...ys); return { x: x0, y: y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0 }; };
        const { serialHits, kwHits } = matchPhoto(d.meters, ocr.map(o => ({ t: o.text, box: nb(o) })));
        if (serialHits.length || kwHits.length) {
          toFile.push(id);
          const fresh = x => !hasReading(d, x.m.id, date) && !hasJob(x.m.id, date);
          const sh = serialHits.filter(fresh), kh = kwHits.filter(fresh);
          if (!sh.length && !kh.length) { state = 3; scan.dups++; }
          else {
            let orig = origFile;
            if (!orig) {
              orig = path.join(os.tmpdir(), 'zs-im-' + crypto.randomBytes(6).toString('hex')); tmps.push(orig);
              await fsp.writeFile(orig, await immichApi('GET', `/assets/${id}/original`, null, true));
            }
            let work = orig;
            if (IM) {
              work = orig + '.jpg'; tmps.push(work);
              await run(IM, [orig + '[0]', '-auto-orient', '-resize', '2400x2400>', '-quality', '92', work], 120000);
            }
            let W = 1, H = 1;
            if (IM) { try { ({ w: W, h: H } = await imSize(work)); } catch (e) {} }
            const px = b => (b && IM ? { x: b.x * W, y: b.y * H, w: Math.max(b.w * W, 20), h: Math.max(b.h * H, 10) } : null);
            const targets = planTargets(sh, kh.map(x => ({ ...x, box: px(x.box) })), sv => px(ocrBoxFor(ocr, sv))).map(t => t);
            const presets = presetsFrom(ocr.map(o => ({ text: o.text })), targets.flatMap(t => t.ids), d, date);
            await queueTargets({ work, date, source: 'immich:' + (c.a.originalFileName || id), extra: { immichId: id }, targets, tmps, label: 'aus Immich', presets });
            state = 1; scan.hits++;
          }
        }
        scanState.immich[id] = state; scan.checked++;
        if (scan.checked % 25 === 0) { await immichFile(toFile.splice(0)); await saveScan(); } // Zwischenstand sichern (erster Lauf kann Stunden dauern)
        // dasselbe Foto nicht noch einmal über den Ordner prüfen
        if (c.a.originalFileName) for (const k of Object.keys(scanState.done)) if (k.endsWith(c.a.originalFileName)) scanState.done[k] = state;
      } catch (e) {
        console.warn('Immich-Foto', id, e.message);
        if (e.status === 401 || e.status === 403) { scan.error = 'Immich lehnt den API-Schlüssel ab (fehlende Berechtigung?)'; break; }
        if (e.ocrDown) { scan.error = e.message; break; } // Foto nicht als geprüft merken
        scanState.immich[id] = 2; scan.errors++;
      } finally { for (const t of tmps) fsp.unlink(t).catch(() => {}); }
      scan.remaining--;
    }
    await immichFile(toFile);
    await saveScan();
    scan.current = ''; scan.lastRun = Date.now();
  } catch (e) {
    scan.error = e.status === 401 ? 'Immich: API-Schlüssel ungültig' : e.status === 403 ? 'Immich: dem API-Schlüssel fehlen Rechte' : 'Immich nicht erreichbar: ' + e.message;
    console.warn(scan.error);
  } finally { scan.running = false; }
}

/* ------------------------------------------------------------------ Sicherung + Erinnerung */
const BACKUP_DIR = process.env.BACKUP_DIR || '';
const BACKUP_KEEP = Math.max(1, parseInt(process.env.BACKUP_KEEP || '30', 10));
const NTFY_URL = process.env.NTFY_URL || ''; // z. B. https://ntfy.sh/mein-geheimes-thema
const PUBLIC_URL = process.env.PUBLIC_URL || '';
const REMIND_DAYS = (process.env.REMIND_DAYS || '1,5').split(',').map(x => parseInt(x, 10)).filter(x => x >= 1 && x <= 28);
const STATE_FILE = path.join(path.dirname(DATA_FILE), 'zustand.json');
let appState = {};
try { appState = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch (e) {}
const saveState = () => fsp.writeFile(STATE_FILE, JSON.stringify(appState)).catch(() => {});
const ymdLocal = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/* ------------------------------------------------------------------ Heizungsstrom über Shelly */
// Nur Geräte im Heimnetz (private Adressen oder lokale Namen) – der Server soll keine beliebigen Adressen abrufen
function shellyHostOk(h) {
  h = String(h || '').trim();
  return /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)\d{1,3}\.\d{1,3}(:\d{1,5})?$/.test(h) || /^[a-z0-9-]{1,63}(\.fritz\.box|\.local)?(:\d{1,5})?$/i.test(h);
}
const SHELLY_METER = 'm-heizstrom';
const SHELLY_POLL_MIN = Math.max(1, parseInt(process.env.SHELLY_POLL_MIN || '15', 10) || 15);
const shellyInfo = { last: appState.shellyLast || null, error: null, kwh: null };
// Gesamtzähler eines Shelly in Wh (Gen 1 und Gen 2+: Plug, 1PM, PM Mini, EM, 3EM)
async function shellyTotalWh(host, ch = 0) {
  if (!shellyHostOk(host)) throw new Error('Adresse nicht erlaubt (nur Heimnetz)');
  const base = 'http://' + host;
  const info = await fetchJson(base + '/shelly', {}, 5000);
  const model = info.model || info.app || info.type || 'Shelly';
  if (info.gen >= 2) {
    const st = await fetchJson(base + '/rpc/Shelly.GetStatus', {}, 5000);
    for (const k of [`switch:${ch}`, `pm1:${ch}`, `cover:${ch}`]) if (st[k] && st[k].aenergy && typeof st[k].aenergy.total === 'number') return { wh: st[k].aenergy.total, model };
    if (st[`em1data:${ch}`] && typeof st[`em1data:${ch}`].total_act_energy === 'number') return { wh: st[`em1data:${ch}`].total_act_energy, model };
    const e = st['emdata:0'];
    if (e) { const ph = ['a', 'b', 'c'][ch]; const v = ph && typeof e[ph + '_total_act_energy'] === 'number' ? e[ph + '_total_act_energy'] : e.total_act; if (typeof v === 'number') return { wh: v, model }; }
  } else {
    const st = await fetchJson(base + '/status', {}, 5000);
    if (st.meters && st.meters[ch] && typeof st.meters[ch].total === 'number') return { wh: st.meters[ch].total / 60, model }; // Gen 1: Wattminuten
    if (st.emeters && st.emeters[ch] && typeof st.emeters[ch].total === 'number') return { wh: st.emeters[ch].total, model };
  }
  throw new Error('Kein Energiezähler auf Kanal ' + ch + ' gefunden');
}
// Alle Shellys lesen, Zählerstände aufsummieren (Neustart des Shelly = Zähler fängt bei 0 an, wird erkannt) und als Tagesstand speichern
async function shellyTick() {
  let cfg;
  try { const d0 = await loadData(); cfg = d0.billing && d0.billing.heat && d0.billing.heat.shelly; } catch (e) { return; }
  if (!cfg || !cfg.devices || !cfg.devices.length) return;
  // Eigener, fortlaufender Zähler: nur Zuwächse der Geräte werden addiert. Neues Gerät zählt ab jetzt, Entfernen eines Geräts senkt nichts.
  appState.shellyDev = appState.shellyDev || {};
  if (typeof appState.shellyAccWh !== 'number') appState.shellyAccWh = 0;
  const errs = [];
  for (const dev of cfg.devices) {
    const key = dev.id + '#' + dev.host + '#' + dev.ch;
    try {
      const { wh } = await shellyTotalWh(dev.host, dev.ch);
      const last = appState.shellyDev[key];
      if (typeof last === 'number') appState.shellyAccWh += wh >= last ? wh - last : wh; // kleiner als zuvor = Shelly neu gestartet
      appState.shellyDev[key] = wh;
    } catch (e) { errs.push(`${dev.name || dev.host}: ${e.message}`); }
  }
  const totalKwh = Math.round(appState.shellyAccWh) / 1000;
  shellyInfo.error = errs.length ? errs.join(' · ') : null;
  if (errs.length) console.warn('Shelly:', shellyInfo.error);
  if (errs.length === cfg.devices.length) { await saveState(); return; }
  await saveShellyTotal(totalKwh);
}
async function saveShellyTotal(totalKwh) {
  await withLock(async () => {
    const d = await loadData();
    if (!d.meters.some(m => m.id === SHELLY_METER)) d.meters.push({ id: SHELLY_METER, name: 'Heizungsstrom (Shelly)', unit: 'kWh' });
    const date = ymdLocal(), id = 'sh-' + date;
    const r = { id, meterId: SHELLY_METER, date, value: totalKwh, note: 'automatisch (Shelly)' };
    const i = d.readings.findIndex(x => x.id === id);
    if (i >= 0) d.readings[i] = r; else d.readings.push(r);
    await saveData(d);
  });
  shellyInfo.kwh = totalKwh; shellyInfo.last = appState.shellyLast = Date.now();
  await saveState();
}
// Shelly in einem anderen Netz schickt seinen Zählerstand selbst (Skript auf dem Shelly, Schlüssel nur dafür)
async function shellyPush(wh, dev) {
  appState.pushDev = appState.pushDev || {};
  if (typeof appState.shellyAccWh !== 'number') appState.shellyAccWh = 0;
  const key = String(dev || 'shelly').slice(0, 60), last = appState.pushDev[key];
  if (typeof last === 'number') appState.shellyAccWh += wh >= last ? wh - last : wh; // kleiner als zuvor = Shelly neu gestartet
  appState.pushDev[key] = wh;
  // Zählerstand des Shelly übernehmen (nicht bei 0 anfangen), damit die App dieselbe Zahl zeigt wie die Shelly-App.
  // Bereits gespeicherte Stände werden um denselben Betrag verschoben, damit kein Verbrauchssprung entsteht.
  if (!appState.shellyBased) {
    const offWh = wh - appState.shellyAccWh;
    appState.shellyAccWh = wh; appState.shellyBased = true;
    if (offWh) await withLock(async () => {
      const d = await loadData(); let n = 0;
      for (const r of d.readings) if (r.meterId === SHELLY_METER) { r.value = Math.round((r.value + offWh / 1000) * 1000) / 1000; n++; }
      if (n) await saveData(d);
    });
    if (appState.shellyLatest) appState.shellyLatest.kwh = Math.round(wh) / 1000;
  }
  shellyInfo.error = null;
  const kwh = Math.round(appState.shellyAccWh) / 1000, ym = ymdLocal().slice(0, 7);
  appState.shellyLatest = { kwh, at: Date.now() };
  // Zählerstand nur einmal im Monat speichern (erste Meldung im neuen Monat), sonst nur merken – „Jetzt übernehmen“ in der App speichert sofort
  if (appState.shellyMonth !== ym) { appState.shellyMonth = ym; await saveShellyTotal(kwh); }
  else await saveState();
}
const pushKeyOk = k => {
  const a = Buffer.from(String(appState.pushKey || '')), b = Buffer.from(String(k || ''));
  return a.length >= 20 && a.length === b.length && crypto.timingSafeEqual(a, b);
};

const backupInfo = { enabled: !!BACKUP_DIR, last: appState.lastBackup || null, count: 0, error: null };

async function doBackup() {
  if (!BACKUP_DIR) throw new Error('Keine Sicherung eingerichtet (BACKUP_DIR fehlt)');
  const name = 'zaehler-' + ymdLocal();
  const dir = path.join(BACKUP_DIR, name), tmp = dir + '.tmp';
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.mkdir(tmp, { recursive: true });
  let n = 0;
  for (const f of [DATA_FILE, USERS_FILE, SCAN_FILE]) {
    try { await fsp.copyFile(f, path.join(tmp, path.basename(f))); n++; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  if (!n) throw new Error('Keine Daten zum Sichern gefunden');
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.rename(tmp, dir);
  const all = (await fsp.readdir(BACKUP_DIR)).filter(x => /^zaehler-\d{4}-\d\d-\d\d$/.test(x)).sort();
  for (const old of all.slice(0, Math.max(0, all.length - BACKUP_KEEP))) await fsp.rm(path.join(BACKUP_DIR, old), { recursive: true, force: true });
  backupInfo.count = Math.min(all.length, BACKUP_KEEP);
  backupInfo.last = appState.lastBackup = Date.now(); backupInfo.error = null;
  await saveState();
  console.log(`[${new Date().toLocaleString('de-DE')}] Sicherung erstellt: ${dir} (${backupInfo.count} Stände aufbewahrt)`);
  return { name, count: backupInfo.count };
}
async function backupTick() {
  if (!BACKUP_DIR || new Date().getHours() < 3) return;
  if (appState.lastBackup && ymdLocal(new Date(appState.lastBackup)) === ymdLocal()) return;
  try { await doBackup(); } catch (e) { backupInfo.error = e.message; console.warn('Sicherung fehlgeschlagen:', e.message); }
}

async function sendPush(title, text) {
  if (!NTFY_URL) throw new Error('Keine Benachrichtigung eingerichtet (NTFY_URL fehlt)');
  const headers = { 'Title': title, 'Tags': 'bar_chart' };
  if (PUBLIC_URL) headers['Click'] = PUBLIC_URL;
  const r = await fetch(NTFY_URL, { method: 'POST', body: text, headers, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('ntfy antwortet mit ' + r.status);
}
async function remindTick() {
  if (!NTFY_URL) return;
  const now = new Date();
  if (now.getHours() < 9 || !REMIND_DAYS.includes(now.getDate())) return;
  const today = ymdLocal(now);
  if (appState.lastRemind === today) return;
  const d = await loadData();
  const ym = today.slice(0, 7);
  if (d.readings.some(r => String(r.date).startsWith(ym))) { appState.lastRemind = today; await saveState(); return; } // schon erfasst
  const open = jobs.filter(j => j.status === 'done').length;
  const month = now.toLocaleString('de-DE', { month: 'long' });
  try {
    await sendPush('Zaehlerstaende', `Für ${month} sind noch keine Zählerstände erfasst. Bitte die Zähler fotografieren.` + (open ? ` ${open} erkannte Fotos warten auf deine Prüfung.` : ''));
    appState.lastRemind = today; await saveState();
    console.log(`[${new Date().toLocaleString('de-DE')}] Erinnerung gesendet`);
  } catch (e) { console.warn('Erinnerung fehlgeschlagen:', e.message); }
}
const canAdmin = req => !AUTH_ON || !!(req.user && req.user.admin);
// Ganzes Foto zu einem Auftrag (Prüfliste zeigt sonst nur den Ausschnitt): aus Immich bzw. dem Foto-Ordner neu laden
async function jobFullImage(j) {
  const tmps = [];
  try {
    let file = null;
    if (j.immichId && IMMICH_ON) {
      let buf = null;
      try { buf = await immichApi('GET', `/assets/${j.immichId}/thumbnail?size=preview`, null, true); } catch (e) { if (e.status !== 401 && e.status !== 403) throw e; }
      if (buf) return 'data:image/jpeg;base64,' + buf.toString('base64');
      file = path.join(os.tmpdir(), 'zs-full-' + crypto.randomBytes(6).toString('hex')); tmps.push(file);
      await fsp.writeFile(file, await immichApi('GET', `/assets/${j.immichId}/original`, null, true));
    } else if (PHOTO_DIR && j.source && !String(j.source).startsWith('immich:')) {
      const base = path.resolve(PHOTO_DIR), f = path.resolve(base, String(j.source));
      if (!f.startsWith(base + path.sep)) return null;
      file = f;
    }
    if (!file) return null;
    if (!IM) return null;
    const out = path.join(os.tmpdir(), 'zs-full-' + crypto.randomBytes(6).toString('hex') + '.jpg'); tmps.push(out);
    await run(IM, [file + '[0]', '-auto-orient', '-resize', '1600x1600>', '-quality', '82', out], 120000);
    return 'data:image/jpeg;base64,' + (await fsp.readFile(out)).toString('base64');
  } finally { for (const t of tmps) fsp.unlink(t).catch(() => {}); }
}
const jobInfo = j => ({ id: j.id, date: j.date, status: j.status, created: j.created, engine: j.engine, error: j.error, count: Array.isArray(j.readings) ? j.readings.length : 0 });

/* ------------------------------------------------------------------ Anmeldung */
// Passwortschutz für den Zugriff aus dem Internet. Ohne APP_PASSWORD ist der Server offen (nur fürs Heimnetz!).
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const AUTH_ON = APP_PASSWORD.length > 0;
const TRUST_PROXY = process.env.TRUST_PROXY === '1'; // nur setzen, wenn ein eigener Reverse-Proxy davor steht
const SESSION_DAYS = Math.max(1, parseInt(process.env.SESSION_DAYS || '30', 10));
const HOST = process.env.HOST || '0.0.0.0';
let SECRET = null;
function getSecret() {
  if (SECRET) return SECRET;
  const f = path.join(path.dirname(DATA_FILE), 'secret.key');
  try { SECRET = fs.readFileSync(f, 'utf8').trim(); } catch (e) { /* neu anlegen */ }
  if (!SECRET || SECRET.length < 32) {
    SECRET = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, SECRET, { mode: 0o600 });
  }
  return SECRET;
}
// Der Schlüssel hängt am Passwort: wer das Passwort ändert, meldet alle Geräte ab.
// ---- Benutzer: der Verwalter kommt aus der Compose-Datei (ADMIN_USER + APP_PASSWORD), weitere Benutzer verwaltet er in der App.
const ADMIN_USER = (process.env.ADMIN_USER || 'admin').trim().toLowerCase();
const USERS_FILE = process.env.USERS_FILE || path.join(path.dirname(DATA_FILE), 'users.json');
const NAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const MIN_PW = 10;
let users = [];
function loadUsers() {
  try { users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch (e) { users = []; }
  if (!Array.isArray(users)) users = [];
}
function saveUsers() {
  fs.mkdirSync(path.dirname(USERS_FILE), { recursive: true });
  const tmp = USERS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(users), { mode: 0o600 });
  fs.renameSync(tmp, USERS_FILE);
}
function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') };
}
function verifyPw(pw, u) {
  const a = crypto.scryptSync(pw, u.salt, 64), b = Buffer.from(u.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const DUMMY = hashPw('dummy-password-for-timing');
const adminFp = () => crypto.createHash('sha256').update(APP_PASSWORD).digest('hex').slice(0, 16);
const userFp = u => (u.id === 'admin' ? adminFp() : u.hash.slice(0, 16));
const sig = v => crypto.createHmac('sha256', getSecret()).update(v).digest('base64url');
// Cookie: Ablauf.Benutzer-ID.Signatur. Die Signatur enthält einen Fingerabdruck des Passworts: Passwort geändert = Sitzung ungültig.
function makeSession(u) {
  const exp = String(Date.now() + SESSION_DAYS * 864e5);
  return `${exp}.${u.id}.${sig(`${exp}.${u.id}.${userFp(u)}`)}`;
}
function findUserById(id) {
  if (id === 'admin') return { id: 'admin', name: ADMIN_USER, admin: true };
  const u = users.find(x => x.id === id);
  return u ? { ...u, admin: false } : null;
}
function checkSession(cookie) {
  if (!cookie) return null;
  const [exp, uid, v] = cookie.split('.');
  if (!exp || !uid || !v || !(Number(exp) > Date.now())) return null;
  const u = findUserById(uid);
  if (!u) return null; // Benutzer gelöscht
  const a = Buffer.from(v), b = Buffer.from(sig(`${exp}.${uid}.${userFp(u)}`));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? u : null;
}
const sessionCookie = (req, u) => `zs_session=${makeSession(u)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${isHttps(req) ? '; Secure' : ''}`;
const publicUser = u => ({ id: u.id, name: u.name, created: u.created });
function getCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
const clientIp = req => (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
const isHttps = req => TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https';
const safeEq = (a, b) => {
  const x = crypto.createHash('sha256').update(a).digest(), y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
};
const attempts = new Map(); // ip -> { fails, until }
setInterval(() => { const n = Date.now(); for (const [k, v] of attempts) if (v.until < n && v.fails < 5) attempts.delete(k); }, 3600e3).unref();
const sleep = ms => new Promise(r => setTimeout(r, ms));

const LOGIN_PAGE = `<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Anmelden – Zählerstände</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;background:#f2f4f7;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
form{background:#fff;padding:26px;border-radius:16px;box-shadow:0 2px 14px #0002;width:min(340px,90vw)}h1{font-size:20px;margin:0 0 16px}
input,button{width:100%;box-sizing:border-box;font-size:17px;padding:12px;border-radius:10px;border:1px solid #bbb;margin-top:10px}
button{background:#2563eb;color:#fff;border:0;font-weight:600}#e{color:#c00;font-size:14px;min-height:18px;margin-top:8px}</style></head>
<body><form id="f"><h1>📟 Zählerstände</h1><input type="text" id="u" placeholder="Benutzername" autocomplete="username" autocapitalize="none" autocorrect="off" autofocus required><input type="password" id="p" placeholder="Passwort" autocomplete="current-password" required>
<button>Anmelden</button><div id="e"></div></form>
<script>document.getElementById('f').onsubmit=async function(ev){ev.preventDefault();var e=document.getElementById('e');e.textContent='';
try{var r=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({user:document.getElementById('u').value,password:document.getElementById('p').value})});
var j=await r.json().catch(function(){return {}});if(r.ok){location.href='/';}else{e.textContent=j.error||'Fehler';}}catch(x){e.textContent='Keine Verbindung';}};</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  try {
    if (url.pathname === '/api/shelly-push' && req.method === 'POST') {
      if (!pushKeyOk(url.searchParams.get('k') || req.headers['x-key'])) { console.warn(`[${new Date().toLocaleString('de-DE')}] Shelly-Meldung abgelehnt: Schlüssel ungültig (Skript neu kopieren)`); return send(res, 403, { error: 'Schlüssel ungültig' }); }
      const p = JSON.parse((await readBody(req, 2048)) || '{}');
      const wh = Number(p.wh);
      if (!isFinite(wh) || wh < 0 || wh > 1e10) return send(res, 400, { error: 'wh fehlt' });
      await shellyPush(wh, p.dev);
      console.log(`[${new Date().toLocaleString('de-DE')}] Shelly-Meldung empfangen: Gerät ${String(p.dev || '?').slice(0, 40)}, Zähler ${(wh / 1000).toFixed(1)} kWh`);
      return send(res, 200, { ok: true });
    }
    if (AUTH_ON) {
      // Schreibende Anfragen nur von der eigenen Seite (Schutz vor fremden Webseiten)
      const origin = req.headers.origin;
      if (origin && req.method !== 'GET' && req.method !== 'HEAD') {
        const host = (TRUST_PROXY && req.headers['x-forwarded-host']) || req.headers.host;
        let ok = false;
        try { ok = new URL(origin).host === host; } catch (e) { /* ungültig */ }
        if (!ok) return send(res, 403, { error: 'Anfrage von fremder Seite abgelehnt' });
      }
      const isLogin = (url.pathname === '/login' && req.method === 'GET') || (url.pathname === '/api/login' && req.method === 'POST') || (url.pathname === '/api/logout' && req.method === 'POST');
      const sess = checkSession(getCookie(req, 'zs_session'));
      req.user = sess;
      if (!isLogin && !sess) {
        if (req.method === 'GET' && !url.pathname.startsWith('/api/') && url.pathname !== '/daten.json') {
          res.writeHead(302, { location: '/login', 'cache-control': 'no-store' });
          return res.end();
        }
        return send(res, 401, { error: 'Nicht angemeldet' });
      }
    }
    if (req.method === 'GET' && url.pathname === '/login') {
      return send(res, 200, LOGIN_PAGE, { 'content-type': 'text/html; charset=utf-8' });
    }
    if (req.method === 'POST' && url.pathname === '/api/login') {
      if (!AUTH_ON) return send(res, 200, { ok: true });
      const ip = clientIp(req);
      const st = attempts.get(ip) || { fails: 0, until: 0 };
      if (st.until > Date.now()) {
        const wait = Math.ceil((st.until - Date.now()) / 1000);
        return send(res, 429, { error: 'Zu viele Versuche. Bitte in ' + Math.ceil(wait / 60) + ' Min. erneut probieren.' }, { 'retry-after': String(wait) });
      }
      const p = JSON.parse(await readBody(req, 4096));
      const uname = String(p.user || '').trim().toLowerCase();
      const pw = String(p.password || '');
      let account = null;
      if (uname === ADMIN_USER) {
        if (safeEq(pw, APP_PASSWORD)) account = { id: 'admin', name: ADMIN_USER, admin: true };
      } else {
        const u = users.find(x => x.name === uname);
        const ok = verifyPw(pw, u || DUMMY); // immer rechnen, damit man nicht erkennt, ob es den Namen gibt
        if (u && ok) account = { ...u, admin: false };
      }
      if (!account) {
        st.fails++;
        if (st.fails >= 5) st.until = Date.now() + Math.min(15 * 60e3 * 2 ** (st.fails - 5), 24 * 3600e3);
        attempts.set(ip, st);
        console.warn(`[${new Date().toLocaleString('de-DE')}] Anmeldung fehlgeschlagen von ${ip} (Versuch ${st.fails})`);
        await sleep(600);
        return send(res, 401, { error: 'Benutzername oder Passwort falsch' });
      }
      attempts.delete(ip);
      console.log(`[${new Date().toLocaleString('de-DE')}] Angemeldet: ${account.name} (${ip})`);
      return send(res, 200, { ok: true }, { 'set-cookie': sessionCookie(req, account) });
    }
    if (req.method === 'POST' && url.pathname === '/api/logout') {
      return send(res, 200, { ok: true }, { 'set-cookie': `zs_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${isHttps(req) ? '; Secure' : ''}` });
    }
    if (url.pathname === '/api/backup' && req.method === 'POST') {
      if (!canAdmin(req)) return send(res, 403, { error: 'Nur der Verwalter darf sichern.' });
      try { return send(res, 200, { ok: true, ...(await doBackup()) }); } catch (e) { backupInfo.error = e.message; return send(res, 400, { error: e.message }); }
    }
    if (url.pathname === '/api/push-test' && req.method === 'POST') {
      if (!canAdmin(req)) return send(res, 403, { error: 'Nur der Verwalter darf testen.' });
      try { await sendPush('Zaehlerstaende', 'Test: Die Benachrichtigung funktioniert.'); return send(res, 200, { ok: true }); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (url.pathname === '/api/me' && req.method === 'GET') {
      return send(res, 200, { name: req.user ? req.user.name : '', admin: !!(req.user && req.user.admin) });
    }
    if (url.pathname === '/api/me/password' && req.method === 'POST') {
      if (!req.user || req.user.admin) return send(res, 400, { error: 'Das Passwort des Verwalters wird in der Compose-Datei geändert.' });
      const p = JSON.parse(await readBody(req, 4096));
      const u = users.find(x => x.id === req.user.id);
      if (!u || !verifyPw(String(p.old || ''), u)) { await sleep(600); return send(res, 400, { error: 'Das alte Passwort stimmt nicht.' }); }
      const np = String(p.new || '');
      if (np.length < MIN_PW) return send(res, 400, { error: `Das neue Passwort braucht mindestens ${MIN_PW} Zeichen.` });
      Object.assign(u, hashPw(np)); saveUsers();
      console.log(`[${new Date().toLocaleString('de-DE')}] Passwort geändert: ${u.name}`);
      return send(res, 200, { ok: true }, { 'set-cookie': sessionCookie(req, u) });
    }
    if (url.pathname.startsWith('/api/users')) {
      if (!AUTH_ON) return send(res, 400, { error: 'Anmeldung ist nicht aktiv (APP_PASSWORD fehlt).' });
      if (!req.user || !req.user.admin) return send(res, 403, { error: 'Nur der Verwalter darf Benutzer verwalten.' });
      if (url.pathname === '/api/users' && req.method === 'GET') return send(res, 200, { users: users.map(publicUser) });
      if (url.pathname === '/api/users' && req.method === 'POST') {
        const p = JSON.parse(await readBody(req, 4096));
        const name = String(p.name || '').trim().toLowerCase(), pw = String(p.password || '');
        if (!NAME_RE.test(name)) return send(res, 400, { error: 'Der Name darf 2 bis 32 Zeichen haben: Kleinbuchstaben, Ziffern, Punkt, Strich, Unterstrich.' });
        if (name === ADMIN_USER || users.some(x => x.name === name)) return send(res, 400, { error: 'Diesen Namen gibt es schon.' });
        if (pw.length < MIN_PW) return send(res, 400, { error: `Das Passwort braucht mindestens ${MIN_PW} Zeichen.` });
        if (users.length >= 20) return send(res, 400, { error: 'Es sind höchstens 20 Benutzer möglich.' });
        const u = { id: crypto.randomBytes(8).toString('hex'), name, created: Date.now(), ...hashPw(pw) };
        users.push(u); saveUsers();
        console.log(`[${new Date().toLocaleString('de-DE')}] Benutzer angelegt: ${name} (von ${req.user.name})`);
        return send(res, 200, { ok: true, user: publicUser(u) });
      }
      const um = url.pathname.match(/^\/api\/users\/([a-f0-9]+)(\/password)?$/);
      const u = um && users.find(x => x.id === um[1]);
      if (!um || !u) return send(res, 404, { error: 'Benutzer nicht gefunden' });
      if (req.method === 'DELETE' && !um[2]) {
        users = users.filter(x => x !== u); saveUsers();
        console.log(`[${new Date().toLocaleString('de-DE')}] Benutzer gelöscht: ${u.name} (von ${req.user.name})`);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && um[2]) {
        const pw = String((JSON.parse(await readBody(req, 4096))).password || '');
        if (pw.length < MIN_PW) return send(res, 400, { error: `Das Passwort braucht mindestens ${MIN_PW} Zeichen.` });
        Object.assign(u, hashPw(pw)); saveUsers();
        console.log(`[${new Date().toLocaleString('de-DE')}] Passwort zurückgesetzt: ${u.name} (von ${req.user.name})`);
        return send(res, 200, { ok: true });
      }
      return send(res, 405, { error: 'Nicht erlaubt' });
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, await fsp.readFile(path.join(DIR, 'index.html')), { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); // nach Updates sofort die neue App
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
      return send(res, 200, { ok: true, engine: ENGINE, ollama: o, tesseract: tess, queue: true, fastOcr: !!OCR_URL, auth: AUTH_ON, backup: backupInfo.enabled ? { last: backupInfo.last, count: backupInfo.count, error: backupInfo.error } : null, push: !!NTFY_URL, shelly: shellyInfo, fotoscan: scan.enabled ? { source: scan.source, error: scan.error, since: PHOTO_SINCE, total: scan.total, remaining: scan.remaining, checked: scan.checked, hits: scan.hits, dups: scan.dups, errors: scan.errors, running: scan.running, lastRun: scan.lastRun } : null });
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
    if (url.pathname === '/api/fotoscan' && req.method === 'POST') {
      if (!scan.enabled) return send(res, 400, { error: 'Foto-Suche ist nicht eingerichtet' });
      if (scan.running) return send(res, 200, { ok: true, running: true, checked: scan.checked, remaining: scan.remaining });
      (scan.source === 'immich' ? scanImmich() : scanPhotos()).catch(e => console.warn('Foto-Suche:', e.message));
      return send(res, 200, { ok: true, started: true });
    }
    if (url.pathname === '/api/shelly-read' && req.method === 'POST') {
      const l = appState.shellyLatest;
      if (!l) return send(res, 404, { error: 'Noch kein Wert vom Shelly empfangen' });
      await saveShellyTotal(l.kwh);
      return send(res, 200, { ok: true, kwh: l.kwh, at: l.at });
    }
    if (url.pathname === '/api/shelly-key') {
      if (req.method === 'POST' || !appState.pushKey) { appState.pushKey = crypto.randomBytes(18).toString('base64url'); await saveState(); }
      const base = PUBLIC_URL || ((isHttps(req) ? 'https://' : 'http://') + ((TRUST_PROXY && req.headers['x-forwarded-host']) || req.headers.host));
      return send(res, 200, { url: base.replace(/\/+$/, '') + '/api/shelly-push?k=' + appState.pushKey, last: shellyInfo.last, kwh: shellyInfo.kwh, latest: appState.shellyLatest || null });
    }
    if (url.pathname === '/api/shelly-test' && req.method === 'GET') {
      try { const r = await shellyTotalWh(url.searchParams.get('host'), parseInt(url.searchParams.get('ch') || '0', 10) || 0); return send(res, 200, { ok: true, kwh: Math.round(r.wh) / 1000, model: r.model }); }
      catch (e) { return send(res, 200, { ok: false, error: e.name === 'AbortError' ? 'keine Antwort (Adresse prüfen)' : e.message }); }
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
    const jf = url.pathname.match(/^\/api\/jobs\/([\w-]+)\/foto$/);
    if (jf && req.method === 'GET') {
      const j = jobs.find(x => x.id === jf[1]);
      if (!j) return send(res, 404, { error: 'Auftrag nicht gefunden' });
      const image = await jobFullImage(j);
      return image ? send(res, 200, { image }) : send(res, 404, { error: 'Ganzes Foto nicht verfügbar' });
    }
    const jm = url.pathname.match(/^\/api\/jobs\/([\w-]+)(\/retry)?$/);
    if (jm) {
      const j = jobs.find(x => x.id === jm[1]);
      if (!j) return send(res, 404, { error: 'Auftrag nicht gefunden' });
      if (req.method === 'GET' && !jm[2]) return send(res, 200, { ...jobInfo(j), image: j.image, readings: j.readings || [], meter: j.onlyMeter || null, hasFull: !!(j.immichId || (PHOTO_DIR && j.source && !String(j.source).startsWith('immich:'))) });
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
if (APP_PASSWORD === 'HIER-PASSWORT-EINTRAGEN') {
  console.error('FEHLER: In der Compose-Datei steht noch der Platzhalter beim Passwort (APP_PASSWORD). Bitte ein eigenes Passwort mit mindestens 12 Zeichen eintragen.');
  process.exit(1);
}
loadJobs();
loadUsers();
server.requestTimeout = 0; // lokale Modelle dürfen länger rechnen
server.listen(PORT, HOST, async () => {
  const st = await ollamaStatus();
  console.log(`Zählerstand-Server läuft auf Port ${PORT}`);
  if (!AUTH_ON) console.warn('ACHTUNG: Kein Passwort gesetzt (APP_PASSWORD). Nur im Heimnetz betreiben, NICHT ins Internet stellen!');
  else if (APP_PASSWORD.length < 12) console.warn('ACHTUNG: Das Passwort ist kürzer als 12 Zeichen – für den Zugriff aus dem Internet zu schwach.');
  else console.log(`Passwortschutz: an · Verwalter: ${ADMIN_USER} · weitere Benutzer: ${users.length}`);
  if (jobs.some(j => j.status === 'pending')) { console.log('Offene Aufträge in der Warteschlange: ' + jobs.filter(j => j.status === 'pending').length); runWorker(); }
  console.log(`Daten: ${DATA_FILE}`);
  if (BACKUP_DIR) {
    console.log(`Sicherung: täglich nach ${BACKUP_DIR} (letzte ${BACKUP_KEEP} Stände)`);
    try { backupInfo.count = fs.readdirSync(BACKUP_DIR).filter(x => /^zaehler-\d{4}-\d\d-\d\d$/.test(x)).length; } catch (e) { backupInfo.error = 'Sicherungsordner nicht lesbar: ' + e.message; }
    setTimeout(backupTick, 60000); setInterval(backupTick, 30 * 60e3);
  }
  setTimeout(shellyTick, 30000); setInterval(shellyTick, SHELLY_POLL_MIN * 60e3);
  if (NTFY_URL) { console.log(`Erinnerung: an den Tagen ${REMIND_DAYS.join(', ')} des Monats, falls noch nichts erfasst ist`); setTimeout(remindTick, 90000); setInterval(remindTick, 30 * 60e3); }
  if (IMMICH_ON) {
    console.log(`Zählerfotos über Immich (${IMMICH_URL}) ab ${PHOTO_SINCE}, Suche alle ${PHOTO_SCAN_MIN} Min.${IMMICH_ALBUM ? ', Album "' + IMMICH_ALBUM + '"' : ''}${IMMICH_ARCHIVE ? ', archivieren' : ''}` + (PHOTO_DIR ? ' – der Foto-Ordner wird dann nicht zusätzlich durchsucht' : ''));
    setTimeout(scanImmich, 20000); setInterval(scanImmich, PHOTO_SCAN_MIN * 60e3);
  } else if (PHOTO_DIR) {
    console.log(`Foto-Ordner: ${PHOTO_DIR} (ab ${PHOTO_SINCE}, Suche alle ${PHOTO_SCAN_MIN} Min.)`);
    setTimeout(scanPhotos, 20000); setInterval(scanPhotos, PHOTO_SCAN_MIN * 60e3);
  }
  console.log(`Erkennung: ${ENGINE} · Ollama ${st.running ? (st.modelInstalled ? 'bereit (' + st.model + ' @ ' + st.url + ')' : 'läuft, aber Modell ' + st.model + ' fehlt') : 'derzeit nicht erreichbar – Rückfall Tesseract'} · Adressen: ${OLLAMA_URLS.join(', ')}`);
});
