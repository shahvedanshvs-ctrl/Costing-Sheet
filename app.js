/* KSCI Costing Sheet — offline-first production entries for rapier looms.
 * Plain JavaScript, no build step. Data lives in IndexedDB on the phone and is
 * pushed to a Google Apps Script web app (see ../google-apps-script/Code.gs).
 */
'use strict';

const APP_VERSION = '1.0.0'; // also bump CACHE_VERSION in sw.js when you change files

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
const MAX_COLOURS = 7;
const PHOTO_MAX_SIDE = 1600;   // pixels; keeps uploads ~200–400 KB
const PHOTO_QUALITY = 0.8;
const SYNC_TIMEOUT_MS = 90000;
const SYNC_RETRY_MS = 30000;

/* ===================================================================
 * Storage (IndexedDB)
 * =================================================================== */
const DB_NAME = 'tana-bana'; // internal storage name: do NOT rename, or saved entries on phones become invisible
const DB_VERSION = 1;
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta'); // drafts etc.
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx(store, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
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
};

/* ===================================================================
 * Settings (localStorage — small values only)
 * =================================================================== */
const settings = {
  get url() { return (localStorage.getItem('tb.url') || '').trim(); },
  get secret() { return (localStorage.getItem('tb.secret') || '').trim(); },
  get staffName() { return (localStorage.getItem('tb.staff') || '').trim(); },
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
  const s = String(v).replace(/,/g, '').trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
/** Round to 2 decimals to avoid 0.1+0.2 style noise. */
const r2 = (n) => (n === null ? null : Math.round(n * 100) / 100);

const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2, minimumFractionDigits: 2 });
const plain = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
const money = (n) => (n === null || n === undefined ? '–' : '₹ ' + inr.format(n));
const fmt = (n) => (n === null || n === undefined ? '–' : plain.format(n));

function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

function escapeHTML(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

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

/** Row maths: used = received − left over; cost = used × rate. */
function calcRow(row) {
  const received = num(row.received);
  const leftOver = num(row.leftOver);
  const rate = num(row.rate);
  let used = null;
  if (received !== null) used = r2(received - (leftOver ?? 0));
  const cost = used !== null && rate !== null ? r2(used * rate) : null;
  return { used, cost };
}

/**
 * Wastage (नुकसान).
 * TODO(wastage formula): Wastage is typed in by hand for now. When the factory
 * decides how wastage should be calculated, implement it here and return a number.
 * `rows` are the visible colour rows (with used/cost/metres filled in) and
 * `totals` has totalMetres / totalCost / costPerMetre. Returning null keeps the
 * manual input. Once this returns a number, the form shows it as auto-calculated.
 */
function computeWastage(rows, totals) { // eslint-disable-line no-unused-vars
  return null;
}

/** Full sheet maths for an entry object. Mutates and returns it. */
function calcEntry(entry) {
  let totalCost = null;
  let totalMetres = null;
  entry.rows = entry.rows.slice(0, entry.numColours);
  for (const row of entry.rows) {
    const { used, cost } = calcRow(row);
    row.used = used;
    row.cost = cost;
    if (cost !== null) totalCost = r2((totalCost ?? 0) + cost);
    const m = num(row.metres);
    if (m !== null) totalMetres = r2((totalMetres ?? 0) + m);
  }
  entry.totalCost = totalCost;
  entry.totalMetres = totalMetres;
  entry.costPerMetre = totalCost !== null && totalMetres ? r2(totalCost / totalMetres) : null;
  const autoWastage = computeWastage(entry.rows, entry);
  if (autoWastage !== null) entry.wastage = autoWastage;
  return entry;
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

/* ===================================================================
 * Navigation
 * =================================================================== */
function show(screenId) {
  $$('.screen').forEach(s => s.classList.toggle('active', s.id === screenId));
  window.scrollTo(0, 0);
}

/* ===================================================================
 * List screen
 * =================================================================== */
async function renderList() {
  const entries = await db.all();
  entries.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  const list = $('#entry-list');
  list.innerHTML = '';
  $('#empty-msg').classList.toggle('hidden', entries.length > 0);

  for (const e of entries) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'entry';
    const badge = e.status === 'synced'
      ? '<span class="badge synced">✓ Synced</span>'
      : e.lastError
        ? '<span class="badge error">⚠ Pending sync</span>'
        : '<span class="badge pending">⏳ Pending sync</span>';
    btn.innerHTML = `
      ${e.photo ? `<img src="${e.photo}" alt="">` : '<span class="noimg">📷</span>'}
      <div class="info">
        <div class="title">${escapeHTML(e.productType || '—')}${e.designNo ? ' · D-' + escapeHTML(e.designNo) : ''}</div>
        <div class="meta">${fmtDate(e.productionDate)}${e.machineNo ? ' · M-' + escapeHTML(e.machineNo) : ''}${e.serialNo ? ' · #' + escapeHTML(e.serialNo) : ''}</div>
        <div class="cost">${money(e.totalCost)}</div>
        ${badge}
        ${e.status !== 'synced' && e.lastError ? `<div class="err">${escapeHTML(e.lastError)}</div>` : ''}
      </div>`;
    btn.addEventListener('click', () => openForm(e.id));
    list.appendChild(btn);
  }
  await renderStatus(entries);
}

async function renderStatus(entries) {
  entries = entries || await db.all();
  const pending = entries.filter(e => e.status !== 'synced').length;
  const online = navigator.onLine;
  const net = $('#net-status');
  net.textContent = online ? '● Online' : '● Offline';
  net.className = 'net ' + (online ? 'online' : 'offline');
  $('#pending-count').textContent = syncing
    ? 'Syncing…'
    : pending ? `${pending} pending sync` : 'All synced ✓';
  $('#btn-sync-now').disabled = syncing || pending === 0;
  $('#setup-notice').classList.toggle('hidden', !!settings.url);
}

/* ===================================================================
 * Entry form
 * =================================================================== */
const form = $('#entry-form');
let editingId = null;      // id of entry being edited, or null for new
let currentPhoto = null;   // data URL
let photoChanged = false;
let currentType = null;
let formDirty = false;

function buildStaticForm() {
  // product type buttons
  const grid = $('#type-grid');
  for (const t of PRODUCT_TYPES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'type-btn';
    b.dataset.type = t.en;
    b.innerHTML = `${escapeHTML(t.en)}<small>${escapeHTML(t.hi)}</small>`;
    b.addEventListener('click', () => { selectType(t.en); markDirty(); });
    grid.appendChild(b);
  }
  // number of colours
  const sel = $('#num-colours');
  for (let i = 1; i <= MAX_COLOURS; i++) {
    const o = document.createElement('option');
    o.value = i; o.textContent = i;
    sel.appendChild(o);
  }
  // colour rows (all 7 built once, hidden as needed)
  const wrap = $('#colour-rows');
  for (let i = 0; i < MAX_COLOURS; i++) {
    const div = document.createElement('div');
    div.className = 'colour-row';
    div.dataset.index = i;
    div.innerHTML = `
      <h3>Weft colour ${i + 1} <small>बाना ${i + 1}</small></h3>
      <label class="field">
        <span>Colour / description <small>बाना</small></span>
        <input type="text" data-f="colour">
      </label>
      <div class="grid2">
        <label class="field">
          <span>Pieces received <small>नग मिला</small></span>
          <input type="text" inputmode="decimal" data-f="received">
        </label>
        <label class="field">
          <span>Pieces left over <small>नग बचा</small></span>
          <input type="text" inputmode="decimal" data-f="leftOver">
        </label>
        <div class="field">
          <span>Pieces used <small>नग लगा · auto</small></span>
          <div class="calc" data-out="used">–</div>
        </div>
        <label class="field">
          <span>Rate <small>दर</small></span>
          <input type="text" inputmode="decimal" data-f="rate">
        </label>
        <div class="field">
          <span>Cost <small>लागत · auto</small></span>
          <div class="calc" data-out="cost">–</div>
        </div>
        <label class="field">
          <span>Metres / Weight <small>मीटर/वजन</small></span>
          <input type="text" inputmode="decimal" data-f="metres">
        </label>
      </div>`;
    wrap.appendChild(div);
  }
  if (computeWastage([], {}) !== null) {
    form.wastage.readOnly = true;
    form.wastage.placeholder = 'Auto';
  }
}

function selectType(type) {
  currentType = type;
  $$('.type-btn').forEach(b => b.classList.toggle('selected', b.dataset.type === type));
}

function setPhoto(dataUrl) {
  currentPhoto = dataUrl;
  const img = $('#photo-preview');
  if (dataUrl) { img.src = dataUrl; img.hidden = false; } else { img.removeAttribute('src'); img.hidden = true; }
  $('#photo-placeholder').hidden = !!dataUrl;
  $('#photo-box').classList.toggle('has-photo', !!dataUrl);
  $('#btn-retake').hidden = !dataUrl;
}

/** Read the form into a plain entry-shaped object (without id/status). */
function readForm() {
  const n = Number(form.numColours.value) || 1;
  const rows = $$('.colour-row').slice(0, n).map(div => {
    const r = {};
    $$('[data-f]', div).forEach(inp => { r[inp.dataset.f] = inp.value.trim(); });
    return r;
  });
  return calcEntry({
    productType: currentType,
    photo: currentPhoto,
    productionDate: form.productionDate.value,
    machineNo: form.machineNo.value.trim(),
    designNo: form.designNo.value.trim(),
    serialNo: form.serialNo.value.trim(),
    numColours: n,
    rows,
    wastage: form.wastage.value.trim(),
  });
}

function fillForm(e) {
  form.reset();
  $$('input.invalid').forEach(i => i.classList.remove('invalid'));
  setPhoto(e.photo || null);
  selectType(e.productType || null);
  form.productionDate.value = e.productionDate || todayISO();
  form.machineNo.value = e.machineNo || '';
  form.designNo.value = e.designNo || '';
  form.serialNo.value = e.serialNo || '';
  form.numColours.value = String(e.numColours || 1);
  form.wastage.value = e.wastage ?? '';
  $$('.colour-row').forEach((div, i) => {
    const r = (e.rows && e.rows[i]) || {};
    $$('[data-f]', div).forEach(inp => { inp.value = r[inp.dataset.f] ?? ''; });
  });
  recalc();
}

/** Live recalculation shown on the form. */
function recalc() {
  const n = Number(form.numColours.value) || 1;
  $$('.colour-row').forEach((div, i) => { div.hidden = i >= n; });
  const e = readForm();
  e.rows.forEach((row, i) => {
    const div = $$('.colour-row')[i];
    const usedEl = $('[data-out="used"]', div);
    usedEl.textContent = fmt(row.used);
    usedEl.classList.toggle('negative', row.used !== null && row.used < 0);
    $('[data-out="cost"]', div).textContent = money(row.cost);
    $$('[data-f]', div).forEach(inp => {
      if (inp.dataset.f === 'colour') return;
      inp.classList.toggle('invalid', inp.value.trim() !== '' && num(inp.value) === null);
    });
  });
  $('#out-total-metres').textContent = fmt(e.totalMetres);
  $('#out-total-cost').textContent = money(e.totalCost);
  $('#out-cost-per-metre').textContent = money(e.costPerMetre);
  if (form.wastage.readOnly) form.wastage.value = e.wastage ?? '';
  return e;
}

function markDirty() {
  formDirty = true;
  saveDraftSoon();
}

/* Drafts: an unsaved new entry is kept in IndexedDB so nothing is lost if the
 * phone kills the app (this can happen on iPhone after using the camera). */
let draftTimer;
function saveDraftSoon() {
  if (editingId) return; // drafts only for new entries
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    db.setMeta('draft', { ...readForm(), photo: currentPhoto, savedAt: Date.now() }).catch(console.error);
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

  if (editingId) {
    const e = await db.get(editingId);
    if (!e) { toast('Entry not found'); return; }
    fillForm(e);
    $('#form-title').textContent = 'Edit Entry';
    $('#btn-delete').hidden = false;
  } else {
    const draft = await db.getMeta('draft');
    if (draft) {
      fillForm(draft);
      $('#draft-notice').classList.remove('hidden');
      formDirty = true;
    } else {
      fillForm({ productionDate: todayISO(), numColours: 1 });
    }
    $('#form-title').textContent = 'New Entry';
    $('#btn-delete').hidden = true;
  }
  show('screen-form');
}

function validate(e) {
  const problems = [];
  if (!e.photo) problems.push('Take a photo (फोटो लें)');
  if (!e.productType) problems.push('Pick the product type');
  if (!e.productionDate) problems.push('Enter the production date');
  if ($$('.colour-row:not([hidden]) input.invalid').length) problems.push('Some numbers are not valid (marked red)');
  return problems;
}

async function saveForm(ev) {
  ev.preventDefault();
  const data = readForm();
  const problems = validate(data);
  const errEl = $('#form-error');
  if (problems.length) {
    errEl.innerHTML = problems.map(escapeHTML).join('<br>');
    errEl.classList.remove('hidden');
    errEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  errEl.classList.add('hidden');

  const now = new Date().toISOString();
  let entry;
  if (editingId) {
    const old = await db.get(editingId);
    entry = {
      ...old, ...data,
      photoVersion: (old.photoVersion || 1) + (photoChanged ? 1 : 0),
      updatedAt: now,
      status: 'pending',
      lastError: null,
    };
  } else {
    entry = {
      id: uuid(),
      ...data,
      photoVersion: 1,
      enteredBy: settings.staffName,
      createdAt: now,
      updatedAt: now,
      status: 'pending',
      lastError: null,
    };
  }
  await db.put(entry);
  if (!editingId) await clearDraft();
  formDirty = false;
  toast('Saved on phone ✓  फोन में सेव हुआ');
  show('screen-list');
  await renderList();
  syncAll();
}

async function deleteEntry() {
  const e = await db.get(editingId);
  if (!e) return;
  const msg = e.status === 'synced'
    ? 'Delete this entry from this phone?\n\nIt will stay in the Google Sheet.'
    : '⚠ This entry has NOT been synced to Google Sheet yet.\n\nDeleting it will lose it forever. Delete anyway?';
  if (!confirm(msg)) return;
  await db.del(editingId);
  formDirty = false;
  show('screen-list');
  renderList();
  toast('Deleted from phone');
}

function leaveForm() {
  if (formDirty && editingId && !confirm('Discard your changes?')) return;
  // For new entries the draft is kept automatically, so no prompt needed.
  show('screen-list');
  renderList();
}

/* ===================================================================
 * Sync to Google Apps Script
 * =================================================================== */
let syncing = false;
let retryTimer = null;

/** Shape sent to the server. Strips the data-URL header off the photo. */
function toPayload(e) {
  const photoBase64 = e.photo ? e.photo.slice(e.photo.indexOf(',') + 1) : '';
  return {
    secret: settings.secret,
    id: e.id,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    enteredBy: e.enteredBy || settings.staffName,
    productType: e.productType,
    productionDate: e.productionDate,
    machineNo: e.machineNo,
    designNo: e.designNo,
    serialNo: e.serialNo,
    numColours: e.numColours,
    rows: e.rows.map(r => ({
      colour: r.colour, received: num(r.received), leftOver: num(r.leftOver), used: r.used,
      rate: num(r.rate), cost: r.cost, metres: num(r.metres),
    })),
    totalMetres: e.totalMetres,
    totalCost: e.totalCost,
    costPerMetre: e.costPerMetre,
    wastage: num(e.wastage) ?? (e.wastage || ''),
    photoVersion: e.photoVersion || 1,
    photoBase64,
    appVersion: APP_VERSION,
  };
}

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

async function syncAll() {
  if (syncing) return;
  const url = settings.url;
  if (!url || !navigator.onLine) { renderStatus(); scheduleRetry(); return; }

  syncing = true;
  renderStatus();
  let okCount = 0;
  try {
    const pending = (await db.all())
      .filter(e => e.status !== 'synced')
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));

    for (const e of pending) {
      let resp;
      try {
        resp = await postJSON(url, toPayload(e));
        if (!resp || !resp.ok) throw new Error(resp && resp.error ? resp.error : 'Unknown server error');
      } catch (err) {
        const latest = await db.get(e.id);
        if (latest) { latest.lastError = err.message; await db.put(latest); }
        if (/connection|Timed out/.test(err.message)) break; // network down: stop, retry later
        continue; // server rejected this one: try the others
      }
      // Only mark synced if the entry wasn't edited while we were uploading.
      const latest = await db.get(e.id);
      if (latest && latest.updatedAt === e.updatedAt) {
        latest.status = 'synced';
        latest.syncedAt = new Date().toISOString();
        latest.lastError = null;
        latest.sheetRow = resp.row;
        latest.photoUrl = resp.photoUrl;
        await db.put(latest);
      }
      okCount++;
    }
  } catch (err) {
    console.error(err);
  } finally {
    syncing = false;
  }
  if (okCount) toast(`Synced ${okCount} ${okCount === 1 ? 'entry' : 'entries'} to Google Sheet ✓`);
  if ($('#screen-list').classList.contains('active')) await renderList(); else await renderStatus();
  scheduleRetry();
}

/** Keep retrying every 30 s while anything is pending. */
async function scheduleRetry() {
  clearTimeout(retryTimer);
  const pending = (await db.all()).some(e => e.status !== 'synced');
  if (pending) retryTimer = setTimeout(syncAll, SYNC_RETRY_MS);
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
  const all = await db.all();
  let info = `${all.length} entries on this phone.`;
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
    const resp = await postJSON(settings.url, { secret: settings.secret, action: 'ping' });
    if (resp.ok) { out.textContent = `✓ Connected to "${resp.sheetName || 'Google Sheet'}"`; out.classList.add('ok'); }
    else { out.textContent = '✗ ' + (resp.error || 'Failed'); out.classList.add('bad'); }
  } catch (err) {
    out.textContent = '✗ ' + err.message;
    out.classList.add('bad');
  }
}

async function exportBackup() {
  const all = await db.all();
  const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), entries: all }, null, 1)], { type: 'application/json' });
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
  $('#btn-sync-now').addEventListener('click', () => { syncAll(); });

  // form
  form.addEventListener('submit', saveForm);
  form.addEventListener('input', () => { recalc(); markDirty(); });
  form.addEventListener('change', () => { recalc(); markDirty(); });
  $('#btn-form-back').addEventListener('click', leaveForm);
  $('#btn-delete').addEventListener('click', deleteEntry);
  $('#btn-discard-draft').addEventListener('click', async () => {
    await clearDraft();
    fillForm({ productionDate: todayISO(), numColours: 1 });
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
      setPhoto(await compressPhoto(file));
      photoChanged = true;
      markDirty();
    } catch (err) {
      toast('Could not use that photo. Try again.');
    }
  });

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

  renderList().then(syncAll);
}

init();
