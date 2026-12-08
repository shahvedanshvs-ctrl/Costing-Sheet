/* KSCI Costing Sheet — offline-first weft-thread costing for rapier looms.
 * Plain JavaScript, no build step. Data lives in IndexedDB on the phone and is
 * synced with a Google Apps Script web app (see ../google-apps-script/Code.gs).
 *
 * How a sheet is costed (one block per weft thread, up to 7):
 *   B  issued quantity      = sum of all issues (first issue + top-ups)
 *   C  issued weight (g)    = sum of issue weights (typed, or qty × gross weight/unit of the lot)
 *   D  left-over quantity, E left-over weight (g, includes its cones)
 *   F  used quantity        = B − D
 *   cones deducted          = F × empty cone weight. The oldest issue is used first, so
 *                             left-overs are from the newest issue; each lot uses its own cone weight.
 *   G  weight used (g)      = C − E − cones deducted
 *   machine waste (g)       is part of G; it is split out and costed on its own line
 *   I  thread cost          = (G − machine waste) × rate/kg ÷ 1000
 *   J  total thread cost    = sum of I
 *   final cost              = J + machine waste cost + standard waste % of J + labour + overhead
 *   cost per metre          = final cost ÷ metres produced
 */
'use strict';

const APP_VERSION = '2.0.0'; // also bump CACHE_VERSION in sw.js when you change files

const PRODUCT_TYPES = [
  { en: '2 pcs Suit', hi: '2 पीस सूट' },
  { en: '3 pcs Suit', hi: '3 पीस सूट' },
  { en: 'Saree', hi: 'साड़ी' },
  { en: 'Thaan', hi: 'थान' },
  { en: 'Dupatta', hi: 'दुपट्टा' },
  { en: 'Lehenga', hi: 'लहंगा' },
  { en: 'Neck pcs', hi: 'नेक पीस' },
  { en: 'Blouse pcs', hi: 'ब्लाउज़ पीस' },
];
const UNITS = {
  bundle: { short: 'B', word: 'bundles', hi: 'बंडल' },
  cone: { short: 'C', word: 'cones', hi: 'कोन' },
};
const MAX_COLOURS = 7;
const PHOTO_MAX_SIDE = 1600;   // pixels; keeps uploads ~200–400 KB
const PHOTO_QUALITY = 0.8;
const SYNC_TIMEOUT_MS = 90000;
const SYNC_RETRY_MS = 30000;          // while something is waiting to upload
const SYNC_REFRESH_MS = 5 * 60000;    // otherwise, fetch other phones' sheets this often
const HIGH_STD_WASTE_PCT = 10;
const LEFTOVER_PER_UNIT_TOLERANCE = 1.15; // warn if left-over weighs >15% more per unit than issued

/* ===================================================================
 * Storage (IndexedDB)
 * =================================================================== */
const DB_NAME = 'tana-bana'; // internal storage name: do NOT rename, or saved data on phones becomes invisible
const DB_VERSION = 2;
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (ev) => {
      const d = req.result;
      if (!d.objectStoreNames.contains('entries')) d.createObjectStore('entries', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
      if (!d.objectStoreNames.contains('purchases')) d.createObjectStore('purchases', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('legacy')) d.createObjectStore('legacy', { keyPath: 'id' });
      if (ev.oldVersion === 1) {
        // Version 1 entries used a different layout. Keep them (they appear in backups) but out of the list.
        const t = req.transaction;
        const entries = t.objectStore('entries');
        entries.getAll().onsuccess = (e) => {
          const legacy = t.objectStore('legacy');
          for (const old of e.target.result) legacy.put(old);
          entries.clear();
        };
        t.objectStore('meta').delete('draft');
      }
    };
    req.onsuccess = () => {
      const d = req.result;
      d.onversionchange = () => d.close();
      resolve(d);
    };
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx(store, mode, fn) {
  const d = await openDB();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    Promise.resolve(fn(s)).then(r => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
  });
}
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

const db = {
  all: () => tx('entries', 'readonly', s => reqP(s.getAll())),
  get: (id) => tx('entries', 'readonly', s => reqP(s.get(id))),
  put: (entry) => tx('entries', 'readwrite', s => { s.put(entry); }),
  del: (id) => tx('entries', 'readwrite', s => { s.delete(id); }),
  getMeta: (key) => tx('meta', 'readonly', s => reqP(s.get(key))),
  setMeta: (key, val) => tx('meta', 'readwrite', s => { s.put(val, key); }),
  delMeta: (key) => tx('meta', 'readwrite', s => { s.delete(key); }),
  allPurchases: () => tx('purchases', 'readonly', s => reqP(s.getAll())),
  putPurchase: (p) => tx('purchases', 'readwrite', s => { s.put(p); }),
  delPurchase: (id) => tx('purchases', 'readwrite', s => { s.delete(id); }),
  allLegacy: () => tx('legacy', 'readonly', s => reqP(s.getAll())),
};

/* ===================================================================
 * Settings (localStorage — small values only)
 * =================================================================== */
const settings = {
  get url() { return (localStorage.getItem('tb.url') || '').trim(); },
  get secret() { return (localStorage.getItem('tb.secret') || '').trim(); },
  get staffName() { return (localStorage.getItem('tb.staff') || '').trim(); },
  get lastStdWaste() { return localStorage.getItem('tb.stdWaste') || ''; },
  set lastStdWaste(v) { localStorage.setItem('tb.stdWaste', v || ''); },
  save({ url, secret, staffName }) {
    localStorage.setItem('tb.url', (url || '').trim());
    localStorage.setItem('tb.secret', (secret || '').trim());
    localStorage.setItem('tb.staff', (staffName || '').trim());
  },
};

/* ===================================================================
 * Helpers
 * =================================================================== */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Parse a user-typed number; returns null for blank/invalid. Accepts "1,234.5". */
function num(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/,/g, '').trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
const isBadNumber = (v) => String(v ?? '').trim() !== '' && num(v) === null;
/** Round to 2 decimals to avoid 0.1+0.2 style noise. */
const r2 = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100);
const sum = (arr) => arr.reduce((a, b) => a + b, 0);

const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2, minimumFractionDigits: 2 });
const plain = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
const money = (n) => (n === null || n === undefined ? '–' : '₹ ' + inr.format(n));
const fmt = (n) => (n === null || n === undefined ? '–' : plain.format(n));
const grams = (n) => (n === null || n === undefined ? '–' : plain.format(n) + ' g');
const unitShort = (u) => (UNITS[u] ? UNITS[u].short : '');
const qtyU = (n, u) => (n === null || n === undefined ? '–' : plain.format(n) + unitShort(u));

function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}

function escapeHTML(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const clone = (o) => JSON.parse(JSON.stringify(o));

let toastTimer;
function toast(msg, ms = 2500) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

/* ===================================================================
 * Calculations
 * =================================================================== */

/** Works out one weft thread. All inputs are the raw typed strings. */
function calcThread(t) {
  const issues = (t.issues || []).map(is => {
    const qty = num(is.qty);
    const gross = num(is.gross);
    const typed = num(is.weight);
    const autoWeight = typed === null && qty !== null && gross !== null ? r2(qty * gross) : null;
    return { qty, weight: typed ?? autoWeight, autoWeight, cone: num(is.cone), rate: num(is.rate), used: 0 };
  });
  const c = {
    issues, unit: t.unit,
    B: null, C: null, D: num(t.leftQty), E: num(t.leftWeight), waste: num(t.wasteG),
    F: null, cones: null, G: null, good: null, rate: null, mixedRates: false,
    cost: null, wasteCost: null, stage2: false, errors: [], warnings: [],
  };
  for (const is of issues) {
    if (is.qty !== null) c.B = r2((c.B ?? 0) + is.qty);
    if (is.weight !== null) c.C = r2((c.C ?? 0) + is.weight);
  }

  // --- checks that do not need stage 2
  const allNums = [c.D, c.E, c.waste, ...issues.flatMap(i => [i.qty, i.weight, i.cone, i.rate])];
  if (allNums.some(n => n !== null && n < 0)) c.errors.push('Numbers cannot be negative.');
  issues.forEach((is, j) => {
    const label = j === 0 ? 'Issue' : `Top-up ${j}`;
    if (is.qty !== null && is.qty > 0 && is.weight !== null && is.weight <= 0) c.errors.push(`${label}: weight must be more than 0.`);
    if (is.qty > 0 && is.weight > 0 && is.cone !== null && is.cone >= is.weight / is.qty) {
      c.errors.push(`${label}: empty cone weight (${grams(is.cone)}) is not less than the weight per unit (${grams(r2(is.weight / is.qty))}).`);
    }
  });
  if (c.D !== null && c.B !== null && c.D > c.B) c.errors.push(`Left over (${qtyU(c.D, t.unit)}) is more than issued (${qtyU(c.B, t.unit)}).`);
  if (c.E !== null && c.C !== null && c.E > c.C) c.errors.push(`Left-over weight (${grams(c.E)}) is more than issued weight (${grams(c.C)}).`);
  if (c.D > 0 && c.E !== null && c.B > 0 && c.C > 0) {
    const perLeft = c.E / c.D, perIssued = c.C / c.B;
    if (perLeft > perIssued * LEFTOVER_PER_UNIT_TOLERANCE) {
      c.warnings.push(`Left-over weighs ${grams(r2(perLeft))} per unit, but issued thread weighs ${grams(r2(perIssued))} per unit. Please re-check the weights.`);
    }
  }
  if (c.D === 0 && c.E > 0) c.warnings.push('Left-over quantity is 0 but left-over weight is not.');

  // --- stage 2: everything else
  c.stage2 = c.B !== null && c.C !== null && c.D !== null && c.E !== null;
  if (!c.stage2) return c;

  c.F = r2(c.B - c.D);
  let remaining = c.F;          // oldest issue is used first
  for (const is of issues) {
    is.used = r2(Math.max(0, Math.min(is.qty ?? 0, remaining)));
    remaining = r2(remaining - is.used);
  }
  c.cones = r2(sum(issues.map(is => is.used * (is.cone ?? 0))));
  c.G = r2(c.C - c.E - c.cones);
  if (c.G < 0) c.errors.push(`Weight used comes out negative (${grams(c.G)}). Check the weights and cone weight.`);
  const waste = c.waste ?? 0;
  if (c.G !== null && waste > c.G && c.G >= 0) c.errors.push(`Machine waste (${grams(waste)}) is more than the weight used (${grams(c.G)}).`);
  c.good = r2(c.G - waste);

  // Rate: weighted by the estimated thread used from each lot.
  const usedLots = issues.filter(is => is.used > 0);
  const rateSource = usedLots.length ? usedLots : issues.slice(0, 1);
  if (rateSource.some(is => is.rate === null)) {
    c.warnings.push('Rate per kg is missing.');
  } else if (rateSource.length) {
    const est = rateSource.map(is => (is.qty > 0 && is.weight !== null) ? Math.max(0, is.used * (is.weight / is.qty - (is.cone ?? 0))) : 0);
    const totalEst = sum(est);
    c.rate = totalEst > 0
      ? sum(rateSource.map((is, k) => is.rate * est[k])) / totalEst
      : sum(rateSource.map(is => is.rate)) / rateSource.length;
    c.mixedRates = new Set(rateSource.map(is => is.rate)).size > 1;
    c.cost = r2(c.good * c.rate / 1000);
    c.wasteCost = r2(waste * c.rate / 1000);
  }
  return c;
}

/** Works out the whole sheet. */
function calcSheet(s) {
  const n = s.numColours || 1;
  const threads = (s.threads || []).slice(0, n).map(calcThread);
  const costs = threads.map(t => t.cost).filter(v => v !== null);
  const allDone = threads.length === n && threads.every(t => t.cost !== null);
  const threadCost = costs.length ? r2(sum(costs)) : null;
  const machineWasteCost = r2(sum(threads.map(t => t.wasteCost ?? 0)));
  const stdWastePct = num(s.stdWastePct);
  const stdWasteCost = threadCost !== null && stdWastePct !== null ? r2(threadCost * stdWastePct / 100) : null;
  const labour = num(s.labour);
  const overhead = num(s.overhead);
  const finalCost = allDone
    ? r2(threadCost + machineWasteCost + (stdWasteCost ?? 0) + (labour ?? 0) + (overhead ?? 0))
    : null;
  const metres = num(s.metres);
  const costPerMetre = finalCost !== null && metres > 0 ? r2(finalCost / metres) : null;
  const warnings = [];
  if (stdWastePct !== null && stdWastePct > HIGH_STD_WASTE_PCT) warnings.push(`Standard waste is ${fmt(stdWastePct)}%. That is unusually high.`);
  if ([stdWastePct, labour, overhead, metres].some(v => v !== null && v < 0)) warnings.push('Numbers cannot be negative.');
  return { threads, allDone, threadCost, machineWasteCost, stdWastePct, stdWasteCost, labour, overhead, finalCost, metres, costPerMetre, warnings };
}

/** The numbers stored with a sheet and sent to Google. */
function summarize(c) {
  const pick = ({ B, C, D, E, F, cones, G, waste, good, rate, cost, wasteCost }) =>
    ({ B, C, D, E, F, cones, G, waste, good, rate: r2(rate), cost, wasteCost });
  return {
    threads: c.threads.map(pick),
    allDone: c.allDone, threadCost: c.threadCost, machineWasteCost: c.machineWasteCost,
    stdWastePct: c.stdWastePct, stdWasteCost: c.stdWasteCost, labour: c.labour, overhead: c.overhead,
    finalCost: c.finalCost, metres: c.metres, costPerMetre: c.costPerMetre,
  };
}

/** What still blocks "Complete". */
function completeProblems(s, c) {
  const p = [];
  if (!s.photo && !s.photoFileId) p.push('Take a product photo (फोटो लें).');
  if (!s.productType) p.push('Pick the product type.');
  if (!s.productionDate) p.push('Enter the production date.');
  c.threads.forEach((t, i) => {
    const th = s.threads[i];
    const w = `Weft ${i + 1}`;
    if (!String(th.name || '').trim()) p.push(`${w}: enter the thread name.`);
    if (t.B === null || t.B <= 0) p.push(`${w}: enter the issued quantity.`);
    if (t.issues.some(is => is.qty !== null && is.weight === null)) p.push(`${w}: enter the issued weight.`);
    if (t.D === null || t.E === null) p.push(`${w}: enter left-over quantity and weight (0 if nothing is left).`);
    if (t.stage2 && t.rate === null) p.push(`${w}: enter the rate per kg.`);
    t.errors.forEach(e => p.push(`${w}: ${e}`));
  });
  if (!(c.metres > 0)) p.push('Enter the metres produced.');
  return p;
}

/* ===================================================================
 * Photo
 * =================================================================== */
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read photo')); };
    img.src = url;
  });
}

/** Shrink the camera photo to a JPEG data URL (modern iOS applies EXIF rotation itself). */
async function compressPhoto(file) {
  const img = await loadImage(file);
  const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * scale);
  const h = Math.round(img.naturalHeight * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d').drawImage(img, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', PHOTO_QUALITY);
}
const photoSrc = (e) => e.photo || e.photoThumb || '';

/* ===================================================================
 * Navigation
 * =================================================================== */
function show(screenId) {
  $$('.screen').forEach(s => s.classList.toggle('active', s.id === screenId));
  window.scrollTo(0, 0);
}
const isShown = (id) => $('#' + id).classList.contains('active');

/* ===================================================================
 * Purchases (thread master)
 * =================================================================== */
let purchases = []; // in-memory copy, refreshed from IndexedDB

async function loadPurchases() {
  purchases = await db.allPurchases();
  purchases.sort((a, b) => (a.name || '').localeCompare(b.name || '') || (b.date || '').localeCompare(a.date || ''));
  const names = [...new Set(purchases.map(p => (p.name || '').trim()).filter(Boolean))];
  $('#thread-names').innerHTML = names.map(n => `<option value="${escapeHTML(n)}">`).join('');
}

const lotLabel = (p) => [
  p.name, p.supplier || '—', `₹${fmt(num(p.rate))}/kg`,
  p.lotNo ? `Lot ${p.lotNo}` : (p.date ? fmtDate(p.date) : ''),
].filter(Boolean).join(' · ');

function lotsFor(name, keepId) {
  const n = String(name || '').trim().toLowerCase();
  return purchases.filter(p =>
    p.id === keepId || (p.active !== false && (!n || (p.name || '').trim().toLowerCase() === n)));
}

/* ===================================================================
 * List screen
 * =================================================================== */
let listTab = 'in_progress';

async function renderList() {
  const all = (await db.all()).filter(e => e.status !== 'deleted');
  const open = all.filter(e => e.status !== 'complete');
  const done = all.filter(e => e.status === 'complete');
  $('#count-open').textContent = open.length;
  $('#count-done').textContent = done.length;
  $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === listTab));

  const entries = listTab === 'complete'
    ? done.sort((a, b) => (b.productionDate || '').localeCompare(a.productionDate || '') || (b.updatedAt || '').localeCompare(a.updatedAt || ''))
    : open.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));

  const list = $('#entry-list');
  list.innerHTML = '';
  const empty = $('#empty-msg');
  empty.classList.toggle('hidden', entries.length > 0);
  empty.innerHTML = listTab === 'complete'
    ? 'No completed sheets yet.'
    : 'No sheets in progress.<br>Tap <b>+ New Sheet</b> to begin.';

  for (const e of entries) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'entry' + (e.status === 'complete' ? '' : ' open');
    const c = e.calc || {};
    const syncBadge = e.sync === 'synced'
      ? '<span class="badge synced">✓ Synced</span>'
      : e.lastError
        ? '<span class="badge error">⚠ Not sent</span>'
        : '<span class="badge pending">⏳ Not sent</span>';
    const stage = e.status === 'complete'
      ? `<div class="cost">${money(c.finalCost)}${c.costPerMetre !== null && c.costPerMetre !== undefined ? ` · ${money(c.costPerMetre)}/m` : ''}</div>`
      : `<div class="stage">${c.allDone ? 'Ready to complete' : 'Waiting for left-over · Stage 1'}</div>`;
    const names = (e.threads || []).slice(0, e.numColours).map(t => t.name).filter(Boolean).join(', ');
    const src = photoSrc(e);
    btn.innerHTML = `
      ${src ? `<img src="${escapeHTML(src)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'noimg',textContent:'📷'}))">` : '<span class="noimg">📷</span>'}
      <div class="info">
        <div class="title">${escapeHTML(e.productType || '—')}${e.designNo ? ' · D-' + escapeHTML(e.designNo) : ''}</div>
        <div class="meta">${fmtDate(e.productionDate)}${e.machineNo ? ' · M-' + escapeHTML(e.machineNo) : ''}${e.serialNo ? ' · #' + escapeHTML(e.serialNo) : ''}</div>
        ${names ? `<div class="meta">${escapeHTML(names)}</div>` : ''}
        ${stage}
        <div class="badges">${e.status === 'complete' ? '<span class="badge done">Complete</span>' : '<span class="badge open">In progress</span>'} ${syncBadge}</div>
        ${e.sync !== 'synced' && e.lastError ? `<div class="err">${escapeHTML(e.lastError)}</div>` : ''}
      </div>`;
    btn.addEventListener('click', () => openForm(e.id));
    list.appendChild(btn);
  }
  await renderStatus(all);
}

async function renderStatus(entries) {
  entries = entries || await db.all();
  const pendingPurchases = purchases.filter(p => p.sync !== 'synced').length;
  const pending = entries.filter(e => e.sync !== 'synced').length + pendingPurchases;
  const online = navigator.onLine;
  const net = $('#net-status');
  net.textContent = online ? '● Online' : '● Offline';
  net.className = 'net ' + (online ? 'online' : 'offline');
  $('#pending-count').textContent = syncing
    ? 'Syncing…'
    : pending ? `${pending} waiting to send` : 'All sent ✓';
  $('#btn-sync-now').disabled = syncing;
  $('#setup-notice').classList.toggle('hidden', !!settings.url);
}

/* ===================================================================
 * Sheet form
 * =================================================================== */
const form = $('#entry-form');
let cur = null;            // the sheet being edited (plain object, raw typed values)
let editingId = null;      // id of the saved sheet, or null for a new one
let photoChanged = false;
let formDirty = false;

const newIssue = () => ({ lotId: '', lotLabel: '', gross: '', qty: '', weight: '', cone: '', rate: '' });
const newThread = () => ({ name: '', unit: '', issues: [newIssue()], leftQty: '', leftWeight: '', wasteG: '' });
const blankSheet = () => ({
  productType: null, productionDate: todayISO(), machineNo: '', designNo: '', serialNo: '',
  numColours: 1, threads: [newThread()],
  metres: '', stdWastePct: settings.lastStdWaste, labour: '', overhead: '',
  photo: null, photoVersion: 0,
});

function buildStaticForm() {
  const grid = $('#type-grid');
  for (const t of PRODUCT_TYPES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'type-btn';
    b.dataset.type = t.en;
    b.innerHTML = `${escapeHTML(t.en)}<small>${escapeHTML(t.hi)}</small>`;
    b.addEventListener('click', () => { cur.productType = t.en; showType(); markDirty(); });
    grid.appendChild(b);
  }
  const sel = $('#num-colours');
  for (let i = 1; i <= MAX_COLOURS; i++) sel.add(new Option(String(i), String(i)));
}

function showType() {
  $$('.type-btn').forEach(b => b.classList.toggle('selected', b.dataset.type === cur.productType));
}

function setPhotoView() {
  const src = photoSrc(cur);
  const img = $('#photo-preview');
  if (src) { img.src = src; img.hidden = false; } else { img.removeAttribute('src'); img.hidden = true; }
  $('#photo-placeholder').hidden = !!src;
  $('#photo-box').classList.toggle('has-photo', !!src);
  $('#btn-retake').hidden = !src;
}

function getPath(obj, path) { return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj); }
function setPath(obj, path, val) {
  const keys = path.split('.');
  const last = keys.pop();
  const target = keys.reduce((o, k) => o[k], obj);
  target[last] = val;
}

/** Fill the whole form from `cur`. */
function fillForm() {
  $$('[data-p]', form).forEach(inp => {
    if (inp.closest('#thread-rows')) return;
    inp.value = getPath(cur, inp.dataset.p) ?? '';
  });
  $('#num-colours').value = String(cur.numColours || 1);
  showType();
  setPhotoView();
  renderThreads();
}

function ensureThreads() {
  while (cur.threads.length < cur.numColours) cur.threads.push(newThread());
}

function renderThreads() {
  ensureThreads();
  const wrap = $('#thread-rows');
  wrap.innerHTML = '';
  for (let i = 0; i < cur.numColours; i++) wrap.appendChild(threadEl(i));
  updateCalcs();
}

function rerenderThread(i) {
  const old = $(`.thread[data-t="${i}"]`);
  if (old) old.replaceWith(threadEl(i));
  updateCalcs();
}

function lotOptionsHTML(i, j) {
  const t = cur.threads[i];
  const is = t.issues[j];
  const lots = lotsFor(t.name, is.lotId);
  let html = `<option value="">— Not in list / type values —</option>`;
  for (const p of lots) html += `<option value="${escapeHTML(p.id)}"${p.id === is.lotId ? ' selected' : ''}>${escapeHTML(lotLabel(p))}</option>`;
  if (is.lotId && !lots.some(p => p.id === is.lotId)) {
    html += `<option value="${escapeHTML(is.lotId)}" selected>${escapeHTML(is.lotLabel || 'Saved lot')}</option>`;
  }
  return html;
}

function threadEl(i) {
  const t = cur.threads[i];
  const u = UNITS[t.unit];
  const unitWord = u ? `${u.word}` : 'units';
  const p = (path) => `data-p="threads.${i}.${path}"`;
  const val = (v) => `value="${escapeHTML(v ?? '')}"`;
  const div = document.createElement('div');
  div.className = 'thread';
  div.dataset.t = i;
  div.innerHTML = `
    <h3>Weft ${i + 1} <small>बाना ${i + 1}</small></h3>
    <div class="grid2">
      <label class="field">
        <span>Thread name <small>बाना (A)</small></span>
        <input type="text" list="thread-names" ${p('name')} ${val(t.name)} placeholder="e.g. Kora">
      </label>
      <label class="field">
        <span>Unit <small>इकाई</small></span>
        <select ${p('unit')} data-rerender="${i}">
          <option value=""${!t.unit ? ' selected' : ''}>—</option>
          <option value="bundle"${t.unit === 'bundle' ? ' selected' : ''}>Bundle (B)</option>
          <option value="cone"${t.unit === 'cone' ? ' selected' : ''}>Cone (C)</option>
        </select>
      </label>
    </div>

    <div class="stage-head">Stage 1 · Issued <small>मिला</small></div>
    ${t.issues.map((is, j) => `
      <div class="issue" data-issue="${j}">
        <div class="issue-head">
          <b>${j === 0 ? 'Issue' : `Top-up ${j}`}</b>
          ${t.issues.length > 1 ? `<button type="button" class="link danger" data-del-issue="${i}.${j}">Remove</button>` : ''}
        </div>
        <label class="field">
          <span>Purchase lot <small>खरीद लॉट</small></span>
          <select data-lot="${i}.${j}">${lotOptionsHTML(i, j)}</select>
        </label>
        <div class="grid2">
          <label class="field">
            <span>Quantity (B) <small>नग · ${unitWord}</small></span>
            <input type="text" inputmode="decimal" ${p(`issues.${j}.qty`)} ${val(is.qty)}>
          </label>
          <label class="field">
            <span>Weight g (C) <small>वजन · with cones</small></span>
            <input type="text" inputmode="decimal" ${p(`issues.${j}.weight`)} ${val(is.weight)} data-weight="${i}.${j}">
          </label>
          <label class="field">
            <span>Empty cone g / unit <small>खाली कोन</small></span>
            <input type="text" inputmode="decimal" ${p(`issues.${j}.cone`)} ${val(is.cone)}>
          </label>
          <label class="field">
            <span>Rate ₹/kg (H) <small>दर</small></span>
            <input type="text" inputmode="decimal" ${p(`issues.${j}.rate`)} ${val(is.rate)}>
          </label>
        </div>
      </div>`).join('')}
    <button type="button" class="btn small" data-add-issue="${i}">+ Add top-up <small class="inline">और दिया</small></button>

    <div class="stage-head">Stage 2 · After production <small>उत्पादन के बाद</small></div>
    <div class="grid2">
      <label class="field">
        <span>Left over (D) <small>नग बचा · ${unitWord}</small></span>
        <input type="text" inputmode="decimal" ${p('leftQty')} ${val(t.leftQty)}>
      </label>
      <label class="field">
        <span>Left-over weight g (E) <small>बचा वजन · with cones</small></span>
        <input type="text" inputmode="decimal" ${p('leftWeight')} ${val(t.leftWeight)}>
      </label>
      <label class="field full">
        <span>Machine waste g <small>मशीन वेस्ट · cut thread</small></span>
        <input type="text" inputmode="decimal" ${p('wasteG')} ${val(t.wasteG)} placeholder="0">
      </label>
    </div>

    <div class="workings" data-calc="${i}"></div>`;
  return div;
}

/** One calculated line: label, value, and the working underneath. */
const wk = (label, value, working, cls = '') =>
  `<div class="wk ${cls}"><div class="wk-row"><span class="k">${label}</span><span class="v">${value}</span></div>${working ? `<div class="w">${working}</div>` : ''}</div>`;

function threadWorkingsHTML(t, c) {
  const u = t.unit;
  let h = '';
  if (c.B === null) return '<p class="hint">Enter the issued quantity and weight.</p>' + msgsHTML(c);
  const issuedParts = c.issues.filter(is => is.qty !== null).map(is => qtyU(is.qty, u));
  h += wk('Issued (B · C) <small>मिला</small>', `${qtyU(c.B, u)} · ${grams(c.C)}`,
    issuedParts.length > 1 ? `${issuedParts.join(' + ')} = ${qtyU(c.B, u)}` : '');
  if (!c.stage2) {
    return h + '<p class="hint">Fill <b>Left over</b> after production to calculate the cost.</p>' + msgsHTML(c);
  }
  h += wk('Used (F) <small>नग लगा</small>', qtyU(c.F, u), `${qtyU(c.B, u)} issued − ${qtyU(c.D, u)} left = ${qtyU(c.F, u)}`);
  const coneParts = c.issues.filter(is => is.used > 0).map(is => `${fmt(is.used)} × ${grams(is.cone ?? 0)}`);
  h += wk('Empty cones deducted <small>कोन</small>', grams(c.cones), coneParts.length ? `${coneParts.join(' + ')} = ${grams(c.cones)}` : '');
  h += wk('Weight used (G) <small>लगा वजन</small>', grams(c.G),
    `${grams(c.C)} issued − ${grams(c.E)} left − ${grams(c.cones)} cones = ${grams(c.G)}`, c.G < 0 ? 'bad' : '');
  if (c.waste) {
    h += wk('Good thread <small>machine waste removed</small>', grams(c.good), `${grams(c.G)} − ${grams(c.waste)} machine waste = ${grams(c.good)}`);
  }
  if (c.rate !== null) {
    h += wk('Thread cost (I) <small>लागत</small>', money(c.cost),
      `${grams(c.good)} × ₹${inr.format(c.rate)}/kg ÷ 1000 = ${money(c.cost)}${c.mixedRates ? ' (rate averaged over the lots used)' : ''}`, 'strong');
    if (c.waste) h += wk('Machine waste cost <small>मशीन वेस्ट</small>', money(c.wasteCost), `${grams(c.waste)} × ₹${inr.format(c.rate)}/kg ÷ 1000`);
  }
  return h + msgsHTML(c);
}

const msgsHTML = (c) =>
  c.errors.map(e => `<p class="msg bad">✗ ${escapeHTML(e)}</p>`).join('') +
  c.warnings.map(w => `<p class="msg warn">⚠ ${escapeHTML(w)}</p>`).join('');

function totalsHTML(c) {
  const line = (label, value, working, cls = '') =>
    `<div class="total-line ${cls}"><div><span>${label}</span>${working ? `<div class="w">${working}</div>` : ''}</div><output>${value}</output></div>`;
  let h = '';
  if (!c.allDone) {
    h += `<p class="hint">Totals are final once every weft has its left-over filled in.</p>`;
  }
  h += line('Thread cost (J) <small>कुल धागा लागत</small>', money(c.threadCost),
    c.threads.length > 1 ? c.threads.map(t => money(t.cost)).join(' + ') : '');
  h += line('Machine waste <small>मशीन वेस्ट</small>', money(c.machineWasteCost));
  h += line(`Standard waste ${c.stdWastePct !== null ? fmt(c.stdWastePct) + '%' : ''} <small>मानक नुकसान</small>`, money(c.stdWasteCost),
    c.stdWasteCost !== null ? `${money(c.threadCost)} × ${fmt(c.stdWastePct)}%` : '');
  h += line('Labour <small>मजदूरी</small>', money(c.labour ?? 0));
  h += line('Factory overhead <small>फैक्ट्री खर्च</small>', money(c.overhead ?? 0));
  h += line('Final cost <small>कुल लागत</small>', money(c.finalCost), '', 'big');
  h += line('Cost per metre <small>लागत मीटर</small>', money(c.costPerMetre),
    c.costPerMetre !== null ? `${money(c.finalCost)} ÷ ${fmt(c.metres)} m` : (c.finalCost !== null ? 'Enter metres produced' : ''), 'big');
  h += c.warnings.map(w => `<p class="msg warn">⚠ ${escapeHTML(w)}</p>`).join('');
  return h;
}

/** Recalculate and refresh every calculated area (inputs are left alone). */
function updateCalcs() {
  const c = calcSheet(cur);
  c.threads.forEach((ct, i) => {
    const box = $(`[data-calc="${i}"]`);
    if (box) box.innerHTML = threadWorkingsHTML(cur.threads[i], ct);
    ct.issues.forEach((is, j) => {
      const inp = $(`[data-weight="${i}.${j}"]`);
      if (inp) inp.placeholder = is.autoWeight !== null ? `${fmt(is.autoWeight)} auto` : 'grams';
    });
  });
  $('#totals').innerHTML = totalsHTML(c);
  $$('[data-p]', form).forEach(inp => {
    if (inp.getAttribute('inputmode') === 'decimal') inp.classList.toggle('invalid', isBadNumber(inp.value));
  });
  return c;
}

function markDirty() {
  formDirty = true;
  saveDraftSoon();
}

/* Drafts: an unsaved new sheet is kept in IndexedDB so nothing is lost if the
 * phone kills the app (this can happen on iPhone after using the camera). */
let draftTimer;
function saveDraftSoon() {
  if (editingId) return; // drafts only for new sheets
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    db.setMeta('draft', { ...clone(cur), savedAt: Date.now() }).catch(console.error);
  }, 400);
}
async function clearDraft() {
  clearTimeout(draftTimer);
  await db.delMeta('draft');
}

async function openForm(id) {
  editingId = id || null;
  formDirty = false;
  photoChanged = false;
  $('#form-error').classList.add('hidden');
  $('#draft-notice').classList.add('hidden');
  const notice = $('#status-notice');
  notice.classList.add('hidden');

  if (editingId) {
    const e = await db.get(editingId);
    if (!e) { toast('Sheet not found'); return; }
    cur = clone(e);
    $('#form-title').textContent = e.status === 'complete' ? 'Completed sheet' : 'Sheet in progress';
    $('#btn-delete').hidden = false;
    const who = e.enteredBy ? ` by ${e.enteredBy}` : '';
    notice.textContent = e.status === 'complete'
      ? `This sheet is complete. Saving it as "In progress" reopens it.`
      : `Started${who} on ${fmtDate(e.createdAt)}. Last changed${e.updatedBy ? ' by ' + e.updatedBy : ''} on ${fmtDate(e.updatedAt)}.`;
    notice.classList.remove('hidden');
  } else {
    const draft = await db.getMeta('draft');
    if (draft && draft.threads) {
      cur = draft;
      $('#draft-notice').classList.remove('hidden');
      formDirty = true;
    } else {
      cur = blankSheet();
    }
    $('#form-title').textContent = 'New Sheet';
    $('#btn-delete').hidden = true;
  }
  fillForm();
  show('screen-form');
}

const PHOTO_KEYS = ['photo', 'photoVersion', 'photoUploaded', 'photoFileId', 'photoThumb', 'photoUrl'];

async function saveSheet(status) {
  const errEl = $('#form-error');
  const c = updateCalcs();
  let problems = [];
  if ($$('input.invalid', form).length) problems.push('Some numbers are not valid (marked red).');
  if (status === 'complete') problems = problems.concat(completeProblems(cur, c));
  if (problems.length) {
    errEl.innerHTML = `<b>${status === 'complete' ? 'Cannot complete yet:' : 'Cannot save yet:'}</b><br>` + problems.map(escapeHTML).join('<br>');
    errEl.classList.remove('hidden');
    errEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  if (status === 'complete' && (c.labour === null || c.overhead === null || c.stdWastePct === null)) {
    const missing = [c.stdWastePct === null && 'standard waste %', c.labour === null && 'labour', c.overhead === null && 'overhead'].filter(Boolean).join(', ');
    if (!confirm(`No ${missing} entered. They will count as 0.\n\nComplete the sheet anyway?`)) return;
  }
  errEl.classList.add('hidden');

  const now = new Date().toISOString();
  const data = clone(cur);
  data.threads = data.threads.slice(0, data.numColours);
  let entry;
  if (editingId) {
    const old = (await db.get(editingId)) || {};
    entry = { ...old, ...data };
    if (!photoChanged) PHOTO_KEYS.forEach(k => { entry[k] = old[k]; }); // sync may have updated these meanwhile
  } else {
    entry = { ...data, id: uuid(), enteredBy: settings.staffName, createdAt: now };
  }
  Object.assign(entry, {
    status, calc: summarize(c), updatedAt: now, updatedBy: settings.staffName,
    sync: 'pending', lastError: null,
  });
  await db.put(entry);
  if (!editingId) await clearDraft();
  if (String(cur.stdWastePct ?? '').trim() !== '') settings.lastStdWaste = cur.stdWastePct;
  formDirty = false;
  toast(status === 'complete' ? 'Sheet completed ✓  शीट पूरी' : 'Saved · in progress ✓  सेव हुआ');
  listTab = status === 'complete' ? 'complete' : 'in_progress';
  show('screen-list');
  await renderList();
  syncAll();
}

async function deleteSheet() {
  const e = await db.get(editingId);
  if (!e) return;
  const msg = e.onServer
    ? 'Delete this sheet?\n\nIt will be marked "Deleted" in the Google Sheet and removed from all phones.'
    : '⚠ This sheet has NOT been sent to the Google Sheet yet.\n\nDeleting it will lose it forever. Delete anyway?';
  if (!confirm(msg)) return;
  if (e.onServer) {
    await db.put({ ...e, status: 'deleted', updatedAt: new Date().toISOString(), updatedBy: settings.staffName, sync: 'pending', lastError: null });
  } else {
    await db.del(editingId);
  }
  formDirty = false;
  show('screen-list');
  await renderList();
  toast('Sheet deleted');
  syncAll();
}

function leaveForm() {
  if (formDirty && editingId && !confirm('Discard your changes?')) return;
  // For new sheets the draft is kept automatically, so no prompt needed.
  show('screen-list');
  renderList();
}

function applyLot(i, j, lotId) {
  const t = cur.threads[i];
  const is = t.issues[j];
  const p = purchases.find(x => x.id === lotId);
  if (!p) {
    Object.assign(is, { lotId: '', lotLabel: '', gross: '' });
  } else {
    Object.assign(is, {
      lotId: p.id, lotLabel: lotLabel(p),
      gross: p.gross ?? '', cone: p.cone ?? '', rate: p.rate ?? '',
    });
    if (!String(t.name || '').trim()) t.name = p.name;
    if (!t.unit) t.unit = p.unit;
  }
  rerenderThread(i);
  markDirty();
}

/* ===================================================================
 * Purchases screens
 * =================================================================== */
const purchaseForm = $('#purchase-form');
let editingPurchaseId = null;

async function openThreads() {
  await loadPurchases();
  renderPurchases();
  show('screen-threads');
}

function renderPurchases() {
  const list = $('#purchase-list');
  list.innerHTML = '';
  $('#purchase-empty').classList.toggle('hidden', purchases.length > 0);
  let lastName = null;
  for (const p of purchases) {
    if (p.name !== lastName) {
      const h = document.createElement('h3');
      h.className = 'group-head';
      h.textContent = p.name || '—';
      list.appendChild(h);
      lastName = p.name;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'entry purchase' + (p.active === false ? ' inactive' : '');
    const u = UNITS[p.unit];
    b.innerHTML = `
      <div class="info">
        <div class="title">${escapeHTML(p.supplier || '—')} · ₹${escapeHTML(fmt(num(p.rate)))}/kg</div>
        <div class="meta">${u ? u.word : escapeHTML(p.unit || '')} · ${grams(num(p.gross))} gross · ${grams(num(p.cone))} cone</div>
        <div class="meta">${p.lotNo ? 'Lot ' + escapeHTML(p.lotNo) + ' · ' : ''}${fmtDate(p.date)}${p.active === false ? ' · hidden' : ''}</div>
        ${p.sync !== 'synced' ? `<span class="badge ${p.lastError ? 'error' : 'pending'}">⏳ Not sent</span>` : ''}
      </div>`;
    b.addEventListener('click', () => openPurchase(p.id));
    list.appendChild(b);
  }
}

function openPurchase(id) {
  editingPurchaseId = id || null;
  const p = purchases.find(x => x.id === id) || { unit: 'bundle', date: todayISO(), active: true };
  purchaseForm.reset();
  for (const k of ['name', 'supplier', 'unit', 'rate', 'gross', 'cone', 'date', 'lotNo']) purchaseForm[k].value = p[k] ?? '';
  purchaseForm.active.checked = p.active !== false;
  $('#purchase-title').textContent = id ? 'Edit purchase' : 'Add purchase';
  $('#purchase-error').classList.add('hidden');
  show('screen-purchase');
}

async function savePurchase(ev) {
  ev.preventDefault();
  const f = purchaseForm;
  const v = (k) => f[k].value.trim();
  const problems = [];
  if (!v('name')) problems.push('Enter the thread name.');
  if (!(num(v('rate')) > 0)) problems.push('Enter the rate per kg.');
  if (num(v('cone')) === null || num(v('cone')) < 0) problems.push('Enter the empty cone weight per unit (0 if none).');
  if (isBadNumber(v('gross')) || num(v('gross')) < 0) problems.push('Gross weight per unit is not a valid number.');
  if (num(v('gross')) !== null && num(v('cone')) !== null && num(v('cone')) >= num(v('gross'))) problems.push('Empty cone weight must be less than the gross weight per unit.');
  const errEl = $('#purchase-error');
  if (problems.length) {
    errEl.innerHTML = problems.map(escapeHTML).join('<br>');
    errEl.classList.remove('hidden');
    return;
  }
  const old = purchases.find(x => x.id === editingPurchaseId) || {};
  const now = new Date().toISOString();
  const p = {
    ...old,
    id: old.id || uuid(),
    name: v('name'), supplier: v('supplier'), unit: v('unit'),
    rate: num(v('rate')), gross: num(v('gross')), cone: num(v('cone')),
    date: v('date'), lotNo: v('lotNo'), active: f.active.checked,
    addedBy: old.addedBy || settings.staffName, addedOn: old.addedOn || now,
    updatedAt: now, sync: 'pending', lastError: null,
  };
  await db.putPurchase(p);
  await loadPurchases();
  toast('Purchase saved ✓');
  renderPurchases();
  show('screen-threads');
  syncAll();
}

/* ===================================================================
 * Sync with Google Apps Script
 * =================================================================== */
let syncing = false;
let retryTimer = null;

async function postJSON(url, body) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), SYNC_TIMEOUT_MS);
  try {
    // text/plain avoids a CORS pre-flight, which Apps Script cannot answer.
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow',
      signal: ctrl.signal,
    });
    const text = await res.text();
    try { return JSON.parse(text); } catch {
      throw new Error('Google did not reply with data. In Apps Script, check the deployment has access "Anyone".');
    }
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('Timed out — weak internet?');
    if (err.name === 'TypeError') throw new Error('No connection to Google');
    throw err;
  } finally {
    clearTimeout(t);
  }
}
const isNetworkError = (err) => /connection|Timed out/.test(err.message);

async function call(action, extra) {
  const resp = await postJSON(settings.url, { secret: settings.secret, action, appVersion: APP_VERSION, staffName: settings.staffName, ...extra });
  if (!resp || !resp.ok) throw new Error(resp && resp.error ? resp.error : 'Unknown server error');
  return resp;
}

/** What gets sent for one sheet. The photo is only sent until Google has it. */
function sheetPayload(e) {
  const entry = { ...e };
  delete entry.photo; delete entry.sync; delete entry.lastError;
  const needPhoto = !!e.photo && e.photoUploaded !== e.photoVersion;
  return {
    entry,
    photoBase64: needPhoto ? e.photo.slice(e.photo.indexOf(',') + 1) : '',
  };
}

async function pushPurchases() {
  const pending = (await db.allPurchases()).filter(p => p.sync !== 'synced');
  for (const p of pending) {
    const purchase = { ...p };
    delete purchase.sync; delete purchase.lastError;
    try {
      await call('savePurchase', { purchase });
    } catch (err) {
      await db.putPurchase({ ...p, lastError: err.message });
      if (isNetworkError(err)) throw err;
      continue;
    }
    const latest = (await db.allPurchases()).find(x => x.id === p.id);
    if (latest && latest.updatedAt === p.updatedAt) await db.putPurchase({ ...latest, sync: 'synced', lastError: null });
  }
}

async function pushSheets() {
  let okCount = 0;
  const pending = (await db.all())
    .filter(e => e.sync !== 'synced')
    .sort((a, b) => (a.updatedAt || '').localeCompare(b.updatedAt || ''));
  for (const e of pending) {
    let resp;
    const payload = sheetPayload(e);
    try {
      resp = await call('saveSheet', payload);
    } catch (err) {
      const latest = await db.get(e.id);
      if (latest) { latest.lastError = err.message; await db.put(latest); }
      if (isNetworkError(err)) throw err;
      continue; // server rejected this one: try the others
    }
    const latest = await db.get(e.id);
    if (!latest) continue;
    if (resp.stale && resp.entry) {
      // Someone changed this sheet on another phone after our edit: theirs is newer.
      await db.put({ ...resp.entry, sync: 'synced', lastError: null, onServer: true });
      toast('A newer version of a sheet came from another phone');
      continue;
    }
    if (latest.status === 'deleted' && latest.updatedAt === e.updatedAt) { await db.del(e.id); continue; }
    if (resp.photoFileId) Object.assign(latest, { photoFileId: resp.photoFileId, photoThumb: resp.photoThumb, photoUrl: resp.photoUrl });
    if (payload.photoBase64) {
      latest.photoUploaded = e.photoVersion;
      if (latest.photoVersion === e.photoVersion) latest.photo = null; // Google has it; free space on the phone
    }
    latest.onServer = true;
    if (latest.updatedAt === e.updatedAt) {
      Object.assign(latest, { sync: 'synced', lastError: null, syncedAt: new Date().toISOString() });
      okCount++;
    }
    await db.put(latest);
  }
  return okCount;
}

/** Bring in purchases and other phones' sheets. Local unsent changes always win here. */
async function pull() {
  const resp = await call('pull', {});
  // purchases
  const local = await db.allPurchases();
  const serverIds = new Set();
  for (const s of resp.purchases || []) {
    serverIds.add(s.id);
    const l = local.find(x => x.id === s.id);
    if (!l || l.sync === 'synced') await db.putPurchase({ ...s, sync: 'synced', lastError: null });
  }
  for (const l of local) if (l.sync === 'synced' && !serverIds.has(l.id)) await db.delPurchase(l.id);
  // sheets
  for (const s of resp.entries || []) {
    const l = await db.get(s.id);
    if (s.status === 'deleted') {
      if (l && l.sync === 'synced') await db.del(s.id);
      continue;
    }
    if (!l || (l.sync === 'synced' && (s.updatedAt || '') > (l.updatedAt || ''))) {
      await db.put({ ...s, photo: null, sync: 'synced', lastError: null, onServer: true });
    }
  }
  await db.setMeta('lastPull', new Date().toISOString());
}

async function syncAll() {
  if (syncing) return;
  if (!settings.url || !navigator.onLine) { renderStatus(); scheduleSync(); return; }
  syncing = true;
  renderStatus();
  let okCount = 0;
  try {
    await pushPurchases();
    okCount = await pushSheets();
    await pull();
  } catch (err) {
    console.warn('Sync stopped:', err.message);
  } finally {
    syncing = false;
  }
  await loadPurchases();
  if (okCount) toast(`Sent ${okCount} ${okCount === 1 ? 'sheet' : 'sheets'} to Google Sheet ✓`);
  if (isShown('screen-list')) await renderList();
  else if (isShown('screen-threads')) renderPurchases();
  else await renderStatus();
  scheduleSync();
}

/** Retry every 30 s while anything is waiting; otherwise check for other phones' sheets every 5 min. */
async function scheduleSync() {
  clearTimeout(retryTimer);
  const pending = (await db.all()).some(e => e.sync !== 'synced') || purchases.some(p => p.sync !== 'synced');
  retryTimer = setTimeout(() => { if (document.visibilityState === 'visible') syncAll(); else scheduleSync(); },
    pending ? SYNC_RETRY_MS : SYNC_REFRESH_MS);
}

/* ===================================================================
 * Settings screen
 * =================================================================== */
const settingsForm = $('#settings-form');

async function openSettings() {
  settingsForm.url.value = settings.url;
  settingsForm.secret.value = settings.secret;
  settingsForm.staffName.value = settings.staffName;
  $('#test-result').textContent = '';
  $('#app-version').textContent = `App version ${APP_VERSION}`;
  const all = (await db.all()).filter(e => e.status !== 'deleted');
  let info = `${all.length} sheets and ${purchases.length} purchases on this phone.`;
  if (navigator.storage && navigator.storage.estimate) {
    const { usage } = await navigator.storage.estimate();
    if (usage) info += ` Using ${(usage / 1048576).toFixed(1)} MB.`;
  }
  $('#storage-info').textContent = info;
  show('screen-settings');
}

function saveSettingsFromForm() {
  settings.save({
    url: settingsForm.url.value,
    secret: settingsForm.secret.value,
    staffName: settingsForm.staffName.value,
  });
}

async function testConnection() {
  saveSettingsFromForm();
  const out = $('#test-result');
  out.className = 'hint';
  if (!settings.url) { out.textContent = 'Paste the web app URL first.'; out.classList.add('bad'); return; }
  if (!/^https:\/\/script\.google\.com\/.+\/exec$/.test(settings.url)) {
    out.textContent = 'URL looks wrong: it should start with https://script.google.com/ and end with /exec';
    out.classList.add('bad');
    return;
  }
  out.textContent = 'Testing…';
  try {
    const resp = await call('ping', {});
    out.textContent = `✓ Connected to "${resp.sheetName || 'Google Sheet'}"`;
    if (String(resp.serverVersion || '1') !== APP_VERSION.split('.')[0]) {
      out.textContent += ` — but Code.gs is an older version. Update it in Apps Script.`;
      out.classList.add('bad');
    } else out.classList.add('ok');
  } catch (err) {
    out.textContent = '✗ ' + err.message;
    out.classList.add('bad');
  }
}

async function exportBackup() {
  const data = {
    exportedAt: new Date().toISOString(), appVersion: APP_VERSION,
    entries: await db.all(), purchases: await db.allPurchases(), legacyEntries: await db.allLegacy(),
  };
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const name = `ksci-costing-backup-${todayISO()}.json`;
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (err) { if (err.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/* ===================================================================
 * Wire-up
 * =================================================================== */
function init() {
  buildStaticForm();

  // list
  $('#btn-new').addEventListener('click', () => openForm(null));
  $('#btn-open-settings').addEventListener('click', openSettings);
  $('#btn-open-threads').addEventListener('click', openThreads);
  $('#btn-sync-now').addEventListener('click', () => { syncAll(); });
  $$('.tab').forEach(t => t.addEventListener('click', () => { listTab = t.dataset.tab; renderList(); }));

  // sheet form: typed values go straight into `cur`
  form.addEventListener('input', (ev) => {
    const el = ev.target;
    if (el.dataset.p) setPath(cur, el.dataset.p, el.value);
    updateCalcs();
    markDirty();
  });
  form.addEventListener('change', (ev) => {
    const el = ev.target;
    if (el.id === 'num-colours') {
      cur.numColours = Number(el.value) || 1;
      renderThreads();
    } else if (el.dataset.lot) {
      const [i, j] = el.dataset.lot.split('.').map(Number);
      applyLot(i, j, el.value);
      return;
    } else if (el.dataset.p) {
      setPath(cur, el.dataset.p, el.value);
      if (el.dataset.rerender !== undefined) rerenderThread(Number(el.dataset.rerender));
      else if (/^threads\.\d+\.name$/.test(el.dataset.p)) {
        const i = Number(el.dataset.p.split('.')[1]);
        cur.threads[i].issues.forEach((_, j) => { const s = $(`[data-lot="${i}.${j}"]`); if (s) s.innerHTML = lotOptionsHTML(i, j); });
      }
      updateCalcs();
    }
    markDirty();
  });
  form.addEventListener('click', (ev) => {
    const add = ev.target.closest('[data-add-issue]');
    const del = ev.target.closest('[data-del-issue]');
    if (add) {
      const i = Number(add.dataset.addIssue);
      const t = cur.threads[i];
      const prev = t.issues[t.issues.length - 1];
      // a top-up usually comes from the same lot: copy it, leave the amounts blank
      t.issues.push({ ...newIssue(), lotId: prev.lotId, lotLabel: prev.lotLabel, gross: prev.gross, cone: prev.cone, rate: prev.rate });
      rerenderThread(i);
      markDirty();
    } else if (del) {
      const [i, j] = del.dataset.delIssue.split('.').map(Number);
      if (!confirm('Remove this top-up?')) return;
      cur.threads[i].issues.splice(j, 1);
      rerenderThread(i);
      markDirty();
    }
  });
  form.addEventListener('submit', (ev) => ev.preventDefault());
  $('#btn-save-open').addEventListener('click', () => saveSheet('in_progress'));
  $('#btn-save-done').addEventListener('click', () => saveSheet('complete'));
  $('#btn-form-back').addEventListener('click', leaveForm);
  $('#btn-delete').addEventListener('click', deleteSheet);
  $('#btn-discard-draft').addEventListener('click', async () => {
    await clearDraft();
    cur = blankSheet();
    fillForm();
    formDirty = false;
    $('#draft-notice').classList.add('hidden');
  });

  const photoInput = $('#photo-input');
  const pickPhoto = () => { photoInput.value = ''; photoInput.click(); };
  $('#photo-box').addEventListener('click', pickPhoto);
  $('#btn-retake').addEventListener('click', pickPhoto);
  photoInput.addEventListener('change', async () => {
    const file = photoInput.files && photoInput.files[0];
    if (!file) return;
    try {
      cur.photo = await compressPhoto(file);
      if (!photoChanged) cur.photoVersion = (cur.photoVersion || 0) + 1;
      photoChanged = true;
      setPhotoView();
      markDirty();
    } catch (err) {
      toast('Could not use that photo. Try again.');
    }
  });

  // purchases
  $('#btn-threads-back').addEventListener('click', () => { show('screen-list'); renderList(); });
  $('#btn-new-purchase').addEventListener('click', () => openPurchase(null));
  $('#btn-purchase-back').addEventListener('click', () => show('screen-threads'));
  purchaseForm.addEventListener('submit', savePurchase);

  // settings
  settingsForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    saveSettingsFromForm();
    toast('Settings saved ✓');
    show('screen-list');
    renderList();
    syncAll();
  });
  $('#btn-settings-back').addEventListener('click', () => { show('screen-list'); renderList(); });
  $('#btn-test').addEventListener('click', testConnection);
  $('#btn-export').addEventListener('click', exportBackup);

  // sync triggers
  window.addEventListener('online', () => { renderStatus(); syncAll(); });
  window.addEventListener('offline', () => renderStatus());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncAll(); });

  // Ask the browser not to clear our storage under pressure.
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('SW failed', err));
  }

  loadPurchases().then(renderList).then(syncAll);
}

init();
