// editor.js — the multi-page design editor (Fabric.js), autosave to IndexedDB,
// layers, history, zoom, export PNG/JPG/PDF. Plain ES module, no build step.
import {
  getProject, updateProject, getPage, openDB, savePage, addPage, deletePage,
  duplicatePage, movePage, refreshProjectSize,
} from './db.js';
import { t, toggleLang, getLang, applyLang } from './i18n.js';
import { pickPdfPages } from './pdf-import.js';
import { renderPageImage, parseRanges, ensurePdfjs } from './pdfutil.js';
import { initAI } from './ai-tools.js';
import { renderEquationPng, equationDialog, tableDialog, tableDataDialog, chartDialog, makeExtraShape } from './insert-tools.js';
import { shape3dDialog } from './shapes3d.js';

const $ = (sel) => document.querySelector(sel);
// A colour from app.css, so the canvas handles follow the theme instead of a copy of it.
function brandColor(name, fallback) {
  try {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
  } catch (error) { return fallback; }
}
const PERSIST_PROPS = ['name', 'locked', '_adj', '_assetId', '_origAsset', '_latex', '_table', '_chart', 'link', '_icon', '_frameCut', '_style', '_heading', '_toc', '_master', '_wrap', '_wrapOrig', '_3d', '_chem', '_wordGap'];
const MM = 96 / 25.4;

const projectId = new URLSearchParams(location.search).get('project');
let project = null;
let pages = [];
let currentPage = null;
let canvas = null;
let zoom = 1;
let tool = 'select';
let saving = false;
let savingPromise = null;
let saveQueued = false;
let saveTimer = null;
let history = [];
let historyIndex = -1;
let loadingState = false;
let erasing = false;
let frameCut = false;
let naming = { counters: {} };

// ---------- image assets ----------
// Every image is stored once in the IndexedDB `assets` store and referenced by id
// (`asset:<id>`), so page records and undo snapshots stay a few KB instead of
// carrying the same base64 image dozens of times.
const ASSET_PREFIX = 'asset:';
const BLANK_PX = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const ASSET_CACHE_MAX = 8;
const assetCache = new Map();
const sessionAssets = new Set();
const sessionAssetAt = new Map();
let assetWrites = Promise.resolve();
let serializeAssets = true;
let newAssetBytes = 0;
let assetsDirty = false;
let assetGcTimer = null;

function assetIdFor(text) {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 16777619) >>> 0;
    b = Math.imul(b + code, 2654435761) >>> 0;
  }
  return 'a-' + a.toString(36) + '-' + b.toString(36) + '-' + text.length.toString(36);
}

function rememberAsset(id, dataUrl) {
  if (assetCache.has(id)) assetCache.delete(id);
  assetCache.set(id, dataUrl);
  while (assetCache.size > ASSET_CACHE_MAX) assetCache.delete(assetCache.keys().next().value);
}

function idbOnce(db, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function queueAsset(dataUrl) {
  const id = assetIdFor(dataUrl);
  if (assetCache.has(id)) return id;
  rememberAsset(id, dataUrl);
  sessionAssets.add(id);
  sessionAssetAt.set(id, Date.now());
  assetWrites = assetWrites.then(async () => {
    const db = await openDB();
    const found = await idbOnce(db, 'assets', 'readonly', (store) => store.get(id));
    if (found) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction('assets', 'readwrite');
      tx.objectStore('assets').put({ id, projectId, projectIds: [projectId], dataUrl, createdAt: Date.now() });
      tx.oncomplete = () => { newAssetBytes += dataUrl.length; resolve(); };
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }).catch(() => {});
  return id;
}

async function assetUrl(id) {
  if (assetCache.has(id)) return assetCache.get(id);
  try {
    const db = await openDB();
    const row = await idbOnce(db, 'assets', 'readonly', (store) => store.get(id));
    if (!row || !row.dataUrl) return null;
    rememberAsset(id, row.dataUrl);
    return row.dataUrl;
  } catch (error) {
    return null;
  }
}

function assetRef(id) { return ASSET_PREFIX + id; }

function assetIdOf(value) {
  return typeof value === 'string' && value.indexOf(ASSET_PREFIX) === 0 ? value.slice(ASSET_PREFIX.length) : null;
}

async function resolveSrc(value) {
  const id = assetIdOf(value);
  if (id) return assetUrl(id);
  return typeof value === 'string' && value ? value : null;
}

// Images serialize as `asset:<id>`. Anything still holding a data URL (old pages,
// AI images, pasted objects) is moved into the assets store on its first serialize.
function patchImageSerialization() {
  const original = fabric.Image.prototype.toObject;
  fabric.Image.prototype.toObject = function (extra) {
    const out = original.call(this, extra);
    delete out._origSrc;
    if (!serializeAssets) return out;
    if (!this._origAsset && typeof this._origSrc === 'string') this._origAsset = queueAsset(this._origSrc);
    // The pixels under the object can be replaced (crop, restore, mask bake). The saved
    // id has to follow the pixels that are actually on screen, otherwise the page reopens
    // with a different picture — the old one, or the whole picture squeezed into the
    // cropped frame.
    if (this.__pixelsSrc && this._assetIdFor !== this.__pixelsSrc) {
      this._assetId = queueAsset(this.__pixelsSrc);
      this._assetIdFor = this.__pixelsSrc;
    }
    if (!this._assetId && !this._missingAsset) {
      const source = out.src;
      if (typeof source === 'string' && source.indexOf('data:') === 0) this._assetId = queueAsset(source);
    }
    if (this._assetId) out.src = assetRef(this._assetId);
    return out;
  };
}

// Swaps the picture inside an existing object (crop, restore the original) and marks the
// asset id as stale, so the next save stores the picture that is really there.
function replaceImagePixels(obj, element, src) {
  obj.setElement(element);
  obj.__pixelsSrc = typeof src === 'string' && src.indexOf('data:') === 0 ? src : null;
  obj._assetId = null;
  obj._assetIdFor = null;
  obj._missingAsset = false;
  obj.dirty = true;
}

async function hydrateAssets(data) {
  const jobs = [];
  const walk = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj.objects)) obj.objects.forEach(walk);
    const id = assetIdOf(obj.src);
    if (id) {
      if (!obj._assetId) obj._assetId = id;
      jobs.push(assetUrl(id).then((url) => {
        if (url) { obj.src = url; obj._missingAsset = false; return; }
        // The picture itself is gone from this device. Keep the reference untouched so a
        // later save never overwrites it with a blank pixel.
        obj._missingAsset = true;
        if (!obj.src || obj.src === BLANK_PX) obj.src = BLANK_PX;
        missingAssetCount += 1;
      }));
    }
  };
  walk(data.backgroundImage);
  walk(data.overlayImage);
  if (Array.isArray(data.objects)) data.objects.forEach(walk);
  if (jobs.length) await Promise.all(jobs);
  return data;
}

let missingAssetCount = 0;
let missingAssetWarned = false;

function warnMissingAssets() {
  if (!missingAssetCount || missingAssetWarned) return;
  missingAssetWarned = true;
  toast(L('فيه صورة في الصفحة مش موجودة على الجهاز، فهتظهر فاضية. متشالش ولا تتحفظ عليها — ارفعيها تاني أو رجّعي نسخة احتياطية.',
    'A picture on this page is missing from this device, so it shows blank. Do not save over it — upload it again or restore a backup.'), true);
}

// Page list without the heavy fields (json + background): opening a book reads only
// the page being edited, not every page in it.
async function getPageList(pid) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const list = [];
    const req = db.transaction('pages', 'readonly').objectStore('pages').index('projectId').openCursor(IDBKeyRange.only(pid));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) { resolve(list.sort((a, b) => a.index - b.index)); return; }
      const row = cursor.value;
      const summary = Object.assign({}, row);
      summary.hasContent = Boolean(row.json);
      delete summary.json;
      delete summary.background;
      list.push(summary);
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

async function getFullPage(id) {
  const db = await openDB();
  return idbOnce(db, 'pages', 'readonly', (store) => store.get(id));
}

// An image deleted from a page would otherwise stay in the assets store forever.
// Only images created in this session are cleaned, so another tab or an older page
// can never lose one.
const ASSET_PATTERN = /asset:(a-[0-9a-z]+-[0-9a-z]+-[0-9a-z]+)/g;
// The picture a crop was made from is kept under _origAsset so "استرجاع الأصل" still works
// after a reload; it is a bare id, so it needs its own pattern.
const ORIG_ASSET_PATTERN = /"_origAsset":"(a-[0-9a-z]+-[0-9a-z]+-[0-9a-z]+)"/g;

function scanAssetRefs(text, into) {
  let match = ASSET_PATTERN.exec(text);
  while (match) { into.add(match[1]); match = ASSET_PATTERN.exec(text); }
  match = ORIG_ASSET_PATTERN.exec(text);
  while (match) { into.add(match[1]); match = ORIG_ASSET_PATTERN.exec(text); }
}

function scheduleAssetCleanup() {
  assetsDirty = true;
  clearTimeout(assetGcTimer);
  assetGcTimer = setTimeout(cleanUnusedAssets, 15000);
}

async function cleanUnusedAssets() {
  if (!assetsDirty || !sessionAssets.size) return;
  // Never tidy up while a save is in flight: the page being written may still be holding
  // a picture that only exists in this session.
  if (savingPromise) { clearTimeout(assetGcTimer); assetGcTimer = setTimeout(cleanUnusedAssets, 15000); return; }
  assetsDirty = false;
  try {
    const used = new Set();
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const req = db.transaction('pages', 'readonly').objectStore('pages').index('projectId').openCursor(IDBKeyRange.only(projectId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) { resolve(); return; }
        const row = cursor.value;
        scanAssetRefs(String(row.json || '') + ' ' + String(row.background || ''), used);
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
    // The master page and the undo steps hold pictures too.
    scanAssetRefs(String(masterData().json || ''), used);
    history.forEach((step) => scanAssetRefs(String(step || ''), used));
    if (canvas) scanAssetRefs(JSON.stringify(canvas.toJSON(PERSIST_PROPS)), used);
    // A picture added a moment ago may not be in any saved page yet; give it two minutes.
    const unused = [];
    sessionAssets.forEach((id) => {
      if (used.has(id)) return;
      if (Date.now() - (sessionAssetAt.get(id) || 0) < 120000) return;
      unused.push(id);
    });
    if (!unused.length) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction('assets', 'readwrite');
      unused.forEach((id) => tx.objectStore('assets').delete(id));
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    unused.forEach((id) => { assetCache.delete(id); sessionAssets.delete(id); sessionAssetAt.delete(id); });
  } catch (error) { /* never block the editor */ }
}

// ---------- small UI helpers ----------

let toastTimer = null;
function toast(message, isError) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('toast-error', Boolean(isError));
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

// A phone picture is 12 megapixels: 48 MB of pixels held for as long as the page is open,
// and a tablet cannot keep a page full of them. Anything with a side longer than this is
// scaled down once, on the way in. Nothing smaller is ever touched, and a PNG stays a PNG
// so a transparent picture is never flattened onto a white box.
const MAX_IMAGE_SIDE = 2000;
let capNoticeShown = false;
function capImageSize(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const long = Math.max(w, h);
      if (!long || long <= MAX_IMAGE_SIDE) { resolve({ url: dataUrl, width: w, height: h, scaled: false }); return; }
      const k = MAX_IMAGE_SIDE / long;
      const nw = Math.max(1, Math.round(w * k));
      const nh = Math.max(1, Math.round(h * k));
      try {
        const cv = document.createElement('canvas');
        cv.width = nw;
        cv.height = nh;
        const ctx = cv.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, nw, nh);
        const keepPng = /^data:image\/(png|webp|gif|svg)/i.test(dataUrl);
        const out = keepPng ? cv.toDataURL('image/png') : cv.toDataURL('image/jpeg', 0.92);
        resolve({ url: out, width: nw, height: nh, scaled: true, from: long });
      } catch (error) {
        // A canvas that cannot be built is no reason to lose the picture: keep the original.
        resolve({ url: dataUrl, width: w, height: h, scaled: false });
      }
    };
    img.onerror = () => resolve({ url: dataUrl, width: 0, height: 0, scaled: false });
    img.src = dataUrl;
  });
}

// One small message instead of a dead page. An uncaught error inside a heavy action made
// gate.js replace the whole editor with an error card; everything that can fail on a tablet
// goes through here instead, so the page and its work stay open.
let softBusy = 0;
function softRun(fn, message) {
  return async (...args) => {
    softBusy += 1;
    window.__glorityBusy = true;
    try {
      return await fn(...args);
    } catch (error) {
      console.error(error);
      toast(message || L('حصلت مشكلة، جرّبي تاني', 'Something went wrong, please try again'), true);
      return undefined;
    } finally {
      softBusy -= 1;
      if (!softBusy) window.__glorityBusy = false;
    }
  };
}

function confirmDialog(title, text) {
  return new Promise((resolve) => {
    $('#confirm-title').textContent = title;
    $('#confirm-text').textContent = text;
    $('#dialog-confirm').hidden = false;
    const ok = $('#confirm-ok');
    const cancel = $('#confirm-cancel');
    const done = (v) => { $('#dialog-confirm').hidden = true; ok.onclick = cancel.onclick = null; resolve(v); };
    ok.onclick = () => done(true);
    cancel.onclick = () => done(false);
  });
}

function promptDialog(title, initial) {
  return new Promise((resolve) => {
    $('#prompt-title').textContent = title;
    const input = $('#prompt-input');
    input.value = initial || '';
    $('#dialog-prompt').hidden = false;
    setTimeout(() => input.focus(), 50);
    const ok = $('#prompt-ok');
    const cancel = $('#prompt-cancel');
    const done = (v) => { $('#dialog-prompt').hidden = true; ok.onclick = cancel.onclick = input.onkeydown = null; resolve(v); };
    ok.onclick = () => done(input.value.trim() || null);
    cancel.onclick = () => done(null);
    input.onkeydown = (e) => { if (e.key === 'Enter') done(input.value.trim() || null); };
  });
}

let openMenu = null;
function closeMenu() { if (openMenu) { openMenu.remove(); openMenu = null; } }
document.addEventListener('click', (e) => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); });
function showMenu(anchorRect, items) {
  closeMenu();
  const menu = document.createElement('div');
  menu.className = 'menu-pop';
  items.forEach((item) => {
    const btn = document.createElement('button');
    btn.textContent = item.label;
    if (item.danger) btn.classList.add('menu-danger');
    btn.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); item.onClick(); });
    menu.appendChild(btn);
  });
  document.body.appendChild(menu);
  menu.style.top = Math.min(window.innerHeight - items.length * 48 - 20, anchorRect.bottom + 6) + 'px';
  menu.style.left = Math.max(8, Math.min(window.innerWidth - 208, anchorRect.left - 100)) + 'px';
  openMenu = menu;
}

// ---------- theme / language ----------

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('es-theme', theme);
}
applyTheme(localStorage.getItem('es-theme') || 'light');

// ---------- canvas setup ----------

function pagePx() {
  return { w: Math.round(project.widthMm * MM), h: Math.round(project.heightMm * MM) };
}

function applyZoom() {
  canvas.setZoom(zoom);
  syncPageOverflow();
  canvas.requestRenderAll();
  $('#zoom-label').textContent = Math.round(zoom * 100) + '%';
}

// ---------- what runs past the bottom of the page ----------
// The canvas used to be exactly the page, so a text box that grew past the bottom kept
// growing where nobody could see it: the words were still there, but the page edge cut
// them off on screen and she could not read or edit what she was typing. The work area
// now grows under the page while something sticks out, so the rest of the text stays
// visible and editable; the part outside the page is tinted and marked with a dashed
// line at the page edge, and a note says it will not print. Export and the page
// thumbnail still take the page rectangle only.
const OVERFLOW_MAX = 2000;
let overflowPx = 0;
let overflowRect = null;
let overflowTimer = null;

function pageOverflowPx() {
  if (!canvas) return 0;
  const { h } = pagePx();
  let bottom = 0;
  canvas.getObjects().forEach((o) => {
    if (!o || o._bleed || o._master || o.visible === false) return;
    const r = o.getBoundingRect(true, true);
    if (r.top + r.height > bottom) bottom = r.top + r.height;
  });
  return Math.min(OVERFLOW_MAX, Math.max(0, Math.ceil(bottom - h)));
}

function syncPageOverflow() {
  if (!canvas) return;
  const { w, h } = pagePx();
  const need = pageOverflowPx();
  if (need) {
    if (!overflowRect) {
      overflowRect = new fabric.Rect({
        left: 0, top: h + 1, width: w, height: need + 1,
        fill: '#e7dbf9', stroke: '#9d7ed6', strokeWidth: 2, strokeDashArray: [12, 8],
        selectable: false, evented: false, hoverCursor: 'default',
        excludeFromExport: true, objectCaching: false,
      });
      overflowRect._bleed = true;
      overflowRect.name = '__overflow';
      canvas.insertAt(overflowRect, 0);
    }
    overflowRect.set({ top: h + 1, width: w, height: need + 1 });
    overflowRect.setCoords();
  } else if (overflowRect) {
    canvas.remove(overflowRect);
    overflowRect = null;
  }
  overflowPx = need;
  const nextWidth = Math.round(w * zoom);
  const nextHeight = Math.round((h + need) * zoom);
  if (canvas.getWidth() !== nextWidth || canvas.getHeight() !== nextHeight) {
    canvas.setDimensions({ width: nextWidth, height: nextHeight });
    // the taller canvas only takes effect on the next frame; scroll after it lands
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(revealEditingLine);
  }
  updateOverflowNote();
}

function schedulePageOverflow() {
  if (overflowTimer) clearTimeout(overflowTimer);
  overflowTimer = setTimeout(() => { overflowTimer = null; syncPageOverflow(); }, 120);
}

function warnTextOffPage(obj) {
  if (!obj || (obj.type !== 'textbox' && obj.type !== 'i-text')) return;
  const { h } = pagePx();
  const r = obj.getBoundingRect(true, true);
  const outside = r.top + r.height > h + 0.5;
  if (outside && !obj._offPageWarned) {
    obj._offPageWarned = true;
    toast(L('النص كمّل تحت الصفحة — الجزء اللي بعد الخط المتقطع مش هيتطبع',
      'The text now runs past the page — what is below the dashed line will not print'));
  } else if (!outside) {
    obj._offPageWarned = false;
  }
}

function updateOverflowNote() {
  const panel = $('#panel-props');
  if (!panel) return;
  let note = document.getElementById('page-overflow-note');
  if (!overflowPx) {
    if (note) note.remove();
    return;
  }
  if (!note) {
    note = document.createElement('div');
    note.id = 'page-overflow-note';
    note.className = 'overflow-note';
    panel.insertBefore(note, panel.firstChild);
  }
  const text = L('فيه جزء من العنصر طالع تحت الصفحة. الجزء اللي بعد الخط المتقطع هيتقص في التصدير — كملي كتابتك عادي، وبعدين صغّري الخط أو حرّكي العنصر لفوق.',
    'Part of this element runs past the page. What is below the dashed line is cut in the export — keep typing, then lower the font size or move the element up.');
  if (note.textContent !== text) note.textContent = text;
}

// While typing, keep the line being written in view instead of letting it slide under
// the pages bar.
function revealEditingLine() {
  const area = $('#canvas-area');
  const obj = canvas && canvas.getActiveObject();
  if (!area || !obj || !obj.isEditing || !overflowPx) return;
  const r = obj.getBoundingRect(true, true);
  const stage = $('.canvas-stage');
  const padTop = stage ? parseFloat(getComputedStyle(stage).paddingTop) || 0 : 0;
  const bottomOnScreen = padTop + (r.top + r.height) * zoom;
  const visibleTo = area.scrollTop + area.clientHeight - 24;
  if (bottomOnScreen > visibleTo) {
    area.scrollTop = Math.min(bottomOnScreen - area.clientHeight + 96, area.scrollHeight - area.clientHeight);
  }
}

function fitZoom() {
  const area = $('#canvas-area');
  const { w, h } = pagePx();
  zoom = Math.min((area.clientWidth - 60) / w, (area.clientHeight - 60) / h, 2);
  zoom = Math.max(0.15, zoom);
  applyZoom();
}

$('#btn-zoom-in').addEventListener('click', () => { zoom = Math.min(4, zoom * 1.2); applyZoom(); });
$('#btn-zoom-out').addEventListener('click', () => { zoom = Math.max(0.15, zoom / 1.2); applyZoom(); });

// ---------- naming / layers ----------

function baseName(obj) {
  if (obj.name) return obj.name;
  const kind = obj.type === 'i-text' || obj.type === 'textbox' ? 'objectText'
    : obj.type === 'path' ? 'objectDrawing'
    : obj.type === 'group' || obj.type === 'activeSelection' ? 'objectGroup'
    : obj.type === 'image' ? 'objectImage' : 'objectShape';
  naming.counters[kind] = (naming.counters[kind] || 0) + 1;
  obj.name = t(kind) + ' ' + naming.counters[kind];
  return obj.name;
}

// ---------- history ----------

// What a page owns. Master-page objects are drawn on every page but belong to the
// project, so they are never written into a page's own record.
function canvasJSON() {
  const data = canvas.toJSON(PERSIST_PROPS);
  if (Array.isArray(data.objects)) data.objects = data.objects.filter((o) => !o._master && !o._bleed);
  return JSON.stringify(data);
}

function pushHistory() {
  if (loadingState || !currentPage) return;
  const json = canvasJSON();
  if (history[historyIndex] === json) return;
  history = history.slice(0, historyIndex + 1);
  history.push(json);
  trimHistory();
  historyIndex = history.length - 1;
  scheduleSave();
}

// Undo steps are capped by total size (20 MB) instead of a fixed count, so pages
// with big images cannot fill the tablet's memory with snapshots.
const HISTORY_MAX_BYTES = 20 * 1024 * 1024;
const HISTORY_MAX_STEPS = 80;

function trimHistory() {
  let total = 0;
  let keepFrom = history.length - 1;
  for (let i = history.length - 1; i >= 0; i--) {
    total += history[i].length;
    if (total > HISTORY_MAX_BYTES || history.length - i > HISTORY_MAX_STEPS) break;
    keepFrom = i;
  }
  if (keepFrom > 0) {
    history = history.slice(keepFrom);
    historyIndex = Math.max(0, historyIndex - keepFrom);
  }
}

async function restoreHistory(json) {
  if (loadingState) return;
  loadingState = true;
  try {
    const data = await hydrateAssets(JSON.parse(json));
    await new Promise((resolve) => {
      canvas.loadFromJSON(data, () => {
        canvas.getObjects().forEach((o) => { if (o.locked) lockObject(o, true); });
        if (currentPage) applyMasterTo(canvas, currentPage);
        canvas.renderAll();
        resolve();
      });
    });
  } catch (error) {
    toast('تعذر الرجوع للخطوة السابقة. جربي تحديث الصفحة.', true);
  } finally {
    loadingState = false;
    syncLayers();
    syncProps();
  }
}

function undo() {
  if (historyIndex <= 0 || loadingState) return;
  historyIndex -= 1;
  restoreHistory(history[historyIndex]);
}
function redo() {
  if (historyIndex >= history.length - 1 || loadingState) return;
  historyIndex += 1;
  restoreHistory(history[historyIndex]);
}
$('#btn-undo').addEventListener('click', undo);
$('#btn-redo').addEventListener('click', redo);
document.addEventListener('keydown', (e) => {
  const editing = document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
  const inText = canvas && canvas.getActiveObject() && canvas.getActiveObject().isEditing;
  if (editing || inText) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
  if ((e.key === 'Delete' || e.key === 'Backspace') && canvas.getActiveObject()) { e.preventDefault(); deleteActive(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') { copyActive(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') { pasteClipboard(); }
});

// ---------- save ----------

function setSaveState(state) {
  const el = $('#save-status');
  el.classList.toggle('error', state === 'error');
  el.textContent = state === 'saving' ? t('saving') : state === 'error' ? t('saveFailed') : t('saved');
}

function scheduleSave() {
  setSaveState('saving');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 800);
}

const THUMB_INTERVAL = 8000;
let lastThumbAt = 0;
let projectBytes = 0;

function byteLen(value) {
  if (value == null) return 0;
  if (typeof value === 'string') return value.length;
  try { return JSON.stringify(value).length; } catch (error) { return 0; }
}

function pageBytes(page) {
  return page ? byteLen(page.json) + byteLen(page.thumb) + byteLen(page.background) : 0;
}

function pageThumb() {
  try {
    // the work area can be taller than the page: take the page rectangle only, in canvas
    // pixels (fabric crops by width * multiplier and scales by zoom * multiplier)
    const { w, h } = pagePx();
    return canvas.toDataURL({ format: 'jpeg', quality: 0.45, multiplier: 0.12 / zoom, left: 0, top: 0, width: w * zoom, height: h * zoom });
  } catch (error) {
    return null;
  }
}

// A full PDF page image is several MB; the pages bar only needs a small thumbnail.
function smallThumb(dataUrl, maxW) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, (maxW || 180) / img.width);
        const off = document.createElement('canvas');
        off.width = Math.max(1, Math.round(img.width * scale));
        off.height = Math.max(1, Math.round(img.height * scale));
        off.getContext('2d').drawImage(img, 0, 0, off.width, off.height);
        resolve(off.toDataURL('image/jpeg', 0.6));
      } catch (error) { resolve(dataUrl); }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

// Saving writes one page and adjusts the project size by that page's delta: it no
// longer reads every page of the book, and the thumbnail refreshes at most every 8s.
// The page and its content are captured in one go, before any waiting, and the write
// always lands on that page. Before, the function read `currentPage` and the live canvas
// again after every await: switching page during a save wrote the new (still empty) canvas
// over the old page and lost whatever had just been added.
async function saveNow() {
  if (!currentPage) return;
  // While the master page is being edited the canvas holds the master, not the page
  // behind it: saving it as the page used to replace the page with the master's content.
  if (masterMode) {
    if (savingPromise) {
      saveQueued = true;
      try { await savingPromise; } catch (error) { /* reported below */ }
      if (saveQueued) { saveQueued = false; return saveNow(); }
      return;
    }
    const masterJson = canvasJSON();
    setSaveState('saving');
    savingPromise = (async () => {
      await assetWrites;
      await saveMaster({ json: masterJson });
      setSaveState('saved');
    })();
    try {
      await savingPromise;
    } catch (error) {
      setSaveState('error');
      toast(t('saveFailed'), true);
    } finally {
      savingPromise = null;
    }
    return;
  }
  if (savingPromise) {
    saveQueued = true;
    try { await savingPromise; } catch (error) { /* reported by the save that owns it */ }
    if (!savingPromise && saveQueued) { saveQueued = false; return saveNow(); }
    return;
  }
  const page = currentPage;
  const json = canvasJSON();
  saving = true;
  setSaveState('saving');
  savingPromise = (async () => {
    await assetWrites;
    const before = pageBytes(page);
    page.json = json;
    if (typeof page.background === 'string' && page.background.indexOf('data:') === 0) {
      page.background = assetRef(queueAsset(page.background));
      await assetWrites;
    }
    let thumb = null;
    if (!page.thumb || Date.now() - lastThumbAt > THUMB_INTERVAL) {
      thumb = currentPage && currentPage.id === page.id ? pageThumb() : null;
      lastThumbAt = Date.now();
    }
    if (thumb) page.thumb = thumb;
    await savePage(page);
    const summary = pages.find((p) => p.id === page.id);
    if (summary) { summary.thumb = page.thumb; summary.hasContent = true; }
    projectBytes = Math.max(0, projectBytes - before + pageBytes(page) + newAssetBytes);
    newAssetBytes = 0;
    const patch = { sizeBytes: projectBytes, pageCount: pages.length };
    if (thumb) patch.thumb = thumb;
    const updated = await updateProject(projectId, patch);
    if (updated) project = updated;
    setSaveState('saved');
  })();
  try {
    await savingPromise;
  } catch (error) {
    setSaveState('error');
    toast(t('saveFailed'), true);
  } finally {
    savingPromise = null;
    saving = false;
  }
  if (saveQueued) { saveQueued = false; await saveNow(); }
}

// ---------- page loading ----------

async function setPageBackground(page) {
  const src = await resolveSrc(page.background);
  if (!src) { canvas.setBackgroundImage(null, () => {}); return; }
  await new Promise((resolve) => {
    const { w, h } = pagePx();
    fabric.Image.fromURL(src, (img) => {
      canvas.setBackgroundImage(img, () => resolve(), {
        scaleX: w / img.width,
        scaleY: h / img.height,
      });
    }, { crossOrigin: 'anonymous' });
  });
}

// Only the newest load may touch the canvas: two quick taps on the pages bar used to let
// the first page's objects land inside the second one.
let loadToken = 0;

async function loadPage(pageRef) {
  const token = ++loadToken;
  clearTimeout(saveTimer);
  if (currentPage && currentPage.id !== pageRef.id) await saveNow();
  const full = await getFullPage(pageRef.id);
  if (token !== loadToken) return;
  const page = full || pageRef;
  currentPage = page;
  history = [];
  historyIndex = -1;
  loadingState = true;
  naming = { counters: {} };
  canvas.clear();
  canvas.backgroundColor = page.bgColor || '#ffffff';
  await setPageBackground(page);
  const done = () => {
    if (token !== loadToken) return;
    canvas.getObjects().forEach((o) => { baseName(o); if (o.locked) lockObject(o, true); });
    // Text boxes saved before this version broke their lines by grapheme, which is what
    // cut the words. They re-wrap at word boundaries when the page opens, so a page made
    // earlier reads normally too. (Lines imported from a PDF are one line each by design.)
    canvas.getObjects().forEach((o) => {
      if (o.type !== 'textbox' || !o.splitByGrapheme || o.name === 'نص PDF') return;
      o.set('splitByGrapheme', false);
      o.initDimensions();
      o.setCoords();
    });
    // An older frame cut nested each new hole inside the one before it. fabric draws a clip
    // path one level deep, so only the last hole was showing and the earlier ones were lost.
    // They are gathered into one group of holes, which draws all of them.
    canvas.getObjects().forEach((o) => {
      const clip = o && o.clipPath;
      if (!clip || clip.name === '__frameGroup' || !clip.inverted) return;
      const holes = [];
      let node = clip;
      while (node && node.inverted) {
        holes.push(node);
        node = node.clipPath;
      }
      if (!holes.length) return;
      let combined = [];
      holes.forEach((h) => {
        const add = shapeOutlinePath(h);
        if (add) combined = combined.concat(add);
        h.clipPath = null;
      });
      if (!combined.length) return;
      o.clipPath = holePathOf(combined);
      o._frameCut = true;
      o.dirty = true;
    });
    // A text given letter spacing before this version was drawn letter by letter, so its
    // Arabic read as separate letters. The spacing is dropped when the page opens and the
    // word comes back whole; the spacing can be set again on a Latin text.
    canvas.getObjects().forEach((o) => {
      if (!o || (o.type !== 'textbox' && o.type !== 'i-text' && o.type !== 'text')) return;
      if (!Number(o.charSpacing)) return;
      if (!ARABIC_RE.test(String(o.text || ''))) return;
      o.set('charSpacing', 0);
      o.dirty = true;
      o.initDimensions();
      o.setCoords();
    });
    canvas.renderAll();
    loadingState = false;
    pushHistory();
    syncLayers();
    syncProps();
    renderPagesBar();
    applyMasterTo(canvas, page);
    refreshTocs();
    picSweepBroken();
    warnMissingAssets();
    syncPageOverflow();
  };
  if (page.json) {
    try {
      const data = await hydrateAssets(JSON.parse(page.json));
      if (token !== loadToken) return;
      canvas.loadFromJSON(data, done);
    } catch (error) {
      done();
      toast('تعذر تحميل محتوى الصفحة. جربي تحديث الصفحة.', true);
    }
  } else {
    done();
  }
}

// ---------- tools ----------

const DEFAULT_FONT = 'Cairo';

// ---------- line wrapping that keeps Arabic words whole ----------
// A text box could be set to break its lines by grapheme, and that is what cut the
// words: at the end of a line «النَّحْوُ» became «ا» on one line and «لنَّحْوُ» on the next.
// A word split across two lines changes the joined shape of its letters, and a haraka
// left at the start of a line sits on a letter that is no longer there. This breaker
// fills a line with whole words, keeps every haraka on its own letter, and only splits
// a single word that is wider than the box on its own. Nothing is ever dropped, and the
// text keeps flowing in the same box past the bottom of the page.
const wrapLineByGrapheme = fabric.Textbox.prototype._wrapLine;
const SPACE_RUN_RE = /[ \t\r]+/;
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

// One word cut into the pieces that fit the box: every piece starts on a letter (never on
// a haraka) and ends on a whole grapheme, so the pieces join back into the same word.
function wordPieces(obj, word, lineIndex, width, offset) {
  // An Arabic word is never cut in two. The shape of every letter depends on its
  // neighbours, so a word broken across two lines reads as two different words, and a
  // haraka left alone at the start of a line sits on a letter that is not there any more.
  // A word wider than the box keeps its whole shape and the box widens to it instead.
  if (ARABIC_RE.test(word)) return [fabric.util.string.graphemeSplit(word)];
  const graphemes = fabric.util.string.graphemeSplit(word);
  const pieces = [];
  let piece = [];
  graphemes.forEach((glyph) => {
    const next = piece.concat([glyph]);
    if (piece.length && obj._measureWord(next, lineIndex, offset) > width) {
      pieces.push(piece);
      piece = [glyph];
    } else {
      piece = next;
    }
  });
  if (piece.length) pieces.push(piece);
  return pieces;
}

// After wrapping, a line can be wider than the box (an Arabic word that must not be cut).
// The box takes the width of its widest line, so the word sits inside a visible box instead
// of running out of it. A line that would push the box past the page keeps the page width
// and the overflow warning already marks it.
const baseInitDimensions = fabric.Textbox.prototype.initDimensions;
fabric.Textbox.prototype.initDimensions = function initDimensionsGrowToWidest() {
  if (this.__growingWidth) return baseInitDimensions.call(this);
  baseInitDimensions.call(this);
  if (this.splitByGrapheme || !this.textLines || !this.textLines.length) return;
  let widest = 0;
  for (let i = 0; i < this.textLines.length; i++) {
    const raw = this.textLines[i];
    const graphemes = Array.isArray(raw) ? raw : fabric.util.string.graphemeSplit(String(raw));
    if (!graphemes.length) continue;
    try { widest = Math.max(widest, this._measureWord(graphemes, i, 0)); } catch (error) { /* keep the old width */ }
  }
  const pad = (Number(this.padding) || 0) * 2 + (Number(this.strokeWidth) || 0);
  const room = Math.max(160, (typeof pagePx === 'function' ? pagePx().w : 800) - 24);
  const need = Math.min(room, Math.ceil(widest + pad + 2));
  if (need > this.width + 0.5) {
    this.__growingWidth = true;
    try {
      this.set('width', need);
      baseInitDimensions.call(this);
    } finally {
      this.__growingWidth = false;
    }
  }
};

// The gap between words for Arabic. A hair space (U+200A) is invisible, has no glyph, and
// does not interrupt the joined shape of the word it follows, so the letters stay as the
// font wrote them and only the distance between two words grows.
const WORD_GAP_FILLER = '\u200A';
// Stretching a line widens its letters without moving it: the edge it starts from stays
// exactly where it was, so an Arabic line grows towards the left instead of jumping to the
// other side of the page, and it never runs past the page.
function stretchText(obj, percent, commit) {
  if (!obj) return;
  const page = pagePx();
  const before = obj.getBoundingRect(true, true);
  const rtl = obj.direction === 'rtl' || ARABIC_RE.test(String(obj.text || ''));
  let target = Math.max(0.3, Math.min(3, Number(percent) / 100));
  const widthNow = before.width || 1;
  const room = rtl
    ? (before.left + before.width) - 4
    : (page.w - before.left - 4);
  if (widthNow * target > room) target = Math.max(0.3, room / widthNow);
  const sign = (Number(obj.scaleX) < 0) ? -1 : 1;
  obj.set('scaleX', sign * target);
  obj.setCoords();
  const after = obj.getBoundingRect(true, true);
  const dx = rtl
    ? (before.left + before.width) - (after.left + after.width)
    : before.left - after.left;
  obj.set('left', (Number(obj.left) || 0) + dx);
  obj.setCoords();
  obj.dirty = true;
  canvas.requestRenderAll();
  if (commit) { pushHistory(); scheduleSave(); }
}

function stripWordGap(text) {
  return String(text == null ? '' : text).replace(/\u200A+/g, '');
}
function applyWordGap(obj, px) {
  if (!obj) return;
  const base = stripWordGap(obj.text);
  const em = Number(obj.fontSize) || 20;
  const count = Math.max(0, Math.min(12, Math.round((Number(px) || 0) / (em * 0.1))));
  const filler = WORD_GAP_FILLER.repeat(count);
  obj.set('text', count ? base.replace(/ /g, ' ' + filler) : base);
  obj._wordGap = Number(px) || 0;
  obj.dirty = true;
  obj.initDimensions();
  obj.setCoords();
  canvas.requestRenderAll();
}

fabric.Textbox.prototype._wrapLine = function wrapLine(line, lineIndex, desiredWidth, reservedSpace) {
  if (this.splitByGrapheme) return wrapLineByGrapheme.call(this, line, lineIndex, desiredWidth, reservedSpace);
  const width = Math.max(1, desiredWidth - (reservedSpace || 0));
  const words = line.split(SPACE_RUN_RE).filter((w) => w.length);
  if (!words.length) return [[]];
  const spaceWidth = this._measureWord([' '], lineIndex, 0);
  const lines = [];
  let current = [];
  let currentWidth = 0;
  let offset = 0;
  words.forEach((word) => {
    wordPieces(this, word, lineIndex, width, offset).forEach((piece) => {
      const pieceWidth = this._measureWord(piece, lineIndex, offset);
      if (current.length) {
        if (currentWidth + spaceWidth + pieceWidth > width) {
          lines.push(current);
          current = [];
          currentWidth = 0;
        } else {
          current.push(' ');
          currentWidth += spaceWidth;
        }
      }
      current = current.concat(piece);
      currentWidth += pieceWidth;
      offset += piece.length;
    });
    offset += 1; // the space between two words, dropped where the line broke
  });
  lines.push(current);
  return lines;
};

// A box that was scaled with the corner handles draws its letters stretched, and typing
// into it made the new text stretched too. The scale is folded into the font size and the
// width when editing starts, so the box looks the same and the typing comes out normal.
function normalizeTextScale(obj) {
  if (!obj || (obj.type !== 'textbox' && obj.type !== 'i-text')) return;
  const sx = obj.scaleX || 1;
  const sy = obj.scaleY || 1;
  if (Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) return;
  if (Math.abs(sx - sy) > 0.02) return; // stretched on purpose: keep the shape
  obj.set({ width: obj.width * sx, fontSize: obj.fontSize * sy, scaleX: 1, scaleY: 1 });
  obj.initDimensions();
  obj.setCoords();
}

function setTool(next) {
  tool = next;
  document.querySelectorAll('.editor-toolbar .tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === next));
  canvas.isDrawingMode = next === 'draw';
  canvas.selection = next === 'select';
  canvas.skipTargetFind = next === 'eraser' || next === 'draw';
  if (next === 'draw') {
    canvas.freeDrawingBrush.color = drawState.color;
    canvas.freeDrawingBrush.width = drawState.size;
  }
  canvas.discardActiveObject();
  canvas.requestRenderAll();
  syncProps();
}

document.querySelectorAll('.editor-toolbar .tool').forEach((btn) => {
  btn.addEventListener('click', () => {
    const name = btn.dataset.tool;
    if (name === 'text') { togglePop('#pop-text', btn); return; }
    if (name === 'shapes') { togglePop('#pop-shapes', btn); return; }
    if (name === 'image') { $('#img-input').click(); return; }
    if (name === 'insert') { togglePop('#pop-insert', btn); return; }
    setTool(name);
  });
});

function togglePop(sel, anchorBtn) {
  const pop = $(sel);
  const wasHidden = pop.hidden;
  document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; });
  if (!wasHidden) return;
  pop.hidden = false;
  const rect = anchorBtn.getBoundingClientRect();
  const rtl = document.documentElement.dir === 'rtl';
  const popWidth = 160;
  pop.style.top = Math.min(window.innerHeight - 240, Math.max(8, rect.top - 8)) + 'px';
  pop.style.left = (rtl ? Math.max(8, rect.left - popWidth - 8) : Math.min(window.innerWidth - popWidth - 8, rect.right + 8)) + 'px';
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('.tool-pop-anchor')) document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; });
});

const drawState = { color: '#7c5cbf', size: 6 };

function addTextObject(kind) {
  const { w, h } = pagePx();
  const presets = {
    title: { fontSize: 44, fontWeight: 800, text: t('newTitle') },
    subtitle: { fontSize: 30, fontWeight: 700, text: t('newSubtitle') },
    paragraph: { fontSize: 18, fontWeight: 400, text: t('newParagraph') },
    textbox: { fontSize: 22, fontWeight: 400, text: t('newText') },
  };
  const preset = presets[kind] || presets.textbox;
  const obj = new fabric.Textbox(preset.text, {
    left: w * 0.12,
    top: h * 0.12,
    width: w * 0.6,
    fontFamily: DEFAULT_FONT,
    fontSize: preset.fontSize,
    fontWeight: preset.fontWeight,
    fill: '#241a38',
    textAlign: getLang() === 'ar' ? 'right' : 'left',
    direction: getLang() === 'ar' ? 'rtl' : 'ltr',
    lineHeight: 1.4,
    splitByGrapheme: false,
  });
  canvas.add(obj);
  canvas.setActiveObject(obj);
  setTool('select');
  canvas.setActiveObject(obj);
  obj.enterEditing();
  obj.selectAll();
  canvas.requestRenderAll();
}

$('#pop-text').querySelectorAll('button').forEach((btn) => {
  btn.addEventListener('click', () => { document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; }); addTextObject(btn.dataset.text); });
});

function starPoints(cx, cy, spikes, outerR, innerR) {
  const pts = [];
  let rot = -Math.PI / 2;
  const step = Math.PI / spikes;
  for (let i = 0; i < spikes; i++) {
    pts.push({ x: cx + Math.cos(rot) * outerR, y: cy + Math.sin(rot) * outerR });
    rot += step;
    pts.push({ x: cx + Math.cos(rot) * innerR, y: cy + Math.sin(rot) * innerR });
    rot += step;
  }
  return pts;
}

function addShape(kind) {
  const { w, h } = pagePx();
  const cx = w / 2;
  const cy = h / 2;
  const common = { fill: '#b79ae0', stroke: '#7c5cbf', strokeWidth: 0, originX: 'center', originY: 'center', left: cx, top: cy };
  let obj = null;
  const s = Math.min(w, h) * 0.3;
  if (kind === 'rect') obj = new fabric.Rect(Object.assign({}, common, { width: s * 1.5, height: s, rx: 10, ry: 10 }));
  else if (kind === 'square') obj = new fabric.Rect(Object.assign({}, common, { width: s, height: s }));
  else if (kind === 'circle') obj = new fabric.Circle(Object.assign({}, common, { radius: s / 2 }));
  else if (kind === 'ellipse') obj = new fabric.Ellipse(Object.assign({}, common, { rx: s * 0.75, ry: s / 2 }));
  else if (kind === 'triangle') obj = new fabric.Triangle(Object.assign({}, common, { width: s, height: s }));
  else if (kind === 'diamond') obj = new fabric.Polygon([{ x: 0, y: -s / 2 }, { x: s / 2, y: 0 }, { x: 0, y: s / 2 }, { x: -s / 2, y: 0 }], common);
  else if (kind === 'star') obj = new fabric.Polygon(starPoints(0, 0, 5, s / 2, s / 4.4), common);
  else if (kind === 'line') obj = new fabric.Line([-s / 2, 0, s / 2, 0], { left: cx, top: cy, originX: 'center', originY: 'center', stroke: '#7c5cbf', strokeWidth: 4, fill: '' });
  else if (kind === 'arrow') {
    const line = new fabric.Line([-s / 2, 0, s / 2 - 14, 0], { stroke: '#7c5cbf', strokeWidth: 4 });
    const head = new fabric.Triangle({ width: 22, height: 22, fill: '#7c5cbf', left: s / 2 - 14, top: 0, originX: 'center', originY: 'center', angle: 90 });
    obj = new fabric.Group([line, head], { left: cx, top: cy, originX: 'center', originY: 'center' });
  } else {
    obj = makeExtraShape(kind, s, common);
  }
  if (obj) {
    canvas.add(obj);
    canvas.setActiveObject(obj);
    setTool('select');
    canvas.setActiveObject(obj);
    canvas.requestRenderAll();
  }
}

$('#pop-shapes').querySelectorAll('button[data-shape]').forEach((btn) => {
  btn.addEventListener('click', () => { document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; }); addShape(btn.dataset.shape); });
});

// ---------- 3D shapes ----------

function loadCanvasFromUrl(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const cv = document.createElement('canvas');
      cv.width = img.width; cv.height = img.height;
      cv.getContext('2d').drawImage(img, 0, 0);
      resolve(cv);
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function shrinkPng(canvasEl, max) {
  const k = Math.min(1, max / Math.max(canvasEl.width, canvasEl.height));
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(canvasEl.width * k));
  cv.height = Math.max(1, Math.round(canvasEl.height * k));
  cv.getContext('2d').drawImage(canvasEl, 0, 0, cv.width, cv.height);
  return cv.toDataURL('image/png');
}

// Rasterize one object on its own, so its picture can be given depth.
function captureObject(obj) {
  const hidden = canvas.getObjects().filter((o) => o !== obj && o.visible !== false);
  const bg = canvas.backgroundColor;
  hidden.forEach((o) => { o.visible = false; });
  canvas.backgroundColor = '';
  canvas.discardActiveObject();
  canvas.renderAll();
  const r = obj.getBoundingRect(true, true);
  // toDataURL takes a rectangle in viewport space, so the zoom has to come in.
  const z = canvas.getZoom();
  const url = canvas.toDataURL({
    format: 'png',
    left: Math.max(0, r.left * z), top: Math.max(0, r.top * z),
    width: Math.max(1, r.width * z), height: Math.max(1, r.height * z),
    multiplier: 2,
  });
  hidden.forEach((o) => { o.visible = true; });
  canvas.backgroundColor = bg;
  canvas.requestRenderAll();
  return loadCanvasFromUrl(url);
}

function store3dParams(params) {
  const out = Object.assign({}, params);
  if (out.extrudeSource) out.sourceUrl = shrinkPng(out.extrudeSource, 320);
  if (out.textureCanvas) out.textureUrl = shrinkPng(out.textureCanvas, 320);
  delete out.extrudeSource;
  delete out.textureCanvas;
  delete out.extrude;
  return out;
}

function place3d(canvasEl, params, target) {
  const url = canvasEl.toDataURL('image/png');
  const stored = store3dParams(params);
  fabric.Image.fromURL(url, (img) => {
    if (target) {
      const w = target.getScaledWidth();
      target.setElement(img.getElement());
      target.set({ width: img.width, height: img.height, scaleX: w / img.width, scaleY: w / img.width });
      target.set('_3d', stored);
      canvas.setActiveObject(target);
    } else {
      img.set({
        left: pagePx().w / 2, top: pagePx().h / 2,
        originX: 'center', originY: 'center',
        _3d: stored,
      });
      img.scaleToWidth(Math.min(stored.size || 260, pagePx().w * 0.9));
      canvas.add(img);
      canvas.setActiveObject(img);
      setTool('select');
    }
    canvas.requestRenderAll();
    pushHistory();
    toast(L('الشكل اتضاف', 'The shape is on the page'));
  });
}

async function open3dDialog(target) {
  const base = (target && target._3d) ? target._3d : null;
  const active = target || canvas.getActiveObject();
  const source = active ? await captureObject(active) : null;
  const initial = base ? Object.assign({}, base) : null;
  if (initial) {
    if (initial.sourceUrl) initial.extrudeSource = await loadCanvasFromUrl(initial.sourceUrl);
    if (initial.textureUrl) initial.textureCanvas = await loadCanvasFromUrl(initial.textureUrl);
  }
  shape3dDialog(initial, base && initial.extrudeSource ? initial.extrudeSource : source, (cv, params) => place3d(cv, params, target));
}

// A 3D shape on the page keeps the settings it was made with, so its colour and angle can
// be changed after it is placed: double-clicking it opens the same dialog again.
function bind3dDblClick() {
  if (!canvas || canvas.__dbl3d) return;
  canvas.__dbl3d = true;
  canvas.on('mouse:dblclick', (event) => {
    const target = event && event.target;
    if (target && target._3d) softRun(() => open3dDialog(target))();
  });
}

$('#btn-3d').addEventListener('click', softRun(async () => {
  document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; });
  await open3dDialog(null);
}));

// ---------- icons and links ----------

function normalizeLink(raw) {
  const v = String(raw || '').trim();
  if (!v) return null;
  if (/^(https?:\/\/|mailto:|tel:)/i.test(v)) return v;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return 'mailto:' + v;
  if (/^\+?[\d\s-]{7,}$/.test(v)) return 'tel:' + v.replace(/[\s-]/g, '');
  if (/\./.test(v) && !/\s/.test(v)) return 'https://' + v;
  return null;
}

function whatsappLink(raw) {
  let d = String(raw || '').replace(/[^\d]/g, '');
  if (!d) return null;
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0') && d.length === 11) d = '20' + d.slice(1);
  return 'https://wa.me/' + d;
}

async function editLink(obj, mode) {
  const title = mode === 'wa' ? t('waPrompt') : t('linkPrompt');
  const v = await promptDialog(title, mode === 'wa' ? '' : (obj.link || ''));
  if (v == null) return;
  const link = mode === 'wa' ? whatsappLink(v) : normalizeLink(v);
  if (!link) { toast(t('linkInvalid'), true); return; }
  obj.set('link', link);
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncProps();
}

function removeLink(obj) {
  obj.set('link', null);
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncProps();
}

function iconParts(obj) { return obj.getObjects ? obj.getObjects() : [obj]; }

function recolorIcon(obj, color) {
  iconParts(obj).forEach((p) => {
    if (obj._icon === 'brand') p.set('fill', color);
    else p.set('stroke', color);
  });
  obj.dirty = true;
  canvas.requestRenderAll();
}

function iconColorOf(obj) {
  const p = iconParts(obj)[0];
  return (obj._icon === 'brand' ? p.fill : p.stroke) || '#1f2937';
}

function insertIcon(kind, item, iconsMod) {
  const svg = iconsMod.iconSvg(kind, item);
  fabric.loadSVGFromString(svg, (objs, opts) => {
    const g = fabric.util.groupSVGElements(objs, opts);
    const { cx, cy } = centerPos();
    const sc = 140 / Math.max(g.width || 24, g.height || 24);
    g.set({ scaleX: sc, scaleY: sc, left: cx + (canvas.getObjects().length % 5) * 22, top: cy + (canvas.getObjects().length % 5) * 22, originX: 'center', originY: 'center', name: item[1] });
    g._icon = kind === 'brand' ? 'brand' : 'line';
    canvas.add(g);
    setTool('select');
    canvas.setActiveObject(g);
    canvas.requestRenderAll();
    scheduleSave();
  });
}

async function openIconDialog() {
  const mod = await import('./icons.js');
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  const box = document.createElement('div');
  box.className = 'dialog';
  box.style.cssText = 'max-width:560px;width:94vw;max-height:84vh;overflow:auto';
  const h = document.createElement('h2');
  h.textContent = t('icons');
  const tabs = document.createElement('div');
  tabs.style.cssText = 'display:flex;gap:8px;margin:8px 0';
  const note = document.createElement('p');
  note.className = 'dialog-sub';
  const grid = document.createElement('div');
  grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(74px,1fr));gap:8px';
  const close = document.createElement('button');
  close.className = 'btn';
  close.textContent = t('close');
  close.style.marginTop = '10px';
  const show = (kind) => {
    grid.innerHTML = '';
    note.textContent = kind === 'brand' ? t('brandNote') : '';
    (kind === 'brand' ? mod.BRANDS : mod.GENERIC).forEach((item) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.title = item[1];
      b.dataset.icon = item[0];
      b.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:4px;padding:8px 4px;border:1px solid #e3dcf5;border-radius:10px;background:#fff;cursor:pointer;font-size:11px;color:#1f2937';
      const prev = document.createElement('span');
      prev.style.cssText = 'width:34px;height:34px;display:block';
      prev.innerHTML = mod.iconSvg(kind, item).replace('width="240" height="240"', 'width="34" height="34"');
      const name = document.createElement('span');
      name.textContent = item[1];
      b.appendChild(prev);
      b.appendChild(name);
      b.addEventListener('click', () => { back.remove(); insertIcon(kind, item, mod); });
      grid.appendChild(b);
    });
    [...tabs.children].forEach((x) => { x.style.background = x.dataset.kind === kind ? '#7c5cbf' : '#fff'; x.style.color = x.dataset.kind === kind ? '#fff' : '#1f2937'; });
  };
  [['brand', t('brandIcons')], ['line', t('genericIcons')]].forEach(([kind, label]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.kind = kind;
    b.textContent = label;
    b.style.cssText = 'padding:8px 14px;border:1px solid #7c5cbf;border-radius:10px;cursor:pointer;font-weight:700';
    b.addEventListener('click', () => show(kind));
    tabs.appendChild(b);
  });
  close.addEventListener('click', () => back.remove());
  back.addEventListener('click', (e) => { if (e.target === back) back.remove(); });
  box.append(h, tabs, note, grid, close);
  back.appendChild(box);
  document.body.appendChild(back);
  show('brand');
}

// ---------- insert: equation, table, chart ----------

function centerPos() {
  const { w, h } = pagePx();
  return { cx: w / 2, cy: h / 2, w, h };
}

async function insertEquation(latex, target) {
  try {
    const { dataUrl, w, h } = await renderEquationPng(latex);
    const { cx, cy } = centerPos();
    fabric.Image.fromURL(dataUrl, (img) => {
      img.set({ left: (target && target.left) || cx, top: (target && target.top) || cy, originX: 'center', originY: 'center', scaleX: 1, scaleY: 1 });
      img._latex = latex;
      img._origSrc = dataUrl;
      if (target) {
        const idx = canvas.getObjects().indexOf(target);
        canvas.remove(target);
        canvas.add(img);
        if (idx >= 0) img.moveTo(idx);
      } else {
        canvas.add(img);
      }
      canvas.setActiveObject(img);
      setTool('select');
      canvas.setActiveObject(img);
      canvas.requestRenderAll();
      scheduleSave();
    }, { crossOrigin: 'anonymous' });
  } catch (error) {
    toast(t('equationError'), true);
  }
}

function placeGroup(group, target) {
  const { cx, cy } = centerPos();
  if (target) {
    group.set({ left: target.left, top: target.top, angle: target.angle || 0 });
    group.setCoords();
    const idx = canvas.getObjects().indexOf(target);
    canvas.remove(target);
    canvas.add(group);
    if (idx >= 0) group.moveTo(idx);
  } else {
    group.set({ left: cx - group.width / 2, top: cy - group.height / 2 });
    group.setCoords();
    canvas.add(group);
  }
  setTool('select');
  canvas.setActiveObject(group);
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
}

function buildTable(data) {
  const rows = data.length;
  const cols = data[0].length;
  const { w } = centerPos();
  const tableW = Math.min(w * 0.8, cols * 150);
  const cellW = tableW / cols;
  const cellH = Math.max(44, Math.min(cellW * 0.45, 60));
  const made = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      made.push(new fabric.Rect({
        left: (cols - 1 - c) * cellW, top: r * cellH, width: cellW, height: cellH,
        fill: r === 0 ? '#efe7fb' : '#ffffff', stroke: '#b79ae0', strokeWidth: 1,
      }));
      made.push(new fabric.Textbox(String(data[r][c] || ''), {
        left: (cols - 1 - c) * cellW + 6, top: r * cellH + cellH / 2 - 12,
        width: cellW - 12, fontSize: 20, fontFamily: DEFAULT_FONT, fill: '#241a38', textAlign: 'center',
        fontWeight: r === 0 ? '700' : '400',
      }));
    }
  }
  const group = new fabric.Group(made, { subTargetCheck: false });
  group._table = data.map((row) => row.slice());
  return group;
}

function insertTable(rows, cols, target) {
  const data = Array.from({ length: rows }, () => new Array(cols).fill(''));
  placeGroup(buildTable(data), target);
}

function editTable(obj) {
  tableDataDialog(obj._table, (data) => {
    const g = buildTable(data);
    // keep the user's chosen width and cell height
    g.set({ scaleX: obj.getScaledWidth() / g.width, scaleY: obj.scaleY || 1 });
    placeGroup(g, obj);
  });
}

const CHART_COLORS = ['#7c5cbf', '#b79ae0', '#5f3fa3', '#d43d5a', '#2f9d74', '#e0a23f', '#4f8fd4', '#8a6bd6'];

function buildChart(type, labels, values) {
  const { w } = centerPos();
  const cx = 0;
  const cy = 0;
  const chartW = w * 0.72;
  const chartH = chartW * 0.62;
  const x0 = cx - chartW / 2;
  const y0 = cy + chartH / 2;
  const made = [];
  const max = Math.max(...values, 1);
  if (type === 'bar' || type === 'line') {
    made.push(new fabric.Line([x0, y0, x0 + chartW, y0], { stroke: '#7c5cbf', strokeWidth: 2 }));
    made.push(new fabric.Line([x0, y0, x0, y0 - chartH], { stroke: '#7c5cbf', strokeWidth: 2 }));
    const slot = chartW / values.length;
    values.forEach((v, i) => {
      const bh = (v / max) * (chartH - 20);
      if (type === 'bar') {
        made.push(new fabric.Rect({
          left: x0 + i * slot + slot * 0.15, top: y0 - bh, width: slot * 0.7, height: bh,
          fill: CHART_COLORS[i % CHART_COLORS.length],
        }));
      } else {
        made.push(new fabric.Circle({ left: x0 + i * slot + slot / 2 - 5, top: y0 - bh - 5, radius: 5, fill: CHART_COLORS[i % CHART_COLORS.length] }));
        if (i > 0) {
          const prevH = (values[i - 1] / max) * (chartH - 20);
          made.push(new fabric.Line([x0 + (i - 1) * slot + slot / 2, y0 - prevH, x0 + i * slot + slot / 2, y0 - bh], { stroke: '#7c5cbf', strokeWidth: 3 }));
        }
      }
      made.push(new fabric.Textbox(labels[i], { left: x0 + i * slot, top: y0 + 8, width: slot, fontSize: 16, fontFamily: DEFAULT_FONT, fill: '#241a38', textAlign: 'center' }));
    });
  } else if (type === 'pie') {
    const total = values.reduce((a, b) => a + b, 0);
    const r = chartH / 2;
    const pcx = cx - chartW / 4;
    let angle = -90;
    values.forEach((v, i) => {
      const sweep = (v / total) * 360;
      const a1 = (angle * Math.PI) / 180;
      const a2 = ((angle + sweep) * Math.PI) / 180;
      const x1 = pcx + r * Math.cos(a1);
      const y1 = cy + r * Math.sin(a1);
      const x2 = pcx + r * Math.cos(a2);
      const y2 = cy + r * Math.sin(a2);
      const large = sweep > 180 ? 1 : 0;
      made.push(new fabric.Path(`M ${pcx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2} Z`, { fill: CHART_COLORS[i % CHART_COLORS.length] }));
      made.push(new fabric.Rect({ left: cx + chartW / 4 + 10, top: cy - chartH / 2 + i * 30, width: 16, height: 16, fill: CHART_COLORS[i % CHART_COLORS.length] }));
      made.push(new fabric.Textbox(labels[i], { left: cx + chartW / 4 + 34, top: cy - chartH / 2 + i * 30 - 4, width: chartW / 4 - 40, fontSize: 16, fontFamily: DEFAULT_FONT, fill: '#241a38' }));
      angle += sweep;
    });
  }
  const group = new fabric.Group(made, { subTargetCheck: false });
  group._chart = { type, labels: labels.slice(), values: values.slice() };
  return group;
}

function insertChart(type, labels, values, target) {
  const g = buildChart(type, labels, values);
  if (target) g.set({ scaleX: target.scaleX || 1, scaleY: target.scaleY || 1 });
  placeGroup(g, target);
}

function editChart(obj) {
  chartDialog((type, labels, values) => insertChart(type, labels, values, obj), (msg) => toast(msg, true), obj._chart);
}

$('#pop-insert').querySelectorAll('button').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; });
    const kind = btn.dataset.insert;
    if (kind === 'equation') equationDialog((latex) => insertEquation(latex));
    if (kind === 'table') tableDialog(insertTable);
    if (kind === 'chart') chartDialog(insertChart, (msg) => toast(msg, true));
    if (kind === 'icons') openIconDialog();
  });
});

// ---------- eraser: removes objects under the stroke ----------

function eraseAt(pointer) {
  const r = Math.max(12, drawState.size * 1.6);
  const targets = canvas.getObjects().filter((obj) => {
    if (obj.locked || obj.visible === false) return false;
    const rect = obj.getBoundingRect(true, true);
    const nx = Math.max(rect.left, Math.min(pointer.x, rect.left + rect.width));
    const ny = Math.max(rect.top, Math.min(pointer.y, rect.top + rect.height));
    const dx = pointer.x - nx;
    const dy = pointer.y - ny;
    return dx * dx + dy * dy <= r * r;
  });
  if (targets.length) {
    targets.forEach((obj) => canvas.remove(obj));
    canvas.requestRenderAll();
  }
}

// ---------- image studio: add, adjust, masks, crop ----------

$('#img-input').addEventListener('change', async () => {
  const file = $('#img-input').files && $('#img-input').files[0];
  $('#img-input').value = '';
  if (!file) return;
  const raw = await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
  const capped = await capImageSize(raw);
  const dataUrl = capped.url;
  if (capped.scaled && !capNoticeShown) {
    capNoticeShown = true;
    toast(L('الصورة اتظبطت على ' + MAX_IMAGE_SIDE + ' بكسل عشان المحرر يفضل سريع', 'Picture scaled to ' + MAX_IMAGE_SIDE + ' px to keep the editor fast'));
  }
  fabric.Image.fromURL(dataUrl, (img) => {
    const { w, h } = pagePx();
    const maxW = w * 0.6;
    const maxH = h * 0.6;
    const scale = Math.min(maxW / img.width, maxH / img.height, 1);
    img.set({ left: (w - img.width * scale) / 2, top: (h - img.height * scale) / 2, scaleX: scale, scaleY: scale });
    img._origSrc = dataUrl;
    canvas.add(img);
    canvas.setActiveObject(img);
    setTool('select');
    canvas.setActiveObject(img);
    canvas.requestRenderAll();
    toast(t('imageAdded'));
  }, { crossOrigin: 'anonymous' });
});

const ADJ_DEFAULTS = { b: 0, c: 0, s: 0, hue: 0, exp: 0, temp: 0, bw: 0, blur: 0 };

// One slider per filter. The values live on the object as `_adj` (saved with the page)
// and the fabric filters are rebuilt from them, so a page reopens with the same picture.
const ADJ_ROWS = [
  ['b', 'السطوع', 'Brightness', -100, 100],
  ['c', 'التباين', 'Contrast', -100, 100],
  ['s', 'التشبع', 'Saturation', -100, 100],
  ['hue', 'درجة اللون', 'Hue', -180, 180],
  ['exp', 'الإضاءة', 'Exposure', -100, 100],
  ['temp', 'حرارة اللون', 'Temperature', -100, 100],
  ['blur', 'بلور خفيف', 'Soft blur', 0, 100],
];

function imageAdj(obj) {
  if (!obj._adj || typeof obj._adj !== 'object') obj._adj = Object.assign({}, ADJ_DEFAULTS);
  Object.keys(ADJ_DEFAULTS).forEach((key) => {
    if (typeof obj._adj[key] !== 'number' || Number.isNaN(obj._adj[key])) obj._adj[key] = ADJ_DEFAULTS[key];
  });
  return obj._adj;
}

// Exposure (a gain) and colour temperature (a warm/cool shift) are one colour matrix.
function adjMatrix(adj) {
  const gain = Math.pow(2, adj.exp / 50);
  const warm = adj.temp / 100;
  const r = gain * (1 + 0.28 * warm);
  const g = gain * (1 + 0.03 * warm);
  const b = gain * (1 - 0.28 * warm);
  return [r, 0, 0, 0, 0, 0, g, 0, 0, 0, 0, 0, b, 0, 0, 0, 0, 0, 1, 0];
}

function applyImageFilters(obj) {
  if (!obj || obj.type !== 'image') return;
  const adj = imageAdj(obj);
  const F = fabric.Image.filters;
  const list = [];
  if (adj.b) list.push(new F.Brightness({ brightness: adj.b / 100 }));
  if (adj.c) list.push(new F.Contrast({ contrast: adj.c / 100 }));
  if (adj.s) list.push(new F.Saturation({ saturation: adj.s / 100 }));
  if (adj.hue) list.push(new F.HueRotation({ rotation: (adj.hue * Math.PI) / 180 }));
  if (adj.exp || adj.temp) list.push(new F.ColorMatrix({ matrix: adjMatrix(adj) }));
  if (adj.bw) list.push(new F.Grayscale());
  if (adj.blur > 0) list.push(new F.Blur({ blur: (adj.blur / 100) * 1.2 }));
  obj.filters = list;
  obj.applyFilters();
  obj.dirty = true;
  if (obj.canvas) obj.canvas.requestRenderAll();
}

// Dragging a slider fires many times a second; the filters are rebuilt once per frame.
let adjFrame = null;
let adjQueued = null;
function applyImageFiltersSoon(obj) {
  adjQueued = obj;
  if (adjFrame) return;
  adjFrame = requestAnimationFrame(() => {
    adjFrame = null;
    const target = adjQueued;
    adjQueued = null;
    if (target && target.canvas) applyImageFilters(target);
  });
}

function applyMask(obj, kind) {
  if (kind === 'none') { obj.clipPath = null; canvas.requestRenderAll(); pushHistory(); return; }
  const r = obj.getBoundingRect(true, true);
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const w = r.width;
  const h = r.height;
  let clip = null;
  if (kind === 'circle') {
    clip = new fabric.Circle({ radius: Math.min(w, h) / 2, left: cx, top: cy, originX: 'center', originY: 'center' });
  } else if (kind === 'round') {
    clip = new fabric.Rect({ width: w, height: h, rx: Math.min(w, h) * 0.12, ry: Math.min(w, h) * 0.12, left: cx, top: cy, originX: 'center', originY: 'center' });
  } else if (kind === 'star' || kind === 'heart') {
    const pts = kind === 'star' ? maskStarPoints(10, Math.min(w, h) / 2, Math.min(w, h) / 4.4) : heartPoints(Math.min(w, h) / 2);
    clip = new fabric.Polygon(pts, { left: cx, top: cy, originX: 'center', originY: 'center' });
  }
  if (!clip) return;
  clip.set({ absolutePositioned: false, fill: '#000', stroke: null, strokeWidth: 0, opacity: 1, selectable: false, evented: false });
  const m = fabric.util.multiplyTransformMatrices(
    fabric.util.invertTransform(obj.calcTransformMatrix()),
    clip.calcTransformMatrix(),
  );
  fabric.util.applyTransformToObject(clip, m);
  clip.setCoords();
  setClip(obj, clip);
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
}

function maskStarPoints(spikes, outerR, innerR) {
  const pts = [];
  for (let i = 0; i < spikes * 2; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const a = (Math.PI * i) / spikes - Math.PI / 2;
    pts.push({ x: r * Math.cos(a), y: r * Math.sin(a) });
  }
  return pts;
}

function polyPoints(sides, r) {
  const pts = [];
  for (let i = 0; i < sides; i++) {
    const a = (Math.PI * 2 * i) / sides - Math.PI / 2;
    pts.push({ x: r * Math.cos(a), y: r * Math.sin(a) });
  }
  return pts;
}

function heartPoints(size) {
  const pts = [];
  for (let a = 0; a < Math.PI * 2; a += Math.PI / 24) {
    const x = 16 * Math.pow(Math.sin(a), 3);
    const y = -(13 * Math.cos(a) - 5 * Math.cos(2 * a) - 2 * Math.cos(3 * a) - Math.cos(4 * a));
    pts.push({ x: (x / 16) * size, y: (y / 16) * size });
  }
  return pts;
}

// rectangle crop with an on-canvas frame
let cropState = null; // { obj, box }

function makeCropShape(kind, r) {
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const m = Math.min(r.width, r.height);
  const base = {
    fill: 'rgba(124,92,191,0.12)', stroke: '#7c5cbf', strokeWidth: 2, strokeDashArray: [7, 5],
    cornerColor: '#7c5cbf', cornerStyle: 'circle', cornerSize: 20, touchCornerSize: 44, transparentCorners: false,
    borderColor: '#7c5cbf', lockRotation: false, name: '__crop', excludeFromExport: true,
    rotatingPointOffset: 34,
  };
  let shape;
  if (kind === 'circle') {
    shape = new fabric.Ellipse(Object.assign({ rx: m / 2, ry: m / 2, left: cx, top: cy, originX: 'center', originY: 'center' }, base));
  } else if (kind === 'round') {
    shape = new fabric.Rect(Object.assign({ width: r.width, height: r.height, rx: m * 0.12, ry: m * 0.12, left: r.left, top: r.top }, base));
  } else if (kind === 'triangle') {
    shape = new fabric.Triangle(Object.assign({ width: r.width, height: r.height, left: cx, top: cy, originX: 'center', originY: 'center' }, base));
  } else if (kind === 'star' || kind === 'heart' || kind === 'polygon') {
    const pts = kind === 'star' ? maskStarPoints(10, m / 2, m / 4.4)
      : (kind === 'polygon' ? polyPoints(6, m / 2) : heartPoints(m / 2));
    shape = new fabric.Polygon(pts, Object.assign({ left: cx, top: cy, originX: 'center', originY: 'center', objectCaching: false }, base));
  } else {
    shape = new fabric.Rect(Object.assign({ width: r.width, height: r.height, left: r.left, top: r.top }, base));
  }
  // the rotation handle stays: a cut can be made at an angle
  shape.setControlsVisibility({ mtr: true });
  return shape;
}

// mode: 'pixels' cuts the picture itself (only pictures), 'clip' keeps the object and
// hides whatever falls outside the frame (shapes, text, icons — and pictures too).
function startCrop(obj, kind, hole, mode) {
  if (cropState) cancelCrop();
  const clipMode = mode === 'clip' || (!mode && obj.type !== 'image' && !hole);
  frameCut = Boolean(hole);
  if (obj.angle && !frameCut && !clipMode) { obj.set('angle', 0); obj.setCoords(); }
  if (obj.type === 'image' && obj.getSrc && !obj._origSrc) obj._origSrc = obj.getSrc();
  if (!frameCut && !clipMode) obj.clipPath = null;
  const r = obj.getBoundingRect(true, true);
  const box = makeCropShape(kind || 'rect', r);
  cropState = { obj, box, clipMode, clip: obj.clipPath || null };
  obj.set({ selectable: false, evented: false });
  canvas.add(box);
  canvas.setActiveObject(box);
  canvas.requestRenderAll();
  syncProps();
}

function endCrop() {
  if (!cropState) return;
  const { obj, box } = cropState;
  canvas.remove(box);
  obj.set({ selectable: true, evented: true });
  cropState = null;
  frameCut = false;
  canvas.setActiveObject(obj);
  canvas.requestRenderAll();
  syncProps();
}

// "قص الإطار": the drawn shape becomes a transparent hole and the frame around it
// stays. It is a clip path on the object, so the pixels are never touched, the hole
// moves and scales with the object, and it is saved with the page.
// Every crop adds up. A new clip is nested inside the one the element already has, so
// cutting one side never brings back a side removed before. Both clips live in the
// element's own space, so the older one is moved into the newer one's space first.
function adoptClip(host, child) {
  const m = fabric.util.multiplyTransformMatrices(
    fabric.util.invertTransform(host.calcTransformMatrix()),
    child.calcTransformMatrix(),
  );
  fabric.util.applyTransformToObject(child, m);
  child.set({ absolutePositioned: false, selectable: false, evented: false });
  child.setCoords();
  return child;
}

// Every hole of a frame cut lives in one group, and the group is inverted once. Nesting a
// second hole inside the first does not add up: fabric draws a clip path one level deep, so
// the older hole stopped being drawn and the first cut came back — the crop she made
// vanished the moment she made the next one. One group of holes cannot lose any of them.
function frameHoleGroup(obj) {
  const clip = obj && obj.clipPath;
  return clip && clip.name === '__frameGroup' ? clip : null;
}

function makeHoleGroup(holes, cropClip) {
  const group = new fabric.Group(holes, {
    fill: '#000',
    stroke: null,
    strokeWidth: 0,
    opacity: 1,
    inverted: true,
    absolutePositioned: false,
    selectable: false,
    evented: false,
    excludeFromExport: false,
    name: '__frameGroup',
    subTargetCheck: false,
  });
  // A normal crop that was already on the object stays as the group's own clip, so the
  // element still shows only inside it, with the holes taken out of that.
  if (cropClip) group.clipPath = cropClip;
  return group;
}

// The outline of a crop frame as path commands, in the object's own space. A text box or a
// shape cannot have a hole cut into its pixels, so its holes are added together as one path
// instead: one clip object holding every hole, which cannot lose one of them the way a
// nested clip does.
function shapeOutlinePath(shape) {
  if (!shape) return null;
  const w = Number(shape.width) || 0;
  const h = Number(shape.height) || 0;
  let cmds = null;
  let offset = { x: 0, y: 0 };
  if (shape.type === 'path') { cmds = shape.path; offset = shape.pathOffset || offset; }
  else if (shape.type === 'rect') {
    const r = Math.min(Number(shape.rx) || 0, w / 2, h / 2);
    if (!r) {
      cmds = [['M', -w / 2, -h / 2], ['L', w / 2, -h / 2], ['L', w / 2, h / 2], ['L', -w / 2, h / 2], ['Z']];
    } else {
      cmds = [
        ['M', -w / 2 + r, -h / 2], ['L', w / 2 - r, -h / 2], ['Q', w / 2, -h / 2, w / 2, -h / 2 + r],
        ['L', w / 2, h / 2 - r], ['Q', w / 2, h / 2, w / 2 - r, h / 2],
        ['L', -w / 2 + r, h / 2], ['Q', -w / 2, h / 2, -w / 2, h / 2 - r],
        ['L', -w / 2, -h / 2 + r], ['Q', -w / 2, -h / 2, -w / 2 + r, -h / 2], ['Z'],
      ];
    }
  } else if (shape.type === 'ellipse' || shape.type === 'circle') {
    const rx = Number(shape.rx) || w / 2;
    const ry = Number(shape.ry) || h / 2;
    cmds = [];
    for (let i = 0; i < 64; i++) {
      const a = (Math.PI * 2 * i) / 64;
      cmds.push([i === 0 ? 'M' : 'L', rx * Math.cos(a), ry * Math.sin(a)]);
    }
    cmds.push(['Z']);
  } else if (shape.type === 'triangle') {
    cmds = [['M', 0, -h / 2], ['L', w / 2, h / 2], ['L', -w / 2, h / 2], ['Z']];
  } else if (shape.type === 'polygon') {
    const off = shape.pathOffset || offset;
    cmds = (shape.points || []).map((p, i) => [i === 0 ? 'M' : 'L', p.x - off.x, p.y - off.y]);
    cmds.push(['Z']);
  }
  if (!cmds || !cmds.length) return null;
  try {
    return fabric.util.transformPath(cmds, shape.calcTransformMatrix(), offset);
  } catch (error) {
    return null;
  }
}

function frameHolePath(obj) {
  const clip = obj && obj.clipPath;
  return clip && clip.name === '__frameHoles' && Array.isArray(clip.path) ? clip : null;
}

function holePathOf(commands) {
  return new fabric.Path(commands, {
    fill: '#000',
    stroke: null,
    strokeWidth: 0,
    opacity: 1,
    inverted: true,
    absolutePositioned: false,
    selectable: false,
    evented: false,
    excludeFromExport: false,
    name: '__frameHoles',
  });
}

function setClip(obj, clip) {
  const old = obj.clipPath;
  if (!old) {
    if (clip.inverted) {
      const first = shapeOutlinePath(clip) || [];
      if (first.length) { obj.clipPath = holePathOf(first); return obj.clipPath; }
    }
    obj.clipPath = clip;
    return clip;
  }
  if (clip.inverted) {
    const previous = frameHolePath(obj);
    const combined = (previous ? previous.path.slice() : []).concat(shapeOutlinePath(clip) || []);
    if (combined.length) {
      const path = holePathOf(combined);
      // a normal crop that was already there still decides what stays: the holes are cut
      // out of it, so the crop keeps its own clip and the holes sit inside it
      if (old && !old.inverted && !previous) path.clipPath = adoptClip(path, old);
      else if (previous && previous.clipPath) path.clipPath = previous.clipPath;
      obj.clipPath = path;
      return obj.clipPath;
    }
    if (previous) return obj.clipPath;
    // no outline could be built (an unknown shape): the hole replaces the old clip
    clip.clipPath = old.inverted ? null : adoptClip(clip, old);
    obj.clipPath = clip;
    return obj.clipPath;
  }
  // A normal crop arriving after a frame cut: the element shows inside the crop, and the
  // holes are taken out of it. The group stays the outer clip so no hole is lost.
  const group = frameHoleGroup(obj);
  if (group) {
    group.clipPath = adoptClip(group, clip);
    obj.clipPath = group;
    return obj.clipPath;
  }
  clip.clipPath = adoptClip(clip, old);
  obj.clipPath = clip;
  return obj.clipPath;
}

// A frame cut on a picture is cut into the picture's own pixels: the region inside the
// frame becomes transparent, the pixels that are left are the new source of the element,
// and there is no clip path to nest, drop or lose. A second cut works on what the first
// one left, so a cut can never come back.
function cutPixelsWithShape(obj, shape, done) {
  const el = obj._element || obj._originalElement;
  if (!el) { done(null); return; }
  const W = el.naturalWidth || el.width;
  const H = el.naturalHeight || el.height;
  const ow = Number(obj.width) || W;
  const oh = Number(obj.height) || H;
  const ratioX = W / ow;
  const ratioY = H / oh;
  shape.clone((mask) => {
    mask.set({
      fill: '#000', stroke: null, strokeWidth: 0, strokeDashArray: null, opacity: 1, shadow: null,
      selectable: false, evented: false, inverted: false, name: '__frameMask',
    });
    // the shape arrives in the page, then the object's own space, then the picture's pixels
    const toLocal = fabric.util.multiplyTransformMatrices(
      fabric.util.invertTransform(obj.calcTransformMatrix()),
      mask.calcTransformMatrix(),
    );
    fabric.util.applyTransformToObject(mask, toLocal);
    try {
      const sc = new fabric.StaticCanvas(null, {
        width: W,
        height: H,
        viewportTransform: [ratioX, 0, 0, ratioY, (ow / 2) * ratioX, (oh / 2) * ratioY],
        backgroundColor: '',
      });
      sc.add(mask);
      sc.renderAll();
      const out = document.createElement('canvas');
      out.width = W;
      out.height = H;
      const ctx = out.getContext('2d');
      ctx.drawImage(el, 0, 0);
      ctx.globalCompositeOperation = 'destination-out';
      ctx.drawImage(sc.getElement(), 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      sc.dispose();
      done(out.toDataURL('image/png'));
    } catch (error) {
      console.error(error);
      done(null);
    }
  });
}

function applyFrameCut(obj, shape) {
  if (obj.type === 'image' && (obj._element || obj._originalElement)) {
    cutPixelsWithShape(obj, shape, (dataUrl) => {
      if (!dataUrl) { toast(L('مقدرتش أقص الصورة — جرّبي تاني', 'The cut did not go through — try again'), true); return; }
      if (!obj._preFrameCut) obj._preFrameCut = String(obj.getSrc() || '');
      const img = new Image();
      img.onload = () => {
        replaceImagePixels(obj, img, dataUrl);
        obj._frameCut = true;
        obj.clipPath = null;
        obj.dirty = true;
        endCrop();
        canvas.requestRenderAll();
        pushHistory();
        scheduleSave();
        syncProps();
        toast(L('اتعمل قص الإطار — المنطقة اللي جوه بقت شفافة', 'Frame cut applied — the inside is transparent now'));
      };
      img.onerror = () => toast(L('مقدرتش أقص الصورة — جرّبي تاني', 'The cut did not go through — try again'), true);
      img.src = dataUrl;
    });
    return;
  }
  shape.clone((clip) => {
    clip.set({
      fill: '#000', stroke: null, strokeWidth: 0, strokeDashArray: null, opacity: 1, shadow: null,
      selectable: false, evented: false, excludeFromExport: false, name: '__frameCut',
      inverted: true, absolutePositioned: false, dirty: true,
    });
    // the clip is drawn in the object's own coordinate system, whose origin is the
    // object's centre: fold the drawn shape into that space
    const m = fabric.util.multiplyTransformMatrices(
      fabric.util.invertTransform(obj.calcTransformMatrix()),
      clip.calcTransformMatrix(),
    );
    fabric.util.applyTransformToObject(clip, m);
    clip.setCoords();
    setClip(obj, clip);
    obj._frameCut = true;
    obj.dirty = true;
    endCrop();
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
    toast(L('اتعمل قص الإطار — المنطقة اللي جوه بقت شفافة', 'Frame cut applied — the inside is transparent now'));
  });
}

// A crop for anything that is not a picture: the object keeps its own pixels and simply
// stops showing the part outside the frame. The frame is stored in the object's own space,
// so it travels with it when it is moved, scaled or rotated.
function applyClipCrop(obj, box) {
  box.clone((clip) => {
    clip.set({
      fill: '#000', stroke: null, strokeWidth: 0, strokeDashArray: null, opacity: 1, shadow: null,
      selectable: false, evented: false, excludeFromExport: false, name: '__crop',
      inverted: false, absolutePositioned: false, dirty: true,
    });
    const m = fabric.util.multiplyTransformMatrices(
      fabric.util.invertTransform(obj.calcTransformMatrix()),
      clip.calcTransformMatrix(),
    );
    fabric.util.applyTransformToObject(clip, m);
    clip.setCoords();
    setClip(obj, clip);
    obj._clipCrop = true;
    obj._frameCut = false;
    obj.dirty = true;
    endCrop();
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
    syncProps();
    toast(L('اتعمل القص — العنصر بيظهر جوه الإطار بس', 'Cropped — the element shows only inside the frame'));
  });
}

// Takes any crop off: a picture mask, a shape crop or a frame cut.
function clearCrop(obj) {
  obj.clipPath = null;
  obj._clipCrop = false;
  obj._frameCut = false;
  obj.dirty = true;
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncProps();
}

function clearFrameCut(obj) {
  const hadClip = Boolean(obj.clipPath);
  obj.clipPath = null;
  obj._frameCut = false;
  obj.dirty = true;
  // A cut made into the pixels left no clip path to remove: the picture from before the
  // first cut is put back instead.
  if (!hadClip && obj.type === 'image') {
    const before = obj._preFrameCut;
    obj._preFrameCut = null;
    if (before) {
      const img = new Image();
      img.onload = () => {
        replaceImagePixels(obj, img, before);
        obj.dirty = true;
        canvas.requestRenderAll();
        pushHistory();
        scheduleSave();
        syncProps();
      };
      img.src = before;
      return;
    }
    toast(L('القص متسجل في الصورة نفسها — «إرجاع الأصل» بيرجّع الصورة كاملة', 'The cut is in the picture itself — "Restore original" brings the whole picture back'), true);
  }
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncProps();
}

function cancelCrop() {
  if (cropState && cropState.clip !== undefined) {
    // a cancelled crop puts back the mask the object already had
    cropState.obj.clipPath = cropState.clip;
    cropState.obj.dirty = true;
  }
  endCrop();
  canvas.requestRenderAll();
  pushHistory();
}

function confirmCrop() {
  if (!cropState) return;
  const { obj, box } = cropState;
  // The mask is built from the frame's own transform, which is only unambiguous once the
  // frame is measured from its centre: a frame that was moved or re-anchored is put back
  // on its centre first, in exactly the same place on the page.
  if (box && (box.originX !== 'center' || box.originY !== 'center')) {
    const r = box.getBoundingRect(true, true);
    box.set({ originX: 'center', originY: 'center', left: r.left + r.width / 2, top: r.top + r.height / 2 });
    box.setCoords();
  }
  if (frameCut) { applyFrameCut(obj, box); return; }
  if (cropState.clipMode) { applyClipCrop(obj, box); return; }
  try {
    const br = box.getBoundingRect(true, true);
    const or = obj.getBoundingRect(true, true);
    const ix = Math.max(br.left, or.left);
    const iy = Math.max(br.top, or.top);
    const iw = Math.min(br.left + br.width, or.left + or.width) - ix;
    const ih = Math.min(br.top + br.height, or.top + or.height) - iy;
    if (iw < 4 || ih < 4) { toast(t('cropOutside'), true); return; }
    const sx = Math.abs(obj.scaleX) || 1;
    const sy = Math.abs(obj.scaleY) || 1;
    // position inside the image in its own pixels (mirror when the image is flipped)
    let nx = (ix - or.left) / sx;
    let ny = (iy - or.top) / sy;
    const nw = iw / sx;
    const nh = ih / sy;
    const mirX = Boolean(obj.flipX) !== (obj.scaleX < 0);
    const mirY = Boolean(obj.flipY) !== (obj.scaleY < 0);
    if (mirX) nx = obj.width - nx - nw;
    if (mirY) ny = obj.height - ny - nh;
    // The pixels that are on the page now — not the ones the picture was first loaded
    // with. Otherwise a second crop starts again from the whole picture and the first
    // crop is lost.
    const el = obj._element || obj._originalElement;
    const elW = el.naturalWidth || el.width || obj.width;
    const elH = el.naturalHeight || el.height || obj.height;
    const ratioX = obj.width ? elW / obj.width : 1;
    const ratioY = obj.height ? elH / obj.height : 1;
    let sx0 = nx * ratioX;
    let sy0 = ny * ratioY;
    let sw0 = nw * ratioX;
    let sh0 = nh * ratioY;
    // a flipped picture shows its other edge at the same place
    if (obj.flipX) sx0 = elW - sx0 - sw0;
    if (obj.flipY) sy0 = elH - sy0 - sh0;
    sx0 = Math.max(0, Math.min(elW - 4, sx0));
    sy0 = Math.max(0, Math.min(elH - 4, sy0));
    sw0 = Math.max(4, Math.min(sw0, elW - sx0));
    sh0 = Math.max(4, Math.min(sh0, elH - sy0));
    const off = document.createElement('canvas');
    off.width = Math.max(1, Math.round(sw0));
    off.height = Math.max(1, Math.round(sh0));
    const ctx = off.getContext('2d');
    ctx.drawImage(el, sx0, sy0, sw0, sh0, 0, 0, off.width, off.height);
    const finish = (maskCanvas) => {
    if (maskCanvas) {
      ctx.globalCompositeOperation = 'destination-in';
      ctx.drawImage(maskCanvas, 0, 0, off.width, off.height);
      ctx.globalCompositeOperation = 'source-over';
    }
    const newSrc = off.toDataURL('image/png');
    fabric.Image.fromURL(newSrc, (img) => {
      // the object now shows different pixels, so its asset id has to follow them
      replaceImagePixels(obj, img.getElement(), newSrc);
      obj.set({ left: ix, top: iy, width: off.width, height: off.height, cropX: 0, cropY: 0, scaleX: sx, scaleY: sy, flipX: Boolean(obj.flipX), flipY: Boolean(obj.flipY), clipPath: null });
      obj.dirty = true;
      obj.setCoords();
      endCrop();
      pushHistory();
      scheduleSave();
      toast(t('cropDone'));
    });
    };
    if (box.type === 'rect' && !box.rx && !box.angle) finish(null);
    else {
      box.clone((c) => {
        c.set({ fill: '#000', stroke: '#000', strokeDashArray: null, opacity: 1, shadow: null, selectable: false, evented: false });
        const sc = new fabric.StaticCanvas(null, { width: Math.max(1, Math.round(iw)), height: Math.max(1, Math.round(ih)) });
        // the frame is drawn in page space and the viewport shifts it onto the crop
        // corner: a turned or rounded frame keeps its shape instead of turning into a box
        sc.viewportTransform = [1, 0, 0, 1, -ix, -iy];
        sc.add(c);
        sc.renderAll();
        finish(sc.getElement());
      });
    }
  } catch (error) {
    console.error(error);
    toast(t('cropFailed'), true);
  }
}

function syncCropBar() {
  const bar = $('#crop-bar');
  if (!bar) return;
  const active = Boolean(cropState || freeCropTarget);
  bar.hidden = !active;
  if (!active) return;
  $('#crop-bar-hint').textContent = cropState
    ? (cropState.clipMode
      ? L('حرّكي الإطار وكبّريه أو صغّريه، والعنصر هيظهر جوه الإطار بس، ثم اضغطي تأكيد القص', 'Move and resize the frame: only what is inside it stays, then apply the crop')
      : t('cropHint'))
    : t('cropFreeHint');
  const ok = $('#crop-ok');
  ok.textContent = t('confirmCrop');
  ok.hidden = !cropState;
  $('#crop-cancel').textContent = t('cancelCrop');
  if (cropRotBar) {
    cropRotBar.wrap.hidden = !cropState;
    if (cropState) cropRotBar.input.value = String(Math.round(cropState.box.angle || 0));
  }
  $('#editor-panel').classList.remove('open');
}

$('#crop-ok').addEventListener('click', confirmCrop);
$('#crop-cancel').addEventListener('click', () => {
  if (cropState) cancelCrop();
  else if (freeCropTarget) {
    const obj = freeCropTarget;
    freeCropTarget = null;
    canvas.isDrawingMode = false;
    obj.set({ selectable: true, evented: true });
    canvas.setActiveObject(obj);
    syncProps();
  }
});

// free crop: draw a closed shape over the image, it becomes the mask
let freeCropTarget = null;
let freeCropMode = 'pixels';

function startFreeCrop(obj, hole, mode) {
  frameCut = Boolean(hole);
  freeCropMode = mode || (obj.type === 'image' ? 'pixels' : 'clip');
  freeCropTarget = obj;
  obj.set({ selectable: false, evented: false });
  canvas.discardActiveObject();
  canvas.isDrawingMode = true;
  canvas.freeDrawingBrush.color = 'rgba(124,92,191,0.6)';
  canvas.freeDrawingBrush.width = 2;
  toast(t('cropFreeHint'));
  syncProps();
}

function finishFreeCrop(path) {
  const obj = freeCropTarget;
  freeCropTarget = null;
  canvas.isDrawingMode = false;
  canvas.freeDrawingBrush.color = drawState.color;
  canvas.freeDrawingBrush.width = drawState.size;
  if (obj) {
    if (obj.type === 'image' && obj.getSrc && !obj._origSrc) obj._origSrc = obj.getSrc();
    obj.set({ selectable: true, evented: true });
    cropState = { obj, box: path, clipMode: freeCropMode === 'clip', clip: obj.clipPath || null };
    confirmCrop();
    if (cropState) cancelCrop();
    return;
  }
  syncProps();
}


async function restoreOriginal(obj) {
  const src = obj._origSrc || (obj._origAsset ? await assetUrl(obj._origAsset) : null);
  if (!src) return;
  fabric.Image.fromURL(src, (img) => {
    replaceImagePixels(obj, img._element || img.getElement(), src);
    if (obj._origAsset) { obj._assetId = obj._origAsset; obj.__pixelsSrc = null; obj._assetIdFor = null; }
    obj._adj = Object.assign({}, ADJ_DEFAULTS);
    obj.filters = [];
    obj.clipPath = null;
    obj._frameCut = false;
    obj._clipCrop = false;
    const { w, h } = pagePx();
    const scale = Math.min((w * 0.6) / img.width, (h * 0.6) / img.height, 1);
    obj.set({ scaleX: scale, scaleY: scale });
    obj.setCoords();
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
    syncProps();
  }, { crossOrigin: 'anonymous' });
}

// Transparency as a slider, for every element and for a whole selection.
function opacitySlider(obj) {
  const start = Math.round(((obj && obj.opacity != null ? obj.opacity : 1) * 100));
  const wrap = document.createElement('div');
  wrap.className = 'opacity-row';
  const range = document.createElement('input');
  range.type = 'range';
  range.min = '0'; range.max = '100'; range.step = '1';
  range.value = String(start);
  range.className = 'opacity-range';
  range.setAttribute('aria-label', L('شفافية العنصر', 'Element opacity'));
  const num = document.createElement('input');
  num.type = 'number';
  num.min = '0'; num.max = '100';
  num.value = String(start);
  num.className = 'opacity-num';
  num.title = '%';
  const apply = (value, commit) => {
    const v = Math.min(100, Math.max(0, Math.round(Number(value) || 0)));
    range.value = String(v);
    num.value = String(v);
    setProp({ opacity: v / 100 }, Boolean(commit));
    if (commit) scheduleSave();
  };
  range.addEventListener('input', () => apply(range.value, false));
  range.addEventListener('change', () => apply(range.value, true));
  num.addEventListener('change', () => apply(num.value, true));
  wrap.appendChild(range);
  wrap.appendChild(num);
  return wrap;
}

// Transparency for everything; crop and flip for everything that is not a picture (a
// picture already has its own, deeper crop tools right above).
function commonToolsPanel(panel, obj, single) {
  panel.appendChild(propRow(L('الشفافية', 'Opacity'), opacitySlider(obj)));
  if (!single || obj.type === 'image') return;

  const crop = document.createElement('div');
  crop.className = 'prop-btns';
  crop.appendChild(miniBtn(L('مستطيل', 'Rectangle'), () => startCrop(obj, 'rect', false, 'clip'), false, L('اسحبي الإطار وبعدين «تأكيد القص»', 'Drag the frame, then apply the crop')));
  crop.appendChild(miniBtn(L('دائرة', 'Circle'), () => startCrop(obj, 'circle', false, 'clip'), false, L('قص على شكل دائرة', 'Crop to a circle')));
  crop.appendChild(miniBtn(L('حر', 'Free'), () => startFreeCrop(obj, false, 'clip'), false, L('ارسمي حول الجزء اللي عايزة تسيبيه', 'Draw around the part to keep')));
  if (obj.clipPath || obj._frameCut) {
    crop.appendChild(miniBtn(L('إزالة القص', 'Remove crop'), () => clearCrop(obj), false, L('يرجّع العنصر كامل', 'Brings the element back whole')));
  }
  panel.appendChild(propRow(L('قص', 'Crop'), crop));

  const isText = obj.type === 'textbox' || obj.type === 'i-text';
  const flip = document.createElement('div');
  flip.className = 'prop-btns';
  flip.appendChild(miniBtn('⇄', () => { obj.set('scaleX', -(obj.scaleX || 1)); obj.setCoords(); canvas.requestRenderAll(); pushHistory(); scheduleSave(); syncProps(); }, false, L('قلب أفقي', 'Flip across')));
  flip.appendChild(miniBtn('⇅', () => { obj.set('scaleY', -(obj.scaleY || 1)); obj.setCoords(); canvas.requestRenderAll(); pushHistory(); scheduleSave(); syncProps(); }, false, L('قلب رأسي', 'Flip down')));
  if (!isText) {
    flip.appendChild(miniBtn(L('ظل', 'Shadow'), () => {
      if (obj.shadow) obj.set('shadow', null);
      else obj.set('shadow', new fabric.Shadow({ color: 'rgba(60,40,120,0.35)', blur: 10, offsetX: 3, offsetY: 4 }));
      obj.dirty = true;
      canvas.requestRenderAll();
      pushHistory();
      scheduleSave();
      syncProps();
    }, Boolean(obj.shadow), L('ظل خلف العنصر', 'Shadow behind the element')));
  }
  panel.appendChild(propRow(L('أدوات العنصر', 'Element tools'), flip));
}

function imageAdjustGroup(obj) {
  const group = document.createElement('div');
  group.className = 'prop-group';
  const head = document.createElement('div');
  head.className = 'prop-label adj-head';
  const title = document.createElement('span');
  title.textContent = t('adjustments');
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'adj-reset';
  reset.textContent = L('إعادة ضبط', 'Reset');
  reset.title = L('يرجّع الصورة زي ما كانت', 'Back to the original picture');
  reset.addEventListener('click', () => {
    obj._adj = Object.assign({}, ADJ_DEFAULTS);
    applyImageFilters(obj);
    pushHistory();
    scheduleSave();
    syncProps();
    toast(L('الصورة رجعت زي ما كانت', 'Adjustments cleared'));
  });
  head.append(title, reset);
  group.appendChild(head);

  const wrap = document.createElement('div');
  wrap.className = 'adj-sliders';
  const adj = imageAdj(obj);
  ADJ_ROWS.forEach(([key, ar, en, min, max]) => {
    const row = document.createElement('label');
    row.className = 'adj-row';
    const name = document.createElement('span');
    name.textContent = L(ar, en);
    const input = document.createElement('input');
    input.type = 'range';
    input.min = min;
    input.max = max;
    input.step = 1;
    input.value = adj[key];
    input.dataset.adj = key;
    const value = document.createElement('b');
    value.className = 'adj-val';
    value.textContent = adj[key];
    input.addEventListener('input', () => {
      adj[key] = Number(input.value);
      value.textContent = input.value;
      applyImageFiltersSoon(obj);
    });
    input.addEventListener('change', () => {
      applyImageFilters(obj);
      pushHistory();
      scheduleSave();
    });
    row.append(name, input, value);
    wrap.appendChild(row);
  });
  group.appendChild(wrap);

  const chips = document.createElement('div');
  chips.className = 'prop-btns adj-chips';
  chips.appendChild(miniBtn(L('أبيض وأسود', 'Black & white'), () => {
    adj.bw = adj.bw ? 0 : 1;
    applyImageFilters(obj);
    pushHistory();
    scheduleSave();
    syncProps();
  }, Boolean(adj.bw), L('يحوّل الصورة لأبيض وأسود', 'Turns the picture black and white')));
  group.appendChild(chips);
  return group;
}

function imagePropsPanel(panel, obj) {
  panel.appendChild(imageAdjustGroup(obj));

  panel.appendChild(propRow(t('masks'), (() => {
    const wrap = document.createElement('div');
    wrap.className = 'prop-btns mask-btns';
    [['maskCircle', 'circle'], ['maskRound', 'round'], ['maskStar', 'star'], ['maskHeart', 'heart'], ['removeMask', 'none']].forEach(([key, kind]) => {
      wrap.appendChild(miniBtn(t(key), () => (kind === 'none' ? applyMask(obj, 'none') : startCrop(obj, kind)), false, t(key)));
    });
    return wrap;
  })()));

  panel.appendChild(propRow(L('الخلفية', 'Background'), (() => {
    const wrap = document.createElement('div');
    wrap.className = 'prop-btns';
    wrap.appendChild(miniBtn(L('إزالة الخلفية', 'Remove background'), () => bgDialog(obj), false,
      L('بتمسح الخلفية السادة من الحواف — بيضا أو لون واحد', 'Clears a plain background from the edges — white or one colour')));
    wrap.appendChild(miniBtn(L('إزالة بالذكاء الاصطناعي', 'Remove with AI'), () => bgAiDialog(obj), false,
      L('لأي صورة — بيتحمّل الموديل أول مرة بس', 'For any picture — the model downloads the first time only')));
    wrap.appendChild(miniBtn(L('اعملي ستيكر', 'Make a sticker'), () => stickerDialog(obj), false,
      L('خلفية متشالة + إطار أبيض + حواف ناعمة + ظل، ويتحفظ في مكتبة الستيكرات', 'Cut background, white outline, soft edges, shadow — saved to the sticker library')));
    return wrap;
  })()));

  panel.appendChild(propRow(t('imageTools'), (() => {
    const wrap = document.createElement('div');
    wrap.className = 'prop-btns';
    wrap.appendChild(miniBtn(t('cropRect'), () => startCrop(obj, 'rect')));
    wrap.appendChild(miniBtn(t('cropFree'), () => startFreeCrop(obj)));
    wrap.appendChild(miniBtn(L('تدرّج فوق الصورة', 'Gradient over image'), () => addGradientOverImage(obj), false, L('يحط مستطيل تدرّج فوق الصورة', 'Lays a gradient rectangle over the image')));
    wrap.appendChild(miniBtn(L('النص يلف من اليمين', 'Text beside right'), () => wrapTextBeside(obj, 'right'), false, L('النص اللي جنب الصورة يوقف عند حافتها', 'Text beside the picture stops at its edge')));
    wrap.appendChild(miniBtn(L('من الشمال', 'Text beside left'), () => wrapTextBeside(obj, 'left'), false, L('النص اللي جنب الصورة يوقف عند حافتها', 'Text beside the picture stops at its edge')));
    if (canvas.getObjects().some((t) => t._wrap)) wrap.appendChild(miniBtn(L('إلغاء اللف', 'Undo wrap'), () => unwrapText(), false, L('يرجّع النص لعرضه الأصلي', 'Gives the text its full width back')));
    if (obj._latex) wrap.appendChild(miniBtn(t('editEquation'), () => equationDialog((latex) => insertEquation(latex, obj), obj._latex)));
    if (obj._3d) wrap.appendChild(miniBtn(L('تعديل الشكل المجسّم', 'Edit 3D shape'), () => open3dDialog(obj), false, L('لون، شفافية، زاوية، شكل', 'Colour, transparency, angle, shape')));
    wrap.appendChild(miniBtn(t('flipH'), () => { obj.set('scaleX', -(obj.scaleX || 1)); obj.setCoords(); canvas.requestRenderAll(); pushHistory(); scheduleSave(); }));
    if (obj._origSrc || obj._origAsset) wrap.appendChild(miniBtn(t('restoreOriginal'), () => softRun(() => restoreOriginal(obj))()));
    return wrap;
  })()));

  frameCutRow(panel, obj);
}

// ---------- selection / object ops ----------

function lockObject(obj, locked) {
  obj.locked = locked;
  obj.set({ selectable: !locked, evented: !locked, lockMovementX: locked, lockMovementY: locked, hasControls: !locked });
  if (obj.type === 'group' && obj._objects) {
    obj._objects.forEach((child) => { child.locked = locked; child.set({ selectable: !locked, evented: !locked }); });
  }
}

function lockAll(locked) {
  if (!canvas) return;
  canvas.getObjects().forEach((o) => { if (!o._master) lockObject(o, locked); });
  canvas.discardActiveObject();
  canvas.requestRenderAll();
  pushHistory();
  syncLayers();
  syncProps();
  toast(locked ? L('كل العناصر اتقفلت', 'Everything is locked') : L('كل العناصر اتفتحت', 'Everything is unlocked'));
}

function deleteActive() {
  const active = canvas.getActiveObjects().filter((o) => !o.locked && !o._master);
  if (!active.length) { toast(L('العنصر مقفول — افتحيه الأول', 'That object is locked'), true); return; }
  active.forEach((o) => canvas.remove(o));
  canvas.discardActiveObject();
  canvas.requestRenderAll();
}

let clipboard = null;
function cloneObj(obj) {
  return new Promise((resolve, reject) => {
    try {
      serializeAssets = false;
      obj.clone((cloned) => { serializeAssets = true; resolve(cloned); }, PERSIST_PROPS);
      serializeAssets = true;
    } catch (error) { serializeAssets = true; reject(error); }
  });
}
async function copyActive() {
  const obj = canvas.getActiveObject();
  if (!obj) return;
  clipboard = await cloneObj(obj);
}
async function pasteClipboard() {
  if (!clipboard) return;
  const cloned = await cloneObj(clipboard);
  cloned.set({ left: (cloned.left || 0) + 24, top: (cloned.top || 0) + 24, evented: true });
  if (cloned.type === 'activeSelection') {
    cloned.canvas = canvas;
    cloned.forEachObject((o) => canvas.add(o));
  } else {
    canvas.add(cloned);
  }
  canvas.setActiveObject(cloned);
  canvas.requestRenderAll();
}

function groupActive() {
  const sel = canvas.getActiveObject();
  if (!sel || sel.type !== 'activeSelection') return;
  sel.toGroup();
  canvas.requestRenderAll();
  pushHistory();
  syncLayers();
}
function ungroupActive() {
  const group = canvas.getActiveObject();
  if (!group || group.type !== 'group') return;
  group.toActiveSelection();
  canvas.requestRenderAll();
  pushHistory();
  syncLayers();
}

function alignActive(mode) {
  const obj = canvas.getActiveObject();
  if (!obj) return;
  const { w, h } = pagePx();
  const rect = obj.getBoundingRect(true, true);
  const z = canvas.getZoom();
  // positions are in canvas coordinates (page px)
  if (mode === 'left') obj.set('left', obj.left - rect.left);
  if (mode === 'right') obj.set('left', obj.left + (w - (rect.left + rect.width)));
  if (mode === 'centerH') obj.set('left', obj.left + (w / 2 - (rect.left + rect.width / 2)));
  if (mode === 'top') obj.set('top', obj.top - rect.top);
  if (mode === 'bottom') obj.set('top', obj.top + (h - (rect.top + rect.height)));
  if (mode === 'centerV') obj.set('top', obj.top + (h / 2 - (rect.top + rect.height / 2)));
  obj.setCoords();
  canvas.requestRenderAll();
  pushHistory();
}

function reorderActive(dir) {
  const obj = canvas.getActiveObject();
  if (!obj) return;
  if (dir === 'front') canvas.bringToFront(obj);
  else if (dir === 'back') canvas.sendToBack(obj);
  else if (dir === 'forward') canvas.bringForward(obj);
  else if (dir === 'backward') canvas.sendBackwards(obj);
  canvas.requestRenderAll();
  pushHistory();
  syncLayers();
}

// ---------- page navigation: previous / next / jump to a number ----------

function pageIndexNow() {
  if (!currentPage) return 1;
  const at = pages.findIndex((p) => p.id === currentPage.id);
  return at < 0 ? 1 : at + 1;
}

function syncPageNav() {
  const input = $('#page-jump');
  const total = $('#page-total');
  if (!input || !total) return;
  input.value = pageIndexNow();
  input.max = pages.length || 1;
  total.textContent = '/' + (pages.length || 1);
  const prev = $('#page-prev');
  const next = $('#page-next');
  if (prev) prev.disabled = pageIndexNow() <= 1;
  if (next) next.disabled = pageIndexNow() >= pages.length;
}

async function goToPage(n) {
  if (!pages.length) return;
  const at = Math.min(pages.length, Math.max(1, Math.round(n) || 1));
  const target = pages[at - 1];
  if (target && (!currentPage || target.id !== currentPage.id)) await loadPage(target);
  syncPageNav();
}

function pageNav() {
  const bar = $('#pages-bar');
  if (!bar || document.getElementById('page-nav')) return;
  const nav = document.createElement('div');
  nav.id = 'page-nav';
  nav.style.cssText = 'display:flex;align-items:center;gap:6px;margin-inline-start:10px;direction:ltr';
  nav.innerHTML = '<button class="add-page-btn" id="page-prev" title="الصفحة اللي قبلها">‹</button>'
    + '<input id="page-jump" type="number" min="1" value="1" title="روحي لصفحة رقم" style="width:54px;height:34px;text-align:center;border:1.5px solid #cfc6e6;border-radius:8px;font:700 13px Cairo,system-ui,sans-serif;color:#2a2340">'
    + '<span id="page-total" style="font:700 12px Cairo,system-ui,sans-serif;color:#6b6285">من 1</span>'
    + '<button class="add-page-btn" id="page-next" title="الصفحة اللي بعدها">›</button>';
  bar.insertBefore(nav, bar.firstChild);
  $('#page-prev').onclick = () => goToPage(pageIndexNow() - 1);
  $('#page-next').onclick = () => goToPage(pageIndexNow() + 1);
  $('#page-jump').onchange = () => {
    const n = Number($('#page-jump').value);
    if (n >= 1 && n <= pages.length) goToPage(n); else syncPageNav();
  };
  syncPageNav();
}

// ---------- master pages, page numbers, contents, text styles ----------

function masterData() {
  return (project && project.master) || {};
}

async function saveMaster(patch) {
  project = await updateProject(projectId, { master: Object.assign({}, masterData(), patch) });
  return masterData();
}

function pageNumber(page) {
  const at = pages.findIndex((p) => p.id === page.id);
  return at < 0 ? 1 : at + 1;
}

// Copies the master objects onto a canvas. They are excluded from the saved page, so
// they never end up inside a page, but they are drawn on screen, in thumbnails and in
// every export.
async function applyMasterTo(cv, page) {
  if (!cv || !page) return;
  const data = masterData();
  if (!data.json) return;
  if ((data.skip || []).indexOf(page.id) >= 0) return;
  cv.getObjects().filter((o) => o._master).forEach((o) => cv.remove(o));
  let parsed;
  try { parsed = await hydrateAssets(JSON.parse(data.json)); } catch (error) { return; }
  const objs = parsed.objects || [];
  if (!objs.length) return;
  const index = pageNumber(page);
  await new Promise((resolve) => {
    fabric.util.enlivenObjects(objs, (list) => {
      list.forEach((o) => {
        o.set({ selectable: false, evented: false, hoverCursor: 'default', excludeFromExport: true, _master: true });
        if (typeof o.text === 'string') o.set('text', o.text.replace(/\{\{page\}\}/g, String(index)));
        cv.add(o);
      });
      resolve();
    });
  });
  cv.renderAll();
}

let masterMode = false;

async function enterMaster() {
  if (masterMode || !currentPage) return;
  await saveNow();
  masterMode = true;
  const data = masterData();
  history = [];
  historyIndex = -1;
  loadingState = true;
  naming = { counters: {} };
  canvas.clear();
  canvas.backgroundColor = '#ffffff';
  if (data.json) {
    try {
      const parsed = await hydrateAssets(JSON.parse(data.json));
      await new Promise((resolve) => canvas.loadFromJSON(parsed, resolve));
    } catch (error) { /* start empty */ }
  }
  canvas.getObjects().forEach((o) => baseName(o));
  loadingState = false;
  canvas.renderAll();
  syncLayers();
  syncProps();
  pushHistory();
  updateMasterBar();
}

async function exitMaster() {
  if (!masterMode) return;
  masterMode = false;
  const json = JSON.stringify(canvas.toJSON(PERSIST_PROPS));
  await saveMaster({ json });
  updateMasterBar();
  const page = currentPage;
  await loadPage(page);
}

async function addPageNumberToMaster() {
  if (!masterMode) return;
  const { w, h } = pagePx();
  const txt = new fabric.Textbox('{{page}}', {
    left: w / 2, top: h - 46, width: 200, originX: 'center', fontSize: 16, fontFamily: DEFAULT_FONT,
    fill: '#6b6285', textAlign: 'center', name: 'رقم الصفحة',
  });
  canvas.add(txt);
  canvas.setActiveObject(txt);
  canvas.requestRenderAll();
  pushHistory();
  syncLayers();
  syncProps();
  toast(L('رقم الصفحة هيتغير في كل صفحة لوحده', 'The number changes on every page'));
}

async function toggleSkipPage() {
  if (!currentPage) return;
  const data = masterData();
  const skip = (data.skip || []).slice();
  const at = skip.indexOf(currentPage.id);
  if (at >= 0) skip.splice(at, 1); else skip.push(currentPage.id);
  await saveMaster({ skip });
  await loadPage(currentPage);
  toast(at >= 0 ? L('الصفحة دي بقت بالرئيسية', 'This page shows the master again') : L('الصفحة دي اتستثنت من الرئيسية', 'This page is excluded from the master'));
}

function updateMasterBar() {
  const bar = $('#master-bar');
  if (!bar) return;
  bar.hidden = !masterMode;
  if (!masterMode) return;
  const skipped = (masterData().skip || []).indexOf(currentPage && currentPage.id) >= 0;
  const skipBtn = bar.querySelector('#master-skip');
  if (skipBtn) skipBtn.textContent = skipped ? 'رجّعي الصفحة دي للرئيسية' : 'استثني الصفحة دي';
}

// ---------- table of contents ----------

async function buildTocEntries() {
  const out = [];
  for (let i = 0; i < pages.length; i++) {
    const full = await getFullPage(pages[i].id);
    if (!full || !full.json) continue;
    let data;
    try { data = JSON.parse(full.json); } catch (error) { continue; }
    (data.objects || []).forEach((o) => {
      if (!o._heading) return;
      const text = String(o.text || '').replace(/\s+/g, ' ').trim();
      if (text) out.push({ text, page: i + 1 });
    });
  }
  return out;
}

function tocText(entries) {
  if (!entries.length) return 'الفهرس فاضي — علّمي العناوين من لوحة الخصائص.';
  return entries.map((e) => e.text + '  ' + e.page).join('\n');
}

async function refreshToc(obj, record) {
  const entries = await buildTocEntries();
  obj.set('text', tocText(entries));
  obj.dirty = true;
  canvas.requestRenderAll();
  if (record) { pushHistory(); scheduleSave(); }
}

async function refreshTocs() {
  const list = canvas ? canvas.getObjects().filter((o) => o._toc) : [];
  for (const obj of list) {
    await refreshToc(obj, false);
    scheduleSave();
  }
}

async function insertToc() {
  if (!currentPage) return;
  const existing = canvas.getObjects().find((o) => o._toc);
  if (existing) {
    await refreshToc(existing, true);
    canvas.setActiveObject(existing);
    canvas.requestRenderAll();
    toast(L('الفهرس اتحدّث', 'Contents updated'));
    return;
  }
  const { w } = pagePx();
  const obj = new fabric.Textbox('الفهرس', {
    left: w / 2, top: 120, width: Math.min(520, w - 120), originX: 'center', fontSize: 18,
    fontFamily: DEFAULT_FONT, fill: '#2a2340', lineHeight: 1.9, textAlign: 'right', direction: 'rtl', name: 'الفهرس',
  });
  obj._toc = true;
  canvas.add(obj);
  await refreshToc(obj, true);
  canvas.setActiveObject(obj);
  canvas.requestRenderAll();
  syncLayers();
  syncProps();
}

// ---------- text styles ----------

const STYLE_KEYS = ['fontFamily', 'fontSize', 'fill', 'fontWeight', 'fontStyle', 'underline', 'lineHeight', 'charSpacing', 'textAlign', 'direction'];

function styleFromObject(obj) {
  const out = {};
  STYLE_KEYS.forEach((k) => { if (obj[k] !== undefined) out[k] = obj[k]; });
  if (typeof out.fill !== 'string') out.fill = '#1f2937';
  return out;
}

function styleNames() {
  return Object.keys((project && project.styles) || {});
}

async function applyStyleTo(obj, name) {
  const styles = (project && project.styles) || {};
  const props = styles[name];
  if (!props) return;
  obj.set(Object.assign({}, props, { _style: name }));
  obj.dirty = true;
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncProps();
}

async function saveStyleFromObject(obj, name) {
  if (!name) return;
  const styles = Object.assign({}, (project && project.styles) || {});
  styles[name] = styleFromObject(obj);
  project = await updateProject(projectId, { styles });
  obj.set('_style', name);
  pushHistory();
  scheduleSave();
  syncProps();
  toast(L('اتحفظ الستايل', 'Style saved'));
}

// Changing a style must change every text that wears it, on every page.
async function updateStyleEverywhere(name) {
  const styles = (project && project.styles) || {};
  if (!styles[name]) return;
  const props = styles[name];
  canvas.getObjects().forEach((o) => {
    if (o._style === name) { o.set(Object.assign({}, props)); o.dirty = true; }
  });
  canvas.requestRenderAll();
  for (const page of pages) {
    if (currentPage && page.id === currentPage.id) continue;
    const full = await getFullPage(page.id);
    if (!full || !full.json) continue;
    let data;
    try { data = JSON.parse(full.json); } catch (error) { continue; }
    let touched = false;
    (data.objects || []).forEach((o) => {
      if (o._style === name) { Object.assign(o, props); touched = true; }
    });
    if (touched) { full.json = JSON.stringify(data); await savePage(full); }
  }
  pushHistory();
  scheduleSave();
  syncProps();
  toast(L('الستايل اتحدّث في كل الصفحات', 'Style updated everywhere'));
}

function styleRow(panel, obj) {
  const wrap = document.createElement('div');
  wrap.className = 'prop-btns';
  const sel = document.createElement('select');
  sel.style.cssText = 'flex:1;min-width:0';
  const names = styleNames();
  const first = document.createElement('option');
  first.value = '';
  first.textContent = names.length ? 'اختاري ستايل' : 'مفيش ستايلات لسه';
  sel.appendChild(first);
  names.forEach((n) => {
    const opt = document.createElement('option');
    opt.value = n;
    opt.textContent = n;
    if (obj._style === n) opt.selected = true;
    sel.appendChild(opt);
  });
  sel.onchange = () => { if (sel.value) applyStyleTo(obj, sel.value); };
  wrap.appendChild(sel);
  wrap.appendChild(miniBtn(L('حفظ ستايل', 'Save style'), async () => {
    const name = await promptDialog(L('اسم الستايل', 'Style name'), obj._style || L('عنوان الدرس', 'Lesson title'));
    if (name) saveStyleFromObject(obj, name);
  }, false, L('يحفظ شكل النص الحالي كستايل', 'Saves the current look as a style')));
  if (obj._style) {
    wrap.appendChild(miniBtn(L('تحديث', 'Update'), async () => {
      const styles = Object.assign({}, (project && project.styles) || {});
      styles[obj._style] = styleFromObject(obj);
      project = await updateProject(projectId, { styles });
      updateStyleEverywhere(obj._style);
    }, false, L('يخلي كل النصوص بالستايل ده تاخد الشكل الحالي', 'Pushes this look to every text using the style')));
  }
  panel.appendChild(propRow(L('ستايل النص', 'Text style'), wrap));
}

// ---------- import a Word file (.docx) into new pages ----------

// Heavy libraries are fetched the first time they are used, never when the page opens.
const lazyScripts = {};
function loadScriptOnce(src) {
  if (lazyScripts[src]) return lazyScripts[src];
  lazyScripts[src] = new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.onload = () => resolve(true);
    el.onerror = () => { lazyScripts[src] = null; reject(new Error('failed ' + src)); };
    document.head.appendChild(el);
  });
  return lazyScripts[src];
}

async function importDocx(file) {
  if (!window.mammoth) {
    toast(L('بجهّز قارئ ملفات Word...', 'Loading the Word reader...'));
    try { await loadScriptOnce('mammoth.browser.min.js'); } catch (e) { toast(L('مقدرتش أحمّل مكتبة Word — اتأكدي من النت', 'Could not load the Word library'), true); return; }
  }
  if (!window.mammoth) { toast(L('مكتبة Word مش محمّلة', 'The Word library is not loaded'), true); return; }
  toast(L('بقرأ الملف...', 'Reading the file...'));
  let html = '';
  try {
    const arrayBuffer = await file.arrayBuffer();
    const out = await window.mammoth.convertToHtml({ arrayBuffer });
    html = out.value || '';
  } catch (error) {
    toast(L('مقدرتش أقرأ الملف. اتأكدي إنه .docx', 'Could not read the file. Make sure it is a .docx'), true);
    return;
  }
  const doc = new DOMParser().parseFromString('<div id="__docx">' + html + '</div>', 'text/html');
  const root = doc.getElementById('__docx');
  const blocks = [];
  [...(root ? root.children : [])].forEach((node) => {
    const tag = node.tagName.toLowerCase();
    if (tag === 'ul' || tag === 'ol') {
      [...node.querySelectorAll('li')].forEach((li) => {
        const text = li.textContent.replace(/\s+/g, ' ').trim();
        if (text) blocks.push({ tag: 'li', text: '• ' + text });
      });
      return;
    }
    const text = node.textContent.replace(/\s+/g, ' ').trim();
    if (text) blocks.push({ tag, text });
  });
  if (!blocks.length) { toast(L('الملف فاضي', 'The file has no text'), true); return; }

  const { w, h } = pagePx();
  const margin = 60;
  const width = w - margin * 2;
  const made = [];
  let current = [];
  let y = margin;
  blocks.forEach((b) => {
    const isHeading = /^h[1-3]$/.test(b.tag);
    const size = b.tag === 'h1' ? 32 : b.tag === 'h2' ? 26 : b.tag === 'h3' ? 22 : 18;
    const obj = new fabric.Textbox(b.text, {
      left: margin, top: y, width, fontSize: size, fontFamily: DEFAULT_FONT,
      fill: isHeading ? '#2a2340' : '#1f2937', fontWeight: isHeading ? 'bold' : 'normal',
      lineHeight: 1.5, direction: 'rtl', textAlign: 'right',
    });
    if (isHeading) obj._heading = true;
    const step = obj.height + (isHeading ? 18 : 10);
    if (y + step > h - margin && current.length) {
      made.push(current);
      current = [];
      y = margin;
      obj.set('top', y);
    }
    current.push(obj);
    y += step;
  });
  if (current.length) made.push(current);

  const firstNew = pages.length;
  for (const objs of made) {
    const page = await addPage(projectId);
    page.json = JSON.stringify({ version: fabric.version, objects: objs.map((o) => o.toObject(PERSIST_PROPS)), background: '' });
    await savePage(page);
  }
  pages = await getPageList(projectId);
  await loadPage(pages[Math.min(firstNew, pages.length - 1)]);
  renderPagesBar();
  toast(L('اتضافت ' + made.length + ' صفحة من الملف', 'Added ' + made.length + ' pages from the file'));
}

function wordImportButton() {
  const topbar = document.querySelector('.editor-topbar');
  if (!topbar || document.getElementById('btn-word')) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  input.hidden = true;
  input.onchange = () => {
    const f = input.files && input.files[0];
    input.value = '';
    if (f) importDocx(f);
  };
  document.body.appendChild(input);
  const btn = document.createElement('button');
  btn.className = 'icon-btn';
  btn.id = 'btn-word';
  btn.title = 'استيراد ملف Word';
  btn.textContent = 'W';
  btn.onclick = () => input.click();
  const anchor = document.getElementById('btn-toc') || topbar.querySelector('.topbar-spacer');
  if (anchor && anchor.after) anchor.after(btn); else topbar.appendChild(btn);
}

// Resolution picker for the export dialog: normal, print, or high print.
function printQualityField() {
  const dialog = document.querySelector('#dialog-export .dialog');
  if (!dialog || document.getElementById('ex-print-field')) return;
  const field = document.createElement('div');
  field.className = 'field';
  field.id = 'ex-print-field';
  field.innerHTML = '<label>جودة الطباعة</label>'
    + '<select id="ex-print">'
    + '<option value="2">عادية — للشاشة والواتساب</option>'
    + '<option value="3">طباعة — ٣ أضعاف الدقة</option>'
    + '<option value="4">طباعة عالية — ٤ أضعاف الدقة</option>'
    + '</select>';
  const actions = dialog.querySelector('.dialog-actions');
  if (actions) dialog.insertBefore(field, actions); else dialog.appendChild(field);
}

function extrasBar() {
  printQualityField();
  wordImportButton();
  const topbar = document.querySelector('.editor-topbar');
  if (!topbar || document.getElementById('btn-master')) return;
  const master = document.createElement('button');
  master.className = 'icon-btn';
  master.id = 'btn-master';
  master.title = 'الصفحات الرئيسية';
  master.textContent = '▤';
  master.onclick = () => (masterMode ? exitMaster() : enterMaster());
  const toc = document.createElement('button');
  toc.className = 'icon-btn';
  toc.id = 'btn-toc';
  toc.title = 'فهرس المحتويات';
  toc.textContent = '☰';
  toc.onclick = insertToc;
  const spacer = topbar.querySelector('.topbar-spacer');
  if (spacer) { spacer.after(master); master.after(toc); } else { topbar.appendChild(master); topbar.appendChild(toc); }

  const bar = document.createElement('div');
  bar.id = 'master-bar';
  bar.hidden = true;
  bar.style.cssText = 'position:fixed;top:56px;left:0;right:0;z-index:60;display:flex;gap:8px;align-items:center;justify-content:center;flex-wrap:wrap;padding:8px;background:#5b3fa3;color:#fff;font:700 13px Cairo,system-ui,sans-serif;direction:rtl';
  bar.innerHTML = '<span>انتي بتعدلي الصفحة الرئيسية — اللي هيتحط هنا هيظهر في كل الصفحات</span>'
    + '<button id="master-num" class="mini-btn" type="button">رقم الصفحة</button>'
    + '<button id="master-skip" class="mini-btn" type="button">استثني الصفحة دي</button>'
    + '<button id="master-done" class="mini-btn" type="button">خلصت</button>';
  document.body.appendChild(bar);
  bar.querySelector('#master-num').onclick = addPageNumberToMaster;
  bar.querySelector('#master-skip').onclick = toggleSkipPage;
  bar.querySelector('#master-done').onclick = exitMaster;
}

// ---------- properties panel ----------

function propRow(labelText, control) {
  const group = document.createElement('div');
  group.className = 'prop-group';
  const label = document.createElement('div');
  label.className = 'prop-label';
  label.textContent = labelText;
  const row = document.createElement('div');
  row.className = 'prop-row';
  (Array.isArray(control) ? control : [control]).forEach((c) => row.appendChild(c));
  group.appendChild(label);
  group.appendChild(row);
  return group;
}

function numInput(value, onChange, min, max) {
  const input = document.createElement('input');
  input.type = 'number';
  input.value = Math.round(value * 100) / 100;
  if (min !== undefined) input.min = min;
  if (max !== undefined) input.max = max;
  input.addEventListener('change', () => onChange(Number(input.value)));
  return input;
}

// ---------- colours: hex codes and gradients ----------

// Two-letter language pick for the few labels that live only in this file.
function L(ar, en) { return getLang() === 'en' ? en : ar; }

let probeCtx = null;
// Any CSS colour the browser understands -> the string the canvas normalises it to.
// Returns null when the browser rejects the value.
function probeFill(raw) {
  if (!probeCtx) probeCtx = document.createElement('canvas').getContext('2d');
  const sentinel = '#010203';
  probeCtx.fillStyle = sentinel;
  probeCtx.fillStyle = raw;
  if (probeCtx.fillStyle === sentinel && String(raw).trim().toLowerCase() !== sentinel) return null;
  return probeCtx.fillStyle;
}

function isGradientFill(value) {
  return Boolean(value && typeof value === 'object' && value.colorStops && value.colorStops.length);
}

// { hex, alpha } for a colour string or a gradient (its first stop).
function readColor(value) {
  if (isGradientFill(value)) {
    const stops = value.colorStops.slice().sort((a, b) => a.offset - b.offset);
    const got = readColor(stops[0].color);
    if (got && typeof stops[0].opacity === 'number') got.alpha = stops[0].opacity;
    return got;
  }
  if (typeof value !== 'string' || !value) return null;
  const out = probeFill(value);
  if (!out) return null;
  if (out.charAt(0) === '#') return { hex: out.toLowerCase(), alpha: 1 };
  const inner = (out.match(/rgba?\(([^)]+)\)/i) || [])[1];
  if (!inner) return null;
  const nums = inner.split(',').map((s) => parseFloat(s));
  const hex = '#' + nums.slice(0, 3).map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')).join('');
  return { hex, alpha: nums.length > 3 ? nums[3] : 1 };
}

function toHex(color) {
  const got = readColor(color);
  return got ? got.hex : '#7c5cbf';
}

const HEX_RE = /^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

// A colour swatch plus a box where the code can be typed (#22AA55, 22aa55 or #2a5).
function colorInput(value, onChange) {
  const start = readColor(value) || { hex: '#7c5cbf', alpha: 1 };
  const wrap = document.createElement('div');
  wrap.className = 'prop-btns';
  wrap.style.cssText = 'flex:1;min-width:0;flex-wrap:nowrap;align-items:center';
  const picker = document.createElement('input');
  picker.type = 'color';
  picker.value = start.hex;
  picker.style.cssText = 'flex:none;cursor:pointer';
  const code = document.createElement('input');
  code.type = 'text';
  code.value = start.hex;
  code.dir = 'ltr';
  code.spellcheck = false;
  code.autocomplete = 'off';
  code.maxLength = 9;
  code.setAttribute('aria-label', L('كود اللون', 'Colour code'));
  code.title = L('اكتبي كود اللون زي #22AA55', 'Type a colour code such as #22AA55');
  code.style.cssText = 'flex:1 1 60px;width:auto;min-width:60px;min-height:38px;padding:4px 6px;text-align:center;'
    + 'border:1.5px solid var(--hairline, #cfc6e6);border-radius:7px;background:var(--surface, #fff);color:var(--ink, #1f2937);'
    + 'font-family:ui-monospace,Menlo,monospace;font-size:13px;font-weight:700;letter-spacing:.4px';
  let timer = null;
  const send = (hex, now) => {
    clearTimeout(timer);
    if (now) onChange(hex);
    else timer = setTimeout(() => onChange(hex), 180);
  };
  const parseCode = () => {
    const raw = code.value.trim().replace(/^#/, '');
    if (!HEX_RE.test('#' + raw)) return null;
    const full = raw.length === 3 ? [...raw].map((c) => c + c).join('') : raw.slice(0, 6);
    return '#' + full.toLowerCase();
  };
  code.addEventListener('input', () => {
    const hex = parseCode();
    code.style.borderColor = hex || !code.value.trim() ? '' : '#d64545';
    if (hex) { picker.value = hex; send(hex, false); }
  });
  const settle = () => {
    const hex = parseCode();
    if (hex) { code.value = hex; picker.value = hex; code.style.borderColor = ''; send(hex, true); }
    else if (code.value.trim()) { code.value = picker.value; code.style.borderColor = ''; }
  };
  code.addEventListener('change', settle);
  code.addEventListener('blur', settle);
  code.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); code.blur(); } });
  picker.addEventListener('input', () => { code.value = picker.value; code.style.borderColor = ''; send(picker.value, false); });
  picker.addEventListener('change', () => { code.value = picker.value; send(picker.value, true); });
  wrap.appendChild(picker);
  wrap.appendChild(code);
  return wrap;
}

// One colour stop -> { hex, alpha }.
function readStop(stop) {
  if (!stop) return null;
  const got = readColor(stop.color);
  if (got && typeof stop.opacity === 'number') got.alpha = stop.opacity;
  return got;
}

// The gradient currently on an object, or null for a plain colour.
// Every stop is kept, so a shape can carry three, four or more colours.
function gradientState(obj) {
  if (!isGradientFill(obj.fill)) return null;
  const stops = obj.fill.colorStops.slice().sort((a, b) => a.offset - b.offset).map((stop) => {
    const got = readStop(stop) || { hex: '#7c5cbf', alpha: 1 };
    return { hex: got.hex, alpha: got.alpha, offset: typeof stop.offset === 'number' ? stop.offset : 0 };
  });
  const co = obj.fill.coords || {};
  const angle = Math.round((Math.atan2((co.x2 || 0) - (co.x1 || 0), (co.y2 || 1) - (co.y1 || 0)) * 180) / Math.PI);
  return {
    type: obj.fill.type === 'radial' ? 'radial' : 'linear',
    stops: stops.length ? stops : [{ hex: '#7c5cbf', alpha: 1, offset: 0 }, { hex: '#7c5cbf', alpha: 0, offset: 1 }],
    angle: ((angle % 360) + 360) % 360,
  };
}

// Angle 0 runs from the top edge to the bottom edge, 90 from left to right.
// Percentage units keep the gradient glued to the object when it is resized.
function makeGradient(angle, from, to) {
  return buildGradient({
    type: 'linear',
    angle,
    stops: [
      { hex: from.hex, alpha: from.alpha, offset: 0 },
      { hex: to.hex, alpha: to.alpha, offset: 1 },
    ],
  });
}

function paintGradient(obj, state, record) {
  obj.set('fill', buildGradient(state));
  obj.dirty = true;
  canvas.requestRenderAll();
  if (record !== false) pushHistory();
  scheduleSave();
}

// The fill row of the properties panel: plain colour, or a two-stop gradient.
function fillPanel(panel, labelText, obj) {
  const state = gradientState(obj);
  if (!state) {
    const solid = readColor(obj.fill) || { hex: '#7c5cbf', alpha: 1 };
    const wrap = document.createElement('div');
    wrap.className = 'prop-btns';
    wrap.style.cssText = 'flex:1;min-width:0;flex-wrap:nowrap;align-items:center';
    wrap.appendChild(colorInput(solid.hex, (hex) => {
      obj.set('fill', hex);
      obj.dirty = true;
      canvas.requestRenderAll();
      pushHistory();
    }));
    wrap.appendChild(miniBtn(L('تدرّج', 'Gradient'), () => {
      obj.set('fill', makeGradient(0, { hex: solid.hex, alpha: 1 }, { hex: solid.hex, alpha: 0 }));
      obj.dirty = true;
      canvas.requestRenderAll();
      pushHistory();
      syncProps();
    }, false, L('تدرّج لوني', 'Colour gradient')));
    panel.appendChild(propRow(labelText, wrap));
    return;
  }

  const head = document.createElement('div');
  head.className = 'prop-btns';
  head.style.cssText = 'flex:1;min-width:0;flex-wrap:nowrap;align-items:center';
  head.appendChild(miniBtn(L('لون واحد', 'Solid'), () => {
    obj.set('fill', state.stops[0].hex);
    obj.dirty = true;
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
    syncProps();
  }, false, L('إلغاء التدرّج', 'Remove the gradient')));
  head.appendChild(miniBtn(L('تدرّج', 'Gradient'), () => {}, true));
  head.appendChild(miniBtn(L('خطّي', 'Linear'), () => {
    state.type = 'linear';
    paintGradient(obj, state, true);
    syncProps();
  }, state.type !== 'radial', L('تدرّج على خط مستقيم', 'A gradient along a straight line')));
  head.appendChild(miniBtn(L('دائري', 'Radial'), () => {
    state.type = 'radial';
    paintGradient(obj, state, true);
    syncProps();
  }, state.type === 'radial', L('تدرّج من النص للبرّا', 'A gradient from the middle outwards')));
  panel.appendChild(propRow(labelText, head));

  state.stops.forEach((stop, i) => {
    const row = document.createElement('div');
    row.className = 'prop-btns';
    row.style.cssText = 'flex:1;min-width:0;flex-wrap:nowrap;align-items:center';
    row.appendChild(colorInput(stop.hex, (hex) => {
      stop.hex = hex;
      paintGradient(obj, state, true);
    }));
    const alpha = numInput(Math.round(stop.alpha * 100), (v) => {
      stop.alpha = Math.min(100, Math.max(0, v)) / 100;
      paintGradient(obj, state, true);
    }, 0, 100);
    alpha.style.cssText = 'flex:0 0 56px;width:56px';
    alpha.title = L('شفافية اللون %', 'Colour opacity %');
    row.appendChild(alpha);
    const where = numInput(Math.round((stop.offset || 0) * 100), (v) => {
      stop.offset = Math.min(100, Math.max(0, v)) / 100;
      paintGradient(obj, state, true);
    }, 0, 100);
    where.style.cssText = 'flex:0 0 56px;width:56px';
    where.title = L('مكان اللون على التدرّج %', 'Where the colour sits, %');
    row.appendChild(where);
    if (state.stops.length > 2) {
      row.appendChild(miniBtn('✕', () => {
        state.stops.splice(i, 1);
        paintGradient(obj, state, true);
        syncProps();
      }, false, L('شيل اللون ده', 'Remove this colour')));
    }
    panel.appendChild(propRow(L('لون ' + (i + 1), 'Colour ' + (i + 1)), row));
  });

  const more = document.createElement('div');
  more.className = 'prop-btns';
  more.appendChild(miniBtn(L('+ لون', '+ Colour'), () => {
    const last = state.stops[state.stops.length - 1];
    const before = state.stops[state.stops.length - 2] || state.stops[0];
    state.stops.splice(state.stops.length - 1, 0, {
      // a colour of its own, so the new stop is visible straight away
      hex: mixHex(before.hex, '#ffffff', 0.45),
      alpha: before.alpha,
      offset: ((before.offset || 0) + (last.offset == null ? 1 : last.offset)) / 2,
    });
    paintGradient(obj, state, true);
    syncProps();
  }, false, L('تدرّج بأكتر من لونين', 'A gradient with more than two colours')));
  panel.appendChild(propRow(L('ألوان التدرّج', 'Gradient colours'), more));

  if (state.type !== 'radial') {
    const angleRow = document.createElement('div');
    angleRow.className = 'prop-btns';
    angleRow.style.cssText = 'flex:1;min-width:0;flex-wrap:nowrap;align-items:center';
    angleRow.appendChild(numInput(state.angle, (v) => {
      state.angle = ((Math.round(v) % 360) + 360) % 360;
      paintGradient(obj, state, true);
    }, 0, 360));
    [['↓', 0, L('من فوق لتحت', 'Top to bottom')], ['→', 90, L('من الشمال لليمين', 'Left to right')], ['↘', 45, L('مائل', 'Diagonal')]]
      .forEach(([glyph, value, title]) => {
        angleRow.appendChild(miniBtn(glyph, () => {
          state.angle = value;
          paintGradient(obj, state, true);
          syncProps();
        }, state.angle === value, title));
      });
    panel.appendChild(propRow(L('اتجاه التدرّج', 'Gradient direction'), angleRow));
  }
}

// The "قص الإطار" row: pick the shape of the hole, drag it over the area to remove,
// then confirm. It uses the same confirm bar as the normal crop.
function frameCutRow(panel, obj) {
  const wrap = document.createElement('div');
  wrap.className = 'prop-btns';
  [['مستطيل', 'rect', 'Rectangle'], ['دائرة', 'circle', 'Circle'], ['مثلث', 'triangle', 'Triangle'],
    ['مضلع', 'polygon', 'Polygon'], ['نجمة', 'star', 'Star'], ['قلب', 'heart', 'Heart'], ['حواف دائرية', 'round', 'Rounded']]
    .forEach(([ar, kind, en]) => {
      wrap.appendChild(miniBtn(L(ar, en), () => startCrop(obj, kind, true), false, L('قص الإطار', 'Frame cut')));
    });
  wrap.appendChild(miniBtn(L('حر', 'Free'), () => startFreeCrop(obj, true), false, L('ارسمي المنطقة اللي عايزة تشيلها', 'Draw the area to remove')));
  if (obj._frameCut) wrap.appendChild(miniBtn(L('إلغاء القص', 'Undo cut'), () => clearFrameCut(obj), false, L('يرجّع الإطار كامل', 'Brings the frame back')));
  panel.appendChild(propRow(L('قص الإطار', 'Frame cut'), wrap));
  if (obj._frameCut) {
    const hint = document.createElement('div');
    hint.className = 'prop-empty';
    hint.textContent = L('جوه الشكل فراغ شفاف، وبيمشي مع الشكل لما تحركيه.', 'The shape has a transparent hole that moves with it.');
    panel.appendChild(hint);
  }
}

// Images have no fill, so this lays a gradient rectangle exactly over the image.
function addGradientOverImage(img) {
  const rect = new fabric.Rect({
    left: img.left,
    top: img.top,
    originX: img.originX,
    originY: img.originY,
    width: img.width,
    height: img.height,
    scaleX: img.scaleX,
    scaleY: img.scaleY,
    angle: img.angle || 0,
    strokeWidth: 0,
  });
  rect.name = L('تدرّج', 'Gradient');
  rect.set('fill', makeGradient(0, { hex: '#000000', alpha: 0.65 }, { hex: '#000000', alpha: 0 }));
  canvas.add(rect);
  const at = canvas.getObjects().indexOf(img);
  if (at >= 0) canvas.moveTo(rect, Math.min(canvas.getObjects().length - 1, at + 1));
  canvas.setActiveObject(rect);
  canvas.requestRenderAll();
  pushHistory();
  syncLayers();
  syncProps();
}

function miniBtn(label, onClick, active, titleText) {
  const btn = document.createElement('button');
  btn.className = 'mini-btn' + (active ? ' active' : '');
  btn.textContent = label;
  if (titleText) btn.title = titleText;
  btn.addEventListener('click', onClick);
  return btn;
}

function setProp(props, redraw) {
  const targets = canvas.getActiveObjects();
  if (!targets.length) return;
  targets.forEach((obj) => {
    if (obj.type === 'activeSelection') {
      obj.forEachObject((o) => o.set(props));
    }
    obj.set(props);
    if (obj.dirty !== undefined) obj.dirty = true;
  });
  canvas.requestRenderAll();
  if (redraw !== false) pushHistory();
}

function syncProps() {
  syncCropBar();
  const panel = $('#panel-props');
  panel.innerHTML = '';
  const obj = canvas && canvas.getActiveObject();
  if (cropState) {
    const hint = document.createElement('div');
    hint.className = 'prop-empty';
    hint.textContent = cropState.clipMode
      ? L('العنصر هيظهر جوه الإطار بس. حرّكي الإطار أو كبّريه، وبعدين «تأكيد القص».', 'Only what is inside the frame stays. Move or resize it, then apply the crop.')
      : t('cropHint');
    panel.appendChild(hint);
    const wrap = document.createElement('div');
    wrap.className = 'prop-btns';
    wrap.appendChild(miniBtn(t('confirmCrop'), confirmCrop));
    wrap.appendChild(miniBtn(t('cancelCrop'), cancelCrop));
    panel.appendChild(propRow(t('cropRect'), wrap));
    return;
  }
  if (freeCropTarget) {
    const hint = document.createElement('div');
    hint.className = 'prop-empty';
    hint.textContent = t('cropFreeHint');
    panel.appendChild(hint);
    return;
  }
  if (obj && (obj._table || obj._chart)) {
    const wrap = document.createElement('div');
    wrap.className = 'prop-btns';
    wrap.appendChild(miniBtn(obj._table ? 'تعديل الجدول' : 'تعديل البيانات', () => (obj._table ? editTable(obj) : editChart(obj))));
    panel.appendChild(propRow(obj._table ? 'جدول' : 'رسم بياني', wrap));
    const hint = document.createElement('div');
    hint.className = 'prop-empty';
    hint.textContent = 'اسحبي الشكل من أي مكان لتحريكه، والدوائر على الحواف للتكبير والتصغير.';
    panel.appendChild(hint);
  }
  if (tool === 'draw') {
    panel.appendChild(propRow(t('brushColor'), colorInput(drawState.color, (v) => { drawState.color = v; canvas.freeDrawingBrush.color = v; })));
    panel.appendChild(propRow(t('brushSize'), numInput(drawState.size, (v) => { drawState.size = Math.max(1, v); canvas.freeDrawingBrush.width = drawState.size; }, 1, 80)));
    return;
  }
  if (tool === 'eraser') {
    panel.appendChild(propRow(t('brushSize'), numInput(drawState.size, (v) => { drawState.size = Math.max(2, v); }, 2, 80)));
    return;
  }
  if (!obj) {
    const empty = document.createElement('div');
    empty.className = 'prop-empty';
    empty.textContent = t('emptyLayers');
    panel.appendChild(empty);
    pageStylePanel(panel);
    updateOverflowNote();
    return;
  }

  const isText = obj.type === 'textbox' || obj.type === 'i-text';
  const single = obj.type !== 'activeSelection';

  // The two page buttons sit at the top: they are the first thing wanted when an
  // element is in the wrong page, and the panel below them is long.
  const across = document.createElement('div');
  across.className = 'prop-btns';
  across.appendChild(miniBtn(L('نقل لصفحة', 'Move to page'), () => openPagePicker('move'), false, L('ينقل العنصر لصفحة تانية', 'Moves the element to another page')));
  across.appendChild(miniBtn(L('نسخ لصفحة', 'Copy to page'), () => openPagePicker('copy'), false, L('ينسخ العنصر لصفحة تانية', 'Copies the element to another page')));
  panel.appendChild(propRow(L('بين الصفحات', 'Across pages'), across));

  // The same basic tools for every element: transparency first, then crop and flip. A
  // rectangle or a text box is no longer a second-class citizen next to a picture.
  commonToolsPanel(panel, obj, single);
  if (single && obj._chem) chemPropsPanel(panel, obj);
  if (obj.type === 'image' && single) {
    imagePropsPanel(panel, obj);
  }

  if (isText) {
    const fontSel = document.createElement('select');
    ['Cairo', 'Arial', 'Times New Roman', 'Courier New'].forEach((f) => {
      const opt = document.createElement('option');
      opt.value = f;
      opt.textContent = f;
      fontSel.appendChild(opt);
    });
    fontSel.value = obj.fontFamily || 'Cairo';
    fontSel.addEventListener('change', () => setProp({ fontFamily: fontSel.value }));
    panel.appendChild(propRow(t('font'), fontSel));
    // The library opens right here, over the properties panel.
    const fontLibBtn = miniBtn(L('مكتبة الخطوط', 'Font library'), () => toggleFontLibrary(fontLibBox), false,
      L('تفتح هنا فوق اللوحة — اختاري الخط وبعدها ظبطي باقي السمات', 'Opens here over the panel — pick the font, then set the rest'));
    panel.appendChild(propRow(L('الخطوط', 'Fonts'), fontLibBtn));
    const fontLibBox = document.createElement('div');
    fontLibBox.className = 'font-box';
    panel.appendChild(fontLibBox);
    panel.appendChild(propRow(t('fontSize'), numInput(obj.fontSize || 22, (v) => setProp({ fontSize: Math.max(6, v) }), 6, 400)));
    fillPanel(panel, t('textColor'), obj);
    panel.appendChild(propRow(L('لون جزء من النص', 'Colour part of the text'), textPartColorRow(obj)));
    const styles = document.createElement('div');
    styles.className = 'prop-btns';
    styles.appendChild(miniBtn('B', () => setProp({ fontWeight: (obj.fontWeight === 'bold' || obj.fontWeight >= 700) ? 'normal' : 'bold' }), obj.fontWeight === 'bold' || obj.fontWeight >= 700, 'Bold'));
    styles.appendChild(miniBtn('I', () => setProp({ fontStyle: obj.fontStyle === 'italic' ? 'normal' : 'italic' }), obj.fontStyle === 'italic', 'Italic'));
    styles.appendChild(miniBtn('U', () => setProp({ underline: !obj.underline }), obj.underline, 'Underline'));
    panel.appendChild(propRow(t('font'), styles));
    const aligns = document.createElement('div');
    aligns.className = 'prop-btns';
    aligns.appendChild(miniBtn('⇥', () => setProp({ textAlign: 'right' }), obj.textAlign === 'right', t('alignRight')));
    aligns.appendChild(miniBtn('≡', () => setProp({ textAlign: 'center' }), obj.textAlign === 'center', t('alignCenter')));
    aligns.appendChild(miniBtn('⇤', () => setProp({ textAlign: 'left' }), obj.textAlign === 'left', t('alignLeft')));
    panel.appendChild(propRow(t('align'), aligns));
    panel.appendChild(propRow(L('المسافة بين السطور', 'Line height'), textRangeRow(
      L('السطور', 'Lines'),
      Math.min(2.5, Math.max(0.8, Number(obj.lineHeight) || 1.4)),
      '0.8', '2.5', '0.05',
      (v) => Number(v).toFixed(2),
      (v) => { obj.set('lineHeight', v); obj.dirty = true; canvas.requestRenderAll(); },
      () => { pushHistory(); scheduleSave(); })));
    const dirRow = document.createElement('div');
    dirRow.className = 'prop-btns';
    dirRow.appendChild(miniBtn('RTL', () => setProp({ direction: 'rtl', textAlign: 'right' }), obj.direction !== 'ltr', t('rtl')));
    dirRow.appendChild(miniBtn('LTR', () => setProp({ direction: 'ltr', textAlign: 'left' }), obj.direction === 'ltr', t('ltr')));
    panel.appendChild(propRow(t('direction'), dirRow));
    // Letter spacing only for a Latin text. As soon as charSpacing is not 0, fabric draws
    // one letter at a time, and an Arabic word drawn letter by letter loses its joined
    // shape: «محمد» comes out as «م ح م د». Arabic gets the two controls that work with a
    // joined script instead: the gap between words, and a horizontal stretch of the letters.
    if (!ARABIC_RE.test(String(obj.text || ''))) {
      // fabric keeps letter spacing in thousandths of the font size; the slider speaks pixels
      const spacingPx = ((Number(obj.charSpacing) || 0) * (Number(obj.fontSize) || 40)) / 1000;
      panel.appendChild(propRow(L('تباعد الحروف', 'Letter spacing'), textRangeRow(
        L('بكسل', 'px'),
        Math.min(20, Math.max(-2, Math.round(spacingPx * 10) / 10)),
        '-2', '20', '0.5',
        (v) => v + 'px',
        (v) => {
          obj.set('charSpacing', (v / (Number(obj.fontSize) || 40)) * 1000);
          obj.dirty = true;
          canvas.requestRenderAll();
        },
        () => { pushHistory(); scheduleSave(); })));
    } else {
      // A joined word is left whole, so the gap has to sit between words: an invisible
      // hair space is added after every space. The letters themselves are never touched.
      panel.appendChild(propRow(L('مسافة بين الكلمات', 'Word spacing'), textRangeRow(
        L('بكسل', 'px'),
        Math.round(Number(obj._wordGap) || 0),
        '0', '14', '1',
        (v) => v + 'px',
        (v) => applyWordGap(obj, Number(v)),
        () => { pushHistory(); scheduleSave(); })));
      panel.appendChild(propRow(L('تحجيم الحرف', 'Letter width'), textRangeRow(
        '٪',
        Math.round(Math.abs(Number(obj.scaleX) || 1) * 100),
        '70', '170', '1',
        (v) => v + '٪',
        (v) => stretchText(obj, v),
        () => { pushHistory(); scheduleSave(); })));
      if (Number(obj.charSpacing)) {
        panel.appendChild(propRow(L('تباعد الحروف', 'Letter spacing'), (() => {
          const note = document.createElement('div');
          note.className = 'hint-line';
          note.textContent = L('متوقف للنص العربي — بيفصل الحروف عن بعضها. استخدمي «مسافة بين الكلمات» أو «تحجيم الحرف».',
            'Off for Arabic — it pulls the joined letters apart. Use "Word spacing" or "Letter width" instead.');
          return note;
        })()));
      }
    }
    const look = document.createElement('div');
    look.className = 'prop-btns';
    look.appendChild(miniBtn(L('ظل', 'Shadow'), () => toggleTextShadow(obj), hasTextShadow(obj), L('ظل خلف النص', 'Shadow behind the text')));
    look.appendChild(miniBtn(L('حدود', 'Outline'), () => {
      if (obj.stroke && obj.strokeWidth) setProp({ strokeWidth: 0, stroke: null });
      else setProp({ strokeWidth: 1.5, stroke: '#5b3fa3' });
      syncProps();
    }, Boolean(obj.stroke && obj.strokeWidth), L('حدود حوالين الحروف', 'Outline around the letters')));
    panel.appendChild(propRow(L('شكل النص', 'Text look'), look));
    panel.appendChild(propRow(L('إمالة النص', 'Skew the text'), skewRow(obj)));
    // A weight only shows for a family that really has more than one face; a single-weight
    // font keeps the value it had instead of being stretched into a fake bold.
    const weightNow = Number(obj.fontWeight) || 400;
    const weightInfo = fontWeightInfo(obj);
    if (weightInfo.weights.length > 1 || weightNow !== 400) {
      panel.appendChild(propRow(L('سُمك الخط', 'Font weight'), textRangeRow(
        L('الوزن', 'Weight'),
        weightNow,
        String(weightInfo.min), String(weightInfo.max), '100',
        (v) => String(v),
        (v) => {
          const before = obj.fontWeight;
          try {
            obj.set('fontWeight', v);
            obj.dirty = true;
            canvas.requestRenderAll();
          } catch (error) {
            obj.set('fontWeight', before);
          }
        },
        () => { pushHistory(); scheduleSave(); })));
    }
    if (obj.stroke && obj.strokeWidth) {
      const edge = document.createElement('div');
      edge.className = 'prop-btns';
      edge.style.cssText = 'flex:1;min-width:0;flex-wrap:nowrap;align-items:center';
      edge.appendChild(colorInput(obj.stroke || '#5b3fa3', (hex) => { obj.set('stroke', hex); obj.dirty = true; canvas.requestRenderAll(); pushHistory(); }));
      edge.appendChild(numInput(obj.strokeWidth || 1.5, (v) => setProp({ strokeWidth: Math.max(0, v) }), 0, 12));
      panel.appendChild(propRow(L('لون وسمك الحدود', 'Outline colour and width'), edge));
    }
    styleRow(panel, obj);
    const headRow = document.createElement('div');
    headRow.className = 'prop-btns';
    headRow.appendChild(miniBtn(L('عنوان في الفهرس', 'Heading'), () => {
      obj.set('_heading', !obj._heading);
      pushHistory();
      scheduleSave();
      syncProps();
    }, Boolean(obj._heading), L('العنوان بيدخل فهرس المحتويات', 'Adds this text to the contents')));
    panel.appendChild(propRow(L('الفهرس', 'Contents'), headRow));
  } else if (single && obj._icon) {
    panel.appendChild(propRow(t('iconColor'), colorInput(iconColorOf(obj), (v) => recolorIcon(obj, v))));
  } else if (single && obj.type !== 'image') {
    fillPanel(panel, t('fill'), obj);
    panel.appendChild(propRow(t('stroke'), colorInput(obj.stroke || '#7c5cbf', (v) => setProp({ stroke: v, strokeWidth: obj.strokeWidth || 2 }, false) + pushHistory())));
    panel.appendChild(propRow(t('strokeWidth'), numInput(obj.strokeWidth || 0, (v) => setProp({ strokeWidth: Math.max(0, v) }), 0, 40)));
    panel.appendChild(propRow(L('إمالة', 'Skew'), skewRow(obj)));
    if (obj.type === 'rect') {
      panel.appendChild(propRow('↔', numInput(obj.rx || 0, (v) => setProp({ rx: Math.max(0, v), ry: Math.max(0, v) }), 0, 200)));
    }
    frameCutRow(panel, obj);
    curveRow(panel, obj);
  }

  if (single && obj._numCircle) numCirclePanel(panel, obj);

  if (single) {
    const lw = document.createElement('div');
    lw.className = 'prop-btns';
    lw.appendChild(miniBtn(obj.link ? t('editLink') : t('addLink'), () => editLink(obj, 'url')));
    lw.appendChild(miniBtn(t('waLink'), () => editLink(obj, 'wa')));
    if (obj.link) lw.appendChild(miniBtn(t('removeLink'), () => removeLink(obj)));
    panel.appendChild(propRow(t('link'), lw));
    if (obj.link) {
      const lh = document.createElement('div');
      lh.className = 'prop-empty';
      lh.dir = 'ltr';
      lh.textContent = obj.link;
      panel.appendChild(lh);
    }
  }

  if (single) {
    const rect = obj.getBoundingRect(true, true);
    panel.appendChild(propRow(t('positionSize'), [
      numInput(obj.left, (v) => { obj.set('left', v); obj.setCoords(); canvas.requestRenderAll(); pushHistory(); }),
      numInput(obj.top, (v) => { obj.set('top', v); obj.setCoords(); canvas.requestRenderAll(); pushHistory(); }),
      numInput(rect.width, (v) => { const sx = v / (rect.width || 1); obj.set('scaleX', (obj.scaleX || 1) * sx); obj.setCoords(); canvas.requestRenderAll(); pushHistory(); }, 1),
      numInput(rect.height, (v) => { const sy = v / (rect.height || 1); obj.set('scaleY', (obj.scaleY || 1) * sy); obj.setCoords(); canvas.requestRenderAll(); pushHistory(); }, 1),
    ]));
    panel.appendChild(propRow(t('rotation'), numInput(obj.angle || 0, (v) => { obj.set('angle', v); obj.setCoords(); canvas.requestRenderAll(); pushHistory(); })));
  }

  // the four arrows work on whatever is picked, including a layer picked in the list
  panel.appendChild(propRow(L('تحريك بالأسهم', 'Nudge'), nudgeRow()));

  const ops = document.createElement('div');
  ops.className = 'prop-btns';
  ops.appendChild(miniBtn('⧉', async () => { await copyActive(); await pasteClipboard(); }, false, t('copy')));
  ops.appendChild(miniBtn(obj.locked ? '🔓' : '🔒', () => { lockObject(obj, !obj.locked); canvas.discardActiveObject(); canvas.requestRenderAll(); pushHistory(); syncProps(); syncLayers(); }, false, obj.locked ? t('unlock') : t('lock')));
  ops.appendChild(miniBtn(obj.visible === false ? '🚫' : '👁', () => { obj.visible = obj.visible === false; canvas.discardActiveObject(); canvas.requestRenderAll(); pushHistory(); syncProps(); syncLayers(); }, false, obj.visible === false ? t('show') : t('hide')));
  ops.appendChild(miniBtn('🗑', () => deleteActive(), false, t('delete')));
  panel.appendChild(propRow(t('tools'), ops));

  const align = document.createElement('div');
  align.className = 'prop-btns';
  align.appendChild(miniBtn('⇤', () => alignActive('left'), false, t('alignLeft')));
  align.appendChild(miniBtn('↔', () => alignActive('centerH'), false, t('alignCenter')));
  align.appendChild(miniBtn('⇥', () => alignActive('right'), false, t('alignRight')));
  align.appendChild(miniBtn('⤒', () => alignActive('top')));
  align.appendChild(miniBtn('⬍', () => alignActive('centerV'), false, t('alignCenter')));
  align.appendChild(miniBtn('⤓', () => alignActive('bottom')));
  panel.appendChild(propRow(t('alignObjects'), align));
  const dist = document.createElement('div');
  dist.className = 'prop-btns';
  dist.appendChild(miniBtn(L('توزيع أفقي', 'Space across'), () => distributeActive('h'), false, L('مسافات متساوية أفقيًا', 'Even gaps across')));
  dist.appendChild(miniBtn(L('توزيع رأسي', 'Space down'), () => distributeActive('v'), false, L('مسافات متساوية رأسيًا', 'Even gaps down')));
  panel.appendChild(propRow(L('توزيع', 'Spacing'), dist));

  const order = document.createElement('div');
  order.className = 'prop-btns';
  order.appendChild(miniBtn('↑', () => reorderActive('forward'), false, t('forward')));
  order.appendChild(miniBtn('↓', () => reorderActive('backward'), false, t('backward')));
  order.appendChild(miniBtn('⇑', () => reorderActive('front'), false, t('toFront')));
  order.appendChild(miniBtn('⇓', () => reorderActive('back'), false, t('toBack')));
  panel.appendChild(propRow(t('layers'), order));

  const grp = document.createElement('div');
  grp.className = 'prop-btns';
  grp.appendChild(miniBtn(t('group'), () => groupActive()));
  grp.appendChild(miniBtn(t('ungroup'), () => ungroupActive()));
  panel.appendChild(propRow(t('group'), grp));
  updateOverflowNote();
}

// ---------- advanced text: shadow, outline, and wrap beside a picture ----------

function hasTextShadow(obj) {
  return Boolean(obj.shadow);
}

function toggleTextShadow(obj) {
  if (obj.shadow) obj.set('shadow', null);
  else obj.set('shadow', new fabric.Shadow({ color: 'rgba(20,10,40,.38)', blur: 7, offsetX: 2, offsetY: 3 }));
  obj.dirty = true;
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncProps();
}

// Text beside a picture gives up the room the picture takes, so the lines stop at its
// edge instead of running underneath it.
function wrapTextBeside(img, side) {
  const ib = img.getBoundingRect(true, true);
  const gap = 14;
  let touched = 0;
  canvas.getObjects().forEach((t) => {
    if (t === img || t._master) return;
    if (t.type !== 'textbox' && t.type !== 'i-text') return;
    const tb = t.getBoundingRect(true, true);
    const overlapY = Math.min(ib.top + ib.height, tb.top + tb.height) - Math.max(ib.top, tb.top);
    if (overlapY <= 4) return;
    if (!t._wrapOrig) t._wrapOrig = { width: t.width, left: t.left };
    if (side === 'right') {
      const width = (ib.left - gap) - t._wrapOrig.left;
      if (width < 40) return;
      t.set({ left: t._wrapOrig.left, width });
    } else {
      const left = ib.left + ib.width + gap;
      const right = t._wrapOrig.left + t._wrapOrig.width;
      if (right - left < 40) return;
      t.set({ left, width: right - left });
    }
    t._wrap = { side, imageName: img.name || '' };
    t.setCoords();
    t.dirty = true;
    touched += 1;
  });
  canvas.requestRenderAll();
  if (touched) { pushHistory(); scheduleSave(); }
  syncProps();
  toast(touched ? L('النص لف حوالين الصورة', 'The text now runs beside the picture') : L('مفيش نص جنب الصورة يلف', 'No text beside the picture to wrap'), !touched);
}

function unwrapText() {
  let touched = 0;
  canvas.getObjects().forEach((t) => {
    if (!t._wrap || !t._wrapOrig) return;
    t.set({ width: t._wrapOrig.width, left: t._wrapOrig.left });
    t._wrap = null;
    t.setCoords();
    t.dirty = true;
    touched += 1;
  });
  canvas.requestRenderAll();
  if (touched) { pushHistory(); scheduleSave(); }
  syncProps();
}

// When the picture moves, the text beside it follows.
function rewrapFor(img) {
  const any = canvas.getObjects().find((t) => t._wrap);
  if (!any) return;
  const side = any._wrap.side;
  canvas.getObjects().forEach((t) => {
    if (!t._wrap || !t._wrapOrig) return;
    t.set({ width: t._wrapOrig.width, left: t._wrapOrig.left });
    t.setCoords();
  });
  wrapTextBeside(img, side);
}

// ---------- smart guides and even spacing ----------

const SNAP = 6;
let guides = [];

function clearGuides() {
  if (!guides.length) return;
  guides = [];
  // The guides are painted on the top canvas, which a plain re-render does not wipe, so
  // a red line stayed on the page after the element was let go.
  if (typeof canvas.renderTop === 'function') canvas.renderTop();
  canvas.requestRenderAll();
}

// Lines to snap against: every other object's edges and centre, plus the page.
function snapTargets(active) {
  const { w, h } = pagePx();
  const xs = [0, w / 2, w];
  const ys = [0, h / 2, h];
  canvas.getObjects().forEach((o) => {
    if (o === active || o._master || o._bleed || active._objects && active._objects.indexOf(o) >= 0) return;
    const r = o.getBoundingRect(true, true);
    xs.push(r.left, r.left + r.width / 2, r.left + r.width);
    ys.push(r.top, r.top + r.height / 2, r.top + r.height);
  });
  return { xs, ys };
}

// Called while dragging: nudges the object onto the nearest line and remembers the
// lines to draw.
function snapObject(target) {
  guides = [];
  if (!target) return;
  const r = target.getBoundingRect(true, true);
  const mine = {
    x: [r.left, r.left + r.width / 2, r.left + r.width],
    y: [r.top, r.top + r.height / 2, r.top + r.height],
  };
  const { xs, ys } = snapTargets(target);
  let bestX = null;
  let bestY = null;
  mine.x.forEach((v, i) => {
    xs.forEach((t) => {
      const d = Math.abs(v - t);
      if (d <= SNAP && (!bestX || d < bestX.d)) bestX = { d, delta: t - v, line: t, idx: i };
    });
  });
  mine.y.forEach((v, i) => {
    ys.forEach((t) => {
      const d = Math.abs(v - t);
      if (d <= SNAP && (!bestY || d < bestY.d)) bestY = { d, delta: t - v, line: t, idx: i };
    });
  });
  if (bestX) {
    target.set('left', target.left + bestX.delta);
    guides.push({ axis: 'x', at: bestX.line });
  }
  if (bestY) {
    target.set('top', target.top + bestY.delta);
    guides.push({ axis: 'y', at: bestY.line });
  }
  if (bestX || bestY) {
    target.setCoords();
    canvas.requestRenderAll();
  }
}

function drawGuides() {
  if (!guides.length || !canvas || !canvas.contextTop) return;
  const ctx = canvas.contextTop;
  const vpt = canvas.viewportTransform;
  ctx.save();
  ctx.setTransform(vpt[0], vpt[1], vpt[2], vpt[3], vpt[4], vpt[5]);
  ctx.strokeStyle = '#e11d48';
  ctx.lineWidth = 1 / (canvas.getZoom() || 1);
  const { w, h } = pagePx();
  guides.forEach((g) => {
    ctx.beginPath();
    if (g.axis === 'x') { ctx.moveTo(g.at, 0); ctx.lineTo(g.at, h); } else { ctx.moveTo(0, g.at); ctx.lineTo(w, g.at); }
    ctx.stroke();
  });
  ctx.restore();
}

// Space the selected objects evenly between the two outermost ones.
function distributeActive(axis) {
  const objs = canvas.getActiveObjects().slice();
  if (objs.length < 3) { toast(L('اختاري ٣ عناصر على الأقل', 'Select at least 3 objects'), true); return; }
  const box = (o) => o.getBoundingRect(true, true);
  const key = axis === 'h' ? 'left' : 'top';
  const size = axis === 'h' ? 'width' : 'height';
  const list = objs.map((o) => ({ o, r: box(o) })).sort((a, b) => a.r[key] - b.r[key]);
  const first = list[0].r;
  const last = list[list.length - 1].r;
  const span = (last[key] + last[size]) - first[key];
  const total = list.reduce((sum, it) => sum + it.r[size], 0);
  const gap = (span - total) / (list.length - 1);
  let at = first[key];
  list.forEach((it) => {
    const delta = at - it.r[key];
    if (axis === 'h') it.o.set('left', it.o.left + delta); else it.o.set('top', it.o.top + delta);
    it.o.setCoords();
    at += it.r[size] + gap;
  });
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncLayers();
}

// ---------- page style: colour and picture for the page itself ----------

function pageScopeTargets(scope) {
  if (!pages.length) return [];
  if (scope === 'all') return pages.slice();
  if (scope === 'from') {
    const at = pages.findIndex((p) => currentPage && p.id === currentPage.id);
    return at < 0 ? [currentPage] : pages.slice(at);
  }
  return [currentPage];
}

async function savePageStyle(patch, scope) {
  const targets = pageScopeTargets(scope);
  for (const page of targets) {
    const full = page.id === currentPage.id ? currentPage : (await getFullPage(page.id)) || page;
    Object.assign(full, patch);
    await savePage(full);
  }
  if (patch.bgColor !== undefined && targets.some((p) => p.id === currentPage.id)) {
    canvas.backgroundColor = patch.bgColor || '#ffffff';
  }
  if (patch.background !== undefined && targets.some((p) => p.id === currentPage.id)) {
    await setPageBackground(currentPage);
  }
  canvas.renderAll();
  pushHistory();
  scheduleSave();
  toast(L('ستايل الصفحة اتحفظ', 'Page style saved'));
}

function pageStylePanel(panel) {
  const page = currentPage;
  if (!page) return;
  const color = readColor(page.bgColor || '#ffffff') || { hex: '#ffffff', alpha: 1 };
  const row = document.createElement('div');
  row.className = 'prop-btns';
  row.style.cssText = 'flex:1;min-width:0;flex-wrap:nowrap;align-items:center';
  row.appendChild(colorInput(color.hex, (hex) => savePageStyle({ bgColor: hex }, panel.dataset.scope || 'one')));
  panel.appendChild(propRow(L('لون الصفحة', 'Page colour'), row));

  const scope = document.createElement('select');
  [['one', L('الصفحة دي بس', 'This page only')], ['from', L('من هنا لآخر الكتاب', 'From here to the end')], ['all', L('كل الصفحات', 'All pages')]]
    .forEach(([v, label]) => {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      scope.appendChild(o);
    });
  scope.value = panel.dataset.scope || 'one';
  scope.onchange = () => { panel.dataset.scope = scope.value; };
  panel.appendChild(propRow(L('النطاق', 'Applies to'), scope));

  const pic = document.createElement('div');
  pic.className = 'prop-btns';
  const file = document.createElement('input');
  file.type = 'file';
  file.accept = 'image/*';
  file.hidden = true;
  file.onchange = async () => {
    const f = file.files && file.files[0];
    if (!f) return;
    const url = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(f); });
    await savePageStyle({ background: assetRef(queueAsset(url)) }, panel.dataset.scope || 'one');
  };
  panel.appendChild(file);
  pic.appendChild(miniBtn(L('صورة خلفية', 'Background picture'), () => file.click(), false, L('صورة للصفحة الحالية', 'A picture for the page')));
  if (page.background || page.bgColor) {
    pic.appendChild(miniBtn(L('شيل الخلفية', 'Clear'), async () => {
      await savePageStyle({ background: null, bgColor: null }, panel.dataset.scope || 'one');
      syncProps();
    }, false, L('يرجّع الصفحة بيضا', 'Back to a white page')));
  }
  panel.appendChild(propRow(L('خلفية الصفحة', 'Page background'), pic));
}

// ---------- layers panel ----------

function syncLayers() {
  const list = $('#layers-list');
  list.innerHTML = '';
  const objects = canvas ? canvas.getObjects().filter((o) => !o._master && !o._bleed).slice().reverse() : [];
  $('#layers-empty').hidden = objects.length > 0;
  const active = canvas ? canvas.getActiveObjects() : [];
  objects.forEach((obj) => {
    const row = document.createElement('div');
    row.className = 'layer-row' + (active.includes(obj) ? ' selected' : '') + (obj.visible === false ? ' layer-hidden' : '');
    const name = document.createElement('span');
    name.className = 'layer-name';
    name.textContent = baseName(obj);
    name.title = t('layerName');
    name.addEventListener('dblclick', () => {
      const input = document.createElement('input');
      input.value = obj.name || '';
      name.textContent = '';
      name.appendChild(input);
      input.focus();
      const commit = () => { obj.name = input.value.trim() || obj.name; syncLayers(); pushHistory(); };
      input.addEventListener('blur', commit);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') commit(); });
    });
    name.addEventListener('click', () => {
      if (obj.locked) return;
      canvas.setActiveObject(obj);
      canvas.requestRenderAll();
      syncLayers();
      syncProps();
    });
    const eye = document.createElement('button');
    eye.className = 'icon-btn';
    eye.innerHTML = obj.visible === false
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3l18 18M10 5.5A10 10 0 0 1 21 12a10 10 0 0 1-3 5.5M6 6.5A10 10 0 0 0 3 12a10 10 0 0 0 8 5.5"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12a10 10 0 0 1 20 0 10 10 0 0 1-20 0z"/><circle cx="12" cy="12" r="3"/></svg>';
    eye.title = obj.visible === false ? t('show') : t('hide');
    eye.addEventListener('click', (e) => { e.stopPropagation(); obj.visible = obj.visible === false; canvas.requestRenderAll(); pushHistory(); syncLayers(); });
    const lock = document.createElement('button');
    lock.className = 'icon-btn';
    lock.innerHTML = obj.locked
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0"/></svg>';
    lock.title = obj.locked ? t('unlock') : t('lock');
    lock.addEventListener('click', (e) => { e.stopPropagation(); lockObject(obj, !obj.locked); canvas.discardActiveObject(); canvas.requestRenderAll(); pushHistory(); syncLayers(); syncProps(); });
    row.appendChild(name);
    row.appendChild(eye);
    row.appendChild(lock);
    list.appendChild(row);
  });
}

$('#tab-props').addEventListener('click', () => {
  $('#tab-props').classList.add('active');
  $('#tab-layers').classList.remove('active');
  $('#panel-props').hidden = false;
  $('#panel-layers').hidden = true;
});
$('#tab-layers').addEventListener('click', () => {
  $('#tab-layers').classList.add('active');
  $('#tab-props').classList.remove('active');
  $('#panel-props').hidden = true;
  $('#panel-layers').hidden = false;
});
$('#btn-panel').addEventListener('click', () => $('#editor-panel').classList.toggle('open'));

// bulk lock lives in the layers panel so it stays reachable when nothing is selected
const layersBulk = document.createElement('div');
layersBulk.className = 'prop-btns';
layersBulk.style.cssText = 'padding:8px 10px 0';
layersBulk.appendChild(miniBtn(L('قفل الكل', 'Lock all'), () => lockAll(true), false, L('يقفل كل العناصر في الصفحة', 'Locks every object on the page')));
layersBulk.appendChild(miniBtn(L('فتح الكل', 'Unlock all'), () => lockAll(false), false, L('يفتح كل العناصر في الصفحة', 'Unlocks every object on the page')));
$('#panel-layers').prepend(layersBulk);

// ---------- pages bar ----------

function renderPagesBar() {
  const bar = $('#pages-bar');
  pageNav();
  bar.querySelectorAll('.page-thumb').forEach((el) => el.remove());
  pages.forEach((page) => {
    const thumb = document.createElement('div');
    thumb.className = 'page-thumb' + (currentPage && page.id === currentPage.id ? ' active' : '');
    thumb.draggable = true;
    thumb.dataset.pageId = page.id;
    thumb.dataset.index = page.index;
    if (page.thumb) {
      const img = document.createElement('img');
      img.src = page.thumb;
      img.alt = '';
      img.draggable = false;
      thumb.appendChild(img);
    }
    const num = document.createElement('span');
    num.className = 'page-num';
    num.textContent = page.index + 1;
    const menuBtn = document.createElement('button');
    menuBtn.className = 'page-menu-btn';
    menuBtn.textContent = '⋮';
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      showMenu(menuBtn.getBoundingClientRect(), [
        { label: t('duplicatePage'), onClick: async () => { await duplicatePage(page.id); pages = await getPageList(projectId); await loadPage(pages.find((p) => p.index === page.index + 1)); } },
        { label: t('deletePage'), danger: true, onClick: async () => {
          if (pages.length <= 1) return;
          const ok = await confirmDialog(t('deletePage'), t('deletePageWarning'));
          if (!ok) return;
          const wasCurrent = currentPage && currentPage.id === page.id;
          if (wasCurrent) { clearTimeout(saveTimer); currentPage = null; }
          await deletePage(page.id);
          scheduleAssetCleanup();
          pages = await getPageList(projectId);
          if (wasCurrent) await loadPage(pages[Math.min(page.index, pages.length - 1)]);
          else renderPagesBar();
        } },
      ]);
    });
    thumb.appendChild(num);
    thumb.appendChild(menuBtn);
    thumb.addEventListener('click', async () => {
      setTimeout(syncPageNav, 50);
      if (currentPage && currentPage.id === page.id) return;
      const fresh = await getPageList(projectId);
      pages = fresh;
      await loadPage(fresh.find((p) => p.id === page.id));
    });
    thumb.addEventListener('dragstart', (e) => {
      thumb.classList.add('dragging');
      e.dataTransfer.setData('text/plain', String(page.index));
      e.dataTransfer.effectAllowed = 'move';
    });
    thumb.addEventListener('dragend', () => thumb.classList.remove('dragging'));
    thumb.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; });
    thumb.addEventListener('drop', async (e) => {
      e.preventDefault();
      const from = Number(e.dataTransfer.getData('text/plain'));
      const to = page.index;
      if (Number.isFinite(from) && from !== to) {
        await movePage(projectId, from, to);
        pages = await getPageList(projectId);
        renderPagesBar();
      }
    });
    bar.appendChild(thumb);
  });
  syncPageNav();
}

$('#btn-add-page').addEventListener('click', softRun(async () => {
  const page = await addPage(projectId);
  await updateProject(projectId, {});
  pages = await getPageList(projectId);
  await loadPage(page);
}));

$('#btn-import-pdf-pages').addEventListener('click', async () => {
  const picked = await pickPdfPages();
  if (!picked) return;
  await saveNow();
  toast(t('importingPages'));
  try {
    let last = null;
    for (const n of picked.selected) {
      const img = await renderPageImage(picked.pdf, n, 2);
      const page = await addPage(projectId);
      page.background = assetRef(queueAsset(img.dataUrl));
      page.thumb = await smallThumb(img.dataUrl);
      await assetWrites;
      await savePage(page);
      last = page;
    }
    await refreshProjectSize(projectId);
    pages = await getPageList(projectId);
    await loadPage(last);
    toast(t('importDone'));
  } catch (error) {
    toast(t('importFailed'), true);
  }
});

// ---------- export ----------

$('#ex-format').addEventListener('change', () => {
  $('#ex-quality-field').hidden = $('#ex-format').value === 'png';
});
$('#ex-scope').addEventListener('change', () => {
  $('#ex-range-field').hidden = $('#ex-scope').value !== 'range';
});

function exportTargets(scope) {
  if (scope === 'all') return pages;
  if (scope === 'range') {
    const indices = parseRanges($('#ex-range').value, pages.length);
    if (!indices) { toast(t('badRange'), true); return null; }
    return indices.map((i) => pages[i]).filter(Boolean);
  }
  return [currentPage];
}
$('#btn-export').addEventListener('click', () => { $('#dialog-export').hidden = false; });
$('#ex-cancel').addEventListener('click', () => { $('#dialog-export').hidden = true; });

function download(dataUrl, filename) {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function safeName() {
  return (project.name || 'ebook').replace(/[\\/:*?"<>|]/g, '-');
}

function collectLinks(cv) {
  return cv.getObjects().filter((o) => o.link && o.visible !== false && o.name !== '__crop').map((o) => {
    const r = o.getBoundingRect(true, true);
    return { x: r.left, y: r.top, w: r.width, h: r.height, url: o.link };
  });
}

async function renderPage(page, format, quality, scale) {
  const mult = Number(scale) || 2;
  if (!page.json && !page.background) page = (await getFullPage(page.id)) || page;
  if (currentPage && page.id === currentPage.id) {
    // The canvas is already pagePx() x zoom, so let the multiplier alone set the
    // resolution. Asking for pagePx() here exported only the zoomed-in corner of
    // the page, leaving the rest of the PDF white.
    return { url: canvas.toDataURL({ format: format === 'jpg' ? 'jpeg' : 'png', quality: quality || 0.92, multiplier: mult / zoom, left: 0, top: 0, width: pagePx().w * zoom, height: pagePx().h * zoom }), links: collectLinks(canvas) };
  }
  const off = document.createElement('canvas');
  const offCanvas = new fabric.Canvas(off, { width: pagePx().w, height: pagePx().h, backgroundColor: page.bgColor || '#ffffff' });
  const background = await resolveSrc(page.background);
  if (background) {
    await new Promise((resolve) => {
      fabric.Image.fromURL(background, (img) => {
        offCanvas.setBackgroundImage(img, () => resolve(), {
          scaleX: pagePx().w / img.width,
          scaleY: pagePx().h / img.height,
        });
      }, { crossOrigin: 'anonymous' });
    });
  }
  await new Promise(async (resolve) => {
    if (page.json) offCanvas.loadFromJSON(await hydrateAssets(JSON.parse(page.json)), resolve);
    else resolve();
  });
  await applyMasterTo(offCanvas, page);
  // loadFromJSON wipes the canvas background, and a transparent canvas turns black in a JPEG.
  offCanvas.backgroundColor = page.bgColor || '#ffffff';
  offCanvas.renderAll();
  const url = offCanvas.toDataURL({ format: format === 'jpg' ? 'jpeg' : 'png', quality: quality || 0.92, multiplier: mult });
  const links = collectLinks(offCanvas);
  offCanvas.dispose();
  return { url, links };
}

async function renderPageDataUrl(page, format, quality, scale) {
  return (await renderPage(page, format, quality, scale)).url;
}


$('#ex-go').addEventListener('click', async () => {
  const scope = $('#ex-scope').value;
  const format = $('#ex-format').value;
  const printSel = $('#ex-print');
  const scale = printSel ? Number(printSel.value) || 2 : 2;
  const quality = scale >= 3 ? 0.96 : (Number($('#ex-quality').value) || 0.92);
  $('#dialog-export').hidden = true;
  toast(t('exporting'));
  await saveNow();
  try {
    if (format === 'pdf') {
      if (!window.jspdf) {
        toast(L('بجهّز مصدّر PDF...', 'Loading the PDF exporter...'));
        try { await loadScriptOnce('jspdf.umd.min.js'); } catch (e) { toast(L('مقدرتش أحمّل مصدّر PDF', 'Could not load the PDF exporter'), true); return; }
      }
      const { jsPDF } = window.jspdf;
      const wMm = project.widthMm;
      const hMm = project.heightMm;
      const doc = new jsPDF({ orientation: wMm > hMm ? 'landscape' : 'portrait', unit: 'mm', format: [wMm, hMm] });
      const targets = exportTargets(scope);
      if (!targets) return;
      for (let i = 0; i < targets.length; i++) {
        const { url, links } = await renderPage(targets[i], 'jpg', quality, scale);
        if (i > 0) doc.addPage([wMm, hMm], wMm > hMm ? 'landscape' : 'portrait');
        doc.addImage(url, 'JPEG', 0, 0, wMm, hMm);
        const kx = wMm / pagePx().w;
        const ky = hMm / pagePx().h;
        links.forEach((l) => doc.link(l.x * kx, l.y * ky, l.w * kx, l.h * ky, { url: l.url }));
      }
      doc.save(safeName() + '.pdf');
    } else {
      const targets = exportTargets(scope);
      if (!targets) return;
      for (const page of targets) {
        const url = await renderPageDataUrl(page, format, quality, scale);
        download(url, safeName() + '-' + (page.index + 1) + '.' + format);
      }
    }
    toast(t('exportDone'));
  } catch (error) {
    toast(t('saveFailed'), true);
  }
});

// ---------- canvas events ----------

function bindCanvasEvents() {
  canvas.on('after:render', () => { drawGuides(); });
  canvas.on('after:render', (opt) => {
    const ctx = opt && opt.ctx;
    if (!ctx || ctx !== canvas.contextContainer) return;
    canvas.getObjects().forEach((o) => {
      if (!o.link || o.visible === false || o.name === '__crop') return;
      const r = o.getBoundingRect();
      const x = r.left + 10;
      const y = r.top + 10;
      ctx.save();
      ctx.fillStyle = '#7c5cbf';
      ctx.beginPath();
      ctx.arc(x, y, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.8;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x - 3.5, y + 3.5);
      ctx.lineTo(x + 3.5, y - 3.5);
      ctx.moveTo(x - 1, y - 4);
      ctx.lineTo(x + 3.5, y - 3.5);
      ctx.lineTo(x + 4, y + 1);
      ctx.stroke();
      ctx.restore();
    });
  });
  canvas.on('object:added', () => { if (!loadingState) { pushHistory(); syncLayers(); schedulePageOverflow(); } });
  canvas.on('object:moving', (opt) => { if (!loadingState && opt.target) snapObject(opt.target); });
  canvas.on('mouse:up', () => { clearGuides(); schedulePageOverflow(); });
  canvas.on('object:modified', (opt) => {
    clearGuides();
    if (!loadingState && opt && opt.target && opt.target.type === 'image') rewrapFor(opt.target);
    if (!loadingState) { pushHistory(); syncLayers(); syncPageOverflow(); }
  });
  canvas.on('object:removed', () => { if (!loadingState) { pushHistory(); syncLayers(); scheduleAssetCleanup(); schedulePageOverflow(); } });
  canvas.on('selection:created', () => { syncProps(); syncLayers(); });
  canvas.on('selection:updated', () => { syncProps(); syncLayers(); });
  canvas.on('selection:cleared', () => { syncProps(); syncLayers(); });
  canvas.on('text:changed', () => {
    if (loadingState) return;
    scheduleSave();
    schedulePageOverflow();
    revealEditingLine();
    warnTextOffPage(canvas.getActiveObject());
  });
  canvas.on('editing:entered', (opt) => {
    normalizeTextScale(opt && opt.target);
    syncPageOverflow();
  });
  canvas.on('editing:exited', () => { syncPageOverflow(); syncProps(); });
  canvas.on('mouse:down', (opt) => {
    if (tool === 'eraser') {
      erasing = true;
      const p = canvas.getPointer(opt.e);
      eraseAt(p);
    }
  });
  canvas.on('mouse:move', (opt) => {
    if (erasing && tool === 'eraser') {
      const p = canvas.getPointer(opt.e);
      eraseAt(p);
    }
  });
  canvas.on('mouse:up', () => {
    if (erasing) { erasing = false; pushHistory(); }
  });
  canvas.on('mouse:dblclick', (opt) => {
    const o = opt.target;
    if (!o || cropState || freeCropTarget) return;
    if (o.locked) return;
    if (o._table) editTable(o);
    else if (o._chart) editChart(o);
    else if (o._latex) equationDialog((latex) => insertEquation(latex, o), o._latex);
    else if (o._3d) open3dDialog(o);
  });
  canvas.on('path:created', (opt) => {
    if (freeCropTarget && opt.path) finishFreeCrop(opt.path);
  });
}

// ---------- topbar ----------

$('#btn-back').addEventListener('click', softRun(async () => {
  await saveNow();
  location.href = './';
}));
$('#project-title').addEventListener('click', softRun(async () => {
  const name = await promptDialog(t('renameProject'), project.name);
  if (name) {
    project = await updateProject(projectId, { name });
    $('#project-title').textContent = project.name;
    document.title = project.name + ' — Glority Editor';
  }
}));

// ---------- the tool column and the subscription button ----------
// The tool column is a thin strip on the inline-start edge; the subscription button used
// to sit on top of it. It now lives in the top bar, and a small button hides or shows the
// whole column (the choice is remembered on the device).

const TOOLS_HIDDEN_KEY = 'es_tools_hidden';

function applyToolsHidden(hidden) {
  const shell = document.querySelector('.editor-shell');
  if (shell) shell.classList.toggle('tools-hidden', Boolean(hidden));
  const btn = $('#btn-tools-toggle');
  if (btn) {
    btn.setAttribute('aria-pressed', hidden ? 'true' : 'false');
    btn.title = hidden ? L('إظهار شريط الأدوات', 'Show the tools') : L('إخفاء شريط الأدوات', 'Hide the tools');
  }
}

function setupToolColumn() {
  const shell = document.querySelector('.editor-shell');
  const topbar = document.querySelector('.editor-topbar');
  if (!shell || !topbar) return;
  if (!$('#btn-tools-toggle')) {
    const btn = document.createElement('button');
    btn.className = 'icon-btn';
    btn.id = 'btn-tools-toggle';
    btn.type = 'button';
    btn.title = L('إخفاء شريط الأدوات', 'Hide the tools');
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="5" height="16" rx="1.6"/><path d="M12 7h9M12 12h9M12 17h6"/></svg>';
    btn.addEventListener('click', () => {
      const hidden = !shell.classList.contains('tools-hidden');
      try { localStorage.setItem(TOOLS_HIDDEN_KEY, hidden ? '1' : '0'); } catch (error) { /* private mode */ }
      applyToolsHidden(hidden);
      if (!hidden) setTimeout(() => { try { fitZoom(); } catch (error) { /* ignore */ } }, 80);
    });
    const panelBtn = $('#btn-panel');
    topbar.insertBefore(btn, panelBtn || null);
  }
  let saved = '0';
  try { saved = localStorage.getItem(TOOLS_HIDDEN_KEY) || '0'; } catch (error) { /* private mode */ }
  applyToolsHidden(saved === '1');
  adoptSubButton();
}

// gate.js drops the subscription button on the page edge, over the tools. It is moved
// into the top bar as soon as it appears; the button itself is left alone otherwise.
function adoptSubButton() {
  const topbar = document.querySelector('.editor-topbar');
  if (!topbar) return false;
  const btn = document.getElementById('es-sub-btn');
  if (!btn) return false;
  if (btn.parentElement === topbar) return true;
  btn.classList.add('es-top-btn');
  // gate.js positions it on the page edge; clear that so it sits in the bar instead.
  btn.style.position = 'static';
  btn.style.top = 'auto';
  btn.style.bottom = 'auto';
  btn.style.right = 'auto';
  btn.style.left = 'auto';
  btn.style.transform = 'none';
  btn.style.writingMode = 'horizontal-tb';
  btn.style.boxShadow = 'none';
  btn.style.borderRadius = '9px';
  btn.style.padding = '0 12px';
  btn.style.height = '36px';
  btn.style.letterSpacing = '0';
  const panelBtn = $('#btn-panel');
  topbar.insertBefore(btn, panelBtn || null);
  return true;
}

function watchSubButton() {
  if (adoptSubButton()) return;
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    if (adoptSubButton() || tries > 60) clearInterval(timer);
  }, 500);
}

function updateOnlineState() {
  const banner = $('#offline-banner');
  if (navigator.onLine) banner.hidden = true;
  else { banner.hidden = false; banner.textContent = t('offlineNow'); }
}
window.addEventListener('online', updateOnlineState);
window.addEventListener('offline', updateOnlineState);

window.addEventListener('beforeunload', () => {
  if (saveTimer) {
    clearTimeout(saveTimer);
    // best-effort synchronous save is not possible with IndexedDB; the debounce is short on purpose
  }
});

// ---------- init ----------

// ---------- no polling ----------
// gate.js asks the server who she is every minute while the page is open. That is a habit
// in the code, not a need: the answer does not change between two minutes of work. Those
// three endpoints are answered from the last real reply, and the cache is dropped when the
// tab comes back to the front — one real check on return, none while she works.
const API_STILL_OK = /^\/api\/(me|public|referral)\b/;
const apiReplyCache = new Map();

function installApiCache() {
  if (window.__apiCacheInstalled || typeof window.fetch !== 'function') return;
  window.__apiCacheInstalled = true;
  const original = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const path = url.replace(location.origin, '');
    const method = String((init && init.method) || 'GET').toUpperCase();
    if (method !== 'GET' || !API_STILL_OK.test(path)) {
      if (method !== 'GET') apiReplyCache.clear();
      return original(input, init);
    }
    const hit = apiReplyCache.get(path);
    if (hit && Date.now() - hit.at < 30 * 60 * 1000) {
      return Promise.resolve(new Response(hit.body, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    }
    // the reply is read and kept before it is handed back, so the very next ask for the
    // same answer already finds it
    return original(input, init).then(async (res) => {
      try {
        const body = await res.clone().text();
        apiReplyCache.set(path, { at: Date.now(), body });
      } catch (error) { /* a body already read is fine to leave alone */ }
      return res;
    });
  };
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    // back after a real absence: one check. A quick switch of tabs keeps the answer.
    if (hiddenAt && Date.now() - hiddenAt > 2 * 60 * 1000) apiReplyCache.clear();
    hiddenAt = 0;
  });
}

installApiCache();

// ---------- background removal: a plain background, cleared from the edges ----------
// A picture drawn or photographed on a plain background (white paper, one colour) is
// cleared by a flood fill that starts at the four edges and spreads through every pixel
// close to the colour it started on. The slider decides how close counts as the same
// colour. It all runs on a canvas in this browser: no upload, no service, no library.
// A photo with a busy background is what the AI button next to it is for.

const BG_MAX_PX = 2000;
const BG_TOLERANCE_DEFAULT = 22;

function bgDistance(r, g, b, ref) {
  const dr = r - (ref >> 16);
  const dg = g - ((ref >> 8) & 255);
  const db = b - (ref & 255);
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

// Every edge pixel is a seed. Each seed carries its own colour, so a picture with two
// background colours (a white top, a grey bottom) is cleared as two regions and neither
// one spreads into the other.
function bgClearEdges(imageData, width, height, tolerance) {
  const data = imageData.data;
  const total = width * height;
  const threshold = Math.max(1, Math.round(Number(tolerance) * 1.6));
  const seen = new Uint8Array(total);
  const stackAt = new Int32Array(total);
  const stackRef = new Int32Array(total);
  let top = 0;
  const push = (index, ref) => {
    if (seen[index]) return;
    seen[index] = 1;
    stackAt[top] = index;
    stackRef[top] = ref;
    top += 1;
  };
  const refOf = (index) => {
    const p = index * 4;
    return (data[p] << 16) | (data[p + 1] << 8) | data[p + 2];
  };
  for (let x = 0; x < width; x += 1) {
    push(x, refOf(x));
    push((height - 1) * width + x, refOf((height - 1) * width + x));
  }
  for (let y = 0; y < height; y += 1) {
    push(y * width, refOf(y * width));
    push(y * width + width - 1, refOf(y * width + width - 1));
  }
  let cleared = 0;
  while (top > 0) {
    top -= 1;
    const index = stackAt[top];
    const ref = stackRef[top];
    const p = index * 4;
    if (data[p + 3] !== 0) {
      if (bgDistance(data[p], data[p + 1], data[p + 2], ref) > threshold) continue;
      data[p + 3] = 0;
      cleared += 1;
    }
    const x = index % width;
    const y = (index - x) / width;
    if (x > 0) push(index - 1, ref);
    if (x < width - 1) push(index + 1, ref);
    if (y > 0) push(index - width, ref);
    if (y < height - 1) push(index + width, ref);
  }
  return cleared;
}

// The pixels on screen, at a size a browser can chew through without a wait.
function bgSourceCanvas(obj) {
  const element = obj._element || (obj.getElement && obj.getElement());
  if (!element) return null;
  const w = element.naturalWidth || element.width;
  const h = element.naturalHeight || element.height;
  if (!w || !h) return null;
  const scale = Math.min(1, BG_MAX_PX / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(element, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function bgClearCanvas(source, tolerance) {
  const canvas = document.createElement('canvas');
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0);
  let image;
  try {
    image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  } catch (error) {
    return { canvas: null, cleared: 0, tainted: true };
  }
  const cleared = bgClearEdges(image, canvas.width, canvas.height, tolerance);
  ctx.putImageData(image, 0, 0);
  return { canvas, cleared, tainted: false };
}

function bgDialog(obj) {
  const source = bgSourceCanvas(obj);
  if (!source) { toast(L('مقدرتش أقرا الصورة', 'Could not read that picture'), true); return; }
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  back.innerHTML = '<div class="dialog bg-dialog">'
    + '<h2>' + L('إزالة الخلفية', 'Remove the background') + '</h2>'
    + '<p class="dialog-sub">' + L('بتشتغل على صورة خلفيتها لون واحد — بيضا مثلًا. حرّكي الشريط لحد ما الخلفية تختفي والعنصر يفضل زي ما هو.',
      'Works on a picture with one background colour, white for example. Move the slider until the background goes and the figure stays.') + '</p>'
    + '<div class="bg-preview"><canvas id="bg-prev"></canvas><span class="bg-prev-note" id="bg-note"></span></div>'
    + '<label class="bg-tol"><span>' + L('التسامح', 'Tolerance') + '</span>'
    + '<input type="range" id="bg-range" min="0" max="100" step="1" value="' + BG_TOLERANCE_DEFAULT + '">'
    + '<b id="bg-val">' + BG_TOLERANCE_DEFAULT + '</b></label>'
    + '<div class="dialog-actions">'
    + '<button class="btn btn-ghost" id="bg-cancel">' + L('إلغاء', 'Cancel') + '</button>'
    + '<button class="btn btn-primary" id="bg-go">' + L('إزالة الخلفية', 'Remove') + '</button>'
    + '</div></div>';
  document.body.appendChild(back);

  const prev = back.querySelector('#bg-prev');
  const range = back.querySelector('#bg-range');
  const val = back.querySelector('#bg-val');
  const note = back.querySelector('#bg-note');
  const pctx = prev.getContext('2d');
  // A small copy for the preview: the slider has to answer at once, even on a tablet.
  const small = document.createElement('canvas');
  const shrink = Math.min(1, 320 / Math.max(source.width, source.height));
  small.width = Math.max(1, Math.round(source.width * shrink));
  small.height = Math.max(1, Math.round(source.height * shrink));
  small.getContext('2d', { willReadFrequently: true }).drawImage(source, 0, 0, small.width, small.height);

  let preview = null;
  let timer = 0;
  const draw = () => {
    const tolerance = Number(range.value);
    val.textContent = tolerance;
    const result = bgClearCanvas(small, tolerance);
    preview = result.canvas;
    prev.width = small.width;
    prev.height = small.height;
    pctx.clearRect(0, 0, prev.width, prev.height);
    if (preview) pctx.drawImage(preview, 0, 0);
    const share = result.cleared / (small.width * small.height);
    if (result.tainted) note.textContent = L('الصورة من رابط خارجي ومش مسموح نقرا بكسلاتها', 'This picture comes from a web link, so its pixels cannot be read');
    else if (share < 0.002) note.textContent = L('مفيش حاجة اتشالت — زوّدي التسامح', 'Nothing was cleared — raise the tolerance');
    else note.textContent = L('اتشال ' + Math.round(share * 100) + '٪ من الصورة', Math.round(share * 100) + '% cleared');
  };
  range.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(draw, 90);
  });
  draw();

  const close = () => back.remove();
  back.querySelector('#bg-cancel').addEventListener('click', close);
  back.addEventListener('click', (event) => { if (event.target === back) close(); });
  back.querySelector('#bg-go').addEventListener('click', () => {
    const result = bgClearCanvas(source, Number(range.value));
    if (!result.canvas) { toast(L('مقدرتش أعدّل الصورة دي', 'Could not edit that picture'), true); return; }
    const dataUrl = result.canvas.toDataURL('image/png');
    const boxW = obj.width * obj.scaleX;
    const boxH = obj.height * obj.scaleY;
    const img = new Image();
    img.onload = () => {
      replaceImagePixels(obj, img, dataUrl);
      obj.set({ scaleX: boxW / obj.width, scaleY: boxH / obj.height });
      obj.setCoords();
      canvas.requestRenderAll();
      pushHistory();
      scheduleSave();
      syncProps();
      close();
      toast(L('الخلفية اتشالت', 'Background removed'));
    };
    img.onerror = () => toast(L('الصورة الجديدة مش راضية تتحمّل', 'The new picture would not load'), true);
    img.src = dataUrl;
  });
}


// ---------- background removal: the AI pass ----------
// The plain fill above handles a one-colour background. A photograph (a person, a real
// object, a busy background) needs a model, so this button loads one the first time it is
// pressed and never before: the editor file stays as light as it is today for anyone who
// does not use it.
//
// @imgly/background-removal is AGPL-3.0. It is loaded from a CDN at click time, not
// bundled into this file, and it is only acceptable here because the editor is not sold:
// Asmaa confirmed that. If the editor is ever sold or its code handed over as a product,
// this call has to go (or the licence has to be bought) before that happens.

const AI_BG_CDN = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm';
let aiBgLoading = null;

function aiBgModule() {
  if (!aiBgLoading) {
    aiBgLoading = import(/* webpackIgnore: true */ /* @vite-ignore */ AI_BG_CDN).catch((error) => {
      aiBgLoading = null;
      throw error;
    });
  }
  return aiBgLoading;
}

const AI_BG_MAX = 1024;
const AI_BG_TIMEOUT_MS = 60000;

// The smallest model first, on the GPU if the browser allows it and on the CPU if not.
async function aiRemove(blob, onProgress, shouldStop) {
  const mod = await aiBgModule();
  const removeBackground = mod.removeBackground || (mod.default && mod.default.removeBackground);
  if (typeof removeBackground !== 'function') throw new Error('model failed to load');
  const base = { model: 'isnet_quint8', progress: onProgress };
  try {
    return await removeBackground(blob, Object.assign({}, base, { device: 'gpu' }));
  } catch (error) {
    if (shouldStop && shouldStop()) throw error;
    return await removeBackground(blob, Object.assign({}, base, { device: 'cpu' }));
  }
}

function bgAiDialog(obj) {
  const source = bgSourceCanvas(obj);
  if (!source) { toast(L('مقدرتش أقرا الصورة', 'Could not read that picture'), true); return; }
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  back.innerHTML = '<div class="dialog bg-dialog">'
    + '<h2>' + L('إزالة الخلفية بالذكاء الاصطناعي', 'Remove the background with AI') + '</h2>'
    + '<p class="dialog-sub">' + L('بتشتغل على أي صورة — أشخاص وأشياء وخلفيات مش سادة. أول مرة بتاخد وقت أطول لأن الموديل بيتحمّل، وبعدها بيتحفظ في المتصفح.',
      'Works on any picture — people, objects, busy backgrounds. The first time takes longer because the model downloads; after that it is kept in the browser.') + '</p>'
    + '<div class="bg-preview"><canvas id="ai-prev"></canvas><span class="bg-prev-note" id="ai-note">' + L('جاهزة', 'Ready') + '</span></div>'
    + '<div class="bg-progress" id="ai-prog" hidden><i id="ai-bar"></i></div>'
    + '<div class="dialog-actions">'
    + '<button class="btn btn-ghost" id="ai-plain" hidden>' + L('إزالة الخلفية السادة', 'Plain removal') + '</button>'
    + '<button class="btn btn-ghost" id="ai-cancel">' + L('إلغاء', 'Cancel') + '</button>'
    + '<button class="btn btn-primary" id="ai-go">' + L('ابدأي', 'Start') + '</button>'
    + '</div></div>';
  document.body.appendChild(back);
  const prev = back.querySelector('#ai-prev');
  const note = back.querySelector('#ai-note');
  const go = back.querySelector('#ai-go');
  const cancel = back.querySelector('#ai-cancel');
  const plain = back.querySelector('#ai-plain');
  const prog = back.querySelector('#ai-prog');
  const bar = back.querySelector('#ai-bar');
  const pctx = prev.getContext('2d');
  const small = document.createElement('canvas');
  const shrink = Math.min(1, 320 / Math.max(source.width, source.height));
  small.width = Math.max(1, Math.round(source.width * shrink));
  small.height = Math.max(1, Math.round(source.height * shrink));
  small.getContext('2d').drawImage(source, 0, 0, small.width, small.height);
  prev.width = small.width;
  prev.height = small.height;
  pctx.drawImage(small, 0, 0);

  let closed = false;
  let cancelled = false;
  let timer = 0;
  const close = () => { closed = true; cancelled = true; clearTimeout(timer); back.remove(); };
  cancel.addEventListener('click', close);
  back.addEventListener('click', (event) => { if (event.target === back) close(); });
  plain.addEventListener('click', () => { close(); bgDialog(obj); });

  const setPercent = (share) => {
    prog.hidden = false;
    bar.style.width = Math.max(0, Math.min(100, share)) + '%';
  };

  go.addEventListener('click', async () => {
    go.disabled = true;
    prog.hidden = false;
    setPercent(2);
    note.textContent = L('بتحمّل الموديل… أول مرة بس', 'Loading the model… first time only');
    const started = Date.now();
    // A slow device must not leave her waiting: after a minute the attempt is dropped and
    // she is offered the plain removal instead.
    timer = setTimeout(() => {
      if (closed) return;
      cancelled = true;
      go.disabled = false;
      prog.hidden = true;
      plain.hidden = false;
      note.textContent = L('الطريقة دي مش مناسبة للجهاز ده — جرّبي إزالة الخلفية السادة',
        'This method does not suit this device — try the plain removal');
    }, AI_BG_TIMEOUT_MS);
    try {
      // The model runs on a copy no bigger than AI_BG_MAX, then the result is scaled back
      // up to the picture's own size.
      const scale = Math.min(1, AI_BG_MAX / Math.max(source.width, source.height));
      const work = document.createElement('canvas');
      work.width = Math.max(1, Math.round(source.width * scale));
      work.height = Math.max(1, Math.round(source.height * scale));
      work.getContext('2d').drawImage(source, 0, 0, work.width, work.height);
      const blob = await new Promise((resolve) => work.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('no blob');
      // The library reports each stage on its own 0-100 scale, so the download is mapped to
      // the first 45% and the work to the rest, and the bar never walks backwards.
      let shown = 0;
      const out = await aiRemove(blob, (key, current, total) => {
        if (closed || cancelled || !total) return;
        const stage = String(key || '');
        const share = Math.max(0, Math.min(1, current / total));
        const mapped = stage.indexOf('fetch') === 0 ? Math.round(share * 45) : 45 + Math.round(share * 55);
        if (mapped <= shown) return;
        shown = mapped;
        setPercent(mapped);
        note.textContent = L('شغالة… ' + mapped + '٪', 'Working… ' + mapped + '%');
      }, () => closed || cancelled);
      clearTimeout(timer);
      if (closed || cancelled) return;
      setPercent(100);
      const outUrl = URL.createObjectURL(out);
      const cut = new Image();
      cut.onload = () => {
        URL.revokeObjectURL(outUrl);
        if (closed) return;
        const full = document.createElement('canvas');
        full.width = source.width;
        full.height = source.height;
        full.getContext('2d').drawImage(cut, 0, 0, full.width, full.height);
        const dataUrl = full.toDataURL('image/png');
        const boxW = obj.width * obj.scaleX;
        const boxH = obj.height * obj.scaleY;
        const img = new Image();
        img.onload = () => {
          replaceImagePixels(obj, img, dataUrl);
          obj.set({ scaleX: boxW / obj.width, scaleY: boxH / obj.height });
          obj.setCoords();
          canvas.requestRenderAll();
          pushHistory();
          scheduleSave();
          syncProps();
          const seconds = Math.round((Date.now() - started) / 100) / 10;
          close();
          toast(L('الخلفية اتشالت بالذكاء الاصطناعي في ' + seconds + ' ثانية', 'Background removed with AI in ' + seconds + 's'));
        };
        img.onerror = () => { note.textContent = L('الصورة الناتجة مش راضية تتحمّل', 'The result would not load'); go.disabled = false; };
        img.src = dataUrl;
      };
      cut.onerror = () => { note.textContent = L('الصورة الناتجة مش راضية تتحمّل', 'The result would not load'); go.disabled = false; };
      cut.src = outUrl;
    } catch (error) {
      clearTimeout(timer);
      if (closed) return;
      prog.hidden = true;
      plain.hidden = false;
      note.textContent = L('مش راضي يشتغل — اتأكدي من النت وحاولي تاني، أو استخدمي إزالة الخلفية السادة',
        'It did not run — check the connection and try again, or use the plain removal');
      go.disabled = false;
    }
  });
}


// ---------- the Arabic font library (lazy, never on page load) ----------
// fonts-bundle.js is 8.6 MB: it must never load with the editor. The script is injected
// the first time the «الخطوط» button is pressed, and the library then opens over the
// page. The library asks the editor how to apply a font through GloraFonts.onApply, so a
// chosen font lands on the text that is selected on the page — as a real text property,
// which is saved with the page and comes out in the export.

// fonts-bundle.js carries the Arabic fonts kept with the editor; fonts-online.js adds the
// Google catalogue (about two thousand families) and reads the local list out of the first
// file, so it has to be injected second. Neither one loads with the page: both arrive on
// the first press of the library button.
const FONTS_BUNDLE_SRC = 'fonts-bundle.js';
const FONTS_ONLINE_SRC = 'fonts-online.js';
let fontsBundleLoading = null;

function injectScriptOnce(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    // a missing font file is reported by the editor in its own words, not by the page guard
    script.setAttribute('data-gl-quiet', '1');
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('font script failed: ' + src));
    document.head.appendChild(script);
  });
}

function loadFontsBundle() {
  if (window.__gloraFontsReady) return Promise.resolve(window.GloraFonts);
  if (fontsBundleLoading) return fontsBundleLoading;
  fontsBundleLoading = injectScriptOnce(FONTS_BUNDLE_SRC)
    .then(() => injectScriptOnce(FONTS_ONLINE_SRC))
    .then(() => {
      window.__gloraFontsReady = true;
      return window.GloraFonts || null;
    })
    .catch((error) => {
      fontsBundleLoading = null;
      throw error;
    });
  return fontsBundleLoading;
}

function textObjectsSelected() {
  const list = canvas.getActiveObjects ? canvas.getActiveObjects() : [];
  return list.filter((o) => o && (o.type === 'i-text' || o.type === 'textbox' || o.type === 'text'));
}

function applyFontToSelection(stack) {
  const targets = textObjectsSelected();
  if (!targets.length) {
    toast(L('اختاري نص في الصفحة الأول، وبعدين اضغطي على الخط', 'Select the text on the page first, then pick the font'), true);
    return;
  }
  targets.forEach((o) => {
    o.set('fontFamily', stack);
    o.dirty = true;
  });
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncProps();
  toast(L('الخط اتطبق على النص', 'Font applied to the text'));
}

// The font library opens inside the properties panel, right under the font row, so the
// font and its size, slant, spacing, line height and weight all sit in one place.
async function toggleFontLibrary(host) {
  if (!host) return;
  if (host.dataset.open === '1') {
    try { if (window.GloraFonts && window.GloraFonts.close) window.GloraFonts.close(); } catch (error) { /* ignore */ }
    host.innerHTML = '';
    host.dataset.open = '0';
    return;
  }
  host.textContent = L('بجهّز مكتبة الخطوط…', 'Loading the font library…');
  try {
    const api = await loadFontsBundle();
    if (!api) throw new Error('no api');
    api.onApply = (family, stack) => applyFontToSelection(stack || family);
    api.getTargets = null;
    host.innerHTML = '';
    api.mount(host);
    host.dataset.open = '1';
  } catch (error) {
    host.textContent = L('مكتبة الخطوط مش راضية تتحمّل — اتأكدي من النت وحاولي تاني', 'The font library would not load — check the connection and try again');
  }
}

function openFontLibraryForSelection() {
  const picked = textObjectsSelected()[0];
  const anyText = picked || canvas.getObjects().find((o) => o.type === 'i-text' || o.type === 'textbox');
  if (anyText) {
    canvas.setActiveObject(anyText);
    canvas.requestRenderAll();
    syncProps();
  }
  const tab = document.getElementById('tab-props');
  if (tab) tab.click();
  const host = document.querySelector('#panel-props .font-box');
  if (host) toggleFontLibrary(host);
  else toast(L('اختاري نص الأول عشان تفتح مكتبة الخطوط', 'Select some text first, then open the font library'), true);
}

// ---------- fonts: a list of names, and a bar over the text while it is written ----------
// She does not know the names of the fonts, so nothing here asks her to type one. The names
// are buttons under each other, each one drawn in its own font, and a tap applies it to the
// selected text at once. «مكتبة الخطوط» stays on the bar that floats over the text box while
// she is writing, so the fonts are never buried in the side panel.
const QUICK_FONTS = [
  ['Cairo', 'القاهرة'], ['Tajawal', 'تجوال'], ['Almarai', 'المراعي'], ['Amiri', 'أميري'],
  ['Noto Naskh Arabic', 'نسخ'], ['Noto Kufi Arabic', 'كوفي'], ['Reem Kufi', 'ريم كوفي'],
  ['El Messiri', 'المسيري'], ['Lemonada', 'ليموندا'], ['Changa', 'شنقا'], ['Mada', 'مدى'],
  ['Harmattan', 'هرمتان'], ['Markazi Text', 'مركزي'], ['Scheherazade New', 'شهرزاد'],
  ['Aref Ruqaa', 'عارف رقعة'], ['Lateef', 'لطيف'], ['Rakkas', 'رقّاص'], ['Kufam', 'كوفام'],
  ['Alexandria', 'إسكندرية'], ['Baloo Bhaijaan 2', 'بلو'], ['Rubik', 'روبيك'], ['Vibes', 'فايبس'],
  ['Marhey', 'مرحى'], ['Blaka', 'بلاكا'],
];

const fontLinkCache = new Map();

// document.fonts.check() answers true for a family that does not exist at all (it only asks
// whether the text can be drawn, and the fallback can), so it can never be used to decide
// that a font arrived. document.fonts.load() returns the faces it actually loaded: an empty
// list means the family is not on this device and was never registered.
async function familyFaces(family) {
  if (!family || !document.fonts || !document.fonts.load) return [];
  try {
    const faces = await document.fonts.load('16px "' + family + '"');
    return faces && faces.length ? faces : [];
  } catch (error) {
    return [];
  }
}

function googleFamily(family) {
  if (fontLinkCache.has(family)) return fontLinkCache.get(family);
  const job = new Promise((resolve) => {
    let done = false;
    const finish = (value) => { if (!done) { done = true; resolve(value); } };
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'https://fonts.googleapis.com/css2?family=' + encodeURIComponent(family).replace(/%20/g, '+') + '&display=swap';
    link.onload = () => {
      familyFaces(family).then((faces) => finish(faces.length > 0));
    };
    link.onerror = () => finish(false);
    document.head.appendChild(link);
    setTimeout(() => finish(false), 8000);
  });
  fontLinkCache.set(family, job);
  return job;
}

// The fonts that ship with the site (fonts-bundle.js) work without a connection. They are
// only fetched when a name is picked and Google did not answer, so nothing downloads the
// 9 MB bundle just to show the list.
async function localFamily(family) {
  try {
    const api = window.GloraFonts || (typeof loadFontsBundle === 'function' ? await loadFontsBundle() : null);
    if (!api || typeof api.get !== 'function' || !api.get(family)) return false;
    try { api.apply(family, { silent: true }); } catch (error) { /* the face may already be there */ }
    const faces = await familyFaces(family);
    return faces.length > 0;
  } catch (error) {
    return false;
  }
}

async function ensureFamily(family) {
  if (!family) return false;
  if ((await familyFaces(family)).length) return true;
  if (await googleFamily(family)) return true;
  return localFamily(family);
}

async function applyQuickFont(family) {
  const targets = textObjectsSelected();
  if (!targets.length) {
    toast(L('اختاري نص في الصفحة الأول، وبعدين اضغطي على اسم الخط', 'Select the text on the page first, then tap a font name'), true);
    return;
  }
  const ok = await ensureFamily(family);
  if (!ok) {
    toast(L('الخط ده مش راضي يتحمّل: ملف fonts-bundle.js مش مرفوع على الموقع، أو النت واقف. جرّبي خط تاني أو راجعي الرفع.',
      'This font would not load: fonts-bundle.js is not on the site, or the connection is down. Try another font, or check the upload.'), true);
    return;
  }
  const stack = '"' + family + '", Cairo, sans-serif';
  targets.forEach((o) => { o.set('fontFamily', stack); o.dirty = true; o.initDimensions(); o.setCoords(); });
  // the face has only just arrived: the text is redrawn after it, not before
  await familyFaces(family);
  targets.forEach((o) => { o.dirty = true; });
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncProps();
}

let textBar = null;
let textBarList = null;

function fontListBox() {
  const box = document.createElement('div');
  box.className = 'tb-list';
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'tb-search';
  search.placeholder = L('دوّري على اسم خط', 'Find a font name');
  search.setAttribute('aria-label', L('بحث في أسماء الخطوط', 'Search the font names'));
  box.appendChild(search);
  const rows = document.createElement('div');
  rows.className = 'tb-rows';
  QUICK_FONTS.forEach(([family, arabic]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tb-name';
    b.dataset.family = family;
    b.textContent = arabic + ' — ' + family;
    b.style.fontFamily = '"' + family + '", Cairo, sans-serif';
    b.addEventListener('click', () => { applyQuickFont(family); });
    rows.appendChild(b);
  });
  box.appendChild(rows);
  search.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase();
    rows.querySelectorAll('.tb-name').forEach((b) => {
      b.hidden = Boolean(q) && b.textContent.toLowerCase().indexOf(q) === -1;
    });
  });
  return box;
}

function currentTextFamily() {
  const o = textObjectsSelected()[0];
  if (!o) return 'Cairo';
  const raw = String(o.fontFamily || 'Cairo').split(',')[0].replace(/["']/g, '').trim();
  return raw || 'Cairo';
}

function refreshTextBar() {
  if (!textBar) return;
  const text = textObjectsSelected()[0];
  if (!text) { textBar.hidden = true; if (textBarList) textBarList.hidden = true; return; }
  const area = document.querySelector('.canvas-area');
  const box = area ? area.getBoundingClientRect() : { top: 56, right: window.innerWidth - 8 };
  // The bar sits at the top corner of the page area, out of the way of the line being
  // written, and the list opens under it.
  const right = Math.max(8, Math.round(window.innerWidth - box.right + 10));
  textBar.hidden = false;
  textBar.style.top = Math.max(6, Math.round(box.top + 8)) + 'px';
  textBar.style.right = right + 'px';
  const chip = textBar.querySelector('.tb-font');
  if (chip) chip.textContent = L('الخط: ', 'Font: ') + currentTextFamily();
  if (textBarList && !textBarList.hidden) {
    textBarList.style.top = (parseInt(textBar.style.top, 10) + 46) + 'px';
    textBarList.style.right = right + 'px';
  }
}

function textBarSetup() {
  if (textBar || !canvas) return;
  textBar = document.createElement('div');
  textBar.id = 'text-bar';
  textBar.hidden = true;
  textBar.setAttribute('dir', 'rtl');
  const lib = document.createElement('button');
  lib.type = 'button';
  lib.className = 'tb-btn tb-lib';
  lib.textContent = L('مكتبة الخطوط', 'Font library');
  lib.addEventListener('click', () => {
    const host = document.querySelector('#panel-props .font-box');
    if (host) toggleFontLibrary(host);
    else openFontLibraryForSelection();
  });
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'tb-btn tb-font';
  chip.addEventListener('click', () => {
    if (!textBarList) {
      textBarList = fontListBox();
      textBarList.hidden = true;
      document.body.appendChild(textBarList);
    }
    textBarList.hidden = !textBarList.hidden;
    refreshTextBar();
  });
  textBar.appendChild(chip);
  textBar.appendChild(lib);
  document.body.appendChild(textBar);
  const sync = () => refreshTextBar();
  canvas.on('selection:created', sync);
  canvas.on('selection:updated', sync);
  canvas.on('selection:cleared', sync);
  canvas.on('editing:entered', sync);
  canvas.on('editing:exited', () => setTimeout(sync, 60));
  canvas.on('object:modified', sync);
  window.addEventListener('resize', sync);
  window.addEventListener('scroll', sync, true);
}

// fonts-bundle.js applies a family and draws at once; the face arrives a moment later, so the
// canvas kept the fallback letters. Every applied font is awaited here and redrawn, and a
// font that never arrives is said out loud instead of looking like it worked.
document.addEventListener('glora:font-applied', (event) => {
  const family = event && event.detail && event.detail.family;
  if (!family || !canvas) return;
  familyFaces(family).then((faces) => {
    if (!faces.length) {
      toast(L('الخط ده مش متحمّل — ملف fonts-bundle.js مش مرفوع على الموقع أو النت واقف', 'That font is not loaded — fonts-bundle.js is not on the site, or the connection is down'), true);
      return;
    }
    canvas.getObjects().forEach((o) => {
      if (o.type === 'textbox' || o.type === 'i-text' || o.type === 'text') o.dirty = true;
    });
    canvas.requestRenderAll();
    syncProps();
  });
});

function fontsSetup() {
  const topbar = document.querySelector('.editor-topbar');
  if (!topbar || document.getElementById('btn-fonts')) return;
  const btn = document.createElement('button');
  btn.className = 'icon-btn';
  btn.id = 'btn-fonts';
  btn.type = 'button';
  btn.title = 'مكتبة الخطوط العربية';
  btn.textContent = 'Aa';
  btn.addEventListener('click', async () => {
    if (btn.dataset.loading === '1') return;
    btn.dataset.loading = '1';
    btn.classList.add('active');
    try {
      openFontLibraryForSelection();
    } catch (error) {
      toast(L('مكتبة الخطوط مش راضية تتحمّل — اتأكدي من النت وحاولي تاني', 'The font library would not load — check the connection and try again'), true);
    } finally {
      btn.dataset.loading = '0';
      btn.classList.remove('active');
    }
  });
  const panelBtn = document.getElementById('btn-panel');
  topbar.insertBefore(btn, panelBtn || null);
}

// ---------- skew ----------
// A slant on the selected text or shape, -30 to +30 degrees. It is a normal fabric
// property, so it is saved with the page and printed in the export like everything else.

// A slider row for the text panel: a label, a range, and the value beside it.
function textRangeRow(label, value, min, max, step, format, onInput, onCommit) {
  const wrap = document.createElement('div');
  wrap.className = 'adj-sliders';
  const row = document.createElement('label');
  row.className = 'adj-row';
  const name = document.createElement('span');
  name.textContent = label;
  const input = document.createElement('input');
  input.type = 'range';
  input.min = min;
  input.max = max;
  input.step = step;
  input.value = value;
  const shown = document.createElement('b');
  shown.className = 'adj-val';
  shown.textContent = format ? format(value) : value;
  input.addEventListener('input', () => {
    shown.textContent = format ? format(input.value) : input.value;
    onInput(Number(input.value));
  });
  input.addEventListener('change', () => onCommit(Number(input.value)));
  row.append(name, input, shown);
  wrap.appendChild(row);
  return wrap;
}

// The weights a font really has. The library knows them (a variable font declares a
// range, a single-weight font declares one value); anything else falls back to the faces
// the browser has loaded. A font with one weight gets no weight slider, so it is never
// stretched into a fake bold.
function fontWeightInfo(obj) {
  const first = String(obj.fontFamily || '').split(',')[0].replace(/['"]/g, '').trim();
  let weights = [];
  try {
    const api = window.GloraFonts;
    const row = api && api.get ? api.get(first) : null;
    if (row && Array.isArray(row.weights) && row.weights.length) weights = row.weights.map(Number);
  } catch (error) { /* library not loaded */ }
  // No library entry (a font that was not picked from the library): the weight stays as
  // it is and no slider appears, which is the safe side — nothing is faked.
  weights = [...new Set(weights.filter((w) => Number.isFinite(w)))].sort((a, b) => a - b);
  const min = weights.length ? Math.max(100, Math.min(...weights)) : 100;
  const max = weights.length ? Math.min(900, Math.max(...weights)) : 900;
  return { weights, min, max };
}

function skewRow(obj) {
  const wrap = document.createElement('div');
  wrap.className = 'adj-sliders';
  const row = document.createElement('label');
  row.className = 'adj-row';
  const name = document.createElement('span');
  name.textContent = L('إمالة', 'Skew');
  const input = document.createElement('input');
  input.type = 'range';
  input.min = -45;
  input.max = 45;
  input.step = 1;
  input.value = Math.round(obj.skewX || 0);
  const value = document.createElement('b');
  value.className = 'adj-val';
  value.textContent = input.value;
  input.addEventListener('input', () => {
    value.textContent = input.value;
    obj.set('skewX', Number(input.value));
    obj.setCoords();
    canvas.requestRenderAll();
  });
  input.addEventListener('change', () => {
    pushHistory();
    scheduleSave();
  });
  row.append(name, input, value);
  wrap.appendChild(row);
  return wrap;
}


// ---------- stickers ----------
// A sticker is a picture whose background is gone, with a white outline, soft edges and a
// light shadow — the way the stickers in her books look. Making one from any picture on
// the page takes one button; the result is kept in a sticker library on the device and
// shows up in the picture panel under «ستيكراتي», ready for any page of any book.

const STICKER_DB = 'glority-stickers';
const STICKER_STORE = 'items';
let stickerDbPromise = null;

function stickerDb() {
  if (!('indexedDB' in window)) return Promise.resolve(null);
  if (stickerDbPromise) return stickerDbPromise;
  stickerDbPromise = new Promise((resolve) => {
    let req;
    try { req = indexedDB.open(STICKER_DB, 1); } catch (error) { resolve(null); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STICKER_STORE)) db.createObjectStore(STICKER_STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return stickerDbPromise;
}

async function stickerAll() {
  const db = await stickerDb();
  if (!db) return [];
  return new Promise((resolve) => {
    const out = [];
    let tx;
    try { tx = db.transaction(STICKER_STORE, 'readonly'); } catch (error) { resolve([]); return; }
    const req = tx.objectStore(STICKER_STORE).openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) { resolve(out); return; }
      out.push(cursor.value);
      cursor.continue();
    };
    req.onerror = () => resolve(out);
  });
}

async function stickerSave(name, dataUrl) {
  const db = await stickerDb();
  if (!db) return null;
  const row = { id: 'st-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6), name: name || 'ستيكر', dataUrl, at: Date.now() };
  return new Promise((resolve) => {
    let tx;
    try { tx = db.transaction(STICKER_STORE, 'readwrite'); } catch (error) { resolve(null); return; }
    tx.objectStore(STICKER_STORE).put(row);
    tx.oncomplete = () => resolve(row);
    tx.onerror = () => resolve(null);
  });
}

// A white outline is the silhouette drawn all the way round the picture; the soft edge is
// the same silhouette blurred; the shadow is the silhouette again, once, behind it.
function stickerCanvas(source, opts) {
  const border = Math.max(0, Number(opts.border) || 0);
  const soft = Math.max(0, Number(opts.soft) || 0);
  const shadow = Boolean(opts.shadow);
  const pad = Math.ceil(border + soft + (shadow ? 16 : 0) + 2);
  const w = source.width;
  const h = source.height;
  const out = document.createElement('canvas');
  out.width = w + pad * 2;
  out.height = h + pad * 2;
  const ctx = out.getContext('2d');

  // the silhouette, all white
  const sil = document.createElement('canvas');
  sil.width = w;
  sil.height = h;
  const sctx = sil.getContext('2d');
  sctx.drawImage(source, 0, 0);
  sctx.globalCompositeOperation = 'source-in';
  sctx.fillStyle = '#ffffff';
  sctx.fillRect(0, 0, w, h);

  if (shadow) {
    ctx.save();
    ctx.shadowColor = 'rgba(30, 20, 60, 0.35)';
    ctx.shadowBlur = 12;
    ctx.shadowOffsetY = 5;
    ctx.drawImage(sil, pad, pad);
    ctx.restore();
  }

  if (border > 0 || soft > 0) {
    const radius = Math.max(1, border);
    const steps = Math.max(16, Math.round(radius * 4));
    ctx.save();
    if (soft > 0) ctx.filter = 'blur(' + soft + 'px)';
    for (let i = 0; i < steps; i += 1) {
      const a = (i / steps) * Math.PI * 2;
      ctx.drawImage(sil, pad + Math.cos(a) * radius, pad + Math.sin(a) * radius);
    }
    ctx.restore();
  }

  ctx.drawImage(source, pad, pad);
  return out;
}

function stickerDialog(obj) {
  const source = bgSourceCanvas(obj);
  if (!source) { toast(L('مقدرتش أقرا الصورة', 'Could not read that picture'), true); return; }
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  back.innerHTML = '<div class="dialog bg-dialog">'
    + '<h2>' + L('اعملي ستيكر', 'Make a sticker') + '</h2>'
    + '<p class="dialog-sub">' + L('بتتشال الخلفية، ويتحط إطار أبيض وحواف ناعمة وظل خفيف، ويتحفظ في مكتبة الستيكرات.',
      'The background is removed, a white outline, soft edges and a light shadow go on, and it is kept in the sticker library.') + '</p>'
    + '<div class="bg-preview"><canvas id="st-prev"></canvas></div>'
    + '<label class="bg-tol"><span>' + L('سُمك الإطار', 'Outline') + '</span>'
    + '<input type="range" id="st-border" min="0" max="30" step="1" value="10"><b id="st-border-v">10</b></label>'
    + '<label class="bg-tol"><span>' + L('نعومة الحواف', 'Soft edges') + '</span>'
    + '<input type="range" id="st-soft" min="0" max="6" step="0.5" value="1.5"><b id="st-soft-v">1.5</b></label>'
    + '<label class="bg-tol"><span>' + L('ظل خفيف', 'Soft shadow') + '</span>'
    + '<input type="checkbox" id="st-shadow" checked></label>'
    + '<div class="dialog-actions">'
    + '<button class="btn btn-ghost" id="st-cancel">' + L('إلغاء', 'Cancel') + '</button>'
    + '<button class="btn btn-primary" id="st-go">' + L('اعملي الستيكر', 'Make it') + '</button>'
    + '</div></div>';
  document.body.appendChild(back);
  const prev = back.querySelector('#st-prev');
  const border = back.querySelector('#st-border');
  const soft = back.querySelector('#st-soft');
  const shadow = back.querySelector('#st-shadow');
  const borderV = back.querySelector('#st-border-v');
  const softV = back.querySelector('#st-soft-v');
  const pctx = prev.getContext('2d');
  // The preview works on a small copy so the sliders answer at once.
  const small = document.createElement('canvas');
  const shrink = Math.min(1, 260 / Math.max(source.width, source.height));
  small.width = Math.max(1, Math.round(source.width * shrink));
  small.height = Math.max(1, Math.round(source.height * shrink));
  small.getContext('2d').drawImage(source, 0, 0, small.width, small.height);
  const draw = () => {
    borderV.textContent = border.value;
    softV.textContent = soft.value;
    const scale = small.width / source.width;
    const made = stickerCanvas(small, {
      border: Number(border.value) * scale,
      soft: Number(soft.value) * scale,
      shadow: shadow.checked,
    });
    prev.width = made.width;
    prev.height = made.height;
    pctx.clearRect(0, 0, made.width, made.height);
    pctx.drawImage(made, 0, 0);
  };
  [border, soft].forEach((input) => input.addEventListener('input', draw));
  shadow.addEventListener('change', draw);
  draw();
  const close = () => back.remove();
  back.querySelector('#st-cancel').addEventListener('click', close);
  back.addEventListener('click', (event) => { if (event.target === back) close(); });
  back.querySelector('#st-go').addEventListener('click', async () => {
    const made = stickerCanvas(source, { border: Number(border.value), soft: Number(soft.value), shadow: shadow.checked });
    const dataUrl = made.toDataURL('image/png');
    const name = 'ستيكر ' + new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
    await stickerSave(name, dataUrl);
    picLib.covers = null; // so the new sticker shows in the panel next time it opens
    close();
    // it lands on the page straight away, and in the library for later
    const boxW = obj.width * obj.scaleX;
    const img = new Image();
    img.onload = () => {
      const scale = boxW / made.width;
      const sticker = new fabric.Image(img, {
        left: (obj.left || 0) + 20,
        top: (obj.top || 0) + 20,
        scaleX: scale,
        scaleY: scale,
        name,
      });
      canvas.add(sticker);
      canvas.setActiveObject(sticker);
      canvas.requestRenderAll();
      pushHistory();
      scheduleSave();
      toast(L('الستيكر اتحفظ في مكتبة الستيكرات', 'The sticker is in the sticker library'));
    };
    img.src = dataUrl;
  });
}

// ---------- ready-made stickers ----------
// The little marks her books are full of: stars, ticks, faces, badges with «ممتاز» and
// «أحسنت». They are drawn as SVG, so they stay sharp at any size and cost nothing to keep.
const READY_STICKERS = [
  ['نجمة', '<path d="M50 6l12 28 30 3-23 20 7 30-26-15-26 15 7-30L8 37l30-3z" fill="#f6c445" stroke="#fff" stroke-width="6" stroke-linejoin="round"/>'],
  ['قلب', '<path d="M50 88C22 66 10 50 10 34a20 20 0 0 1 40-8 20 20 0 0 1 40 8c0 16-12 32-40 54z" fill="#e35d6a" stroke="#fff" stroke-width="6" stroke-linejoin="round"/>'],
  ['صح', '<path d="M18 52l22 22 42-46" fill="none" stroke="#3aa66b" stroke-width="14" stroke-linecap="round" stroke-linejoin="round"/><path d="M18 52l22 22 42-46" fill="none" stroke="#fff" stroke-width="22" stroke-linecap="round" stroke-linejoin="round" opacity="0.001"/>'],
  ['غلط', '<path d="M26 26l48 48M74 26L26 74" fill="none" stroke="#d9534f" stroke-width="14" stroke-linecap="round"/>'],
  ['وجه مبتسم', '<circle cx="50" cy="50" r="40" fill="#ffd166" stroke="#fff" stroke-width="6"/><circle cx="36" cy="42" r="5" fill="#3a2f1a"/><circle cx="64" cy="42" r="5" fill="#3a2f1a"/><path d="M32 62c6 9 30 9 36 0" fill="none" stroke="#3a2f1a" stroke-width="5" stroke-linecap="round"/>'],
  ['ممتاز', '<rect x="6" y="26" width="88" height="48" rx="24" fill="#7c5cbf" stroke="#fff" stroke-width="5"/><text x="50" y="59" text-anchor="middle" font-family="Cairo, sans-serif" font-size="24" font-weight="800" fill="#fff">ممتاز</text>'],
  ['أحسنت', '<rect x="6" y="26" width="88" height="48" rx="24" fill="#3aa66b" stroke="#fff" stroke-width="5"/><text x="50" y="59" text-anchor="middle" font-family="Cairo, sans-serif" font-size="24" font-weight="800" fill="#fff">أحسنت</text>'],
  ['معلومة', '<circle cx="50" cy="50" r="40" fill="#4a90d9" stroke="#fff" stroke-width="6"/><text x="50" y="66" text-anchor="middle" font-family="Cairo, sans-serif" font-size="44" font-weight="800" fill="#fff">i</text>'],
  ['تحذير', '<path d="M50 8l44 78H6z" fill="#f0a500" stroke="#fff" stroke-width="6" stroke-linejoin="round"/><text x="50" y="72" text-anchor="middle" font-family="Cairo, sans-serif" font-size="34" font-weight="800" fill="#fff">!</text>'],
  ['لمبة', '<circle cx="50" cy="40" r="26" fill="#ffd166" stroke="#fff" stroke-width="6"/><rect x="40" y="64" width="20" height="12" rx="4" fill="#9a8c6a" stroke="#fff" stroke-width="4"/><rect x="42" y="76" width="16" height="8" rx="4" fill="#9a8c6a" stroke="#fff" stroke-width="4"/>'],
  ['كتاب', '<path d="M16 18h30a12 12 0 0 1 12 12v54H28a12 12 0 0 0-12 12z" fill="#7c5cbf" stroke="#fff" stroke-width="5" stroke-linejoin="round"/><path d="M84 18H54a12 12 0 0 0-12 12v54h30a12 12 0 0 1 12 12z" fill="#5b3fa3" stroke="#fff" stroke-width="5" stroke-linejoin="round"/>'],
  ['قلم', '<path d="M18 82l10-26 40-40 16 16-40 40z" fill="#f0a500" stroke="#fff" stroke-width="5" stroke-linejoin="round"/><path d="M18 82l10-26 10 10z" fill="#3a2f1a"/>'],
  ['ميدالية', '<circle cx="50" cy="58" r="26" fill="#f6c445" stroke="#fff" stroke-width="6"/><path d="M34 10l16 26 16-26" fill="none" stroke="#e35d6a" stroke-width="8"/><text x="50" y="68" text-anchor="middle" font-family="Cairo, sans-serif" font-size="24" font-weight="800" fill="#7a5b00">1</text>'],
  ['تاج', '<path d="M12 74l6-44 22 20 10-30 10 30 22-20 6 44z" fill="#f6c445" stroke="#fff" stroke-width="6" stroke-linejoin="round"/>'],
  ['سهم', '<path d="M14 50h58M52 28l24 22-24 22" fill="none" stroke="#7c5cbf" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/>'],
  ['سحابة', '<path d="M28 74a18 18 0 0 1 0-36 22 22 0 0 1 42-8 16 16 0 0 1 2 44z" fill="#cfe3ff" stroke="#fff" stroke-width="6" stroke-linejoin="round"/>'],
  ['شمس', '<circle cx="50" cy="50" r="22" fill="#ffd166" stroke="#fff" stroke-width="6"/><g stroke="#ffd166" stroke-width="7" stroke-linecap="round"><path d="M50 8v12M50 80v12M8 50h12M80 50h12M20 20l9 9M71 71l9 9M80 20l-9 9M29 71l-9 9"/></g>'],
  ['نجمة صغيرة', '<path d="M50 12l10 24 26 2-20 17 6 26-22-13-22 13 6-26-20-17 26-2z" fill="#7c5cbf" stroke="#fff" stroke-width="6" stroke-linejoin="round"/>'],
];

function readyStickerUrl(svgBody) {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="300" height="300">' + svgBody + '</svg>';
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

// The picture panel shows the stickers next to the pictures: «ستيكراتي» for the ones she
// made, «ستيكرات جاهزة» for the set above. Both behave like a picture cell.
async function stickerEntries() {
  const out = [];
  READY_STICKERS.forEach(([name, body], i) => {
    out.push({ id: 'ready-' + i, title: 'ستيكرات جاهزة · ستيكر · ' + name, local: readyStickerUrl(body) });
  });
  const mine = await stickerAll();
  mine.forEach((row) => {
    out.push({ id: row.id, title: 'ستيكراتي · ستيكر · ' + (row.name || 'ستيكر'), local: row.dataUrl });
  });
  return out;
}

// ---------- compact chrome: a foldable top bar, an icon-only page bar and a picture
// column you can drag wider (v8) ----------
// She works on a laptop held sideways. The top bar (subject name and page count) and the
// page bar (books / pictures / pages / add page) together left the picture library too
// little height, and a fixed 280px column showed one picture per row. The top bar folds
// to a thin strip with an arrow, the page bar keeps only icons, and the library column is
// a real side column that can be dragged. Her choices stay on the device.

const TOPBAR_MIN_KEY = 'es_topbar_min';
const PIC_W_KEY = 'es_pic_w';
const CHEVRON_UP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg>';
const CHEVRON_DOWN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
const PAGE_ICONS = {
  'btn-import-pdf-pages': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M12 11v6M9 14h6"/></svg>',
  'btn-covers': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="M4 18l5-5 4 4 3-3 4 4"/></svg>',
  'btn-add-page': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
};

let topbarRestore = false;

function topbarFolded() {
  const shell = document.querySelector('.editor-shell');
  return Boolean(shell && shell.classList.contains('topbar-min'));
}

function picDockOpen() {
  const dock = document.getElementById('pic-dock');
  return Boolean(dock && !dock.hidden);
}

function applyTopbarFold(fold) {
  const shell = document.querySelector('.editor-shell');
  if (!shell) return;
  shell.classList.toggle('topbar-min', Boolean(fold));
  const btn = document.getElementById('btn-topbar-min');
  if (!btn) return;
  btn.innerHTML = fold ? CHEVRON_DOWN : CHEVRON_UP;
  btn.title = fold ? 'افتحي الشريط العلوي' : 'اطوي الشريط العلوي';
  btn.setAttribute('aria-expanded', fold ? 'false' : 'true');
}

function setTopbarFold(fold, remember) {
  const was = topbarFolded();
  applyTopbarFold(fold);
  if (remember !== false) {
    try { localStorage.setItem(TOPBAR_MIN_KEY, fold ? '1' : '0'); } catch (error) { /* private mode */ }
  }
  // The page is fitted to the space left, so folding gives it back.
  if (was !== Boolean(fold)) setTimeout(() => { try { fitZoom(); } catch (error) { /* ignore */ } }, 60);
}

function setupTopbarFold() {
  const topbar = document.querySelector('.editor-topbar');
  if (!topbar) return;
  if (!document.getElementById('btn-topbar-min')) {
    const btn = document.createElement('button');
    btn.className = 'icon-btn';
    btn.id = 'btn-topbar-min';
    btn.type = 'button';
    btn.addEventListener('click', () => {
      const fold = !topbarFolded();
      setTopbarFold(fold);
      // With the library open, her choice is what closing the library goes back to.
      if (picDockOpen()) topbarRestore = fold;
    });
    topbar.insertBefore(btn, topbar.firstChild);
  }
  let saved = '0';
  try { saved = localStorage.getItem(TOPBAR_MIN_KEY) || '0'; } catch (error) { /* private mode */ }
  applyTopbarFold(saved === '1');
}

// The page bar carried the words "PDF+" and "صور"; the same meaning fits in an icon a
// third of the height. The tooltips stay, so nothing is hidden from her.
function setupPageBarIcons() {
  Object.keys(PAGE_ICONS).forEach((id) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.innerHTML = PAGE_ICONS[id];
    if (btn.title) btn.setAttribute('aria-label', btn.title);
  });
  const covers = document.getElementById('btn-covers');
  if (covers) { covers.title = 'مكتبة الصور'; covers.setAttribute('aria-label', 'مكتبة الصور'); }
  const add = document.getElementById('btn-add-page');
  if (add) { add.title = 'إضافة صفحة'; add.setAttribute('aria-label', 'إضافة صفحة'); }
}

// ---------- dragging the picture column wider ----------

function picWidthLimits() {
  return { min: 200, max: Math.max(240, Math.min(620, Math.round(window.innerWidth * 0.62))) };
}

function applyPicWidth(width, live) {
  const dock = document.getElementById('pic-dock');
  if (!dock) return 0;
  const { min, max } = picWidthLimits();
  const value = Math.round(Math.min(max, Math.max(min, width)));
  dock.style.setProperty('--pic-w', value + 'px');
  if (live) dock.dataset.picW = String(value);
  return value;
}

function setupPicDockResize() {
  const dock = document.getElementById('pic-dock');
  if (!dock || dock.querySelector('.pic-dock-resize')) return;
  let saved = 0;
  try { saved = Number(localStorage.getItem(PIC_W_KEY)) || 0; } catch (error) { /* private mode */ }
  if (saved) applyPicWidth(saved, false);
  const grip = document.createElement('div');
  grip.className = 'pic-dock-resize';
  grip.title = 'اسحبي لتوسيع لوحة الصور';
  dock.insertBefore(grip, dock.firstChild);
  let dragging = false;
  let startX = 0;
  let startWidth = 0;
  let refit = 0;
  const finish = () => {
    if (!dragging) return;
    dragging = false;
    grip.classList.remove('on');
    try { localStorage.setItem(PIC_W_KEY, String(Math.round(dock.getBoundingClientRect().width))); } catch (error) { /* private mode */ }
    try { fitZoom(); } catch (error) { /* ignore */ }
  };
  grip.addEventListener('pointerdown', (event) => {
    dragging = true;
    grip.classList.add('on');
    startX = event.clientX;
    startWidth = dock.getBoundingClientRect().width;
    try { grip.setPointerCapture(event.pointerId); } catch (error) { /* ignore */ }
    event.preventDefault();
  });
  grip.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    // The column sits on the inline-end edge, so dragging towards the page widens it.
    applyPicWidth(startWidth + (startX - event.clientX), true);
    clearTimeout(refit);
    refit = setTimeout(() => { try { fitZoom(); } catch (error) { /* ignore */ } }, 140);
  });
  grip.addEventListener('pointerup', finish);
  grip.addEventListener('pointercancel', finish);
  window.addEventListener('resize', () => {
    const limit = picWidthLimits().max;
    if (dock.getBoundingClientRect().width > limit) applyPicWidth(limit, false);
  });
}

function chromeSetup() {
  setupTopbarFold();
  setupPageBarIcons();
}

async function init() {
  if (!projectId) { location.href = './'; return; }
  project = await getProject(projectId);
  if (!project) { location.href = './'; return; }
  document.title = project.name + ' — Glority Editor';
  $('#project-title').textContent = project.name;

  try {
    await document.fonts.load('16px Cairo');
    await document.fonts.load('700 16px Cairo');
  } catch (e) { /* font fallback still works */ }

  const { w, h } = pagePx();
  // big round handles that sit outside the object, easy to grab with a finger
  const brand = brandColor('--brand', '#82138C');
  fabric.Object.prototype.set({
    cornerSize: 22, touchCornerSize: 48, cornerStyle: 'circle', transparentCorners: false,
    cornerColor: brand, cornerStrokeColor: '#ffffff', borderColor: brand,
    borderScaleFactor: 2, padding: 8,
  });
  patchImageSerialization();
  canvas = new fabric.Canvas('canvas', {
    width: w,
    height: h,
    backgroundColor: '#ffffff',
    preserveObjectStacking: true,
    stopContextMenu: true,
    fireRightClick: false,
  });
  window.__canvas = canvas;
  bindCanvasEvents();
  bind3dDblClick();
  setTool('select');

  pages = await getPageList(projectId);
  if (!pages.length) {
    await addPage(projectId);
    pages = await getPageList(projectId);
  }
  projectBytes = Number(project.sizeBytes) || 0;
  await loadPage(pages[0]);
  fitZoom();
  updateOnlineState();
  applyLang();
  extrasBar();
  setupToolColumn();
  watchSubButton();
  tashkeelSetup();
  chemSetup();
  chemPlaceholderSelect();
  pdfTextImportSetup();
  chromeSetup();
  fontsSetup();
  textBarSetup();
  window.addEventListener('resize', () => { /* keep current zoom on rotate */ });
  // From here on the editor is usable, so a failure is answered with a small message
  // instead of gate.js replacing the page with an error card.
  window.__glorityEditorReady = true;
}

window.__gloritySave = async () => { try { await saveNow(); } catch (error) { /* ignore */ } };
init();


// ---------- picture library (every picture uploaded from the control panel) ----------
// The pictures sit in a docked panel on the right of the canvas, scrollable, and a tap
// puts the picture on the page that is open — so the same library serves a cover and
// any inner page. "Fill the page" makes the picture the whole page (a ready-made cover).
//
// The same panel also carries the ready-made science figures (physics, chemistry,
// biology, maths). They are ordinary library pictures stored the same way — a row in
// `covers` pointing at the bytes in `cover_images` — so nothing about the editor's
// storage changes. Their titles are written as "التصنيف · التصنيف الفرعي · الاسم",
// which is what the tabs and the search below read. A picture without that
// shape in its title (the covers uploaded from the control panel) sits under "صوري".
// Thumbnails load only when they scroll into view, so a library of hundreds of
// pictures does not download all of them on a tablet.

function coverFetch(path) {
  return fetch(path, { headers: { authorization: 'Bearer ' + (localStorage.getItem('es_token') || '') }, cache: 'no-store' });
}

const PIC_SEP = ' · ';
const PIC_OTHER = 'صوري';
const PIC_ALL = 'الكل';
const PIC_CAT_ORDER = ['الفيزياء', 'الكيمياء', 'الأحياء', 'الرياضيات'];

const picLib = {
  covers: null, loading: false, blobs: new Map(), broken: new Set(), fill: false,
  cat: PIC_ALL, sub: PIC_ALL, q: '', view: [], observer: null, searchTimer: 0,
  limit: 60, fromCache: false,
};
// 867 pictures at one request each is what burned the daily quota: the list is read
// once, only the cells on screen ask for bytes, and every picture that arrives is kept
// in IndexedDB so the next open asks the network for nothing.
const PIC_PAGE = 60;
const PIC_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PIC_LIST_KEY = 'gl_pic_covers';
const PIC_LIST_TTL = 12 * 60 * 60 * 1000;
const PIC_DB_NAME = 'glority-pics';
const PIC_DB_STORE = 'blobs';
let picDbPromise = null;

function picDb() {
  if (!('indexedDB' in window)) return Promise.resolve(null);
  if (picDbPromise) return picDbPromise;
  picDbPromise = new Promise((resolve) => {
    let req;
    try { req = indexedDB.open(PIC_DB_NAME, 1); } catch (e) { resolve(null); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PIC_DB_STORE)) db.createObjectStore(PIC_DB_STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return picDbPromise;
}

function picCacheGet(id) {
  return picDb().then((db) => new Promise((resolve) => {
    if (!db) { resolve(null); return; }
    let tx;
    try { tx = db.transaction(PIC_DB_STORE, 'readonly'); } catch (e) { resolve(null); return; }
    const req = tx.objectStore(PIC_DB_STORE).get(String(id));
    req.onsuccess = () => {
      const row = req.result;
      if (!row || !row.blob || !row.at || (Date.now() - row.at) > PIC_TTL_MS) { resolve(null); return; }
      resolve(row);
    };
    req.onerror = () => resolve(null);
  })).catch(() => null);
}

function picCachePut(id, blob, type, w, h) {
  return picDb().then((db) => new Promise((resolve) => {
    if (!db) { resolve(false); return; }
    let tx;
    try { tx = db.transaction(PIC_DB_STORE, 'readwrite'); } catch (e) { resolve(false); return; }
    try {
      tx.objectStore(PIC_DB_STORE).put({ id: String(id), blob, type: type || blob.type || '', w: w || 0, h: h || 0, at: Date.now() });
    } catch (e) { resolve(false); return; }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
    tx.onabort = () => resolve(false);
  })).catch(() => false);
}

function picListSaved() {
  try {
    const raw = localStorage.getItem(PIC_LIST_KEY);
    if (!raw) return null;
    const row = JSON.parse(raw);
    if (!row || !Array.isArray(row.covers) || !row.at) return null;
    return { covers: row.covers, at: row.at, fresh: (Date.now() - row.at) < PIC_LIST_TTL };
  } catch (e) { return null; }
}

function picListSave(covers) {
  try { localStorage.setItem(PIC_LIST_KEY, JSON.stringify({ covers, at: Date.now() })); } catch (e) { /* full or private */ }
}
const picLibEls = {};
const picGate = { active: 0, queue: [] };

function picSlot() {
  if (picGate.active < 4) { picGate.active += 1; return Promise.resolve(); }
  return new Promise((resolve) => picGate.queue.push(resolve));
}

function picFree() {
  const next = picGate.queue.shift();
  if (next) next();
  else picGate.active = Math.max(0, picGate.active - 1);
}

// Arabic search should not care about hamza, taa marbuta, yaa or the short vowels.
function picNorm(value) {
  return String(value || '')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ئ/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// "الفيزياء · دوائر كهربية · مقاومة" -> { cat, sub, name }. Anything else is a plain cover.
function picMeta(cv) {
  const title = String((cv && cv.title) || '');
  const parts = title.split(PIC_SEP);
  if (parts.length >= 3) {
    return {
      cat: parts[0].trim() || PIC_OTHER,
      sub: parts[1].trim(),
      name: parts.slice(2).join(PIC_SEP).trim(),
    };
  }
  return { cat: PIC_OTHER, sub: '', name: title.trim() || ('#' + (cv && cv.id)) };
}

function picCategories() {
  const byCat = new Map();
  (picLib.covers || []).forEach((cv) => {
    const meta = picMeta(cv);
    if (!byCat.has(meta.cat)) byCat.set(meta.cat, { cat: meta.cat, count: 0, subs: new Map() });
    const row = byCat.get(meta.cat);
    row.count += 1;
    if (meta.sub) row.subs.set(meta.sub, (row.subs.get(meta.sub) || 0) + 1);
  });
  const rank = (cat) => {
    const i = PIC_CAT_ORDER.indexOf(cat);
    if (i >= 0) return i;
    return cat === PIC_OTHER ? 900 : 500;
  };
  const list = [...byCat.values()];
  list.sort((a, b) => (rank(a.cat) - rank(b.cat)) || a.cat.localeCompare(b.cat, 'ar'));
  return list;
}

function picFiltered() {
  const q = picNorm(picLib.q);
  const out = [];
  (picLib.covers || []).forEach((cv) => {
    const meta = picMeta(cv);
    if (q) {
      if (!picNorm(meta.name + ' ' + meta.cat + ' ' + meta.sub).includes(q)) return;
    } else {
      if (picLib.cat !== PIC_ALL && meta.cat !== picLib.cat) return;
      if (picLib.sub !== PIC_ALL && meta.sub !== picLib.sub) return;
    }
    out.push({ cv, meta });
  });
  return out;
}

function buildPicDock() {
  if (picLibEls.dock) return picLibEls;
  const main = document.querySelector('.editor-main');
  const toolbar = document.querySelector('.editor-toolbar');
  if (!main || !toolbar) return picLibEls;

  const dock = document.createElement('aside');
  dock.className = 'pic-dock';
  dock.id = 'pic-dock';
  dock.hidden = true;
  dock.innerHTML = '<div class="pic-dock-head"><b class="pic-dock-title">الصور</b>'
    + '<button type="button" class="pic-dock-close" id="pic-close" title="إغلاق">&times;</button></div>'
    + '<div class="pic-dock-bar">'
    + '<input type="search" id="pic-search" class="pic-search" placeholder="دوّري على شكل بالاسم…" autocomplete="off">'
    + '</div>'
    + '<div class="pic-dock-bar pic-dock-bar-2">'
    + '<label class="pic-fill"><input type="checkbox" id="pic-fill"> املأ الصفحة</label>'
    + '<button type="button" class="pic-refresh" id="pic-refresh">تحديث</button>'
    + '</div>'
    + '<div class="pic-dock-bar pic-retry-bar" id="pic-retry-bar" hidden>'
    + '<span class="pic-retry-note" id="pic-retry-note">فيه صور مش راجعة</span>'
    + '<button type="button" class="pic-refresh" id="pic-retry">إعادة المحاولة</button>'
    + '</div>'
    + '<div class="pic-tabs" id="pic-tabs" hidden></div>'
    + '<div class="pic-msg" id="pic-msg">جاري تحميل الصور...</div>'
    + '<div class="pic-grid" id="pic-grid"></div>';
  // Right after the toolbar, which is the inline-start edge: the panel lands on the
  // right of the canvas in Arabic and on the left in English.
  toolbar.insertAdjacentElement('afterend', dock);

  picLibEls.dock = dock;
  picLibEls.grid = dock.querySelector('#pic-grid');
  picLibEls.msg = dock.querySelector('#pic-msg');
  picLibEls.fill = dock.querySelector('#pic-fill');
  picLibEls.tabs = dock.querySelector('#pic-tabs');
  picLibEls.search = dock.querySelector('#pic-search');
  picLibEls.retryBar = dock.querySelector('#pic-retry-bar');
  picLibEls.retryNote = dock.querySelector('#pic-retry-note');
  dock.querySelector('#pic-retry').addEventListener('click', () => {
    // manual only: a picture that failed stays empty until this button is pressed
    picLib.broken.clear();
    picLib.blobs.forEach((row) => { try { URL.revokeObjectURL(row.url); } catch (e) { /* ignore */ } });
    picLib.blobs.clear();
    renderPicGrid();
  });
  dock.querySelector('#pic-close').addEventListener('click', () => openPicDock(false));
  dock.querySelector('#pic-refresh').addEventListener('click', () => loadPicList(true));
  picLibEls.fill.addEventListener('change', () => { picLib.fill = picLibEls.fill.checked; });
  picLibEls.search.addEventListener('input', () => {
    const value = picLibEls.search.value;
    clearTimeout(picLib.searchTimer);
    picLib.searchTimer = setTimeout(() => {
      picLib.q = value;
      picLib.limit = PIC_PAGE;
      renderPicGrid();
    }, 160);
  });
  return picLibEls;
}

function openPicDock(open) {
  const els = buildPicDock();
  if (!els.dock) return;
  const show = open === undefined ? els.dock.hidden : Boolean(open);
  const wasOpen = !els.dock.hidden;
  els.dock.hidden = !show;
  document.body.classList.toggle('pic-open', show);
  const btn = $('#btn-covers');
  if (btn) btn.classList.toggle('active', show);
  // The library wants the height the top bar takes: the bar folds while it is open and
  // comes back the way she left it when the library closes.
  if (show && !wasOpen) {
    setupPicDockResize();
    topbarRestore = topbarFolded();
    setTopbarFold(true, false);
  } else if (!show && wasOpen) {
    setTopbarFold(topbarRestore);
  }
  if (show) loadPicList(false);
}

async function loadPicList(force) {
  const els = buildPicDock();
  if (!els.grid || picLib.loading) return;
  if (picLib.covers && !force) { renderPicGrid(); return; }
  const saved = picListSaved();
  if (saved && saved.fresh && !force) {
    picLib.covers = saved.covers.concat(await stickerEntries());
    picLib.fromCache = true;
    renderPicGrid();
    return;
  }
  picLib.loading = true;
  els.msg.hidden = false;
  els.msg.classList.remove('pic-msg-error');
  els.msg.textContent = 'جاري تحميل الصور...';
  try {
    const res = await coverFetch('/api/covers');
    const data = await res.json().catch(() => null);
    if (!data || !data.ok) throw new Error((data && data.error) || 'مقدرتش أحمّل الصور');
    if (force) {
      picLib.blobs.forEach((row) => { try { URL.revokeObjectURL(row.url); } catch (e) { /* ignore */ } });
      picLib.blobs.clear();
      picLib.broken.clear();
    }
    picLib.covers = (data.covers || []).concat(await stickerEntries());
    picLib.fromCache = false;
    picListSave(picLib.covers.filter((c) => !c.local));
    renderPicGrid();
  } catch (error) {
    // A list already saved on this device keeps the library usable when the day's
    // requests are used up.
    if (saved && saved.covers.length) {
      picLib.covers = saved.covers;
      picLib.fromCache = true;
      renderPicGrid();
      els.msg.hidden = false;
      els.msg.classList.remove('pic-msg-error');
      els.msg.textContent = 'قائمة محفوظة من قبل — الصور المحمّلة هتظهر من الكاش.';
      return;
    }
    els.msg.hidden = false;
    els.msg.classList.add('pic-msg-error');
    els.msg.textContent = error.message || 'مفيش اتصال. الصور محتاجة إنترنت.';
    els.grid.innerHTML = '';
    els.tabs.hidden = true;
  } finally {
    picLib.loading = false;
  }
}

function renderPicTabs() {
  const els = picLibEls;
  if (!els.tabs) return;
  const cats = picCategories();
  if (!cats.length) { els.tabs.hidden = true; return; }
  els.tabs.hidden = false;
  els.tabs.innerHTML = '';
  const total = (picLib.covers || []).length;
  const makeTab = (label, count, cat) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pic-tab' + (picLib.cat === cat ? ' on' : '');
    b.dataset.cat = cat;
    b.textContent = label;
    const n = document.createElement('i');
    n.className = 'pic-tab-n';
    n.textContent = count;
    b.appendChild(n);
    b.addEventListener('click', () => {
      picLib.cat = cat;
      picLib.sub = PIC_ALL;
      picLib.q = '';
      picLib.limit = PIC_PAGE;
      if (els.search) els.search.value = '';
      renderPicGrid();
    });
    els.tabs.appendChild(b);
  };
  makeTab(PIC_ALL, total, PIC_ALL);
  cats.forEach((row) => makeTab(row.cat, row.count, row.cat));
}

function renderPicGrid() {
  const els = buildPicDock();
  if (!els.grid) return;
  renderPicTabs();
  picRetryBar();
  els.grid.innerHTML = '';
  picLib.view = picFiltered();
  if (!picLib.view.length) {
    els.msg.hidden = false;
    els.msg.classList.remove('pic-msg-error');
    els.msg.textContent = picLib.q
      ? 'مفيش شكل بالاسم ده — جرّبي كلمة أقصر.'
      : ((picLib.covers || []).length
        ? 'مفيش صور في التصنيف ده.'
        : 'مفيش صور متاحة لسه. ارفعي صور من لوحة التحكم وهتظهر هنا.');
    return;
  }
  els.msg.hidden = true;
  const shown = picLib.view.slice(0, picLib.limit);
  const frag = document.createDocumentFragment();
  shown.forEach((row) => {
    const cv = row.cv;
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'pic-cell' + (row.meta.cat === PIC_OTHER ? ' pic-cell-cover' : ' pic-cell-shape');
    cell.dataset.picId = String(cv.id);
    cell.title = row.meta.name;
    const frame = document.createElement('span');
    frame.className = 'pic-cell-img';
    const cap = document.createElement('span');
    cap.className = 'pic-cell-name';
    cap.textContent = row.meta.name;
    cell.appendChild(frame);
    cell.appendChild(cap);
    cell.addEventListener('click', () => usePic(cv, cell));
    frag.appendChild(cell);
    picWatch(cell, cv);
  });
  if (picLib.view.length > shown.length) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'pic-more';
    more.textContent = 'المزيد — ' + shown.length + ' من ' + picLib.view.length;
    more.addEventListener('click', () => {
      picLib.limit += PIC_PAGE;
      renderPicGrid();
    });
    frag.appendChild(more);
  }
  els.grid.appendChild(frag);
}

// Load a picture's bytes only when its cell is close to the visible part of the grid.
function picWatch(cell, cv) {
  if (!('IntersectionObserver' in window) || !picLibEls.grid) { loadPicThumb(cv, cell); return; }
  if (!picLib.observer) {
    picLib.observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        picLib.observer.unobserve(entry.target);
        const id = entry.target.dataset.picId;
        const row = (picLib.covers || []).find((c) => String(c.id) === id);
        if (row) loadPicThumb(row, entry.target);
      });
    }, { root: picLibEls.grid, rootMargin: '320px 0px' });
  }
  picLib.observer.observe(cell);
}

// A picture only counts when its bytes really decode into an image. A response that is
// JSON, an error page, an empty body or a cut-off file used to reach the page as a
// zero-size picture: nothing visible, so a touch moved nothing and it looked like the
// picture deleted itself. Now the bytes are decoded first, and a picture that does not
// decode never reaches the page, the history or the save.
const picDiag = { last: '' };

function picBytes(blob) {
  return new Promise((resolve) => {
    if (!blob || !blob.size) {
      resolve({ ok: false, type: (blob && blob.type) || 'بدون نوع', why: 'الرد رجع فاضي (صفر بايت)' });
      return;
    }
    const type = blob.type || 'بدون نوع';
    const url = URL.createObjectURL(blob);
    const probe = new Image();
    const finish = (res) => {
      probe.onload = null;
      probe.onerror = null;
      URL.revokeObjectURL(url);
      resolve(res);
    };
    probe.onload = () => {
      const w = probe.naturalWidth || probe.width;
      const h = probe.naturalHeight || probe.height;
      if (!w || !h) { finish({ ok: false, type, why: 'الصورة مقروءة لكن مقاسها صفر' }); return; }
      finish({ ok: true, type, width: w, height: h });
    };
    probe.onerror = async () => {
      let head = '';
      try { head = (await blob.slice(0, 240).text()).replace(/\s+/g, ' ').trim(); } catch (e) { head = ''; }
      finish({
        ok: false, type,
        why: 'اللي رجع مش صورة (' + type + ')' + (head ? ' — أول الرد: ' + head.slice(0, 110) : ''),
      });
    };
    probe.src = url;
  });
}

// Pictures saved earlier while they were broken sit on the page at zero size: invisible
// and impossible to touch. They are cleared when a page opens so the page is clean.
function picSweepBroken() {
  if (!canvas || !canvas.getObjects) return 0;
  const bad = canvas.getObjects().filter((o) => o && o.type === 'image'
    && (!(o.width > 0) || !(o.height > 0) || !Number.isFinite(o.left) || !Number.isFinite(o.top)));
  if (!bad.length) return 0;
  bad.forEach((o) => canvas.remove(o));
  canvas.requestRenderAll();
  toast('شلت ' + bad.length + ' صورة مكسورة كانت مخفية في الصفحة', true);
  return bad.length;
}

async function fetchPicBlob(cv) {
  // a sticker carries its own bytes; there is nothing to ask the server for
  if (cv && cv.local) {
    const found = picLib.blobs.get(cv.id);
    if (found) return found.blob;
    const blob = await (await fetch(cv.local)).blob();
    picLib.blobs.set(cv.id, { blob, url: cv.local, width: 0, height: 0, type: blob.type });
    return blob;
  }
  const cached = picLib.blobs.get(cv.id);
  if (cached) return cached.blob;
  const local = await picCacheGet(cv.id);
  if (local) {
    const url = URL.createObjectURL(local.blob);
    picLib.blobs.set(cv.id, {
      blob: local.blob, url, width: local.w || 0, height: local.h || 0, type: local.type || local.blob.type,
    });
    return local.blob;
  }
  await picSlot();
  try {
    const res = await coverFetch('/api/cover-image/' + cv.id);
    if (!res.ok) {
      let reason = 'مش متاحة (' + res.status + ')';
      try { const j = await res.json(); if (j && j.error) reason = j.error; } catch (e) { /* not json */ }
      throw new Error(reason);
    }
    const blob = await res.blob();
    const check = await picBytes(blob);
    if (!check.ok) { picDiag.last = check.why; throw new Error(check.why); }
    const url = URL.createObjectURL(blob);
    picLib.blobs.set(cv.id, { blob, url, width: check.width, height: check.height, type: check.type });
    picCachePut(cv.id, blob, check.type, check.width, check.height);
    return blob;
  } finally {
    picFree();
  }
}

async function loadPicThumb(cv, cell) {
  const frame = cell.querySelector('.pic-cell-img');
  const cap = cell.querySelector('.pic-cell-name');
  if (!frame || !cap) return;
  if (picLib.broken.has(cv.id)) { cell.classList.add('pic-broken'); return; }
  try {
    await fetchPicBlob(cv);
    const row = picLib.blobs.get(cv.id);
    if (!row) return;
    let img = frame.querySelector('img');
    if (!img) { img = document.createElement('img'); img.alt = ''; img.draggable = false; frame.appendChild(img); }
    // The cell only reads as ready once the picture itself has painted.
    img.onload = () => { cell.classList.add('pic-ready'); cell.classList.remove('pic-broken'); };
    img.onerror = () => { cell.classList.add('pic-broken'); cell.classList.remove('pic-ready'); };
    img.src = row.url;
    if (img.complete && img.naturalWidth > 0) cell.classList.add('pic-ready');
    return row.blob;
  } catch (error) {
    picLib.broken.add(cv.id);
    cell.classList.add('pic-broken');
    cap.textContent = cap.textContent + ' — ' + (error.message || 'مش متاحة');
    picRetryBar();
  }
}

// The bar only exists while something failed, and it never retries by itself: the
// pictures that failed stay empty until it is pressed.
function picRetryBar() {
  if (!picLibEls.retryBar) return;
  picLibEls.retryBar.hidden = picLib.broken.size === 0;
  if (picLibEls.retryNote) picLibEls.retryNote.textContent = picLib.broken.size + ' صورة مش راجعة';
}

function blobDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

async function usePic(cv, cell) {
  if (!currentPage) return;
  let blob = picLib.blobs.has(cv.id) ? picLib.blobs.get(cv.id).blob : null;
  if (!blob) {
    if (cell) cell.classList.add('pic-wait');
    try { blob = await fetchPicBlob(cv); } catch (error) { blob = null; picDiag.last = error.message || ''; }
    if (cell) cell.classList.remove('pic-wait');
    if (!blob) {
      if (cell) cell.classList.add('pic-broken');
      picLib.broken.add(cv.id);
      picRetryBar();
      const why = picDiag.last || 'مش متاحة دلوقتي — دوسي تحديث';
      toast('الصورة مش هتنزل: ' + why, true);
      if (picLibEls.msg) {
        picLibEls.msg.hidden = false;
        picLibEls.msg.classList.add('pic-msg-error');
        picLibEls.msg.textContent = 'الصورة مش راجعة صح: ' + why;
      }
      return;
    }
  }
  let dataUrl;
  try { dataUrl = await blobDataUrl(blob); } catch (error) { toast('مقدرتش أقرا الصورة', true); return; }
  const known = picLib.blobs.get(cv.id) || null;
  const fill = picLib.fill;
  const placed = await insertPicOnPage(dataUrl, fill, known);
  if (!placed) return;
  if (cell) {
    cell.classList.add('pic-used');
    setTimeout(() => cell.classList.remove('pic-used'), 900);
  }
  // On a tablet the panel covers the page, so it steps aside to show the result.
  if (window.matchMedia('(max-width: 860px)').matches) openPicDock(false);
}

function insertPicOnPage(dataUrl, fill, known) {
  return new Promise((resolve) => {
    let settled = false;
    const fail = (why) => {
      if (settled) return;
      settled = true;
      toast(why || 'الصورة مش ظاهرة — جرّبي تحديث المكتبة', true);
      resolve(false);
    };
    fabric.Image.fromURL(dataUrl, async (img, isError) => {
      const iw = Number(img && (img.width || (img._element && img._element.naturalWidth))) || 0;
      const ih = Number(img && (img.height || (img._element && img._element.naturalHeight))) || 0;
      // A picture that did not load comes back with width 0. Scaling it would give
      // Infinity or NaN, so it is stopped here: nothing reaches the page or the history.
      if (isError || !img || !(iw > 0) || !(ih > 0)) {
        const type = known && known.type ? ' — النوع: ' + known.type : '';
        fail('الصورة مش مقروءة، متحطتش على الصفحة' + type);
        return;
      }
      if (settled) return;
      settled = true;
      const { w, h } = pagePx();
      let scale = fill
        ? Math.max(w / iw, h / ih)
        : Math.min((w * 0.85) / iw, (h * 0.85) / ih, 1);
      if (!Number.isFinite(scale) || scale <= 0) scale = 1;
      img.set({
        left: (w - iw * scale) / 2,
        top: (h - ih * scale) / 2,
        scaleX: scale,
        scaleY: scale,
      });
      img._origSrc = dataUrl;
      baseName(img);
      setTool('select');
      canvas.add(img);
      if (fill) canvas.sendToBack(img);
      canvas.setActiveObject(img);
      canvas.requestRenderAll();
      await assetWrites;
      pushHistory();
      syncLayers();
      syncProps();
      await saveNow();
      toast(fill ? 'الصورة بقت الصفحة كلها' : 'الصورة اتضافت في الصفحة');
      resolve(true);
    }, { crossOrigin: 'anonymous' });
  });
}

// The footer button that used to open the covers dialog now shows the library.
$('#btn-covers').addEventListener('click', () => {
  const els = buildPicDock();
  openPicDock(els.dock ? els.dock.hidden : true);
});
(function relabelCoversButton() {
  const btn = $('#btn-covers');
  if (!btn) return;
  btn.textContent = 'صور';
  btn.title = 'مكتبة الصور';
})();

// ---------- moving and copying an element between pages ----------

function transferObjects() {
  if (!canvas || !canvas.getActiveObjects) return [];
  return canvas.getActiveObjects().filter((o) => o && !o._master);
}

function openPagePicker(mode) {
  if (masterMode) { toast(L('مش متاح وانتي بتعدّلي صفحة الماستر', 'Not available while editing the master page'), true); return; }
  if (!pages.length) return;
  if (!transferObjects().length) { toast(L('اختاري العنصر الأول', 'Select the element first'), true); return; }
  if (pages.length < 2) { toast(L('مفيش صفحة تانية — ضيفي صفحة الأول', 'There is no other page yet — add one first'), true); return; }
  const here = currentPage ? currentPage.id : null;
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  const box = document.createElement('div');
  box.className = 'dialog xfer-dialog';
  const head = document.createElement('h2');
  head.textContent = mode === 'move' ? L('نقل العنصر لصفحة', 'Move the element to a page') : L('نسخ العنصر لصفحة', 'Copy the element to a page');
  const sub = document.createElement('p');
  sub.className = 'dialog-sub';
  sub.textContent = L('اختاري رقم الصفحة اللي العنصر يروحلها. هيفضل بنفس مكانه ومقاسه.', 'Pick the page. The element keeps its place and size.');
  box.appendChild(head);
  box.appendChild(sub);

  const field = document.createElement('div');
  field.className = 'field';
  const label = document.createElement('label');
  label.textContent = L('رقم الصفحة', 'Page number');
  const num = document.createElement('input');
  num.type = 'number';
  num.min = 1;
  num.max = pages.length;
  num.inputMode = 'numeric';
  num.value = '';
  num.placeholder = L('مثال: 6', 'for example 6');
  field.appendChild(label);
  field.appendChild(num);
  box.appendChild(field);

  const grid = document.createElement('div');
  grid.className = 'xfer-grid';
  const close = () => back.remove();
  pages.forEach((page, i) => {
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'xfer-page' + (page.id === here ? ' xfer-here' : '');
    if (page.thumb) {
      const img = document.createElement('img');
      img.src = page.thumb;
      img.alt = '';
      img.draggable = false;
      cell.appendChild(img);
    }
    const n = document.createElement('span');
    n.textContent = String(i + 1);
    cell.appendChild(n);
    if (page.id === here) {
      const tag = document.createElement('em');
      tag.textContent = L('الحالية', 'current');
      cell.appendChild(tag);
      cell.disabled = true;
    } else {
      cell.addEventListener('click', () => { close(); doTransfer(mode, page.id); });
    }
    grid.appendChild(cell);
  });
  box.appendChild(grid);

  const actions = document.createElement('div');
  actions.className = 'dialog-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn btn-ghost';
  cancel.textContent = L('إلغاء', 'Cancel');
  cancel.addEventListener('click', close);
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'btn btn-primary';
  go.textContent = L('تنفيذ', 'Go');
  go.addEventListener('click', () => {
    const n = Number(num.value);
    if (!(n >= 1 && n <= pages.length)) { toast(L('رقم الصفحة غلط', 'That page number is wrong'), true); return; }
    const target = pages[n - 1];
    close();
    doTransfer(mode, target.id);
  });
  actions.appendChild(cancel);
  actions.appendChild(go);
  box.appendChild(actions);

  back.appendChild(box);
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  document.body.appendChild(back);
  setTimeout(() => { try { num.focus(); } catch (e) { /* ignore */ } }, 60);
}

// The element is written into the target page's own saved canvas, so the page keeps
// loading, exporting and saving exactly as before.
async function doTransfer(mode, targetId) {
  const objs = transferObjects();
  if (!objs.length) { toast(L('اختاري العنصر الأول', 'Select the element first'), true); return; }
  if (!currentPage || targetId === currentPage.id) { toast(L('دي الصفحة اللي انتي فيها', 'That is the page you are on'), true); return; }
  if (canvas.getActiveObject() && canvas.getActiveObject().type === 'activeSelection') {
    // Leaving the multi-selection hands every object back its own left/top, so the
    // element keeps its place on the page it is going to.
    canvas.discardActiveObject();
    canvas.requestRenderAll();
  }
  let payloads;
  try {
    payloads = objs.map((o) => o.toObject(PERSIST_PROPS));
  } catch (error) {
    toast(L('مقدرتش أجهّز العنصر', 'Could not prepare the element'), true);
    return;
  }
  await assetWrites;
  let target = null;
  try { target = await getFullPage(targetId); } catch (error) { target = null; }
  if (!target) { toast(L('الصفحة مش موجودة', 'That page is missing'), true); return; }
  let doc = null;
  if (target.json) {
    try { doc = JSON.parse(target.json); } catch (error) { doc = null; }
  }
  if (!doc || typeof doc !== 'object') doc = { version: fabric.version, objects: [] };
  if (!Array.isArray(doc.objects)) doc.objects = [];
  doc.objects = doc.objects.concat(payloads);
  target.json = JSON.stringify(doc);
  try {
    await savePage(target);
  } catch (error) {
    toast(L('مقدرتش أحفظ في الصفحة التانية', 'Could not save into that page'), true);
    return;
  }

  if (mode === 'move') {
    objs.forEach((o) => canvas.remove(o));
    canvas.discardActiveObject();
    canvas.requestRenderAll();
    await saveNow();
    // The element now lives on the other page, so this page's undo stack starts fresh
    // instead of bringing back a second copy of it.
    history = [];
    historyIndex = -1;
    pushHistory();
    syncLayers();
    syncProps();
    scheduleAssetCleanup();
  }

  try {
    const shot = await renderPageDataUrl(target, 'jpeg', 0.7, 0.3);
    const small = await smallThumb(shot, 90);
    if (small) { target.thumb = small; await savePage(target); }
  } catch (error) { /* the thumbnail catches up the next time that page is saved */ }

  await refreshProjectSize(projectId);
  pages = await getPageList(projectId);
  renderPagesBar();
  const at = pages.findIndex((p) => p.id === targetId) + 1;
  transferDone(mode, at);
}

function transferDone(mode, pageAt) {
  const old = document.getElementById('xfer-bar');
  if (old) old.remove();
  const bar = document.createElement('div');
  bar.id = 'xfer-bar';
  bar.className = 'xfer-bar';
  const text = document.createElement('span');
  text.textContent = mode === 'move'
    ? L('اتنقل للصفحة ' + pageAt, 'Moved to page ' + pageAt)
    : L('اتنسخ للصفحة ' + pageAt, 'Copied to page ' + pageAt);
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'btn btn-primary';
  go.textContent = L('روحي للصفحة', 'Open the page');
  go.addEventListener('click', () => { bar.remove(); goToPage(pageAt); });
  const done = document.createElement('button');
  done.type = 'button';
  done.className = 'btn btn-ghost';
  done.textContent = L('تم', 'Done');
  done.addEventListener('click', () => bar.remove());
  bar.appendChild(text);
  bar.appendChild(go);
  bar.appendChild(done);
  document.body.appendChild(bar);
}


// ---------- AI panel (text, images, covers, chat) ----------

async function addCoverPageFromDataUrl(dataUrl) {
  await saveNow();
  const page = await addPage(projectId, -1);
  await updateProject(projectId, {});
  pages = await getPageList(projectId);
  await loadPage(page);
  fabric.Image.fromURL(dataUrl, (img) => {
    const { w, h } = pagePx();
    const scale = Math.max(w / img.width, h / img.height);
    img.set({ left: (w - img.width * scale) / 2, top: (h - img.height * scale) / 2, scaleX: scale, scaleY: scale });
    img._origSrc = dataUrl;
    canvas.add(img);
    canvas.sendToBack(img);
    canvas.renderAll();
    saveNow().then(() => { refreshProjectSize(projectId); renderPagesBar(); });
    toast('تمت إضافة الغلاف');
  });
}

initAI({
  getCanvas: () => canvas,
  pagePx,
  scheduleSave,
  toast,
  getLang,
  defaultFont: DEFAULT_FONT,
  addCoverPage: addCoverPageFromDataUrl,
});


// ---------- tashkeel keyboard (Arabic diacritics) ----------
// A docked panel of harakat. A tap writes the mark right after the letter the caret sits
// on, or at the end of the selected text box when nothing is being edited. The buttons
// never take the focus away from fabric's hidden textarea, so typing carries on after a
// mark, and the panel remembers whether it was open and where it was dragged to.

const TK_OPEN_KEY = 'gl_tk_open';
const TK_POS_KEY = 'gl_tk_pos';
const TK_TAIL_RE = /[\u064B-\u0652\u0653-\u0655\u0670]+$/;
const TK_KEYS = [
  { mark: '\u064E', name: 'فتحة' },
  { mark: '\u064F', name: 'ضمة' },
  { mark: '\u0650', name: 'كسرة' },
  { mark: '\u0652', name: 'سكون' },
  { mark: '\u064B', name: 'تنوين فتح' },
  { mark: '\u064C', name: 'تنوين ضم' },
  { mark: '\u064D', name: 'تنوين كسر' },
  { mark: '\u0651', name: 'شدة' },
  { mark: '\u0651\u064E', name: 'شدة وفتحة' },
  { mark: '\u0651\u064F', name: 'شدة وضمة' },
  { mark: '\u0651\u0650', name: 'شدة وكسرة' },
  { mark: '\u0640', name: 'تطويل' },
];

let tkPanel = null;
let tkHead = null;
let tkOpen = false;
let tkDrag = null;

function tashkeelSetup() {
  if (tkPanel) return;
  const bar = document.querySelector('.editor-toolbar');
  if (bar && !document.getElementById('btn-tashkeel')) {
    const btn = document.createElement('button');
    btn.className = 'icon-btn';
    btn.id = 'btn-tashkeel';
    btn.type = 'button';
    btn.title = L('التشكيل — حركات الحروف', 'Tashkeel — Arabic marks');
    btn.setAttribute('aria-label', btn.title);
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="2.6" y="6.6" width="18.8" height="12.4" rx="2.4"/><path d="M6.4 10.7h1.2M9.8 10.7h1.2M13.2 10.7h1.2M16.6 10.7h1.2M6.4 14h1.2M9.8 14h1.2M13.2 14h1.2M16.6 14h1.2M8.4 16.7h7.2"/></svg>';
    btn.addEventListener('click', () => tkShow(!tkOpen));
    const textTool = bar.querySelector('.tool[data-tool="text"]');
    const anchor = textTool && textTool.closest('.tool-pop-anchor');
    if (anchor && anchor.parentNode === bar) bar.insertBefore(btn, anchor.nextSibling);
    else bar.appendChild(btn);
  }
  const pop = document.getElementById('pop-text');
  if (pop && !pop.querySelector('[data-tk-open]')) {
    const divider = document.createElement('span');
    divider.className = 'pop-divider';
    divider.textContent = L('تشكيل الحروف', 'Arabic marks');
    const quick = document.createElement('button');
    quick.type = 'button';
    quick.dataset.tkOpen = '1';
    quick.innerHTML = '<b class="tk-quick-glyph">بَ</b> <span>' + L('كيبورد التشكيل', 'Tashkeel keyboard') + '</span>';
    quick.addEventListener('click', () => { pop.hidden = true; tkShow(true); });
    pop.appendChild(divider);
    pop.appendChild(quick);
  }
  buildTkPanel();
  let wasOpen = '0';
  try { wasOpen = localStorage.getItem(TK_OPEN_KEY) || '0'; } catch (error) { /* private mode */ }
  if (wasOpen === '1') tkShow(true);
  window.addEventListener('resize', () => { if (tkOpen) tkPlace(); });
}

function buildTkPanel() {
  const panel = document.createElement('div');
  panel.className = 'tk-panel';
  panel.id = 'tk-panel';
  panel.hidden = true;
  panel.setAttribute('role', 'toolbar');
  panel.setAttribute('aria-label', L('كيبورد التشكيل', 'Tashkeel keyboard'));

  const head = document.createElement('div');
  head.className = 'tk-head';
  head.id = 'tk-head';
  const title = document.createElement('span');
  title.className = 'tk-title';
  title.textContent = L('التشكيل', 'Tashkeel');
  const hint = document.createElement('span');
  hint.className = 'tk-hint';
  hint.textContent = L('حطي المؤشر بعد الحرف، وبعدين دوسي على الحركة', 'Caret after the letter, then tap a mark');
  const close = document.createElement('button');
  close.className = 'tk-close';
  close.type = 'button';
  close.title = L('قفل كيبورد التشكيل', 'Close the tashkeel keyboard');
  close.textContent = '✕';
  close.addEventListener('click', () => tkShow(false));
  head.append(title, hint, close);
  panel.appendChild(head);

  const grid = document.createElement('div');
  grid.className = 'tk-grid';
  TK_KEYS.forEach((key) => {
    const b = document.createElement('button');
    b.className = 'tk-key';
    b.type = 'button';
    b.dataset.mark = key.mark;
    b.title = key.name;
    const glyph = document.createElement('span');
    glyph.className = 'tk-mark';
    glyph.textContent = key.mark === '\u0640' ? 'ـ' : 'ب' + key.mark;
    const name = document.createElement('span');
    name.className = 'tk-name';
    name.textContent = key.name;
    b.append(glyph, name);
    tkPress(b, () => tkInsert(key.mark, b));
    grid.appendChild(b);
  });
  const del = document.createElement('button');
  del.className = 'tk-key tk-del';
  del.type = 'button';
  del.title = L('حذف الحركة', 'Remove the mark');
  del.innerHTML = '<span class="tk-mark">⌫</span><span class="tk-name">' + L('حذف الحركة', 'Remove mark') + '</span>';
  tkPress(del, () => tkRemoveMark(del));
  grid.appendChild(del);
  panel.appendChild(grid);
  document.body.appendChild(panel);

  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.tk-close')) return;
    const rect = panel.getBoundingClientRect();
    tkDrag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    try { head.setPointerCapture(e.pointerId); } catch (error) { /* ignore */ }
    e.preventDefault();
  });
  head.addEventListener('pointermove', (e) => {
    if (!tkDrag) return;
    tkMoveTo(e.clientX - tkDrag.dx, e.clientY - tkDrag.dy);
  });
  const stopDrag = (e) => {
    if (!tkDrag) return;
    tkDrag = null;
    try { head.releasePointerCapture(e.pointerId); } catch (error) { /* ignore */ }
    tkSavePos();
  };
  head.addEventListener('pointerup', stopDrag);
  head.addEventListener('pointercancel', stopDrag);

  tkPanel = panel;
  tkHead = head;
}

// A mark button acts on pointerdown and cancels the default, which is what keeps the
// caret (and the phone keyboard) inside the text box being edited.
function tkPress(btn, action) {
  let lastPointer = 0;
  btn.addEventListener('pointerdown', (e) => {
    lastPointer = Date.now();
    e.preventDefault();
    e.stopPropagation();
    action();
  });
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    if (Date.now() - lastPointer < 900) return;
    action();
  });
}

function tkFlash(btn) {
  if (!btn) return;
  btn.classList.add('tk-hit');
  setTimeout(() => btn.classList.remove('tk-hit'), 160);
}

function tkShow(on) {
  if (!tkPanel) return;
  tkOpen = Boolean(on);
  tkPanel.hidden = !tkOpen;
  const btn = document.getElementById('btn-tashkeel');
  if (btn) btn.classList.toggle('active', tkOpen);
  if (tkOpen) tkPlace();
  try { localStorage.setItem(TK_OPEN_KEY, tkOpen ? '1' : '0'); } catch (error) { /* private mode */ }
}

function tkSavedPos() {
  try {
    const raw = localStorage.getItem(TK_POS_KEY);
    if (!raw) return null;
    const pos = JSON.parse(raw);
    if (pos && typeof pos.left === 'number' && typeof pos.top === 'number') return pos;
  } catch (error) { /* private mode */ }
  return null;
}

function tkPlace() {
  if (!tkPanel) return;
  const saved = tkSavedPos();
  if (saved) { tkMoveTo(saved.left, saved.top); return; }
  const pagesBar = document.getElementById('pages-bar');
  const barH = pagesBar ? pagesBar.getBoundingClientRect().height : 90;
  const w = tkPanel.offsetWidth || 380;
  const h = tkPanel.offsetHeight || 300;
  tkMoveTo(window.innerWidth - w - 16, window.innerHeight - h - barH - 16);
}

function tkMoveTo(left, top) {
  if (!tkPanel) return;
  const w = tkPanel.offsetWidth || 360;
  const h = tkPanel.offsetHeight || 280;
  const maxLeft = Math.max(6, window.innerWidth - w - 6);
  const maxTop = Math.max(6, window.innerHeight - h - 6);
  tkPanel.style.left = Math.min(Math.max(6, left), maxLeft) + 'px';
  tkPanel.style.top = Math.min(Math.max(6, top), maxTop) + 'px';
}

function tkSavePos() {
  if (!tkPanel) return;
  try {
    localStorage.setItem(TK_POS_KEY, JSON.stringify({
      left: parseInt(tkPanel.style.left, 10) || 0,
      top: parseInt(tkPanel.style.top, 10) || 0,
    }));
  } catch (error) { /* private mode */ }
}

function tkTextTarget() {
  if (!canvas) return null;
  const isText = (o) => Boolean(o) && (o.type === 'i-text' || o.type === 'textbox' || o.type === 'text');
  const active = canvas.getActiveObject();
  if (!active) return null;
  if (isText(active)) return active;
  if (active.type === 'group' && active.getObjects) {
    const texts = active.getObjects().filter(isText);
    if (texts.length === 1) return texts[0];
  }
  return null;
}

// Where the mark goes, as a plain string offset. Editing uses the caret; otherwise the
// end of the text box.
function tkCaret(obj) {
  const text = obj.text || '';
  if (!obj.isEditing) return { text, offset: text.length };
  const graphemes = fabric.util.string.graphemeSplit(text);
  const start = Math.min(Math.max(0, Number(obj.selectionStart) || 0), graphemes.length);
  const end = Math.min(Math.max(start, Number(obj.selectionEnd) || 0), graphemes.length);
  return { text, offset: graphemes.slice(0, end).join('').length };
}

function tkWrite(obj, nextText, caret) {
  const editing = Boolean(obj.isEditing);
  obj.set('text', nextText);
  if (editing) {
    const graphemes = fabric.util.string.graphemeSplit(nextText);
    let index = 0;
    let seen = 0;
    for (let i = 0; i < graphemes.length; i += 1) {
      seen += graphemes[i].length;
      if (seen >= caret) { index = i + 1; break; }
    }
    obj.setSelectionStart(index);
    obj.setSelectionEnd(index);
    obj.initDimensions();
    obj.setCoords();
    const area = obj.hiddenTextarea;
    if (area) {
      area.value = nextText;
      if (obj._updateTextarea) obj._updateTextarea();
      try { area.focus(); } catch (error) { /* ignore */ }
    }
  } else {
    obj.setCoords();
  }
  canvas.requestRenderAll();
  canvas.fire('text:changed', { target: obj });
  scheduleSave();
}

function tkInsert(mark, btn) {
  const obj = tkTextTarget();
  if (!obj) {
    toast(L('اختاري مربع نص الأول، وبعدين دوسي على الحركة', 'Select a text box first, then tap a mark'), true);
    return;
  }
  const { text, offset } = tkCaret(obj);
  if (!text) {
    toast(L('مربع النص فاضي — اكتبي كلمة الأول', 'This text box is empty — type a word first'), true);
    return;
  }
  const before = text[offset - 1];
  if (!before || /\s/.test(before)) {
    toast(L('حطي المؤشر بعد الحرف اللي عايزة تشكيليه', 'Put the caret right after the letter'), true);
    return;
  }
  let at = offset;
  let carry = '';
  const tail = text.slice(0, at).match(/([\u064B-\u0652])$/);
  if (tail) {
    const oldMark = tail[1];
    const oldShadda = oldMark === '\u0651';
    const newShadda = mark.charAt(0) === '\u0651';
    if (newShadda && !oldShadda) {
      // شدة بعد حركة: الحركة تروح بعد الشدة
      at -= 1;
      carry = mark.length > 1 ? '' : oldMark;
    } else if (!newShadda && !oldShadda) {
      // حركة جديدة على نفس الحرف بتحل محل القديمة
      at -= 1;
    }
  }
  tkWrite(obj, text.slice(0, at) + mark + carry + text.slice(offset), at + mark.length + carry.length);
  tkFlash(btn);
}

function tkRemoveMark(btn) {
  const obj = tkTextTarget();
  if (!obj) {
    toast(L('اختاري مربع نص الأول', 'Select a text box first'), true);
    return;
  }
  const { text, offset } = tkCaret(obj);
  const tail = text.slice(0, offset).match(TK_TAIL_RE);
  if (!tail) {
    toast(L('مفيش حركة على الحرف اللي قبل المؤشر', 'There is no mark right before the caret'), true);
    return;
  }
  const at = offset - tail[0].length;
  tkWrite(obj, text.slice(0, at) + text.slice(offset), at);
  tkFlash(btn);
}


// ---------- organic chemistry keyboard ----------
// A docked panel of bonds, rings, chains, functional groups, arrows and charges. A tap
// puts the symbol on the page as an ordinary element: it moves, rotates, scales, crops,
// joins the undo history and is saved with the page like anything drawn by hand.
//
// Every symbol is drawn with the same stroke weight and the same bond length, so a
// molecule put together from separate taps still reads as one drawing.

const CHEM_OPEN_KEY = 'gl_chem_open';
const CHEM_POS_KEY = 'gl_chem_pos';
const CHEM_TAB_KEY = 'gl_chem_tab';
const CHEM_STROKE = 3;      // one stroke weight for every symbol
const CHEM_BOND = 60;       // bond length, in page pixels
const CHEM_GAP = 9;         // distance between the lines of a double or triple bond
const CHEM_FONT = 30;       // atom and group label size
const CHEM_PAD = 8;         // room around a symbol so the selection box is easy to grab
const CHEM_ATTR = ' fill="none" stroke="#000" stroke-width="' + CHEM_STROKE + '" stroke-linecap="round" stroke-linejoin="round"';

function chemNum(n) { return Math.round(n * 100) / 100; }

// Every symbol carries an invisible frame the size of its box. A bare line has no height,
// and an object with no height cannot be tapped on a tablet; the frame gives it one.
function chemSvg(w, h, body) {
  const frame = '<rect x="0" y="0" width="' + w + '" height="' + h + '" fill="none" stroke="none"/>';
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '">' + frame + body + '</svg>';
}

function chemLine(x1, y1, x2, y2, extra) {
  return '<line x1="' + chemNum(x1) + '" y1="' + chemNum(y1) + '" x2="' + chemNum(x2) + '" y2="' + chemNum(y2) + '"'
    + CHEM_ATTR + (extra || '') + '/>';
}

function chemPath(d, extra) {
  return '<path d="' + d + '"' + CHEM_ATTR + (extra || '') + '/>';
}

function chemRingPath(points) {
  return points.map((p, i) => (i ? 'L' : 'M') + chemNum(p.x) + ' ' + chemNum(p.y)).join(' ') + ' Z';
}

// A bond is a line of CHEM_BOND length, doubled or tripled by parallel lines.
function chemBond(len, count, opts) {
  const o = opts || {};
  const gap = o.gap || CHEM_GAP;
  const span = (count - 1) * gap;
  const dash = o.dash ? ' stroke-dasharray="' + o.dash + '"' : '';
  const body = [];
  for (let i = 0; i < count; i += 1) {
    const at = CHEM_PAD + CHEM_STROKE / 2 + i * gap;
    body.push(o.vertical
      ? chemLine(at, CHEM_PAD, at, CHEM_PAD + len, dash)
      : chemLine(CHEM_PAD, at, CHEM_PAD + len, at, dash));
  }
  const w = (o.vertical ? span + CHEM_STROKE + 2 * CHEM_PAD : len + 2 * CHEM_PAD);
  const h = (o.vertical ? len + 2 * CHEM_PAD : span + CHEM_STROKE + 2 * CHEM_PAD);
  return { w, h, svg: chemSvg(w, h, body.join('')) };
}

// The wavy bond that means "stereochemistry unknown".
function chemWavy(len) {
  const w = len + 2 * CHEM_PAD;
  const h = 30;
  const mid = h / 2;
  const step = 10;
  const amp = 7;
  let d = 'M ' + CHEM_PAD + ' ' + mid;
  let up = true;
  for (let x = CHEM_PAD; x < CHEM_PAD + len - 0.1; x += step) {
    const nx = Math.min(x + step, CHEM_PAD + len);
    const c1 = x + step / 3;
    const c2 = nx - step / 3;
    const cy = mid + (up ? -amp : amp);
    d += ' C ' + chemNum(c1) + ' ' + chemNum(cy) + ' ' + chemNum(c2) + ' ' + chemNum(cy) + ' ' + chemNum(nx) + ' ' + chemNum(mid);
    up = !up;
  }
  return { w, h, svg: chemSvg(w, h, chemPath(d)) };
}

// A regular ring drawn with the same bond length as the chains, so a ring fused to a
// chain has no step in it.
function chemRingPoints(sides, side, startDeg) {
  const rad = side / (2 * Math.sin(Math.PI / sides));
  const box = 2 * rad + 2 * CHEM_PAD;
  const cx = box / 2;
  const cy = box / 2;
  const pts = [];
  for (let i = 0; i < sides; i += 1) {
    const a = (startDeg + (i * 360) / sides) * Math.PI / 180;
    pts.push({ x: cx + rad * Math.cos(a), y: cy + rad * Math.sin(a) });
  }
  return { pts, box, cx, cy, rad };
}

// The second line of a double bond sits inside the ring, a little shorter than the side.
function chemInnerBond(a, b, cx, cy, inset, trim) {
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  let dx = cx - mx;
  let dy = cy - my;
  const dist = Math.hypot(dx, dy) || 1;
  dx = (dx / dist) * inset;
  dy = (dy / dist) * inset;
  const ax = a.x + dx;
  const ay = a.y + dy;
  const bx = b.x + dx;
  const by = b.y + dy;
  return chemLine(ax + (bx - ax) * trim, ay + (by - ay) * trim, bx - (bx - ax) * trim, by - (by - ay) * trim);
}

function chemRing(sides, side, opts) {
  const o = opts || {};
  const ring = chemRingPoints(sides, side, o.startDeg == null ? -90 : o.startDeg);
  const body = [chemPath(chemRingPath(ring.pts))];
  if (o.aromaticCircle) {
    body.push('<circle cx="' + chemNum(ring.cx) + '" cy="' + chemNum(ring.cy) + '" r="' + chemNum(ring.rad * 0.64) + '"' + CHEM_ATTR + '/>');
  }
  if (o.doubleBonds) {
    for (let i = 0; i < sides; i += 2) {
      body.push(chemInnerBond(ring.pts[i], ring.pts[(i + 1) % sides], ring.cx, ring.cy, 10, 0.17));
    }
  }
  return { w: ring.box, h: ring.box, svg: chemSvg(ring.box, ring.box, body.join('')) };
}

// A zigzag chain of n atoms: n-1 bonds at 120 degrees, the way a carbon chain is drawn.
function chemZigzag(atoms) {
  const stepX = CHEM_BOND * Math.cos(Math.PI / 6);
  const stepY = CHEM_BOND * Math.sin(Math.PI / 6);
  const w = (atoms - 1) * stepX + 2 * CHEM_PAD;
  const h = stepY + 2 * CHEM_PAD;
  const body = [];
  for (let i = 0; i < atoms - 1; i += 1) {
    const x1 = CHEM_PAD + i * stepX;
    const y1 = CHEM_PAD + (i % 2 ? stepY : 0);
    const x2 = x1 + stepX;
    const y2 = CHEM_PAD + (i % 2 ? 0 : stepY);
    body.push(chemLine(x1, y1, x2, y2));
  }
  return { w, h, svg: chemSvg(w, h, body.join('')) };
}

// A straight run of the same length as three bonds, for a condensed chain.
function chemStraight(len) {
  const w = len + 2 * CHEM_PAD;
  const h = CHEM_STROKE + 2 * CHEM_PAD;
  return { w, h, svg: chemSvg(w, h, chemLine(CHEM_PAD, h / 2, CHEM_PAD + len, h / 2)) };
}

// A branch: the main chain with one (or two) bonds going up and down from a carbon.
function chemBranch(kind) {
  const stepX = CHEM_BOND * Math.cos(Math.PI / 6);
  const stepY = CHEM_BOND * Math.sin(Math.PI / 6);
  const len = stepX * 2;
  // How much room the branch needs above the main chain, so nothing is cut off.
  const above = kind === 'ethyl' ? 2 * stepY
    : kind === 'tertbutyl' ? 2 * stepY
      : kind === 'isopropyl' ? stepY : stepY;
  const chainY = CHEM_PAD + above;
  const w = len + 2 * CHEM_PAD;
  const h = chainY + (kind === 'chain' ? stepY : 0) + CHEM_PAD;
  const mid = CHEM_PAD + stepX;
  const body = [chemLine(CHEM_PAD, chainY, CHEM_PAD + len, chainY)];
  if (kind === 'methyl') {
    body.push(chemLine(mid, chainY, mid, chainY - stepY));
  } else if (kind === 'ethyl') {
    body.push(chemLine(mid, chainY, mid - stepX / 2, chainY - stepY));
    body.push(chemLine(mid - stepX / 2, chainY - stepY, mid, chainY - 2 * stepY));
  } else if (kind === 'isopropyl') {
    // a carbon carrying two methyls: the flat V of an isopropyl group
    body.push(chemLine(mid, chainY, mid - stepX / 2, chainY - stepY));
    body.push(chemLine(mid, chainY, mid + stepX / 2, chainY - stepY));
  } else if (kind === 'tertbutyl') {
    // three methyls on one carbon
    body.push(chemLine(mid, chainY, mid, chainY - stepY));
    body.push(chemLine(mid, chainY - stepY, mid - stepX / 2, chainY - 1.8 * stepY));
    body.push(chemLine(mid, chainY - stepY, mid + stepX / 2, chainY - 1.8 * stepY));
    body.push(chemLine(mid, chainY - stepY, mid, chainY - 2 * stepY));
  } else {
    body.push(chemLine(mid, chainY, mid, chainY - stepY));
    body.push(chemLine(mid + stepX, chainY, mid + stepX, chainY + stepY));
  }
  return { w, h, svg: chemSvg(w, h, body.join('')) };
}

// Arrows: a plain reaction arrow, a reversible one, and a long one with room above and
// below it for the conditions.
function chemArrow(len, opts) {
  const o = opts || {};
  const head = 13;
  const spread = 8;
  if (o.vertical) {
    const w = 2 * spread + 2 * CHEM_PAD;
    const h = len + 2 * CHEM_PAD;
    const cx = w / 2;
    const body = [
      chemLine(cx, CHEM_PAD + len, cx, CHEM_PAD),
      chemLine(cx - spread, CHEM_PAD + head, cx, CHEM_PAD),
      chemLine(cx + spread, CHEM_PAD + head, cx, CHEM_PAD),
    ];
    return { w, h, svg: chemSvg(w, h, body.join('')) };
  }
  const w = len + 2 * CHEM_PAD;
  const h = (o.tall ? 60 : 26) + 2 * CHEM_PAD;
  const mid = h / 2;
  const x0 = CHEM_PAD;
  const x1 = CHEM_PAD + len;
  const body = [];
  if (o.equilibrium) {
    const gap = 8;
    body.push(chemLine(x0, mid - gap, x1 - head, mid - gap));
    body.push(chemLine(x1 - head, mid - gap - spread, x1, mid - gap));
    body.push(chemLine(x1 - head, mid - gap + spread, x1, mid - gap));
    body.push(chemLine(x1, mid + gap, x0 + head, mid + gap));
    body.push(chemLine(x0 + head, mid + gap - spread, x0, mid + gap));
    body.push(chemLine(x0 + head, mid + gap + spread, x0, mid + gap));
    return { w, h, svg: chemSvg(w, h, body.join('')) };
  }
  body.push(chemLine(x0, mid, x1, mid));
  body.push(chemLine(x1 - head, mid - spread, x1, mid));
  body.push(chemLine(x1 - head, mid + spread, x1, mid));
  return { w, h, svg: chemSvg(w, h, body.join('')) };
}


// A wedge shows a bond coming out of the page; the hashed one goes behind it. Both are
// drawn with the same length as the plain bond, so a chain of them lines up.
function chemWedge(len) {
  const w = len + 2 * CHEM_PAD;
  const h = 26;
  const mid = h / 2;
  const spread = 9;
  const d = 'M ' + CHEM_PAD + ' ' + mid + ' L ' + (CHEM_PAD + len) + ' ' + (mid - spread)
    + ' L ' + (CHEM_PAD + len) + ' ' + (mid + spread) + ' Z';
  return { w, h, svg: chemSvg(w, h, '<path d="' + d + '" fill="#000" stroke="none"/>') };
}

function chemHashWedge(len) {
  const w = len + 2 * CHEM_PAD;
  const h = 26;
  const mid = h / 2;
  const bars = 6;
  const body = [];
  for (let i = 0; i < bars; i += 1) {
    const t = i / (bars - 1);
    const x = CHEM_PAD + t * len;
    const half = 1.4 + t * 8;
    body.push(chemLine(x, mid - half, x, mid + half, ' stroke-width="' + chemNum(1.6 + t * 2.6) + '"'));
  }
  return { w, h, svg: chemSvg(w, h, body.join('')) };
}

// Two benzene rings sharing a side: naphthalene.
function chemNaphthalene() {
  const r = CHEM_BOND;
  const dx = r * Math.sqrt(3);
  const w = 2 * r + dx + 2 * CHEM_PAD;
  const h = 2 * r + 2 * CHEM_PAD;
  const c1 = { x: CHEM_PAD + r, y: h / 2 };
  const c2 = { x: c1.x + dx, y: h / 2 };
  const ringPoints = (c) => {
    const pts = [];
    for (let i = 0; i < 6; i += 1) {
      const a = ((-90 + i * 60) * Math.PI) / 180;
      pts.push({ x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) });
    }
    return pts;
  };
  const a = ringPoints(c1);
  const b = ringPoints(c2);
  const body = [chemPath(chemRingPath(a)), chemPath(chemRingPath(b))];
  // The shared side is drawn once by each ring; the double bonds go on the free sides.
  [0, 2, 4].forEach((i) => {
    body.push(chemInnerBond(a[i], a[(i + 1) % 6], c1.x, c1.y, 10, 0.17));
  });
  [1, 3, 5].forEach((i) => {
    body.push(chemInnerBond(b[i], b[(i + 1) % 6], c2.x, c2.y, 10, 0.17));
  });
  return { w, h, svg: chemSvg(w, h, body.join('')) };
}

// A reaction arrow with the reagent written over it: [O] for oxidation, [H] for
// reduction — the way it is written in the Egyptian secondary books.
function chemArrowLabelled(len, label) {
  const w = len + 2 * CHEM_PAD;
  const h = 64 + 2 * CHEM_PAD;
  const mid = h - CHEM_PAD - 18;
  const head = 13;
  const spread = 8;
  const body = [
    chemLine(CHEM_PAD, mid, CHEM_PAD + len, mid),
    chemLine(CHEM_PAD + len - head, mid - spread, CHEM_PAD + len, mid),
    chemLine(CHEM_PAD + len - head, mid + spread, CHEM_PAD + len, mid),
    '<text x="' + chemNum(w / 2) + '" y="' + chemNum(mid - 14) + '" text-anchor="middle"'
      + ' font-family="Cairo, system-ui, sans-serif" font-size="22" font-weight="700" fill="#000">'
      + label + '</text>',
  ];
  return { w, h, svg: chemSvg(w, h, body.join('')) };
}

// Brackets for a repeating unit or a complex: square, and the round pair.
function chemBracket(kind) {
  const w = 72;
  const h = 80;
  const body = [];
  if (kind === 'square') {
    const arm = 16;
    body.push(chemPath('M ' + arm + ' ' + CHEM_PAD + ' L ' + CHEM_PAD + ' ' + CHEM_PAD + ' L ' + CHEM_PAD + ' ' + (h - CHEM_PAD) + ' L ' + arm + ' ' + (h - CHEM_PAD)));
    body.push(chemPath('M ' + (w - arm) + ' ' + CHEM_PAD + ' L ' + (w - CHEM_PAD) + ' ' + CHEM_PAD + ' L ' + (w - CHEM_PAD) + ' ' + (h - CHEM_PAD) + ' L ' + (w - arm) + ' ' + (h - CHEM_PAD)));
  } else {
    body.push(chemPath('M 30 ' + CHEM_PAD + ' Q ' + CHEM_PAD + ' ' + (h / 2) + ' 30 ' + (h - CHEM_PAD)));
    body.push(chemPath('M ' + (w - 30) + ' ' + CHEM_PAD + ' Q ' + (w - CHEM_PAD) + ' ' + (h / 2) + ' ' + (w - 30) + ' ' + (h - CHEM_PAD)));
  }
  return { w, h, svg: chemSvg(w, h, body.join('')) };
}

// A charge: a small plus or minus drawn with the same stroke, and the electron dot.
function chemCharge(kind) {
  const arm = 11;
  const w = 2 * arm + 2 * CHEM_PAD;
  const h = w;
  const c = w / 2;
  if (kind === 'dot') {
    const dot = '<circle cx="' + c + '" cy="' + c + '" r="4.5" fill="#000" stroke="none"/>';
    return { w: 24, h: 24, svg: chemSvg(24, 24, dot) };
  }
  const body = [chemLine(c - arm, c, c + arm, c)];
  if (kind === 'plus') body.push(chemLine(c, c - arm, c, c + arm));
  return { w, h, svg: chemSvg(w, h, body.join('')) };
}

// Every key of the panel. A key either draws a shape (an SVG string) or writes a label
// (a text element, so it can be retyped later like any other text).
const CHEM_TABS = [
  { id: 'bonds', name: 'روابط' },
  { id: 'rings', name: 'حلقات' },
  { id: 'chains', name: 'سلاسل' },
  { id: 'groups', name: 'مجموعات' },
  { id: 'arrows', name: 'أسهم' },
  { id: 'symbols', name: 'رموز' },
];

const CHEM_KEYS = [
  // ---- روابط ----
  { id: 'bond1', tab: 'bonds', name: 'رابطة أحادية', draw: () => chemBond(CHEM_BOND, 1) },
  { id: 'bond2', tab: 'bonds', name: 'رابطة مزدوجة', draw: () => chemBond(CHEM_BOND, 2) },
  { id: 'bond3', tab: 'bonds', name: 'رابطة ثلاثية', draw: () => chemBond(CHEM_BOND, 3) },
  { id: 'bondWavy', tab: 'bonds', name: 'رابطة متعرجة', draw: () => chemWavy(CHEM_BOND) },
  { id: 'bondDashed', tab: 'bonds', name: 'رابطة متقطعة', draw: () => chemBond(CHEM_BOND, 1, { dash: '7 6' }) },
  { id: 'bondRight', tab: 'bonds', name: 'لليمين', draw: () => chemBond(CHEM_BOND, 1) },
  { id: 'bondLeft', tab: 'bonds', name: 'للشمال', draw: () => chemBond(CHEM_BOND, 1) },
  { id: 'bondUp', tab: 'bonds', name: 'لأعلى', draw: () => chemBond(CHEM_BOND, 1, { vertical: true }) },
  { id: 'bondDown', tab: 'bonds', name: 'لأسفل', draw: () => chemBond(CHEM_BOND, 1, { vertical: true }) },
  { id: 'bond2v', tab: 'bonds', name: 'مزدوجة رأسية', draw: () => chemBond(CHEM_BOND, 2, { vertical: true }) },
  { id: 'bond3v', tab: 'bonds', name: 'ثلاثية رأسية', draw: () => chemBond(CHEM_BOND, 3, { vertical: true }) },
  { id: 'bond2dash', tab: 'bonds', name: 'مزدوجة متقطعة', draw: () => chemBond(CHEM_BOND, 2, { dash: '7 6' }) },
  { id: 'bondWedge', tab: 'bonds', name: 'رابطة أمامية (مجسّمة)', draw: () => chemWedge(CHEM_BOND) },
  { id: 'bondHash', tab: 'bonds', name: 'رابطة خلفية (هاشور)', draw: () => chemHashWedge(CHEM_BOND) },

  // ---- حلقات ----
  { id: 'ringBenzene', tab: 'rings', name: 'حلقة بنزين', draw: () => chemRing(6, CHEM_BOND, { doubleBonds: true }) },
  { id: 'ringAromatic', tab: 'rings', name: 'حلقة عطرية', draw: () => chemRing(6, CHEM_BOND, { aromaticCircle: true }) },
  { id: 'ringHex', tab: 'rings', name: 'سيكلوهكسان', draw: () => chemRing(6, CHEM_BOND) },
  { id: 'ringPent', tab: 'rings', name: 'سيكلوبنتان', draw: () => chemRing(5, CHEM_BOND) },
  { id: 'ringBut', tab: 'rings', name: 'سيكلوبيوتان', draw: () => chemRing(4, CHEM_BOND) },
  { id: 'ringHept', tab: 'rings', name: 'سيكلوهيبتان', draw: () => chemRing(7, CHEM_BOND) },
  { id: 'ringOct', tab: 'rings', name: 'سيكلواوكتان', draw: () => chemRing(8, CHEM_BOND) },
  { id: 'ringNaph', tab: 'rings', name: 'نفثالين (حلقتين)', draw: () => chemNaphthalene() },

  // ---- سلاسل ----
  { id: 'chain3', tab: 'chains', name: 'متعرج ٣ ذرات', draw: () => chemZigzag(3) },
  { id: 'chain4', tab: 'chains', name: 'متعرج ٤ ذرات', draw: () => chemZigzag(4) },
  { id: 'chain5', tab: 'chains', name: 'متعرج ٥ ذرات', draw: () => chemZigzag(5) },
  { id: 'chainStraight', tab: 'chains', name: 'سلسلة مستقيمة', draw: () => chemStraight(CHEM_BOND * 3) },
  { id: 'branchMethyl', tab: 'chains', name: 'فرع ميثيل', draw: () => chemBranch('methyl') },
  { id: 'branchEthyl', tab: 'chains', name: 'فرع إيثيل', draw: () => chemBranch('ethyl') },
  { id: 'branchChain', tab: 'chains', name: 'سلسلة متفرعة', draw: () => chemBranch('chain') },
  { id: 'chain6', tab: 'chains', name: 'متعرج ٦ ذرات', draw: () => chemZigzag(6) },
  { id: 'chain7', tab: 'chains', name: 'متعرج ٧ ذرات', draw: () => chemZigzag(7) },
  { id: 'branchIso', tab: 'chains', name: 'فرع إيزوبروبيل', draw: () => chemBranch('isopropyl') },
  { id: 'branchTert', tab: 'chains', name: 'فرع ثالثي بوتيل', draw: () => chemBranch('tertbutyl') },

  // ---- مجموعات وظيفية ----
  { id: 'gOH', tab: 'groups', name: 'هيدروكسيل', text: 'OH' },
  { id: 'gCHO', tab: 'groups', name: 'ألدهيد', text: 'CHO' },
  { id: 'gCOOH', tab: 'groups', name: 'كربوكسيل', text: 'COOH' },
  { id: 'gNH2', tab: 'groups', name: 'أمين', text: 'NH₂' },
  { id: 'gNO2', tab: 'groups', name: 'نيترو', text: 'NO₂' },
  { id: 'gCO', tab: 'groups', name: 'كربونيل', text: 'C=O' },
  { id: 'gCOO', tab: 'groups', name: 'إستر', text: 'COO' },
  { id: 'gOCH3', tab: 'groups', name: 'ميثوكسي', text: 'OCH₃' },
  { id: 'gCN', tab: 'groups', name: 'نيترايل', text: 'CN' },
  { id: 'gSH', tab: 'groups', name: 'ثيول', text: 'SH' },
  { id: 'gSO3H', tab: 'groups', name: 'سلفونيك', text: 'SO₃H' },
  { id: 'gF', tab: 'groups', name: 'فلور', text: 'F' },
  { id: 'gCl', tab: 'groups', name: 'كلور', text: 'Cl' },
  { id: 'gBr', tab: 'groups', name: 'بروم', text: 'Br' },
  { id: 'gI', tab: 'groups', name: 'يود', text: 'I' },
  { id: 'gCH3', tab: 'groups', name: 'ميثيل', text: 'CH₃' },
  { id: 'gC2H5', tab: 'groups', name: 'إيثيل', text: 'C₂H₅' },
  { id: 'gCONH2', tab: 'groups', name: 'أميد', text: 'CONH₂' },
  { id: 'gNH', tab: 'groups', name: 'أمين ثانوي', text: 'NH' },
  { id: 'gOC2H5', tab: 'groups', name: 'إيثوكسي', text: 'OC₂H₅' },
  { id: 'gC6H5', tab: 'groups', name: 'فينيل', text: 'C₆H₅' },
  { id: 'gCH2', tab: 'groups', name: 'ميثيلين', text: 'CH₂' },
  { id: 'gNplus', tab: 'groups', name: 'أمونيوم', text: 'N⁺' },
  { id: 'gR', tab: 'groups', name: 'جذر R', text: 'R' },

  // ---- أسهم ----
  { id: 'arrowReact', tab: 'arrows', name: 'سهم تفاعل', draw: () => chemArrow(90) },
  { id: 'arrowEq', tab: 'arrows', name: 'سهم اتزان', draw: () => chemArrow(90, { equilibrium: true }) },
  { id: 'arrowCond', tab: 'arrows', name: 'سهم بظروف', draw: () => chemArrow(120, { tall: true }) },
  { id: 'arrowUp', tab: 'arrows', name: 'سهم تصاعدي', draw: () => chemArrow(80, { vertical: true }) },
  { id: 'arrowOx', tab: 'arrows', name: 'سهم أكسدة [O]', draw: () => chemArrowLabelled(110, '[O]') },
  { id: 'arrowRed', tab: 'arrows', name: 'سهم اختزال [H]', draw: () => chemArrowLabelled(110, '[H]') },
  { id: 'arrowLong', tab: 'arrows', name: 'سهم طويل', draw: () => chemArrow(160) },

  // ---- شحنات ورموز ----
  { id: 'chargePlus', tab: 'symbols', name: 'شحنة +', draw: () => chemCharge('plus') },
  { id: 'chargeMinus', tab: 'symbols', name: 'شحنة −', draw: () => chemCharge('minus') },
  { id: 'electron', tab: 'symbols', name: 'إلكترون', draw: () => chemCharge('dot') },
  { id: 'deltaPlus', tab: 'symbols', name: 'δ+', text: 'δ+' },
  { id: 'deltaMinus', tab: 'symbols', name: 'δ−', text: 'δ−' },
  { id: 'bracketRound', tab: 'symbols', name: 'أقواس ( )', draw: () => chemBracket('round') },
  { id: 'bracketSquare', tab: 'symbols', name: 'أقواس [ ]', draw: () => chemBracket('square') },
  { id: 'atomC', tab: 'symbols', name: 'كربون', text: 'C' },
  { id: 'atomH', tab: 'symbols', name: 'هيدروجين', text: 'H' },
  { id: 'atomO', tab: 'symbols', name: 'أكسجين', text: 'O' },
  { id: 'atomN', tab: 'symbols', name: 'نيتروجين', text: 'N' },
  { id: 'atomS', tab: 'symbols', name: 'كبريت', text: 'S' },
  { id: 'atomP', tab: 'symbols', name: 'فوسفور', text: 'P' },
  { id: 'atomCl', tab: 'symbols', name: 'كلور', text: 'Cl' },
];

function chemKeyById(id) {
  return CHEM_KEYS.find((k) => k.id === id) || null;
}

// The small picture on a key: the same drawing, fitted into the key.
function chemFit(shape, maxW, maxH) {
  const s = Math.min(maxW / shape.w, maxH / shape.h, 1.4);
  return shape.svg
    .replace(/^<svg([^>]*)width="[^"]*"/, '<svg$1width="' + chemNum(shape.w * s) + '"')
    .replace(/^<svg([^>]*)height="[^"]*"/, '<svg$1height="' + chemNum(shape.h * s) + '"');
}

// ---------- the keyboard panel ----------

let chemPanel = null;
let chemHeadEl = null;
let chemBodyEl = null;
let chemTabsEl = null;
let chemOpen = false;
let chemDrag = null;
let chemTab = 'bonds';
let chemLangBuilt = '';
let chemPlaced = 0;

function chemSetup() {
  if (chemPanel) return;
  const bar = document.querySelector('.editor-toolbar');
  if (bar && !document.getElementById('btn-chem')) {
    const btn = document.createElement('button');
    btn.className = 'icon-btn';
    btn.id = 'btn-chem';
    btn.type = 'button';
    btn.title = L('كيمياء عضوية — روابط وحلقات ومجموعات', 'Organic chemistry — bonds, rings and groups');
    btn.setAttribute('aria-label', btn.title);
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="M12 2.6l7.6 4.4v8.8L12 21.4l-7.6-5.6V7z"/><circle cx="12" cy="12" r="3.1"/></svg>';
    btn.addEventListener('click', () => chemShow(!chemOpen));
    const tkBtn = document.getElementById('btn-tashkeel');
    if (tkBtn && tkBtn.parentNode) tkBtn.parentNode.insertBefore(btn, tkBtn.nextSibling);
    else bar.appendChild(btn);
  }
  buildChemPanel();
  let wasOpen = '0';
  let savedTab = '';
  try {
    wasOpen = localStorage.getItem(CHEM_OPEN_KEY) || '0';
    savedTab = localStorage.getItem(CHEM_TAB_KEY) || '';
  } catch (error) { /* private mode */ }
  if (savedTab && CHEM_TABS.some((tab) => tab.id === savedTab)) chemTab = savedTab;
  const tkBtn = document.getElementById('btn-tashkeel');
  if (tkBtn) tkBtn.addEventListener('click', () => setTimeout(chemAvoid, 60));
  const covBtn = document.getElementById('btn-covers');
  if (covBtn) covBtn.addEventListener('click', () => setTimeout(chemAvoid, 120));
  if (wasOpen === '1') chemShow(true);
  window.addEventListener('resize', () => { if (chemOpen) chemRefit(); });
}

function buildChemPanel() {
  const panel = document.createElement('div');
  panel.className = 'chem-panel';
  panel.id = 'chem-panel';
  panel.hidden = true;
  panel.setAttribute('role', 'toolbar');
  panel.setAttribute('aria-label', L('كيبورد الكيمياء العضوية', 'Organic chemistry keyboard'));

  const head = document.createElement('div');
  head.className = 'chem-head';
  const title = document.createElement('span');
  title.className = 'chem-title';
  title.id = 'chem-title';
  const hint = document.createElement('span');
  hint.className = 'chem-hint';
  hint.id = 'chem-hint';
  const close = document.createElement('button');
  close.className = 'chem-close';
  close.type = 'button';
  close.title = L('قفل كيبورد الكيمياء', 'Close the chemistry keyboard');
  close.textContent = '✕';
  close.addEventListener('click', () => chemShow(false));
  head.append(title, hint, close);

  const tabs = document.createElement('div');
  tabs.className = 'chem-tabs';
  tabs.id = 'chem-tabs';

  const body = document.createElement('div');
  body.className = 'chem-body';
  body.id = 'chem-body';

  panel.append(head, tabs, body);
  document.body.appendChild(panel);

  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.chem-close')) return;
    const rect = panel.getBoundingClientRect();
    chemDrag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    try { head.setPointerCapture(e.pointerId); } catch (error) { /* ignore */ }
    e.preventDefault();
  });
  head.addEventListener('pointermove', (e) => {
    if (!chemDrag) return;
    chemMoveTo(e.clientX - chemDrag.dx, e.clientY - chemDrag.dy);
  });
  const stopDrag = (e) => {
    if (!chemDrag) return;
    chemDrag = null;
    try { head.releasePointerCapture(e.pointerId); } catch (error) { /* ignore */ }
    chemSavePos();
  };
  head.addEventListener('pointerup', stopDrag);
  head.addEventListener('pointercancel', stopDrag);

  chemPanel = panel;
  chemHeadEl = head;
  chemTabsEl = tabs;
  chemBodyEl = body;
  chemApplyLang();
}

function chemApplyLang() {
  const title = document.getElementById('chem-title');
  const hint = document.getElementById('chem-hint');
  if (title) title.textContent = L('كيمياء عضوية', 'Organic chemistry');
  if (hint) hint.textContent = L('دوسي على الرمز ينزل على الصفحة، وبعدين حركيه', 'Tap a symbol to drop it on the page, then move it');
  chemLangBuilt = getLang();
  chemRenderTabs();
  chemRenderKeys();
  chemRefit();
}

function chemRenderTabs() {
  if (!chemTabsEl) return;
  chemTabsEl.innerHTML = '';
  CHEM_TABS.forEach((tab) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chem-tab' + (tab.id === chemTab ? ' active' : '');
    b.dataset.tab = tab.id;
    b.textContent = L(tab.name, tab.name);
    b.addEventListener('click', () => chemSetTab(tab.id));
    chemTabsEl.appendChild(b);
  });
}

function chemSetTab(id) {
  chemTab = id;
  try { localStorage.setItem(CHEM_TAB_KEY, id); } catch (error) { /* private mode */ }
  if (chemTabsEl) {
    chemTabsEl.querySelectorAll('.chem-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === id));
  }
  chemRenderKeys();
  chemRefit();
}

// A longer tab makes the panel taller; without this it would grow off the bottom of the
// screen when it was already sitting low.
function chemRefit() {
  if (!chemPanel || chemPanel.hidden) return;
  const left = parseInt(chemPanel.style.left, 10) || 0;
  const top = parseInt(chemPanel.style.top, 10) || 0;
  chemMoveTo(left, top);
}

function chemRenderKeys() {
  if (!chemBodyEl) return;
  chemBodyEl.innerHTML = '';
  const grid = document.createElement('div');
  grid.className = 'chem-grid';
  CHEM_KEYS.filter((key) => key.tab === chemTab).forEach((key) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chem-key';
    b.dataset.key = key.id;
    b.title = key.name;
    const preview = document.createElement('span');
    preview.className = 'chem-prev';
    if (key.text) {
      preview.classList.add('chem-prev-text');
      preview.textContent = key.text;
    } else {
      try {
        preview.innerHTML = chemFit(key.draw(), 44, 34);
      } catch (error) { preview.textContent = key.name; }
    }
    const name = document.createElement('span');
    name.className = 'chem-name';
    name.textContent = key.name;
    b.append(preview, name);
    chemPress(b, () => { chemPlace(key); chemFlash(b); });
    grid.appendChild(b);
  });
  chemBodyEl.appendChild(grid);
  chemBodyEl.scrollTop = 0;
}

// A key acts on pointerdown and cancels the default, so the tap lands at once and the
// panel never steals the caret from a text box being edited.
function chemPress(btn, action) {
  let lastPointer = 0;
  btn.addEventListener('pointerdown', (e) => {
    lastPointer = Date.now();
    e.preventDefault();
    e.stopPropagation();
    action();
  });
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    if (Date.now() - lastPointer < 900) return;
    action();
  });
}

function chemFlash(btn) {
  if (!btn) return;
  btn.classList.add('chem-hit');
  setTimeout(() => btn.classList.remove('chem-hit'), 170);
}

function chemShow(on) {
  if (!chemPanel) return;
  chemOpen = Boolean(on);
  chemPanel.hidden = !chemOpen;
  const btn = document.getElementById('btn-chem');
  if (btn) btn.classList.toggle('active', chemOpen);
  if (chemOpen) {
    if (chemLangBuilt !== getLang()) chemApplyLang();
    chemPlacePanel();
    chemAvoid();
  }
  try { localStorage.setItem(CHEM_OPEN_KEY, chemOpen ? '1' : '0'); } catch (error) { /* private mode */ }
}

function chemSavedPos() {
  try {
    const raw = localStorage.getItem(CHEM_POS_KEY);
    if (!raw) return null;
    const pos = JSON.parse(raw);
    if (pos && typeof pos.left === 'number' && typeof pos.top === 'number') return pos;
  } catch (error) { /* private mode */ }
  return null;
}

function chemPlacePanel() {
  if (!chemPanel) return;
  const saved = chemSavedPos();
  if (saved) { chemMoveTo(saved.left, saved.top); return; }
  const pagesBar = document.getElementById('pages-bar');
  const barH = pagesBar ? pagesBar.getBoundingClientRect().height : 90;
  const toolbar = document.querySelector('.editor-toolbar');
  const toolsW = toolbar && !document.querySelector('.editor-shell').classList.contains('tools-hidden')
    ? toolbar.getBoundingClientRect().width : 0;
  const w = chemPanel.offsetWidth || 400;
  const h = chemPanel.offsetHeight || 380;
  let left = window.innerWidth - w - toolsW - 14;
  const dock = document.getElementById('pic-dock');
  if (dock && !dock.hidden) {
    const beside = dock.getBoundingClientRect().left - w - 12;
    if (beside > 8) left = Math.min(left, beside);
  }
  const tk = document.getElementById('tk-panel');
  if (tk && !tk.hidden) {
    const r = tk.getBoundingClientRect();
    const beside = r.left - w - 12;
    if (beside > 8) left = Math.min(left, beside);
  }
  chemMoveTo(left, window.innerHeight - h - barH - 16);
}

// The tashkeel keyboard and the picture library can be opened after this one; if the
// cards land on top of each other, this one steps aside so both stay usable.
function chemAvoid() {
  if (!chemPanel || chemPanel.hidden) return;
  const mine = chemPanel.getBoundingClientRect();
  let left = mine.left;
  let top = mine.top;
  ['tk-panel', 'pic-dock'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el || el.hidden) return;
    const theirs = el.getBoundingClientRect();
    if (theirs.width < 40 || theirs.height < 40) return;
    const apart = left >= theirs.right || left + mine.width <= theirs.left
      || top >= theirs.bottom || top + mine.height <= theirs.top;
    if (apart) return;
    const beside = theirs.left - mine.width - 12;
    if (beside > 8) { left = beside; return; }
    const above = theirs.top - mine.height - 12;
    if (above > 8) top = above;
  });
  if (Math.abs(left - mine.left) > 1 || Math.abs(top - mine.top) > 1) chemMoveTo(left, top);
}

function chemMoveTo(left, top) {
  if (!chemPanel) return;
  const w = chemPanel.offsetWidth || 380;
  const h = chemPanel.offsetHeight || 320;
  const pagesBar = document.getElementById('pages-bar');
  const barH = pagesBar ? pagesBar.getBoundingClientRect().height : 0;
  const maxLeft = Math.max(6, window.innerWidth - w - 6);
  const maxTop = Math.max(6, window.innerHeight - h - barH - 6);
  chemPanel.style.left = Math.min(Math.max(6, left), maxLeft) + 'px';
  chemPanel.style.top = Math.min(Math.max(6, top), maxTop) + 'px';
}

function chemSavePos() {
  if (!chemPanel) return;
  try {
    localStorage.setItem(CHEM_POS_KEY, JSON.stringify({
      left: parseInt(chemPanel.style.left, 10) || 0,
      top: parseInt(chemPanel.style.top, 10) || 0,
    }));
  } catch (error) { /* private mode */ }
}

// ---------- putting a symbol on the page ----------

// The middle of the part of the page she can actually see, moved on a little each time
// so two taps on the same key never hide one symbol under the other.
function chemSpot(w, h) {
  const { w: pageW, h: pageH } = pagePx();
  let cx = pageW / 2;
  let cy = pageH / 2;
  const el = canvas && (canvas.upperCanvasEl || canvas.el);
  const area = document.getElementById('canvas-area');
  if (el && area && canvas.viewportTransform) {
    const r = el.getBoundingClientRect();
    const a = area.getBoundingClientRect();
    const left = Math.max(r.left, a.left);
    const right = Math.min(r.right, a.right);
    const top = Math.max(r.top, a.top);
    const bottom = Math.min(r.bottom, a.bottom);
    if (right > left && bottom > top) {
      const p = fabric.util.transformPoint(
        { x: (left + right) / 2 - r.left, y: (top + bottom) / 2 - r.top },
        fabric.util.invertTransform(canvas.viewportTransform),
      );
      cx = p.x;
      cy = p.y;
    }
  }
  const step = (chemPlaced % 6) * 16;
  chemPlaced += 1;
  let x = cx + step - w / 2;
  let y = cy + step - h / 2;
  x = Math.min(Math.max(4, x), Math.max(4, pageW - w - 4));
  y = Math.min(Math.max(4, y), Math.max(4, pageH - h - 4));
  return { left: x, top: y };
}

function chemFinish(obj, key) {
  obj.set({ originX: 'left', originY: 'top' });
  obj._chem = key.id;
  obj.name = key.name;
  obj.setCoords();
  canvas.add(obj);
  setTool('select');
  canvas.setActiveObject(obj);
  canvas.requestRenderAll();
  syncProps();
  scheduleSave();
  toast(L(key.name + ' نزل على الصفحة — حركيه من مكانه', key.name + ' added — move it where you want'));
}

function chemPlace(key) {
  if (!currentPage || !canvas) {
    toast(L('افتحي صفحة الأول', 'Open a page first'), true);
    return;
  }
  if (key.text) {
    const label = new fabric.IText(key.text, {
      left: 0,
      top: 0,
      fontFamily: DEFAULT_FONT,
      fontSize: CHEM_FONT,
      fill: '#000000',
      direction: 'ltr',
      textAlign: 'left',
      lineHeight: 1.05,
      charSpacing: 0,
      splitByGrapheme: false,
    });
    const at = chemSpot(label.width, label.height);
    label.set({ left: at.left, top: at.top });
    chemFinish(label, key);
    return;
  }
  let shape;
  try {
    shape = key.draw();
  } catch (error) {
    toast(L('مقدرناش نرسم الرمز ده', 'That symbol could not be drawn'), true);
    return;
  }
  fabric.loadSVGFromString(shape.svg, (objects, options) => {
    if (!objects || !objects.length) {
      toast(L('مقدرناش نرسم الرمز ده', 'That symbol could not be drawn'), true);
      return;
    }
    const obj = objects.length === 1 ? objects[0] : fabric.util.groupSVGElements(objects, options);
    const at = chemSpot(obj.width || shape.w, obj.height || shape.h);
    obj.set({ left: at.left, top: at.top });
    chemFinish(obj, key);
  });
}

// ---------- a symbol on the page ----------

function chemParts(obj) {
  return obj && obj.getObjects ? obj.getObjects() : [obj];
}

function chemIsLabel(part) {
  return Boolean(part) && (part.type === 'i-text' || part.type === 'text' || part.type === 'textbox');
}

function chemColorOf(obj) {
  const parts = chemParts(obj).filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    if (chemIsLabel(parts[i])) return parts[i].fill || '#000000';
    if (parts[i].stroke && parts[i].stroke !== 'none') return parts[i].stroke;
  }
  return '#000000';
}

let chemColorTimer = null;

// The colour picker fires on every move, so the undo step is written once the picking
// stops instead of once per shade.
function chemRecolor(obj, color) {
  chemParts(obj).forEach((part) => {
    if (!part) return;
    if (chemIsLabel(part)) { part.set('fill', color); return; }
    const stroked = part.stroke && part.stroke !== 'none';
    if (stroked) part.set('stroke', color);
    if (part.fill && part.fill !== 'none' && !stroked) part.set('fill', color);
  });
  obj.dirty = true;
  canvas.requestRenderAll();
  scheduleSave();
  clearTimeout(chemColorTimer);
  chemColorTimer = setTimeout(() => pushHistory(), 420);
}

const CHEM_ARROWS = ['arrowReact', 'arrowEq', 'arrowCond', 'arrowUp'];

function chemPropsPanel(panel, obj) {
  panel.appendChild(propRow(L('لون الرسم', 'Drawing colour'), colorInput(chemColorOf(obj), (v) => chemRecolor(obj, v))));
  if (CHEM_ARROWS.indexOf(obj._chem) < 0) return;
  const wrap = document.createElement('div');
  wrap.className = 'prop-btns';
  wrap.appendChild(miniBtn(L('ظروف فوق وتحت السهم', 'Conditions on the arrow'), () => chemArrowConditions(obj), false,
    L('يحط مربعي نص جاهزين للظروف فوق السهم وتحته', 'Drops two ready text boxes for the conditions above and below')));
  panel.appendChild(propRow(L('ظروف التفاعل', 'Reaction conditions'), wrap));
}

// Two text boxes that sit on the two sides of the arrow, with a word in them that typing
// replaces. They are ordinary text boxes: they move, edit and delete like any other.
function chemArrowConditions(obj) {
  if (!obj || !canvas) return;
  const box = obj.getBoundingRect(true, true);
  const { h: pageH } = pagePx();
  const word = L('الظروف', 'conditions');
  const make = (top, originY) => {
    const t = new fabric.IText(word, {
      left: box.left + box.width / 2,
      top: Math.min(Math.max(6, top), pageH - 34),
      originX: 'center',
      originY,
      fontFamily: DEFAULT_FONT,
      fontSize: 20,
      fill: '#6b6285',
      direction: getLang() === 'ar' ? 'rtl' : 'ltr',
      textAlign: 'center',
      name: L('ظروف التفاعل', 'Reaction conditions'),
    });
    t._chem = 'conditions';
    t._chemPlaceholder = word;
    canvas.add(t);
    return t;
  };
  const above = make(box.top - 6, 'bottom');
  make(box.top + box.height + 6, 'top');
  setTool('select');
  canvas.setActiveObject(above);
  // Straight into typing: the word is already selected, so the first letter replaces it.
  try { above.enterEditing(); above.selectAll(); } catch (error) { /* older fabric */ }
  canvas.requestRenderAll();
  syncProps();
  scheduleSave();
  toast(L('اكتبي الظروف فوق السهم أو تحته', 'Type the conditions above or below the arrow'));
}

// The word in a fresh conditions box is already selected, so the first letter typed
// replaces it instead of being added after it.
function chemPlaceholderSelect() {
  if (!canvas) return;
  canvas.on('editing:entered', (opt) => {
    const target = opt && opt.target;
    if (!target || !target._chemPlaceholder) return;
    if (target.text !== target._chemPlaceholder) return;
    try { target.selectAll(); } catch (error) { /* older fabric */ }
  });
}

// ---------- PDF import: editable text instead of a flat picture ----------
// The picker still lists the pages; this asks what to do with them. "Text" runs the
// page through pdf.js and turns every line into a text box in its own place, so the
// wording, font and size can be edited. A scanned page has no text layer at all, and
// says so instead of dropping an empty page into the book.

function pdfTextImportSetup() {
  const btn = document.getElementById('btn-import-pdf-pages');
  if (!btn || btn.dataset.pdfMode === '1') return;
  // A clone drops the old handler, so the choice comes before anything is imported.
  const fresh = btn.cloneNode(true);
  fresh.dataset.pdfMode = '1';
  fresh.title = L('إضافة صفحات من PDF — نص قابل للتعديل أو صورة', 'Add pages from a PDF — editable text or a picture');
  btn.replaceWith(fresh);
  fresh.addEventListener('click', () => {
    pdfImportFlow().catch((error) => {
      console.error(error);
      toast(t('importFailed'), true);
    });
  });
}

function pdfImportMode() {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'dialog-backdrop';
    back.innerHTML = '<div class="dialog"><h2>' + L('استيراد PDF', 'Import a PDF') + '</h2>'
      + '<p class="dialog-sub">' + L('الصفحات تيجي كنص تقدري تعدليه، ولا صورة زي ما هي؟', 'Editable text, or the page exactly as it looks?') + '</p>'
      + '<div class="pdf-tools-list">'
      + '<button type="button" class="pdf-tool-option" id="pdf-mode-text"><b>' + L('نص قابل للتعديل', 'Editable text') + '</b>'
      + '<span>' + L('كل سطر يتحول لعنصر نص في مكانه — تغيّري الكلام والخط والمقاس', 'Every line becomes a text box in place — wording, font and size are yours') + '</span></button>'
      + '<button type="button" class="pdf-tool-option" id="pdf-mode-image"><b>' + L('استيراد كصورة', 'Import as a picture') + '</b>'
      + '<span>' + L('الصفحة تتسجل زي ما هي — أحسن لو التنسيق أهم من التعديل', 'The page stays as it looks — best when the layout matters more') + '</span></button>'
      + '</div>'
      + '<div class="dialog-actions"><button type="button" class="btn btn-ghost" id="pdf-mode-cancel">' + L('إلغاء', 'Cancel') + '</button></div></div>';
    document.body.appendChild(back);
    const done = (value) => { back.remove(); resolve(value); };
    back.querySelector('#pdf-mode-text').addEventListener('click', () => done('text'));
    back.querySelector('#pdf-mode-image').addEventListener('click', () => done('image'));
    back.querySelector('#pdf-mode-cancel').addEventListener('click', () => done(null));
    back.addEventListener('click', (e) => { if (e.target === back) done(null); });
  });
}

async function pdfImportFlow() {
  const picked = await pickPdfPages();
  if (!picked) return;
  const mode = await pdfImportMode();
  if (!mode) return;
  await saveNow();
  toast(t('importingPages'));
  const empty = [];
  let made = 0;
  let last = null;
  for (const n of picked.selected) {
    if (mode === 'image') {
      // The page lands as a normal picture on the page — selectable, movable, croppable,
      // and it takes the same filters as any other picture.
      const img = await renderPageImage(picked.pdf, n, 2);
      const page = await addPage(projectId);
      await loadPage(page);
      await addPictureToPage(img.dataUrl);
      page.thumb = await smallThumb(img.dataUrl);
      await saveNow();
      last = page;
      made += 1;
    } else {
      const page = await addPage(projectId);
      await loadPage(page);
      const lines = await pdfTextToCanvas(picked.pdf, n);
      if (!lines) {
        await deletePage(page.id);
        empty.push(n);
        continue;
      }
      await saveNow();
      last = page;
      made += 1;
    }
  }
  await updateProject(projectId, {});
  await refreshProjectSize(projectId);
  pages = await getPageList(projectId);
  if (last) await loadPage(last);
  if (made) toast(t('importDone'));
  if (empty.length) {
    const list = empty.join('، ');
    toast(L('الصفحة ' + list + ' فيها صور ممسوحة ومفيش طبقة نص تتستخرج — استورديها كصورة',
      'Page ' + list + ' is a scan with no text layer — import it as a picture'), true);
  }
}

function addPictureToPage(dataUrl) {
  return new Promise((resolve) => {
    fabric.Image.fromURL(dataUrl, (image) => {
      const { w, h } = pagePx();
      const scale = Math.min(w / image.width, h / image.height);
      image.set({
        left: (w - image.width * scale) / 2,
        top: (h - image.height * scale) / 2,
        scaleX: scale,
        scaleY: scale,
      });
      image._origSrc = dataUrl;
      image._assetId = queueAsset(dataUrl);
      canvas.add(image);
      canvas.sendToBack(image);
      canvas.requestRenderAll();
      resolve(image);
    }, { crossOrigin: 'anonymous' });
  });
}

// Arabic in a PDF often arrives as presentation forms (each letter in its joined shape).
// NFKC turns them back into plain letters, so the text box can be edited and re-shaped.
function normalizePdfText(value) {
  let out = value;
  try { out = out.normalize('NFKC'); } catch (error) { /* very old browser */ }
  return out
    .replace(/[ \t]+([\u064B-\u0652\u0653-\u0655\u0670])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

async function pdfTextToCanvas(pdf, n) {
  const pdfjs = await ensurePdfjs();
  const page = await pdf.getPage(n);
  const view = page.getViewport({ scale: 1 });
  const { w } = pagePx();
  const scale = w / view.width;
  const content = await page.getTextContent();
  const items = [];
  content.items.forEach((item) => {
    if (!item.str || !item.str.trim()) return;
    const m = pdfjs.Util.transform(view.transform, item.transform);
    const size = Math.hypot(m[2], m[3]) * scale;
    items.push({
      str: item.str,
      x: m[4] * scale,
      y: m[5] * scale - size,
      size: size || 14,
      width: (item.width || 0) * scale,
    });
  });
  if (!items.length) return 0;
  const lines = [];
  items.forEach((item) => {
    const line = lines.find((l) => Math.abs(l.y - item.y) < Math.max(4, item.size * 0.5));
    if (line) { line.items.push(item); line.y = line.y * 0.7 + item.y * 0.3; }
    else lines.push({ y: item.y, items: [item] });
  });
  let count = 0;
  lines.forEach((line) => {
    line.items.sort((a, b) => a.x - b.x);
    const joined = line.items.map((i) => i.str).join('');
    const arabic = /[\u0600-\u06FF]/.test(joined);
    // A PDF places Arabic runs left to right on the page; reversing them back gives the
    // reading order the text box needs.
    const seq = arabic ? line.items.slice().reverse() : line.items;
    let text = '';
    let prev = null;
    seq.forEach((item, index) => {
      if (index > 0 && prev) {
        const gap = arabic ? prev.x - (item.x + item.width) : item.x - (prev.x + prev.width);
        if (gap > Math.max(1.5, item.size * 0.16)) text += ' ';
      }
      text += item.str;
      prev = item;
    });
    text = normalizePdfText(text);
    if (!text) return;
    const left = Math.min.apply(null, line.items.map((i) => i.x));
    const right = Math.max.apply(null, line.items.map((i) => i.x + i.width));
    const size = Math.max(6, line.items[0].size);
    // a roomier box keeps the line from wrapping; an Arabic line keeps its right edge
    const boxWidth = Math.max(60, (right - left) * 1.32 + 40);
    const obj = new fabric.Textbox(text, {
      left: Math.max(0, arabic ? right - boxWidth : left - 2),
      top: Math.max(0, line.y - size * 0.36),
      width: boxWidth,
      fontSize: size,
      fontFamily: DEFAULT_FONT,
      fill: '#1b1524',
      lineHeight: 1.12,
      direction: arabic ? 'rtl' : 'ltr',
      textAlign: arabic ? 'right' : 'left',
      splitByGrapheme: true,
      name: 'نص PDF',
    });
    canvas.add(obj);
    count += 1;
  });
  canvas.requestRenderAll();
  return count;
}
// ---------- 3D icon library: Microsoft Fluent Emoji (MIT) ----------
// The pixels never travel with the editor: icons-bundle.js carries only names and
// categories, and each category's pictures arrive as their own file the first time it is
// opened. Nothing here runs until she opens the panel.
const iconLib = {
  els: null, index: null, cat: 'symbols', q: '', chunks: new Set(), loading: new Set(),
  indexLoading: false, open: false, waitNote: '',
};

function iconNorm(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[ًٌٍَُِّْـ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildIconDock() {
  if (iconLib.els) return iconLib.els;
  const toolbar = document.querySelector('.editor-toolbar');
  const main = document.querySelector('.editor-main');
  if (!toolbar || !main) return null;
  const dock = document.createElement('aside');
  dock.className = 'pic-dock icon-dock';
  dock.id = 'icon-dock';
  dock.hidden = true;
  dock.innerHTML = '<div class="pic-dock-head"><b class="pic-dock-title">أيقونات 3D</b>'
    + '<button type="button" class="pic-dock-close" id="icon-close" title="إغلاق">&times;</button></div>'
    + '<div class="pic-dock-bar"><input type="search" id="icon-search" class="pic-search" placeholder="دوّري على أيقونة بالعربي أو الإنجليزي…" autocomplete="off"></div>'
    + '<div class="pic-tabs icon-chips" id="icon-chips" hidden></div>'
    + '<div class="pic-tabs" id="icon-cats" hidden></div>'
    + '<div class="pic-msg" id="icon-msg">جاري تحميل الأيقونات…</div>'
    + '<div class="pic-grid icon-grid" id="icon-grid"></div>'
    + '<div class="icon-credit">أيقونات Fluent Emoji 3D من مايكروسوفت — رخصة MIT</div>';
  toolbar.insertAdjacentElement('afterend', dock);
  const els = {
    dock,
    grid: dock.querySelector('#icon-grid'),
    msg: dock.querySelector('#icon-msg'),
    cats: dock.querySelector('#icon-cats'),
    chips: dock.querySelector('#icon-chips'),
    search: dock.querySelector('#icon-search'),
  };
  iconLib.els = els;
  dock.querySelector('#icon-close').addEventListener('click', () => openIconDock(false));
  let timer = 0;
  els.search.addEventListener('input', () => {
    const value = els.search.value;
    clearTimeout(timer);
    timer = setTimeout(() => { iconLib.q = value; renderIconGrid(); }, 170);
  });
  return els;
}

function iconIndex() {
  return window.GlorityIcons3D || null;
}

async function loadIconIndex() {
  if (iconIndex()) return iconIndex();
  if (iconLib.indexLoading) {
    await new Promise((resolve) => {
      const tick = setInterval(() => {
        if (iconIndex() || !iconLib.indexLoading) { clearInterval(tick); resolve(); }
      }, 120);
    });
    return iconIndex();
  }
  iconLib.indexLoading = true;
  try {
    await injectScriptOnce('icons-bundle.js');
  } finally {
    iconLib.indexLoading = false;
  }
  return iconIndex();
}

async function loadIconChunk(catId) {
  if (iconLib.chunks.has(catId)) return true;
  if (iconLib.loading.has(catId)) {
    while (iconLib.loading.has(catId)) await new Promise((r) => setTimeout(r, 120));
    return iconLib.chunks.has(catId);
  }
  iconLib.loading.add(catId);
  try {
    await injectScriptOnce('icons-' + catId + '.js');
    if (window.GlorityIcons3DChunks && window.GlorityIcons3DChunks[catId]) iconLib.chunks.add(catId);
  } catch (error) {
    return false;
  } finally {
    iconLib.loading.delete(catId);
  }
  return iconLib.chunks.has(catId);
}

function iconData(id) {
  const chunks = window.GlorityIcons3DChunks || {};
  const cat = (iconLib.index && iconLib.index.icons.find((row) => row[0] === id) || [])[4];
  const bag = cat && chunks[cat];
  return bag ? bag[id] : null;
}

// Words she is likely to type that the official names do not use.
const ICON_ALIAS = {
  'لمبه': ['مصباح', 'فكره', 'افكار'],
  'لمبه ضوئيه': ['مصباح'],
  'فكره': ['مصباح', 'افكار'],
  'افكار': ['مصباح', 'فكره'],
  'صح': ['علامه صح', 'صح', 'موافق'],
  'غلط': ['علامه خطا', 'خطا', 'غلط'],
  'تحذير': ['تحذير', 'انذار'],
  'سوال': ['علامه سوال', 'سوال'],
  'استفهام': ['علامه سوال', 'سوال'],
  'كتاب': ['كتب', 'كتاب'],
  'كتب': ['كتاب', 'كتب'],
  'رقم': ['ارقام', 'رقم', 'مفتاح'],
  'ارقام': ['رقم', 'ارقام'],
  'سهم': ['اسهم', 'سهم'],
  'اسهم': ['سهم', 'اسهم'],
  'اداه': ['ادوات', 'اداه', 'مفتاح انجليزي'],
  'ادوات': ['اداه', 'ادوات'],
  'علمي': ['ميكروسكوب', 'انبوب اختبار', 'حمض', 'ذره', 'تلسكوب'],
  'ميكروسكوب': ['ميكروسكوب'],
  'معمل': ['انبوب اختبار', 'ميكروسكوب'],
  'نجمه': ['نجمه', 'نجوم'],
  'قلب': ['قلب'],
  'حيوان': ['حيوانات'],
  'وجه': ['وجه', 'وجوه'],
};

function iconMatches(row, q) {
  if (!q) return true;
  const hay = iconNorm(row[2] + ' ' + row[3] + ' ' + row[5] + ' ' + row[1]);
  if (hay.includes(q)) return true;
  const aliases = ICON_ALIAS[q];
  if (aliases && aliases.some((word) => hay.includes(iconNorm(word)))) return true;
  return false;
}

function iconRows() {
  const idx = iconLib.index;
  if (!idx) return [];
  const q = iconNorm(iconLib.q);
  if (q) return idx.icons.filter((row) => iconMatches(row, q));
  if (iconLib.cat && iconLib.cat.startsWith('q:')) {
    const quick = (idx.quick || []).find((item) => item.id === iconLib.cat.slice(2));
    if (!quick) return [];
    const ids = new Set(quick.ids);
    return idx.icons.filter((row) => ids.has(row[0]));
  }
  return idx.icons.filter((row) => row[4] === iconLib.cat);
}

function renderIconTabs() {
  const els = iconLib.els;
  const idx = iconLib.index;
  if (!els || !idx) return;
  els.chips.innerHTML = '';
  els.chips.hidden = false;
  (idx.quick || []).forEach((quick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pic-tab' + (iconLib.cat === 'q:' + quick.id ? ' on' : '');
    b.textContent = quick.ar;
    b.addEventListener('click', () => {
      iconLib.cat = 'q:' + quick.id;
      iconLib.q = '';
      els.search.value = '';
      renderIconGrid();
    });
    els.chips.appendChild(b);
  });
  els.cats.innerHTML = '';
  els.cats.hidden = false;
  idx.cats.forEach((cat) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pic-tab' + (iconLib.cat === cat.id ? ' on' : '');
    b.innerHTML = cat.ar + ' <i class="pic-tab-n">' + cat.count + '</i>';
    b.addEventListener('click', () => {
      iconLib.cat = cat.id;
      iconLib.q = '';
      els.search.value = '';
      renderIconGrid();
    });
    els.cats.appendChild(b);
  });
}

function iconCells(rows) {
  const els = iconLib.els;
  els.grid.innerHTML = '';
  const frag = document.createDocumentFragment();
  rows.forEach((row) => {
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'pic-cell icon-cell';
    cell.title = row[2] + ' — ' + row[3];
    const box = document.createElement('span');
    box.className = 'pic-cell-img icon-cell-img';
    const src = iconData(row[0]);
    if (src) {
      const img = document.createElement('img');
      img.src = src;
      img.alt = row[2];
      img.loading = 'lazy';
      box.appendChild(img);
    }
    const name = document.createElement('span');
    name.className = 'pic-cell-name';
    name.textContent = row[2];
    cell.append(box, name);
    cell.addEventListener('click', () => insertIcon3d(row[0]));
    frag.appendChild(cell);
  });
  els.grid.appendChild(frag);
}

async function renderIconGrid() {
  const els = buildIconDock();
  if (!els) return;
  if (!iconLib.index) {
    els.msg.hidden = false;
    els.msg.textContent = 'جاري تحميل الأيقونات…';
    const idx = await loadIconIndex();
    if (!idx) {
      els.msg.classList.add('pic-msg-error');
      els.msg.textContent = 'مقدرتش أحمّل مكتبة الأيقونات — ملف icons-bundle.js مش مرفوع على الموقع، أو النت واقف.';
      return;
    }
    iconLib.index = idx;
    els.msg.classList.remove('pic-msg-error');
    renderIconTabs();
  }
  const rows = iconRows();
  const cats = [...new Set(rows.map((row) => row[4]))];
  // a search can reach into categories that were never opened: load the first few so the
  // results show pictures instead of empty boxes
  const need = cats.filter((cat) => !iconLib.chunks.has(cat)).slice(0, iconLib.q ? 3 : 1);
  if (need.length) {
    els.msg.hidden = false;
    els.msg.classList.remove('pic-msg-error');
    els.msg.textContent = 'بجهّز الأيقونات…';
    els.grid.innerHTML = '';
    for (const cat of need) await loadIconChunk(cat);
  }
  const missing = cats.filter((cat) => !iconLib.chunks.has(cat));
  if (!rows.length) {
    els.msg.hidden = false;
    els.msg.textContent = 'مفيش أيقونة بالاسم ده. جرّبي كلمة تانية.';
    els.grid.innerHTML = '';
    return;
  }
  if (!iconLib.chunks.size) {
    els.msg.hidden = false;
    els.msg.classList.add('pic-msg-error');
    els.msg.textContent = 'ملفات صور الأيقونات مش واصلة — ارفعي ملفات icons-*.js جنب editor.html.';
    els.grid.innerHTML = '';
    return;
  }
  els.msg.hidden = true;
  iconCells(rows);
  if (missing.length && !iconLib.q) {
    els.msg.hidden = false;
    els.msg.textContent = 'فيه تصنيفات لسه بتتحمّل…';
  }
}

function insertIcon3d(id) {
  const src = iconData(id);
  if (!src) { toast(L('الأيقونة لسه بتتحمّل — جرّبي تاني', 'The icon is still loading — try again'), true); return; }
  const row = (iconLib.index ? iconLib.index.icons.find((r) => r[0] === id) : null) || [id, '', '', '', '', ''];
  fabric.Image.fromURL(src, (img) => {
    const { cx, cy } = centerPos();
    const side = Math.min(120, pagePx().w * 0.28);
    const sc = side / Math.max(img.width || 256, img.height || 256);
    img.set({
      left: cx + (canvas.getObjects().length % 5) * 18,
      top: cy + (canvas.getObjects().length % 5) * 18,
      originX: 'center', originY: 'center', scaleX: sc, scaleY: sc,
      name: row[2] || L('أيقونة', 'Icon'),
    });
    img._icon3d = id;
    img._origSrc = src;
    canvas.add(img);
    setTool('select');
    canvas.setActiveObject(img);
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
    syncLayers();
    syncProps();
    toast(L('الأيقونة اتحطّت على الصفحة', 'Icon added to the page'));
  }, { crossOrigin: 'anonymous' });
}

function openIconDock(open) {
  const els = buildIconDock();
  if (!els) return;
  const show = open === undefined ? els.dock.hidden : Boolean(open);
  els.dock.hidden = !show;
  iconLib.open = show;
  if (show) {
    if (!els.dock.hidden) openPicDock(false);
    renderIconGrid();
  }
}

// the insert menu gains the entry, without touching editor.html
(function iconMenuEntry() {
  const pop = document.querySelector('#pop-insert');
  if (!pop) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'btn-icons3d';
  btn.innerHTML = '🧊 <span>أيقونات 3D</span>';
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; });
    openIconDock(true);
  });
  pop.appendChild(btn);
})();
// ---------- nudge: the four arrows in the properties panel ----------
// Every element can be moved a pixel at a time from the panel, so a layer picked in the
// layers list (which never touches the canvas) still moves.
let nudgeHistoryAt = 0;

function nudgeStep() {
  const value = Number(localStorage.getItem('gl_nudge') || 1);
  return value === 10 ? 10 : 1;
}

function setNudgeStep(value) {
  localStorage.setItem('gl_nudge', String(value === 10 ? 10 : 1));
  syncProps();
}

function nudgeActive(dx, dy) {
  const objs = canvas.getActiveObjects().filter((o) => o && !o.locked && o.name !== '__crop');
  if (!objs.length) {
    toast(L('اختاري عنصر من «الطبقات» الأول، وبعدها حرّكيه بالأسهم', 'Pick an element in Layers first, then move it with the arrows'), true);
    return;
  }
  const step = nudgeStep();
  objs.forEach((obj) => {
    obj.set({ left: (Number(obj.left) || 0) + dx * step, top: (Number(obj.top) || 0) + dy * step });
    obj.setCoords();
  });
  canvas.requestRenderAll();
  scheduleSave();
  const now = Date.now();
  if (now - nudgeHistoryAt > 700) { nudgeHistoryAt = now; pushHistory(); }
  syncProps();
}

function nudgeRow() {
  const wrap = document.createElement('div');
  wrap.className = 'prop-btns nudge-row';
  wrap.appendChild(miniBtn('◀', () => nudgeActive(-1, 0), false, L('شمال', 'Left')));
  wrap.appendChild(miniBtn('▶', () => nudgeActive(1, 0), false, L('يمين', 'Right')));
  wrap.appendChild(miniBtn('▲', () => nudgeActive(0, -1), false, L('فوق', 'Up')));
  wrap.appendChild(miniBtn('▼', () => nudgeActive(0, 1), false, L('تحت', 'Down')));
  const step = document.createElement('div');
  step.className = 'prop-btns';
  step.style.cssText = 'flex:0 0 auto;flex-wrap:nowrap;gap:4px';
  step.appendChild(miniBtn('1', () => setNudgeStep(1), nudgeStep() === 1, L('خطوة بكسل واحد', 'One pixel')));
  step.appendChild(miniBtn('10', () => setNudgeStep(10), nudgeStep() === 10, L('خطوة عشرة بكسل', 'Ten pixels')));
  wrap.appendChild(step);
  return wrap;
}

// ---------- colouring part of a text ----------
// A word or a letter takes its own colour while the rest of the text keeps its own.
function textPartSelection(obj) {
  const start = obj && obj.selectionStart;
  const end = obj && obj.selectionEnd;
  if (typeof start !== 'number' || typeof end !== 'number' || end <= start) return null;
  return { start, end };
}

function paintTextPart(obj, hex) {
  const sel = textPartSelection(obj);
  if (!sel) {
    toast(L('ظلّلي الجزء من النص الأول (بالماوس أو بالإصبع)، وبعدها اختاري اللون', 'Select the part of the text first, then pick the colour'), true);
    return;
  }
  obj.setSelectionStyles({ fill: hex }, sel.start, sel.end);
  obj.dirty = true;
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
}

function clearTextPart(obj) {
  const sel = textPartSelection(obj);
  const base = readColor(obj.fill) || { hex: '#1f2937' };
  if (!sel) { toast(L('ظلّلي الجزء الأول', 'Select the part first'), true); return; }
  obj.setSelectionStyles({ fill: base.hex }, sel.start, sel.end);
  obj.dirty = true;
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
}

function textPartColorRow(obj) {
  const wrap = document.createElement('div');
  wrap.className = 'prop-btns';
  wrap.style.cssText = 'flex:1;min-width:0;flex-wrap:nowrap;align-items:center';
  const sel = textPartSelection(obj);
  wrap.appendChild(colorInput((readColor(obj.fill) || { hex: '#1f2937' }).hex, (hex) => paintTextPart(obj, hex)));
  wrap.appendChild(miniBtn(L('رجّعي لون النص', 'Back to the text colour'), () => clearTextPart(obj), false,
    L('يشيل لون الجزء المظلّل ويرجّعه زي باقي النص', 'Removes the colour from the selected part')));
  const note = document.createElement('span');
  note.className = 'prop-empty';
  note.style.cssText = 'padding:0;font-size:11.5px';
  note.textContent = sel ? L('هيتلوّن الجزء المظلّل بس', 'Only the selected part changes') : L('ظلّلي كلمة أو حرف الأول', 'Select a word or a letter first');
  const box = document.createElement('div');
  box.appendChild(wrap);
  box.appendChild(note);
  return box;
}

// ---------- gradients: more than two colours, linear or radial ----------
function mixHex(a, b, t) {
  const one = readColor(a) || { hex: '#7c5cbf' };
  const two = readColor(b) || { hex: '#ffffff' };
  const part = (hex, i) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  const out = [0, 1, 2].map((i) => Math.round(part(one.hex, i) * (1 - t) + part(two.hex, i) * t));
  return '#' + out.map((n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0')).join('');
}

function gradientClamp(n) {
  return Math.max(0, Math.min(1, Number(n) || 0));
}

function buildGradient(state) {
  const stops = (state.stops || [])
    .map((s) => ({ offset: gradientClamp(s.offset), color: s.hex, opacity: gradientClamp(s.alpha) }))
    .sort((a, b) => a.offset - b.offset);
  if (!stops.length) stops.push({ offset: 0, color: '#7c5cbf', opacity: 1 }, { offset: 1, color: '#7c5cbf', opacity: 0 });
  if (stops.length === 1) stops.push({ offset: 1, color: stops[0].color, opacity: stops[0].opacity });
  if (state.type === 'radial') {
    return new fabric.Gradient({
      type: 'radial',
      gradientUnits: 'percentage',
      coords: { x1: 0.5, y1: 0.5, r1: 0, x2: 0.5, y2: 0.5, r2: 0.55 },
      colorStops: stops,
    });
  }
  const rad = ((Number(state.angle) || 0) * Math.PI) / 180;
  const dx = Math.sin(rad);
  const dy = Math.cos(rad);
  const span = (Math.abs(dx) + Math.abs(dy)) / 2 || 0.5;
  return new fabric.Gradient({
    type: 'linear',
    gradientUnits: 'percentage',
    coords: { x1: 0.5 - dx * span, y1: 0.5 - dy * span, x2: 0.5 + dx * span, y2: 0.5 + dy * span },
    colorStops: stops,
  });
}

function paintGradientState(obj, state) {
  obj.set('fill', buildGradient(state));
  obj.dirty = true;
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
}

// ---------- number circles: a shape with a text box inside it, one group ----------
const NUM_SHAPES = [
  ['circle', 'دايرة', 'Circle', '<circle cx="50" cy="50" r="46"/>'],
  ['ring', 'حلقة', 'Ring', '<circle cx="50" cy="50" r="46" fill="none" stroke-width="8"/><circle cx="50" cy="50" r="36" fill="none" stroke-width="2"/>'],
  ['flower', 'وردة', 'Flower', '<path d="M50 4l7 12 13-6 1 14 14 1-6 13 12 7-12 7 6 13-14 1-1 14-13-6-7 12-7-12-13 6-1-14-14-1 6-13-12-7 12-7-6-13 14-1 1-14 13 6z"/>'],
  ['gear', 'مشرشرة', 'Gear', '<path d="M50 3l6 10 11-4 2 12 12 2-4 11 10 6-10 6 4 11-12 2-2 12-11-4-6 10-6-10-11 4-2-12-12-2 4-11-10-6 10-6-4-11 12-2 2-12 11 4z"/>'],
  ['round', 'مربع بحواف', 'Rounded square', '<rect x="5" y="5" width="90" height="90" rx="20" ry="20"/>'],
  ['oval', 'بيضاوية مايلة', 'Tilted oval', '<ellipse cx="50" cy="50" rx="47" ry="33" transform="rotate(-18 50 50)"/>'],
  ['ribbon', 'شريط', 'Ribbon', '<path d="M6 30h88v40H6l14-20z"/>'],
  ['star', 'نجمة ناعمة', 'Soft star', '<path d="M50 6c3 14 6 20 18 22 12 2 18 5 22 8-4 3-10 6-22 8-12 2-15 8-18 22-3-14-6-20-18-22-12-2-18-5-22-8 4-3 10-6 22-8 12-2 15-8 18-22z"/>'],
  ['hexagon', 'سداسي', 'Hexagon', '<path d="M50 4l40 23v46L50 96 10 73V27z"/>'],
  ['octagon', 'ثماني', 'Octagon', '<path d="M31 5h38l26 26v38L69 95H31L5 69V31z"/>'],
  ['shield', 'درع', 'Shield', '<path d="M50 4l42 14v32c0 22-18 38-42 46C26 88 8 72 8 50V18z"/>'],
  ['seal', 'ختم مشمس', 'Seal', '<path d="M50 3l9 9 12-4 3 12 12 3-4 12 9 9-9 9 4 12-12 3-3 12-12-4-9 9-9-9-12 4-3-12-12-3 4-12-9-9 9-9-4-12 12-3 3-12 12 4z"/>'],
  ['speech', 'فقاعة كلام', 'Speech bubble', '<path d="M10 18h80v54H44L22 92V72H10z"/>'],
  ['tag', 'بطاقة', 'Tag', '<path d="M6 40l34-34 54 54-34 34z"/><circle cx="30" cy="30" r="7" fill="#fff"/>'],
  ['cloud', 'سحابة', 'Cloud', '<path d="M28 76a20 20 0 0 1-2-40 24 24 0 0 1 45-6 18 18 0 0 1 3 46z"/>'],
  ['pill', 'كبسولة', 'Pill', '<rect x="4" y="28" width="92" height="44" rx="22" ry="22"/>'],
  ['badge', 'شارة', 'Badge', '<path d="M50 4l12 10 15-3 5 15 14 7-7 14 4 15-14 6-8 13-15-5-14 6-8-13-15-5 3-15-10-12 11-11-2-15 15-3z"/>'],
  ['bubble', 'دايرة بذيل', 'Circle with tail', '<path d="M50 6a44 44 0 1 1-20 83l-22 7 6-21A44 44 0 0 1 50 6z"/>'],
  ['double', 'دايرتين', 'Double ring', '<circle cx="50" cy="50" r="47" fill="none" stroke-width="4"/><circle cx="50" cy="50" r="41"/>'],
  ['notch', 'مربع مشطوف', 'Notched square', '<path d="M14 6h72l14 14v72H14z"/>'],
];

function numShapeBody(id) {
  const row = NUM_SHAPES.find((s) => s[0] === id) || NUM_SHAPES[0];
  return row[3];
}

function numShapeSvg(id) {
  const outline = 'fill="#ffffff" stroke="#7c5cbf" stroke-width="3" stroke-linejoin="round"';
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">'
    + numShapeBody(id).replace('/>', ' ' + outline + '/>') + '</svg>';
}

function insertNumberCircle(id) {
  const row = NUM_SHAPES.find((s2) => s2[0] === id) || NUM_SHAPES[0];
  fabric.loadSVGFromString(numShapeSvg(id), (objs, opts) => {
    const shape = fabric.util.groupSVGElements(objs, opts);
    const side = 110;
    const sc = side / Math.max(shape.width || 100, shape.height || 100);
    shape.set({ originX: 'center', originY: 'center', left: 0, top: 0, scaleX: sc, scaleY: sc });
    shape.set('fill', '#ffffff');
    shape.setCoords();
    // The number sits in the shape's visible area, not in the middle of its square: a
    // ribbon or a banner is only a band of the box, and the number used to hang off it.
    const box = shape.getBoundingRect(true, true);
    const dx = box.left + box.width / 2;
    const dy = box.top + box.height / 2;
    const size = Math.max(12, Math.min(46, Math.round(Math.min(box.height * 0.62, box.width * 0.5))));
    const txt = new fabric.IText('1', {
      fontFamily: 'Cairo', fontSize: size, fill: '#1f2937',
      originX: 'center', originY: 'center', left: dx, top: dy, textAlign: 'center',
      name: L('الرقم', 'The number'),
    });
    const group = new fabric.Group([shape, txt], {
      left: centerPos().cx, top: centerPos().cy, originX: 'center', originY: 'center',
      subTargetCheck: true, name: L('دايرة رقم', 'Number circle'),
    });
    group._numCircle = id;
    group._ncText = txt;
    group._ncShape = shape;
    canvas.add(group);
    setTool('select');
    canvas.setActiveObject(group);
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
    syncLayers();
    syncProps();
    toast(L('دوّري الرقم أو الحرف من اللوحة — الشكل والنص بيتحركوا مع بعض', 'Type the number in the panel — shape and text move together'));
  });
}

function numCirclePanel(panel, obj) {
  const txt = obj._ncText;
  if (!txt) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.value = txt.text;
  input.maxLength = 3;
  input.style.cssText = 'flex:1 1 70px;min-width:70px;min-height:38px;text-align:center;border:1.5px solid var(--hairline);border-radius:8px;font-family:inherit;font-weight:700;font-size:15px';
  const apply = () => {
    txt.set('text', input.value || '1');
    if (obj._ncText) obj.addWithUpdate();
    obj.dirty = true;
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
    syncLayers();
  };
  input.addEventListener('input', apply);
  panel.appendChild(propRow(L('الرقم أو الحرف', 'Number or letter'), input));

  const fonts = document.createElement('select');
  ['Cairo', 'Amiri', 'Reem Kufi', 'Noto Kufi Arabic', 'Tajawal', 'Almarai', 'Arial', 'Times New Roman'].forEach((f) => {
    const o = document.createElement('option');
    o.value = f;
    o.textContent = f;
    fonts.appendChild(o);
  });
  fonts.value = txt.fontFamily || 'Cairo';
  fonts.addEventListener('change', () => {
    txt.set('fontFamily', fonts.value);
    obj.addWithUpdate();
    obj.dirty = true;
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
  });
  panel.appendChild(propRow(L('خط الرقم', 'Number font'), fonts));

  const style = document.createElement('div');
  style.className = 'prop-btns';
  style.appendChild(miniBtn('B', () => {
    txt.set('fontWeight', txt.fontWeight === 'bold' ? 'normal' : 'bold');
    obj.addWithUpdate();
    obj.dirty = true;
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
    syncProps();
  }, txt.fontWeight === 'bold', 'Bold'));
  style.appendChild(miniBtn('I', () => {
    txt.set('fontStyle', txt.fontStyle === 'italic' ? 'normal' : 'italic');
    obj.addWithUpdate();
    obj.dirty = true;
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
    syncProps();
  }, txt.fontStyle === 'italic', 'Italic'));
  style.appendChild(numInput(txt.fontSize || 46, (v) => {
    txt.set('fontSize', Math.max(8, v));
    obj.addWithUpdate();
    obj.dirty = true;
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
  }, 8, 200));
  panel.appendChild(propRow(L('شكل الرقم', 'Number style'), style));

  panel.appendChild(propRow(L('لون الرقم', 'Number colour'), colorInput(txt.fill, (hex) => {
    txt.set('fill', hex);
    obj.dirty = true;
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
  })));
  panel.appendChild(propRow(L('لون الشكل', 'Shape colour'), colorInput((readColor(obj._ncShape && obj._ncShape.fill) || { hex: '#ffffff' }).hex, (hex) => {
    if (obj._ncShape) obj._ncShape.set('fill', hex);
    obj.dirty = true;
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
  })));
}

function numberCircleDialog() {
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  const box = document.createElement('div');
  box.className = 'dialog';
  box.style.cssText = 'max-width:520px;width:94vw;max-height:84vh;overflow:auto';
  const h = document.createElement('h2');
  h.textContent = L('دوائر الأرقام', 'Number circles');
  const note = document.createElement('p');
  note.className = 'dialog-sub';
  note.textContent = L('اختاري الشكل، وبعدها اكتبي الرقم من اللوحة — الشكل والنص مجموعة واحدة.', 'Pick a shape, then type the number in the panel — shape and text are one group.');
  const grid = document.createElement('div');
  grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(78px,1fr));gap:8px';
  NUM_SHAPES.forEach(([id, ar, en]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.title = L(ar, en);
    b.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:4px;padding:6px;border:1px solid #e3dcf5;border-radius:10px;background:#fff;cursor:pointer;font-size:11px;color:#1f2937';
    const pic = document.createElement('span');
    pic.style.cssText = 'width:44px;height:44px;display:block';
    pic.innerHTML = numShapeSvg(id).replace('width="100" height="100"', 'width="44" height="44"');
    const label = document.createElement('span');
    label.textContent = L(ar, en);
    b.append(pic, label);
    b.addEventListener('click', () => { back.remove(); insertNumberCircle(id); });
    grid.appendChild(b);
  });
  const close = document.createElement('button');
  close.className = 'btn';
  close.textContent = t('close');
  close.style.marginTop = '10px';
  close.addEventListener('click', () => back.remove());
  back.addEventListener('click', (e) => { if (e.target === back) back.remove(); });
  box.append(h, note, grid, close);
  back.appendChild(box);
  document.body.appendChild(back);
}

// the insert menu gains the entry too
(function numberCircleEntry() {
  const pop = document.querySelector('#pop-insert');
  if (!pop) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'btn-numcircles';
  btn.innerHTML = '① <span>دوائر الأرقام</span>';
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; });
    numberCircleDialog();
  });
  pop.appendChild(btn);
})();
// ---------- curve tool: drag a point, that part of the line bends ----------
// A line, a rectangle border or any path becomes a set of points with a handle on each
// side. Every segment is a cubic bezier, so dragging one point bends only the two
// segments that touch it, and the shape saves as one fabric.Path.
let curveEdit = null;

function curveStyle(obj) {
  return {
    // a line has no fill of its own (fabric keeps a black default under it) and an open
    // path must never be filled, or the curve closes into a black shape
    fill: obj.type !== 'line' && obj.fill && obj.fill !== 'transparent' ? obj.fill : 'transparent',
    stroke: obj.stroke || '#7c5cbf',
    strokeWidth: Number(obj.strokeWidth) || 2,
    strokeDashArray: obj.strokeDashArray ? obj.strokeDashArray.slice() : null,
    strokeLineCap: obj.strokeLineCap || 'round',
    strokeLineJoin: obj.strokeLineJoin || 'round',
    opacity: obj.opacity == null ? 1 : obj.opacity,
  };
}

function curveAbs(obj, x, y) {
  const p = fabric.util.transformPoint(new fabric.Point(x, y), obj.calcTransformMatrix());
  return { x: p.x, y: p.y };
}

function curveNode(pt) {
  return { x: pt.x, y: pt.y, ix: pt.x, iy: pt.y, ox: pt.x, oy: pt.y };
}

function curveNodesFromObject(obj) {
  const nodes = [];
  let closed = false;
  const push = (pt) => { const n = curveNode(pt); nodes.push(n); return n; };
  if (obj.type === 'path' && Array.isArray(obj.path)) {
    const off = obj.pathOffset || { x: 0, y: 0 };
    const abs = (x, y) => curveAbs(obj, x - off.x, y - off.y);
    let cur = null;
    obj.path.forEach((cmd) => {
      const op = cmd[0];
      const a = cmd.slice(1);
      if (op === 'M') { cur = push(abs(a[0], a[1])); }
      else if (op === 'L') { cur = push(abs(a[0], a[1])); }
      else if (op === 'Q') {
        const c = abs(a[0], a[1]);
        const end = abs(a[2], a[3]);
        if (cur) { cur.ox = cur.x + (2 / 3) * (c.x - cur.x); cur.oy = cur.y + (2 / 3) * (c.y - cur.y); }
        const n = push(end);
        n.ix = end.x + (2 / 3) * (c.x - end.x);
        n.iy = end.y + (2 / 3) * (c.y - end.y);
        cur = n;
      } else if (op === 'C') {
        const c1 = abs(a[0], a[1]);
        const c2 = abs(a[2], a[3]);
        const end = abs(a[4], a[5]);
        if (cur) { cur.ox = c1.x; cur.oy = c1.y; }
        const n = push(end);
        n.ix = c2.x;
        n.iy = c2.y;
        cur = n;
      } else if (op === 'Z') { closed = true; }
    });
  } else if (obj.type === 'line') {
    const w = obj.width / 2;
    const h = obj.height / 2;
    push(curveAbs(obj, (obj.x1 || 0) - (obj.left || 0) - w, (obj.y1 || 0) - (obj.top || 0) - h));
    push(curveAbs(obj, (obj.x2 || 0) - (obj.left || 0) - w, (obj.y2 || 0) - (obj.top || 0) - h));
  } else if (obj.type === 'rect') {
    const w = obj.width / 2;
    const h = obj.height / 2;
    [[-w, -h], [w, -h], [w, h], [-w, h]].forEach(([x, y]) => push(curveAbs(obj, x, y)));
    closed = true;
  } else if (obj.type === 'polygon') {
    const off = obj.pathOffset || { x: 0, y: 0 };
    (obj.points || []).forEach((p) => push(curveAbs(obj, p.x - off.x, p.y - off.y)));
    closed = true;
  }
  if (nodes.length < 2) return null;
  // a segment that is still straight gets its handles spread along it
  const count = closed ? nodes.length : nodes.length - 1;
  for (let i = 0; i < count; i++) {
    const a = nodes[i];
    const b = nodes[(i + 1) % nodes.length];
    if (a.ox === a.x && a.oy === a.y) {
      a.ox = a.x + (b.x - a.x) / 3;
      a.oy = a.y + (b.y - a.y) / 3;
    }
    if (b.ix === b.x && b.iy === b.y) {
      b.ix = b.x - (b.x - a.x) / 3;
      b.iy = b.y - (b.y - a.y) / 3;
    }
  }
  return { nodes, closed };
}

function curvePathD(nodes, closed) {
  const n = nodes.length;
  const at = (i) => nodes[((i % n) + n) % n];
  let d = 'M ' + at(0).x + ' ' + at(0).y;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = at(i);
    const b = at(i + 1);
    d += ' C ' + a.ox + ' ' + a.oy + ' ' + b.ix + ' ' + b.iy + ' ' + b.x + ' ' + b.y;
  }
  if (closed) d += ' Z';
  return d;
}

// The path is built in page coordinates and then placed by the centre fabric itself
// measured for it, so a curve that bulges past its points still lands in the right place.
function curveCenteredPath(nodes, closed, style, name) {
  const path = new fabric.Path(curvePathD(nodes, closed), Object.assign({}, style, {
    name: name || 'منحنى',
  }));
  const off = path.pathOffset || { x: 0, y: 0 };
  const xs = nodes.map((p) => p.x);
  const ys = nodes.map((p) => p.y);
  const cx = off.x || (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = off.y || (Math.min(...ys) + Math.max(...ys)) / 2;
  path.set({ left: cx, top: cy, originX: 'center', originY: 'center' });
  path.setCoords();
  return path;
}

function curveClearOverlay() {
  const st = curveEdit;
  if (!st) return;
  st.handles.forEach((h) => canvas.remove(h));
  if (st.preview) canvas.remove(st.preview);
  st.handles = [];
  st.preview = null;
}

function curveDrawOverlay() {
  const st = curveEdit;
  if (!st) return;
  curveClearOverlay();
  st.preview = curveCenteredPath(st.nodes, st.closed, Object.assign({}, st.style, {
    selectable: false, evented: false, objectCaching: false, hoverCursor: 'crosshair', name: '__curvePreview',
  }), '__curvePreview');
  canvas.add(st.preview);
  const last = st.nodes.length - 1;
  st.nodes.forEach((node, i) => {
    // an open line has no handle before its first point or after its last one
    const sides = [['node', node.x, node.y]];
    if (st.closed || i > 0) sides.push(['in', node.ix, node.iy]);
    if (st.closed || i < last) sides.push(['out', node.ox, node.oy]);
    sides.forEach(([kind, x, y]) => {
      const isNode = kind === 'node';
      const dot = new fabric.Circle({
        left: x, top: y, originX: 'center', originY: 'center',
        radius: isNode ? 7 : 5, fill: isNode ? '#ffffff' : '#d9c9f5', stroke: '#7c5cbf',
        strokeWidth: isNode ? 2.5 : 1.5, selectable: true, evented: true, hasControls: false, hasBorders: false,
        name: '__curveHandle', hoverCursor: 'grab',
      });
      dot._curveKind = kind;
      dot._curveIndex = i;
      st.handles.push(dot);
      canvas.add(dot);
    });
  });
  canvas.requestRenderAll();
  syncCropBar();
}

function curveRedrawPreview() {
  const st = curveEdit;
  if (!st) return;
  if (st.preview) canvas.remove(st.preview);
  st.preview = curveCenteredPath(st.nodes, st.closed, Object.assign({}, st.style, {
    selectable: false, evented: false, objectCaching: false, name: '__curvePreview',
  }), '__curvePreview');
  canvas.add(st.preview);
  if (st.handles.length) st.preview.moveTo(canvas.getObjects().indexOf(st.handles[0]));
  canvas.requestRenderAll();
}

function curveSyncHandle(handle) {
  const st = curveEdit;
  if (!st || !handle || handle.name !== '__curveHandle') return;
  const node = st.nodes[handle._curveIndex];
  if (!node) return;
  const x = handle.left;
  const y = handle.top;
  if (handle._curveKind === 'node') {
    const dx = x - node.x;
    const dy = y - node.y;
    node.x = x;
    node.y = y;
    node.ix += dx;
    node.iy += dy;
    node.ox += dx;
    node.oy += dy;
  } else if (handle._curveKind === 'in') {
    node.ix = x;
    node.iy = y;
  } else {
    node.ox = x;
    node.oy = y;
  }
  curveRedrawPreview();
}

function curveNearest(x, y) {
  const st = curveEdit;
  if (!st) return null;
  let best = null;
  const n = st.nodes.length;
  const segs = st.closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = st.nodes[i];
    const b = st.nodes[(i + 1) % n];
    for (let s = 0; s <= 24; s++) {
      const t = s / 24;
      const mt = 1 - t;
      const px = mt * mt * mt * a.x + 3 * mt * mt * t * a.ox + 3 * mt * t * t * b.ix + t * t * t * b.x;
      const py = mt * mt * mt * a.y + 3 * mt * mt * t * a.oy + 3 * mt * t * t * b.iy + t * t * t * b.y;
      const dist = Math.hypot(px - x, py - y);
      if (!best || dist < best.dist) best = { dist, seg: i, t, x: px, y: py };
    }
  }
  return best;
}

function curveAddPoint(x, y) {
  const st = curveEdit;
  const near = curveNearest(x, y);
  if (!st || !near || near.dist > 26) return false;
  const n = st.nodes.length;
  const a = st.nodes[near.seg];
  const b = st.nodes[(near.seg + 1) % n];
  const t = near.t;
  const mt = 1 - t;
  // de Casteljau: the new point sits exactly on the curve, so the shape does not jump
  const p0 = { x: a.x, y: a.y };
  const p1 = { x: a.ox, y: a.oy };
  const p2 = { x: b.ix, y: b.iy };
  const p3 = { x: b.x, y: b.y };
  const q0 = { x: mt * p0.x + t * p1.x, y: mt * p0.y + t * p1.y };
  const q1 = { x: mt * p1.x + t * p2.x, y: mt * p1.y + t * p2.y };
  const q2 = { x: mt * p2.x + t * p3.x, y: mt * p2.y + t * p3.y };
  const r0 = { x: mt * q0.x + t * q1.x, y: mt * q0.y + t * q1.y };
  const r1 = { x: mt * q1.x + t * q2.x, y: mt * q1.y + t * q2.y };
  const mid = { x: mt * r0.x + t * r1.x, y: mt * r0.y + t * r1.y };
  a.ox = q0.x;
  a.oy = q0.y;
  b.ix = q2.x;
  b.iy = q2.y;
  const node = { x: mid.x, y: mid.y, ix: r0.x, iy: r0.y, ox: r1.x, oy: r1.y };
  st.nodes.splice(near.seg + 1, 0, node);
  st.picked = near.seg + 1;
  curveDrawOverlay();
  pushHistory();
  scheduleSave();
  return true;
}

function curveRemovePoint() {
  const st = curveEdit;
  if (!st) return;
  const at = st.picked;
  if (at == null || st.nodes.length <= 2) {
    toast(L('اختاري نقطة الأول (دوسة عليها)، ولازم يفضل نقطتين على الأقل', 'Pick a point first — at least two must stay'), true);
    return;
  }
  st.nodes.splice(at, 1);
  st.picked = null;
  curveDrawOverlay();
  pushHistory();
  scheduleSave();
}

function startCurveEdit(obj) {
  if (!obj) return;
  if (curveEdit) finishCurveEdit(true);
  const got = curveNodesFromObject(obj);
  if (!got) {
    toast(L('الأداة دي بتشتغل على الخطوط وحدود المستطيل والأشكال', 'This works on lines, rectangle borders and shapes'), true);
    return;
  }
  curveEdit = {
    obj, nodes: got.nodes, closed: got.closed, style: curveStyle(obj),
    preview: null, handles: [], dragging: null, picked: null,
  };
  obj.set({ visible: false, selectable: false, evented: false });
  canvas.selection = false;
  canvas.discardActiveObject();
  curveDrawOverlay();
  setTool('select');
  curveBar(true);
  toast(L('اسحبي أي نقطة عشان تقوّسي الجزء اللي عندها، ودوسي على الخط عشان تزيدي نقطة', 'Drag a point to bend that part, click the line to add a point'));
  syncProps();
}

function finishCurveEdit(cancel) {
  const st = curveEdit;
  if (!st) return;
  curveClearOverlay();
  curveEdit = null;
  curveBar(false);
  canvas.selection = true;
  const obj = st.obj;
  if (cancel || !obj || !obj.canvas) {
    if (obj && obj.canvas) { obj.set({ visible: true, selectable: true, evented: true }); }
    canvas.requestRenderAll();
    syncProps();
    return;
  }
  const made = curveCenteredPath(st.nodes, st.closed, st.style, obj.name || 'منحنى');
  made.set({ angle: 0 });
  const idx = canvas.getObjects().indexOf(obj);
  canvas.remove(obj);
  canvas.add(made);
  if (idx >= 0) made.moveTo(Math.min(idx, canvas.getObjects().length - 1));
  made.setCoords();
  canvas.setActiveObject(made);
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncLayers();
  syncProps();
  toast(L('اتحفظ المنحنى', 'The curve is saved'));
}

// While the points are being dragged the panel is empty (nothing is selected), so the
// way out lives in a small bar of its own.
let curveBarEl = null;

function curveBar(show) {
  if (!curveBarEl) {
    const bar = document.createElement('div');
    bar.className = 'crop-bar curve-bar';
    bar.hidden = true;
    const hint = document.createElement('span');
    hint.className = 'crop-bar-hint';
    hint.textContent = 'اسحبي أي نقطة عشان تقوّسي الجزء اللي عندها، ودوسي على الخط عشان تزيدي نقطة';
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'btn btn-ghost';
    add.textContent = 'حذف النقطة المختارة';
    add.addEventListener('click', () => curveRemovePoint());
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'btn btn-primary';
    ok.textContent = 'تم';
    ok.addEventListener('click', () => finishCurveEdit(false));
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn btn-ghost';
    cancel.textContent = 'إلغاء';
    cancel.addEventListener('click', () => finishCurveEdit(true));
    bar.append(hint, add, ok, cancel);
    document.body.appendChild(bar);
    curveBarEl = bar;
  }
  curveBarEl.hidden = !show;
}

function curveRow(panel, obj) {
  if (!obj || obj.name === '__crop' || obj._master) return;
  const wrap = document.createElement('div');
  wrap.className = 'prop-btns';
  const editable = ['line', 'rect', 'path', 'polygon'].includes(obj.type);
  if (!editable) return;
  wrap.appendChild(miniBtn(L('تعديل المنحنى', 'Curve tool'), () => startCurveEdit(obj), false,
    L('نقاط تسحبها فتتقوّس', 'Drag points to bend the line')));
  panel.appendChild(propRow(L('منحنى', 'Curve'), wrap));
}

// canvas wiring for the curve overlay (the canvas is made later, in the editor's own boot)
function bindCurveEvents() {
  canvas.on('mouse:down', (opt) => {
    if (!curveEdit) return;
    const target = opt.target;
    if (target && target.name === '__curveHandle') {
      if (target._curveKind === 'node') curveEdit.picked = target._curveIndex;
      return;
    }
    if (target === curveEdit.preview || !target) {
      const pointer = canvas.getPointer(opt.e);
      if (!curveAddPoint(pointer.x, pointer.y)) curveEdit.picked = null;
    }
  });

  // the handle is a normal fabric object: dragging it moves it, and the line follows
  canvas.on('object:moving', (opt) => {
    if (!curveEdit || !opt.target || opt.target.name !== '__curveHandle') return;
    curveSyncHandle(opt.target);
  });

  canvas.on('object:modified', (opt) => {
    if (!curveEdit || !opt.target || opt.target.name !== '__curveHandle') return;
    curveSyncHandle(opt.target);
    curveDrawOverlay();
    pushHistory();
    scheduleSave();
  });
}

// the crop frame's angle follows the frame while it is turned
function bindCropRotateEvents() {
  canvas.on('object:rotating', (opt) => {
    if (!cropState || opt.target !== cropState.box) return;
    if (cropRotBar) cropRotBar.input.value = String(Math.round(cropState.box.angle || 0));
  });
}

// wait for the editor to make its canvas, then wire the new tools to it
(function bindWhenReady() {
  const bind = () => {
    if (!window.__canvas) return false;
    bindCurveEvents();
    bindCropRotateEvents();
    return true;
  };
  if (bind()) return;
  const tick = setInterval(() => { if (bind()) clearInterval(tick); }, 150);
})();

// ---------- turning the crop frame ----------
// A cut can be made at an angle: the frame turns, and the mask is drawn with the same
// shape and the same angle instead of a box around it.
let cropRotBar = null;

(function cropRotationBar() {
  const bar = document.querySelector('#crop-bar');
  if (!bar) return;
  const wrap = document.createElement('span');
  wrap.className = 'crop-rot';
  const label = document.createElement('span');
  label.className = 'crop-rot-label';
  label.textContent = 'الدوران';
  const input = document.createElement('input');
  input.type = 'number';
  input.min = '-180';
  input.max = '180';
  input.step = '1';
  input.value = '0';
  input.className = 'crop-rot-input';
  input.setAttribute('aria-label', 'زاوية الإطار');
  const turn = (delta) => {
    if (!cropState) return;
    const next = ((Number(cropState.box.angle) || 0) + delta);
    setCropAngle(next);
  };
  const left = document.createElement('button');
  left.type = 'button';
  left.className = 'mini-btn';
  left.textContent = '⟲';
  left.title = 'لف ١٥ درجة';
  left.addEventListener('click', () => turn(-15));
  const right = document.createElement('button');
  right.type = 'button';
  right.className = 'mini-btn';
  right.textContent = '⟳';
  right.title = 'لف ١٥ درجة';
  right.addEventListener('click', () => turn(15));
  input.addEventListener('input', () => {
    if (cropState) setCropAngle(Number(input.value) || 0);
  });
  wrap.append(label, left, input, right);
  bar.insertBefore(wrap, bar.querySelector('#crop-ok'));
  wrap.hidden = true;
  cropRotBar = { wrap, input };
})();

function setCropAngle(angle) {
  if (!cropState) return;
  const box = cropState.box;
  box.set('angle', angle);
  box.setCoords();
  canvas.requestRenderAll();
  if (cropRotBar) cropRotBar.input.value = String(Math.round(angle));
}


// ---------- about: the licence that travels with the icon set ----------
// The icons are Microsoft's Fluent Emoji 3D (MIT). The licence asks for the copyright line
// and the permission text to travel with a substantial part of the assets, and 1852 icons
// are exactly that, so the whole text lives in the editor, not a single credit line.
const ICON_LICENSE = {
  title: 'MIT License',
  copyright: 'Copyright (c) Microsoft Corporation.',
  url: 'https://github.com/microsoft/fluentui-emoji/blob/main/LICENSE',
  body: `MIT License
Copyright (c) Microsoft Corporation.
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:
The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE`,
};

function aboutDialog() {
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  const box = document.createElement('div');
  box.className = 'dialog about-dialog';
  box.style.cssText = 'max-width:620px;width:94vw;max-height:86vh;overflow:auto';
  const h = document.createElement('h2');
  h.textContent = 'عن المحرر والتراخيص';
  const sub = document.createElement('p');
  sub.className = 'dialog-sub';
  sub.textContent = 'المحرر بيستخدم مكتبة أيقونات مفتوحة. نص الرخصة الكامل تحت، ولينك الرخصة ظاهر.';
  const head = document.createElement('div');
  head.className = 'about-lic-head';
  head.innerHTML = '<b>Microsoft Fluent Emoji 3D</b>'
    + '<span>الأيقونات من Microsoft Fluent Emoji — رخصة MIT</span>'
    + '<span dir="ltr">' + ICON_LICENSE.copyright + '</span>';
  const link = document.createElement('a');
  link.href = ICON_LICENSE.url;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = ICON_LICENSE.url;
  link.className = 'about-lic-link';
  const pre = document.createElement('pre');
  pre.className = 'about-lic-text';
  pre.dir = 'ltr';
  pre.textContent = ICON_LICENSE.body;
  const close = document.createElement('button');
  close.className = 'btn';
  close.textContent = t('close');
  close.style.marginTop = '10px';
  close.addEventListener('click', () => back.remove());
  back.addEventListener('click', (e) => { if (e.target === back) back.remove(); });
  box.append(h, sub, head, link, pre, close);
  back.appendChild(box);
  document.body.appendChild(back);
}

(function aboutButton() {
  const bar = document.querySelector('.editor-toolbar');
  if (!bar) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'icon-btn';
  btn.id = 'btn-about';
  btn.title = 'عن المحرر والتراخيص';
  btn.setAttribute('aria-label', 'عن المحرر والتراخيص');
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><circle cx="12" cy="7.6" r="1.1" fill="currentColor" stroke="none"/></svg>';
  btn.addEventListener('click', aboutDialog);
  const panelBtn = document.querySelector('#btn-panel');
  if (panelBtn && panelBtn.parentNode === bar) panelBtn.insertAdjacentElement('afterend', btn);
  else bar.appendChild(btn);
})();

// ---------- box mode: a packaging shape, its faces, one page per face ----------
// Each packaging type is a list of faces. A face knows its size in centimetres from the
// box dimensions, and every face gets its own page with a frame drawn at that ratio, so
// the design is made on a page that already has the right shape.
const PACK_TYPES = [
  {
    id: 'box', ar: 'علبة كرتون', en: 'Carton box', dims: [20, 28, 8],
    faces: (w, h, d) => [
      ['front', 'الوجه الأمامي', w, h], ['back', 'الوجه الخلفي', w, h],
      ['left', 'الجنب الأيسر', d, h], ['right', 'الجنب الأيمن', d, h],
      ['top', 'الغطاء', w, d], ['bottom', 'القاعدة', w, d],
    ],
  },
  {
    id: 'mailer', ar: 'علبة شحن', en: 'Mailer box', dims: [25, 18, 10],
    faces: (w, h, d) => [
      ['front', 'الوجه الأمامي', w, h], ['back', 'الوجه الخلفي', w, h],
      ['left', 'الجنب الأيسر', d, h], ['right', 'الجنب الأيمن', d, h],
      ['lid', 'الغطاء', w, d], ['flap', 'اللسان', w, 4],
    ],
  },
  {
    id: 'bag', ar: 'كيس ورق', en: 'Paper bag', dims: [22, 30, 10],
    faces: (w, h, d) => [
      ['front', 'الوجه الأمامي', w, h], ['back', 'الوجه الخلفي', w, h],
      ['side', 'الجنب', d, h], ['bottom', 'القاعدة', w, d],
    ],
  },
  {
    id: 'cup', ar: 'كوب', en: 'Cup', dims: [8, 11, 6],
    faces: (w, h, d) => [
      ['wrap', 'الالتفاف', Math.round(Math.PI * w), h],
      ['base', 'القاعدة', d, d],
    ],
  },
  {
    id: 'mug', ar: 'مج', en: 'Mug', dims: [8, 9.5, 8],
    faces: (w, h, d) => [
      ['wrap', 'الالتفاف', 22, h],
      ['handle', 'ناحية المقبض', 6, h],
    ],
  },
  {
    id: 'tube', ar: 'تيوب', en: 'Tube', dims: [5, 15, 5],
    faces: (w, h, d) => [
      ['wrap', 'الالتفاف', Math.round(Math.PI * w), h],
      ['cap', 'الغطاء', d, d],
    ],
  },
  {
    id: 'envelope', ar: 'ظرف', en: 'Envelope', dims: [22, 11, 1],
    faces: (w, h, d) => [
      ['front', 'الوجه الأمامي', w, h], ['back', 'الوجه الخلفي', w, h],
      ['flap', 'اللسان', w, 4],
    ],
  },
  {
    id: 'label', ar: 'ليبل / ستيكر', en: 'Label', dims: [8, 8, 0],
    faces: (w, h) => [['face', 'الوجه', w, h]],
  },
];

function packTypeById(id) {
  return PACK_TYPES.find((row) => row.id === id) || PACK_TYPES[0];
}

function packDialog() {
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  const box = document.createElement('div');
  box.className = 'dialog pack-dialog';
  box.style.cssText = 'max-width:560px;width:94vw;max-height:86vh;overflow:auto';
  const h = document.createElement('h2');
  h.textContent = 'وضع البوكس';
  const sub = document.createElement('p');
  sub.className = 'dialog-sub';
  sub.textContent = 'اختاري نوع التغليف والمقاسات بالسنتيمتر، ولكل وجه صفحة بتصمميها بكل الأدوات.';
  const grid = document.createElement('div');
  grid.className = 'pack-grid';
  const state = { id: PACK_TYPES[0].id };
  const dimWrap = document.createElement('div');
  dimWrap.className = 'pack-dims';
  const dimInputs = {};
  const buildDims = () => {
    dimWrap.innerHTML = '';
    const type = packTypeById(state.id);
    const [w, hh, d] = type.dims;
    [['w', 'العرض', w], ['h', 'الارتفاع', hh], ['d', 'العمق', d]].forEach(([key, label, value]) => {
      const wrap = document.createElement('label');
      wrap.className = 'pack-dim';
      wrap.appendChild(document.createTextNode(label + ' (سم)'));
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '1';
      input.max = '120';
      input.step = '0.5';
      input.value = String(value);
      wrap.appendChild(input);
      dimWrap.appendChild(wrap);
      dimInputs[key] = input;
    });
  };
  PACK_TYPES.forEach((type) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pack-type' + (type.id === state.id ? ' on' : '');
    b.textContent = type.ar;
    b.addEventListener('click', () => {
      state.id = type.id;
      [...grid.children].forEach((x) => x.classList.toggle('on', x === b));
      buildDims();
    });
    grid.appendChild(b);
  });
  buildDims();
  const note = document.createElement('div');
  note.className = 'prop-empty';
  note.textContent = 'كل وجه بياخد صفحة لوحده، والإطار مرسوم بنسبة الوجه عشان التصميم يطلع بالمقاس الصح.';
  const go = document.createElement('button');
  go.className = 'btn btn-primary';
  go.textContent = 'اعملي صفحات الوجوه';
  const cancel = document.createElement('button');
  cancel.className = 'btn btn-ghost';
  cancel.textContent = 'إلغاء';
  cancel.style.marginInlineStart = '8px';
  cancel.addEventListener('click', () => back.remove());
  go.addEventListener('click', async () => {
    const dims = {
      w: Math.max(1, Number(dimInputs.w && dimInputs.w.value) || 10),
      h: Math.max(1, Number(dimInputs.h && dimInputs.h.value) || 10),
      d: Math.max(0, Number(dimInputs.d && dimInputs.d.value) || 0),
    };
    back.remove();
    await createPackPages(state.id, dims);
  });
  back.addEventListener('click', (e) => { if (e.target === back) back.remove(); });
  const actions = document.createElement('div');
  actions.className = 'pack-actions';
  actions.append(go, cancel);
  box.append(h, sub, grid, dimWrap, note, actions);
  back.appendChild(box);
  document.body.appendChild(back);
}

function packFaceFrame(face) {
  const { w, h } = pagePx();
  const [, label, cmW, cmH] = face;
  const ratio = cmW / Math.max(1, cmH);
  let fw = w * 0.72;
  let fh = fw / ratio;
  if (fh > h * 0.72) { fh = h * 0.72; fw = fh * ratio; }
  const left = (w - fw) / 2;
  const top = (h - fh) / 2 + 16;
  const frame = new fabric.Rect({
    left, top, width: fw, height: fh, fill: 'rgba(255,255,255,0.001)',
    stroke: '#b9a7e0', strokeWidth: 1.5, strokeDashArray: [8, 6],
    selectable: false, evented: false, name: '__packFace',
  });
  const caption = new fabric.Textbox(label + ' — ' + cmW + '×' + cmH + ' سم', {
    left: w / 2, top: Math.max(8, top - 34), width: w * 0.8, originX: 'center',
    fontSize: 15, fontFamily: 'Cairo', fill: '#6b5b8f', textAlign: 'center',
    selectable: false, evented: false, name: '__packCaption',
  });
  return { frame, caption, label, cmW, cmH };
}

async function createPackPages(typeId, dims) {
  const type = packTypeById(typeId);
  const faces = type.faces(dims.w, dims.h, dims.d);
  if (!faces.length) return;
  toast('بجهّز صفحات الوجوه…');
  let last = null;
  const made = [];
  try {
    for (const face of faces) {
      const page = await addPage(projectId);
      await loadPage(page);
      const { frame, caption } = packFaceFrame(face);
      canvas.add(frame);
      canvas.add(caption);
      canvas.requestRenderAll();
      made.push({
        pageId: page.id, id: face[0], label: face[1], cmW: face[2], cmH: face[3],
        frame: { left: frame.left, top: frame.top, width: frame.width, height: frame.height },
      });
      last = page;
      await saveNow();
    }
    packRemember({ type: typeId, dims, faces: made });
    pages = await getPageList(projectId);
    if (last) await loadPage(last);
    toast('خلصت ' + faces.length + ' وجوه — كل وجه صفحة');
  } catch (error) {
    console.error(error);
    toast('حصلت مشكلة في تجهيز الصفحات', true);
  }
}

(function packMenuEntry() {
  const pop = document.querySelector('#pop-insert');
  if (!pop) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'btn-pack';
  btn.innerHTML = '📦 <span>وضع البوكس</span>';
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; });
    packDialog();
  });
  pop.appendChild(btn);
})();

// ---------- box mode: the 3D look, the dieline, and the rest of the packaging shelf ----------
// The packaging that was asked for goes well past four shapes: the shelf below is the
// cartons and the paper first, then the containers, then the labels.
PACK_TYPES.push(
  {
    id: 'pizza', ar: 'علبة بيتزا', en: 'Pizza box', dims: [33, 33, 4],
    faces: (w, h, d) => [
      ['top', 'الغطاء', w, h], ['bottom', 'القاعدة', w, h],
      ['front', 'الوجه الأمامي', w, d], ['side', 'الجنب', d, h],
    ],
  },
  {
    id: 'gift', ar: 'صندوق هدية بغطاء', en: 'Gift box with lid', dims: [18, 8, 18],
    faces: (w, h, d) => [
      ['lid', 'الغطاء من فوق', w, d], ['lidSide', 'جنب الغطاء', d, 3],
      ['body', 'جسم الصندوق', w, h], ['bodySide', 'جنب الجسم', d, h],
    ],
  },
  {
    id: 'tin', ar: 'علبة دايرية', en: 'Round tin', dims: [10, 6, 10],
    faces: (w, h, d) => [
      ['lid', 'الغطاء', d, d], ['wrap', 'الالتفاف', Math.round(Math.PI * w), h],
    ],
  },
  {
    id: 'bottle', ar: 'بوتل', en: 'Bottle', dims: [7, 24, 7],
    faces: (w, h, d) => [
      ['wrap', 'الالتفاف', Math.round(Math.PI * w), h],
      ['neck', 'الرقبة', Math.round(Math.PI * 3), 6],
    ],
  },
  {
    id: 'plastic', ar: 'كيس بلاستيك', en: 'Plastic bag', dims: [26, 36, 12],
    faces: (w, h, d) => [
      ['front', 'الوجه الأمامي', w, h], ['back', 'الوجه الخلفي', w, h],
      ['side', 'الجنب', d, h],
    ],
  },
  {
    id: 'sticker', ar: 'ستيكر دايرة', en: 'Round sticker', dims: [6, 6, 0],
    faces: (w, h) => [['face', 'الوجه', w, h]],
  },
  {
    id: 'card', ar: 'كارت', en: 'Card', dims: [9, 5, 0],
    faces: (w, h) => [['front', 'الوجه الأمامي', w, h], ['back', 'الوجه الخلفي', w, h]],
  },
  {
    id: 'tote', ar: 'شنطة قماش', en: 'Tote bag', dims: [34, 38, 10],
    faces: (w, h, d) => [
      ['front', 'الوجه الأمامي', w, h], ['back', 'الوجه الخلفي', w, h],
      ['side', 'الجنب', d, h], ['bottom', 'القاعدة', w, d],
    ],
  },
);

function packStoreKey() {
  return 'gl_pack_' + projectId;
}

function packRemember(rec) {
  try { localStorage.setItem(packStoreKey(), JSON.stringify(rec)); } catch (error) { /* a full device: the record is a convenience */ }
}

function packRecord() {
  try {
    const raw = localStorage.getItem(packStoreKey());
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    return null;
  }
}

// One face page as a picture. The dashed frame and its caption are guides for the
// designer, so they are left out of the picture that goes on the box.
async function packFaceImage(page, face) {
  let row = page;
  if (!row.json && !row.background) row = (await getFullPage(row.id)) || row;
  const data = row.json ? await hydrateAssets(JSON.parse(row.json)) : { objects: [] };
  data.objects = (data.objects || []).filter((o) => !String(o.name || '').startsWith('__pack'));
  const off = new fabric.StaticCanvas(null, { width: pagePx().w, height: pagePx().h, backgroundColor: row.bgColor || '#ffffff' });
  const background = await resolveSrc(row.background);
  if (background) {
    await new Promise((resolve) => {
      fabric.Image.fromURL(background, (img) => {
        off.setBackgroundImage(img, () => resolve(), { scaleX: pagePx().w / img.width, scaleY: pagePx().h / img.height });
      }, { crossOrigin: 'anonymous' });
    });
  }
  await new Promise((resolve) => { off.loadFromJSON(data, resolve); });
  off.backgroundColor = row.bgColor || '#ffffff';
  off.renderAll();
  const el = off.getElement();
  const box = face && face.frame;
  if (!box) {
    const url = off.toDataURL({ format: 'png', multiplier: 1 });
    off.dispose();
    return url;
  }
  // only what is inside the dashed frame goes on the box: that is the printed area
  const cut = document.createElement('canvas');
  cut.width = Math.max(1, Math.round(box.width));
  cut.height = Math.max(1, Math.round(box.height));
  const ctx = cut.getContext('2d');
  ctx.drawImage(el, box.left, box.top, box.width, box.height, 0, 0, cut.width, cut.height);
  const url = cut.toDataURL('image/png');
  off.dispose();
  return url;
}

// The three faces the eye sees are drawn as parallelograms: the front, the side and the
// lid, each one carrying the picture of its own page.
function packFaceImages(rec) {
  const jobs = (rec.faces || []).map(async (face) => {
    const page = pages.find((row) => String(row.id) === String(face.pageId));
    if (!page) return null;
    try {
      return [face.id, await packFaceImage(page, face)];
    } catch (error) {
      return null;
    }
  });
  return Promise.all(jobs).then((rows) => {
    const out = {};
    rows.filter(Boolean).forEach(([id, url]) => { out[id] = url; });
    return out;
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

async function drawPack3D(target, rec) {
  const dims = rec.dims || { w: 20, h: 20, d: 8 };
  const images = await packFaceImages(rec);
  const pick = (...keys) => keys.map((k) => images[k]).find(Boolean) || null;
  const frontSrc = pick('front', 'body', 'top', 'wrap', 'face');
  const sideSrc = pick('side', 'right', 'left', 'lidSide', 'bodySide', 'wrap');
  const topSrc = pick('top', 'lid', 'back', 'front', 'face');
  const front = frontSrc ? await loadImage(frontSrc) : null;
  const side = sideSrc ? await loadImage(sideSrc) : null;
  const top = topSrc ? await loadImage(topSrc) : null;
  const unit = Math.min(6.4, 260 / Math.max(dims.w + dims.d, dims.h + dims.d, 1));
  const W = dims.w * unit;
  const H = dims.h * unit;
  const D = Math.max(2, dims.d) * unit;
  const cos = Math.cos(Math.PI / 6);
  const sin = Math.sin(Math.PI / 6);
  const depth = { x: D * cos, y: -D * sin };
  const pad = 26;
  const cv = target;
  const dpr = 3;
  const cssW = W + depth.x + pad * 2;
  const cssH = H + Math.abs(depth.y) + pad * 2;
  cv.width = Math.round(cssW * dpr);
  cv.height = Math.round(cssH * dpr);
  cv.style.width = Math.round(cssW) + 'px';
  cv.style.height = Math.round(cssH) + 'px';
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  const ox = pad;
  const oy = pad + Math.abs(depth.y);

  const path = (ux, uy, vx, vy, px, py) => {
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(px + ux, py + uy);
    ctx.lineTo(px + ux + vx, py + uy + vy);
    ctx.lineTo(px + vx, py + vy);
    ctx.closePath();
  };

  // a soft shadow on the ground, so the box sits on something
  ctx.save();
  ctx.filter = 'blur(12px)';
  ctx.fillStyle = 'rgba(70,45,120,0.22)';
  ctx.beginPath();
  ctx.ellipse(ox + W / 2 + depth.x / 2, oy + H + 4, W * 0.62 + depth.x / 2, 12 + D * 0.12, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  const face = (img, ux, uy, vx, vy, px, py, shade) => {
    ctx.save();
    path(ux, uy, vx, vy, px, py);
    ctx.clip();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(px - 2, py - 2, Math.abs(ux) + Math.abs(vx) + 4, Math.abs(uy) + Math.abs(vy) + 4);
    if (img) {
      ctx.transform(ux / img.width, uy / img.width, vx / img.height, vy / img.height, px, py);
      ctx.drawImage(img, 0, 0);
    }
    ctx.restore();
    // the light: a gradient over the whole face, from the corner nearest the light
    if (shade) {
      ctx.save();
      path(ux, uy, vx, vy, px, py);
      ctx.clip();
      const g = ctx.createLinearGradient(px, py, px + ux + vx, py + uy + vy);
      shade.forEach(([at, color]) => g.addColorStop(at, color));
      ctx.fillStyle = g;
      ctx.fillRect(px - 2, py - 2, Math.abs(ux) + Math.abs(vx) + 4, Math.abs(uy) + Math.abs(vy) + 4);
      ctx.restore();
    }
    // the edge of every face, thin and dark, so the folds read
    ctx.save();
    path(ux, uy, vx, vy, px, py);
    ctx.strokeStyle = 'rgba(45,30,80,0.55)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  };

  // the lid goes back and up, the side to the right, the front covers both where they meet
  face(top, W, 0, depth.x, depth.y, ox, oy, [[0, 'rgba(255,255,255,0.42)'], [1, 'rgba(255,255,255,0.12)']]);
  face(side, depth.x, depth.y, 0, H, ox + W, oy, [[0, 'rgba(40,22,72,0.18)'], [1, 'rgba(40,22,72,0.42)']]);
  face(front, W, 0, 0, H, ox, oy, [[0, 'rgba(255,255,255,0.10)'], [0.55, 'rgba(255,255,255,0)'], [1, 'rgba(40,22,72,0.12)']]);

  // the outside of the box: one thick line around the silhouette
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(ox, oy);
  ctx.lineTo(ox + W, oy);
  ctx.lineTo(ox + W + depth.x, oy + depth.y);
  ctx.lineTo(ox + W + depth.x, oy + depth.y + H);
  ctx.lineTo(ox + W, oy + H);
  ctx.lineTo(ox, oy + H);
  ctx.closePath();
  ctx.strokeStyle = 'rgba(45,30,80,0.85)';
  ctx.lineWidth = 2.2;
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(ox + W, oy);
  ctx.lineTo(ox + W + depth.x, oy + depth.y);
  ctx.stroke();
  ctx.restore();
  return cv.toDataURL('image/png');
}

// A flat print sheet: every face where it belongs, in millimetres, with the outer edge as
// a solid cut line and the shared edges between faces as dashed fold lines.
function packDielineSvg(rec) {
  const dims = rec.dims || { w: 20, h: 20, d: 8 };
  const mm = (cm) => Math.max(1, Math.round(cm * 10));
  const W = mm(dims.w);
  const H = mm(dims.h);
  const D = Math.max(2, mm(dims.d));
  const faces = rec.faces || [];
  const NAMES = { front: 'أمامي', back: 'خلفي', left: 'جنب أيسر', right: 'جنب أيمن', top: 'غطاء', bottom: 'قاعدة', lid: 'غطاء', side: 'جنب', wrap: 'التفاف', base: 'قاعدة', face: 'وجه', flap: 'لسان', body: 'جسم' };
  const label = (id, fallback) => {
    const face = faces.find((f) => f.id === id);
    const ar = NAMES[id] || fallback;
    return face ? (ar + ' ' + Math.round(face.cmW * 10) + ' × ' + Math.round(face.cmH * 10) + ' مم') : fallback;
  };
  const parts = [];
  const cut = (d) => '<path d="' + d + '" fill="none" stroke="#000" stroke-width="0.4"/>';
  const fold = (x1, y1, x2, y2) => '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="#000" stroke-width="0.35" stroke-dasharray="4 2"/>';
  const mark = (x, y, text) => '<text x="' + x + '" y="' + y + '" font-family="Cairo, Tahoma, sans-serif" font-size="6" fill="#111" text-anchor="middle">' + text + '</text>';
  let width = 0;
  let height = 0;
  if (rec.type === 'box' || rec.type === 'mailer') {
    // the cross: side, front, side, back in one row, lid above the front and base below it
    width = D * 2 + W * 2;
    height = H + D * 2;
    // one outline around the whole cross, so the back panel is part of the sheet
    const outline = 'M ' + D + ' 0 L ' + (D + W) + ' 0 L ' + (D + W) + ' ' + D
      + ' L ' + (D * 2 + W * 2) + ' ' + D + ' L ' + (D * 2 + W * 2) + ' ' + (D + H)
      + ' L ' + (D + W) + ' ' + (D + H) + ' L ' + (D + W) + ' ' + (D * 2 + H)
      + ' L ' + D + ' ' + (D * 2 + H) + ' L ' + D + ' ' + (D + H)
      + ' L 0 ' + (D + H) + ' L 0 ' + D + ' L ' + D + ' ' + D + ' Z';
    parts.push(cut(outline));
    parts.push(fold(D, D, D, D + H));
    parts.push(fold(D + W, D, D + W, D + H));
    parts.push(fold(D * 2 + W, D, D * 2 + W, D + H));
    parts.push(fold(D, D, D + W, D));
    parts.push(fold(D, D + H, D + W, D + H));
    parts.push(mark(D / 2, D + H / 2, label('left', 'LEFT')));
    parts.push(mark(D + W / 2, D + H / 2, label('front', 'FRONT')));
    parts.push(mark(D + W + D / 2, D + H / 2, label('right', 'RIGHT')));
    parts.push(mark(D * 2 + W + W / 2, D + H / 2, label('back', 'BACK')));
    parts.push(mark(D + W / 2, D / 2, label('top', 'LID')));
    parts.push(mark(D + W / 2, D + H + D / 2, label('bottom', 'BASE')));
  } else {
    // anything else: the faces in a row, a cut around the row and a fold between faces
    const gap = 0;
    let x = 0;
    let maxH = 0;
    faces.forEach((face) => {
      const w = mm(face.cmW);
      const h = mm(face.cmH);
      parts.push('<rect x="' + x + '" y="0" width="' + w + '" height="' + h + '" fill="none" stroke="#000" stroke-width="0.4"/>');
      parts.push(mark(x + w / 2, h / 2, face.id.toUpperCase() + ' ' + face.cmW + 'x' + face.cmH));
      if (x > 0) parts.push(fold(x, 0, x, h));
      x += w + gap;
      maxH = Math.max(maxH, h);
    });
    width = Math.max(1, x);
    height = Math.max(1, maxH);
  }
  const margin = 10;
  const totalW = Math.round(width + margin * 2);
  const totalH = Math.round(height + margin * 2 + 10);
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + totalW + 'mm" height="' + totalH + 'mm" viewBox="0 0 ' + totalW + ' ' + totalH + '">'
    + '<rect width="100%" height="100%" fill="#fff"/>'
    + '<g transform="translate(' + margin + ',' + (margin + 8) + ')">' + parts.join('') + '</g>'
    + '<text x="' + margin + '" y="' + (margin + 2) + '" font-family="Helvetica, Arial, sans-serif" font-size="5" fill="#000">خط متصل = قص · خط متقطع = ثني · المقاسات بالمليمتر</text>'
    + '</svg>';
}

// The print sheet drawn straight on a canvas for the PDF: the browser shapes the Arabic
// labels here, where an SVG turned into a picture loses its font and the letters break up.
function packDielineCanvas(rec, scale) {
  const dims = rec.dims || { w: 20, h: 20, d: 8 };
  const k = scale || 3.2;
  const W = Math.max(1, dims.w) * 10 * k;
  const H = Math.max(1, dims.h) * 10 * k;
  const D = Math.max(2, dims.d) * 10 * k;
  const faces = rec.faces || [];
  const NAMES = { front: 'أمامي', back: 'خلفي', left: 'جنب أيسر', right: 'جنب أيمن', top: 'غطاء', bottom: 'قاعدة', lid: 'غطاء', side: 'جنب', wrap: 'التفاف', base: 'قاعدة', face: 'وجه', flap: 'لسان', body: 'جسم' };
  const isCross = rec.type === 'box' || rec.type === 'mailer';
  const pad = 14 * k;
  const width = isCross ? D * 2 + W * 2 : faces.reduce((acc, f) => acc + f.cmW * 10 * k, 0);
  const height = isCross ? H + D * 2 : Math.max(...faces.map((f) => f.cmH * 10 * k), 1);
  const cv = document.createElement('canvas');
  const dpr = 2;
  cv.width = Math.round((width + pad * 2) * dpr);
  cv.height = Math.round((height + pad * 2 + 16 * k) * dpr);
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.translate(pad, pad + 12 * k);
  ctx.strokeStyle = '#000000';
  ctx.lineJoin = 'round';
  const foldLine = (x1, y1, x2, y2) => {
    ctx.save();
    ctx.setLineDash([5 * k, 3 * k]);
    ctx.lineWidth = Math.max(0.6, 0.35 * k);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.restore();
  };
  const label = (x, y, title, size) => {
    ctx.save();
    ctx.fillStyle = '#111111';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.direction = 'rtl';
    ctx.font = '700 ' + Math.round(8 * k) + 'px Cairo, Tahoma, sans-serif';
    ctx.fillText(title, x, y - (size ? 4 * k : 0));
    if (size) {
      ctx.fillStyle = '#333333';
      ctx.font = '600 ' + Math.round(6.4 * k) + 'px Cairo, Tahoma, sans-serif';
      ctx.fillText(size, x, y + 6 * k);
    }
    ctx.restore();
  };
  const faceName = (id) => {
    const face = faces.find((f) => f.id === id);
    return face ? (NAMES[id] || id) : '';
  };
  const faceSize = (id) => {
    const face = faces.find((f) => f.id === id);
    if (!face) return '';
    return (Math.round(face.cmW * 10) + ' × ' + Math.round(face.cmH * 10) + ' مم');
  };
  if (isCross) {
    ctx.lineWidth = Math.max(1, 0.45 * k);
    ctx.beginPath();
    ctx.moveTo(D, 0);
    ctx.lineTo(D + W, 0);
    ctx.lineTo(D + W, D);
    ctx.lineTo(D * 2 + W * 2, D);
    ctx.lineTo(D * 2 + W * 2, D + H);
    ctx.lineTo(D + W, D + H);
    ctx.lineTo(D + W, D * 2 + H);
    ctx.lineTo(D, D * 2 + H);
    ctx.lineTo(D, D + H);
    ctx.lineTo(0, D + H);
    ctx.lineTo(0, D);
    ctx.lineTo(D, D);
    ctx.closePath();
    ctx.stroke();
    foldLine(D, D, D, D + H);
    foldLine(D + W, D, D + W, D + H);
    foldLine(D * 2 + W, D, D * 2 + W, D + H);
    foldLine(D, D, D + W, D);
    foldLine(D, D + H, D + W, D + H);
    label(D / 2, D + H / 2, faceName('left'), faceSize('left'));
    label(D + W / 2, D + H / 2, faceName('front'), faceSize('front'));
    label(D + W + D / 2, D + H / 2, faceName('right'), faceSize('right'));
    label(D * 2 + W + W / 2, D + H / 2, faceName('back'), faceSize('back'));
    label(D + W / 2, D / 2, faceName('top'), faceSize('top'));
    label(D + W / 2, D + H + D / 2, faceName('bottom'), faceSize('bottom'));
  } else {
    let x = 0;
    faces.forEach((face) => {
      const w = face.cmW * 10 * k;
      const h = face.cmH * 10 * k;
      ctx.lineWidth = Math.max(1, 0.45 * k);
      ctx.strokeRect(x, 0, w, h);
      label(x + w / 2, h / 2, NAMES[face.id] || face.id, Math.round(face.cmW * 10) + ' × ' + Math.round(face.cmH * 10) + ' مم');
      if (x > 0) foldLine(x, 0, x, h);
      x += w;
    });
  }
  ctx.save();
  ctx.fillStyle = '#000000';
  ctx.font = '700 ' + Math.round(6.5 * k) + 'px Cairo, Tahoma, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.direction = 'rtl';
  ctx.fillText('خط متصل = قص · خط متقطع = ثني · المقاسات بالمليمتر', width, -8 * k);
  ctx.restore();
  return cv;
}

// The print sheet and the box in one PDF: page one is the box as it will look, page two
// is the flat sheet with the cut and fold lines.
// A line of Arabic as a small picture: the PDF writer lays text out left to right and
// does not join Arabic letters, so a heading goes in as an image instead of as text.
function arabicLabelImage(text, size, color) {
  const px = size || 40;
  const cv = document.createElement('canvas');
  const ctx0 = cv.getContext('2d');
  ctx0.font = '700 ' + px + 'px Cairo, Tahoma, sans-serif';
  const w = Math.ceil(ctx0.measureText(text).width) + px;
  cv.width = w;
  cv.height = Math.round(px * 1.6);
  const ctx = cv.getContext('2d');
  ctx.font = '700 ' + px + 'px Cairo, Tahoma, sans-serif';
  ctx.fillStyle = color || '#111111';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.direction = 'rtl';
  ctx.fillText(text, w / 2, cv.height / 2);
  return { url: cv.toDataURL('image/png'), w: w, h: cv.height };
}

async function packPdf(rec, cv) {
  if (!window.jspdf) {
    try { await loadScriptOnce('jspdf.umd.min.js'); } catch (error) { toast('مقدرتش أحمّل مصدّر PDF', true); return; }
  }
  const { jsPDF } = window.jspdf || {};
  if (!jsPDF) { toast('مقدرتش أحمّل مصدّر PDF', true); return; }
  const shot = cv && cv.width ? cv.toDataURL('image/png') : await drawPack3D(document.createElement('canvas'), rec);
  try { await document.fonts.load('700 24px Cairo'); await document.fonts.ready; } catch (error) { /* a fallback font still shapes Arabic */ }
  const flatCv = packDielineCanvas(rec, 3.2);
  const flat = { url: flatCv.toDataURL('image/png'), w: flatCv.width, h: flatCv.height };
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const fit = (w, h, maxW, maxH) => {
    const k = Math.min(maxW / w, maxH / h);
    return { w: w * k, h: h * k };
  };
  const shotImg = await loadImage(shot);
  const first = fit(shotImg.width, shotImg.height, pageW - 30, pageH - 50);
  const headOne = arabicLabelImage('معاينة البوكس', 44);
  doc.addImage(headOne.url, 'PNG', pageW - 15 - (headOne.w / headOne.h) * 9, 12, (headOne.w / headOne.h) * 9, 9);
  doc.addImage(shot, 'PNG', (pageW - first.w) / 2, 26, first.w, first.h);

  doc.addPage();
  const headTwo = arabicLabelImage('ورقة الطباعة — خطوط القص والثني', 44);
  doc.addImage(headTwo.url, 'PNG', pageW - 15 - (headTwo.w / headTwo.h) * 9, 12, (headTwo.w / headTwo.h) * 9, 9);
  if (flat) {
    const second = fit(flat.w, flat.h, pageW - 24, pageH - 44);
    doc.addImage(flat.url, 'PNG', (pageW - second.w) / 2, 26, second.w, second.h);
  } else {
    doc.setFontSize(10);
    doc.text('The flat sheet could not be drawn on this device.', 15, 30);
  }
  doc.save(safeName() + '-box.pdf');
}

function packPreviewDialog() {
  const rec = packRecord();
  if (!rec || !rec.faces || !rec.faces.length) {
    toast('مفيش بوكس متسجل في المشروع ده — اعملي صفحات الوجوه الأول', true);
    return;
  }
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  const box = document.createElement('div');
  box.className = 'dialog pack-preview-dialog';
  box.style.cssText = 'max-width:640px;width:94vw;max-height:88vh;overflow:auto';
  const h = document.createElement('h2');
  h.textContent = 'معاينة البوكس 3D';
  const sub = document.createElement('p');
  sub.className = 'dialog-sub';
  const type = packTypeById(rec.type);
  sub.textContent = type.ar + ' — ' + rec.dims.w + '×' + rec.dims.h + (rec.dims.d ? '×' + rec.dims.d : '') + ' سم، ' + rec.faces.length + ' وجوه.';
  const cv = document.createElement('canvas');
  cv.className = 'pack-3d';
  const msg = document.createElement('div');
  msg.className = 'prop-empty';
  msg.textContent = 'بجهّز الصورة…';
  const row = document.createElement('div');
  row.className = 'prop-btns';
  const again = document.createElement('button');
  again.className = 'btn btn-ghost';
  again.textContent = 'تحديث المعاينة';
  const png = document.createElement('button');
  png.className = 'btn btn-primary';
  png.textContent = 'نزّل صورة 3D';
  const svg = document.createElement('button');
  svg.className = 'btn btn-ghost';
  svg.textContent = 'نزّل خطوط القص والثني';
  const pdf = document.createElement('button');
  pdf.className = 'btn btn-primary';
  pdf.textContent = 'نزّل PDF (3D + قص وثني)';
  pdf.addEventListener('click', () => { packPdf(rec, cv).catch(() => toast('التصدير ما كملش', true)); });
  const close = document.createElement('button');
  close.className = 'btn btn-ghost';
  close.textContent = 'إغلاق';
  row.append(again, png, svg, pdf, close);
  close.addEventListener('click', () => back.remove());
  back.addEventListener('click', (e) => { if (e.target === back) back.remove(); });
  const refresh = async () => {
    msg.hidden = false;
    msg.textContent = 'بجهّز الصورة…';
    try {
      await drawPack3D(cv, rec);
      msg.hidden = true;
    } catch (error) {
      console.error(error);
      msg.hidden = false;
      msg.textContent = 'مقدرتش أرسم المعاينة — الصفحات يمكن لسه بتتحمّل. جرّبي «تحديث».';
    }
  };
  again.addEventListener('click', refresh);
  png.addEventListener('click', () => {
    if (!cv.width) { toast('المعاينة لسه مش جاهزة', true); return; }
    download(cv.toDataURL('image/png'), safeName() + '-3d.png');
  });
  svg.addEventListener('click', () => {
    const text = packDielineSvg(rec);
    download('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text), safeName() + '-dieline.svg');
  });
  box.append(h, sub, cv, msg, row);
  back.appendChild(box);
  document.body.appendChild(back);
  refresh();
}

(function packPreviewEntry() {
  const pop = document.querySelector('#pop-insert');
  if (!pop) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'btn-pack-preview';
  btn.innerHTML = '🧊 <span>معاينة البوكس 3D</span>';
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; });
    packPreviewDialog();
  });
  pop.appendChild(btn);
})();

// ---------- brand: ready palettes, the five-colour board, the logo maker ----------
const BRAND_PALETTES = [
  { ar: 'بنفسجي كيان', colors: ['#5b3fa3', '#7c5cbf', '#b9a7e0', '#f2ecfb', '#1f2937'] },
  { ar: 'أزرق هادئ', colors: ['#0f3d5c', '#1f6f8b', '#5fa8c8', '#d9ecf5', '#16232b'] },
  { ar: 'أخضر طبيعي', colors: ['#1f5136', '#2f7a4f', '#6fb98f', '#e3f2e8', '#14231a'] },
  { ar: 'ترابي دافئ', colors: ['#6b3f24', '#a86b3c', '#d9a679', '#f6e9dc', '#2a1c12'] },
  { ar: 'أحمر جريء', colors: ['#7a1020', '#c0263a', '#ef6b73', '#fde3e5', '#2a0d12'] },
  { ar: 'ذهبي فخم', colors: ['#4a3a12', '#a8871f', '#d8b74a', '#fbf3d9', '#221c0c'] },
  { ar: 'رمادي أنيق', colors: ['#22262b', '#4a525c', '#8b95a1', '#e6eaee', '#101317'] },
  { ar: 'وردي ناعم', colors: ['#7a2f52', '#c25f8a', '#e8a3bd', '#fdeaf1', '#2b1119'] },
  { ar: 'سماوي وأبيض', colors: ['#1b6fa8', '#3f9fd4', '#9fd2ec', '#eaf6fc', '#12303f'] },
  { ar: 'برتقالي حيوي', colors: ['#8a3d05', '#d2691e', '#f0a35e', '#fdefe0', '#2a1608'] },
  { ar: 'نيلي وذهبي', colors: ['#1b2a5b', '#3a4f9c', '#c9a227', '#f7f1dc', '#0f1730'] },
  { ar: 'فحمي وتركواز', colors: ['#1d2b2b', '#2f6f6b', '#63b3ad', '#e2f2f1', '#0d1616'] },
];

const LOGO_STYLES = [
  ['plain', 'الاسم فقط', 'Name only'],
  ['rule', 'خط تحته', 'Underline'],
  ['frame', 'إطار حواليه', 'Frame'],
  ['circle', 'دايرة حواليه', 'Circle'],
  ['badge', 'شارة', 'Badge'],
  ['stack', 'سطرين', 'Two lines'],
  ['monogram', 'حرف أول في مربع', 'Monogram'],
  ['tag', 'بطاقة بذيل', 'Tag'],
];

function hexLuma(hex) {
  const got = readColor(hex) || { hex: '#000000' };
  const part = (i) => parseInt(got.hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(part(0)) + 0.7152 * lin(part(1)) + 0.0722 * lin(part(2));
}

function contrastRatio(a, b) {
  const la = hexLuma(a);
  const lb = hexLuma(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

function contrastNote(ink, paper) {
  const ratio = contrastRatio(ink, paper);
  const level = ratio >= 7 ? 'ممتاز' : (ratio >= 4.5 ? 'مقبول' : 'ضعيف');
  return { ratio: Math.round(ratio * 10) / 10, level };
}

// A logo made from the business name: the same words in eight shapes, dropped on the page
// as a group that can be moved, scaled and turned like any other element.
function logoGroup(style, name, color) {
  const text = String(name || '').trim() || 'اسم النشاط';
  const size = 54;
  const ink = color || '#5b3fa3';
  const parts = [];
  const label = new fabric.IText(text, {
    fontFamily: 'Cairo', fontSize: size, fill: ink, originX: 'center', originY: 'center', left: 0, top: 0,
  });
  label.initDimensions();
  const w = Math.max(120, label.width);
  const h = Math.max(60, label.height);
  parts.push(label);
  if (style === 'rule') {
    parts.push(new fabric.Rect({ left: 0, top: h / 2 + 8, width: w + 10, height: 4, fill: ink, originX: 'center', originY: 'center' }));
  } else if (style === 'frame') {
    parts.push(new fabric.Rect({ left: 0, top: 0, width: w + 34, height: h + 26, fill: 'transparent', stroke: ink, strokeWidth: 3, originX: 'center', originY: 'center' }));
  } else if (style === 'circle') {
    parts.push(new fabric.Circle({ left: 0, top: 0, radius: Math.max(w, h) / 2 + 16, fill: 'transparent', stroke: ink, strokeWidth: 3, originX: 'center', originY: 'center' }));
  } else if (style === 'badge') {
    parts.push(new fabric.Circle({ left: 0, top: 0, radius: Math.max(w, h) / 2 + 20, fill: ink, originX: 'center', originY: 'center' }));
    label.set('fill', '#ffffff');
    parts.unshift(parts.pop());
  } else if (style === 'stack') {
    const sub = new fabric.IText('للنشر والتوزيع', {
      fontFamily: 'Cairo', fontSize: 18, fill: ink, originX: 'center', originY: 'center', left: 0, top: h / 2 + 10,
    });
    parts.push(sub);
  } else if (style === 'monogram') {
    const letter = new fabric.IText(text.charAt(0), {
      fontFamily: 'Cairo', fontSize: size * 1.2, fill: '#ffffff', originX: 'center', originY: 'center', left: 0, top: 0,
    });
    const box = new fabric.Rect({ left: 0, top: 0, width: h + 14, height: h + 14, fill: ink, originX: 'center', originY: 'center' });
    const boxGroup = new fabric.Group([box, letter], { left: -(w / 2) - h / 2 - 14, top: 0, originX: 'center', originY: 'center' });
    parts.push(boxGroup);
  } else if (style === 'tag') {
    parts.push(new fabric.Rect({ left: 0, top: 0, width: w + 40, height: h + 24, fill: ink, originX: 'center', originY: 'center', rx: 8, ry: 8 }));
    label.set('fill', '#ffffff');
    parts.unshift(parts.pop());
  }
  const group = new fabric.Group(parts, { originX: 'center', originY: 'center', left: centerPos().cx, top: centerPos().cy, name: 'لوجو' });
  group._logoStyle = style;
  return group;
}

function brandDialog() {
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  const box = document.createElement('div');
  box.className = 'dialog brand-dialog';
  box.style.cssText = 'max-width:600px;width:94vw;max-height:88vh;overflow:auto';
  const h = document.createElement('h2');
  h.textContent = 'الهوية واللوجو';
  const sub = document.createElement('p');
  sub.className = 'dialog-sub';
  sub.textContent = 'اختاري باليتة، اكتبي اسم النشاط، واختاري شكل اللوجو — بينزل على الصفحة كمجموعة تتظبط زي أي عنصر.';
  const state = { palette: BRAND_PALETTES[0], style: 'plain' };

  const palWrap = document.createElement('div');
  palWrap.className = 'brand-palettes';
  BRAND_PALETTES.forEach((pal) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'brand-palette' + (pal === state.palette ? ' on' : '');
    b.title = pal.ar;
    pal.colors.forEach((c) => {
      const dot = document.createElement('i');
      dot.style.background = c;
      b.appendChild(dot);
    });
    b.addEventListener('click', () => {
      state.palette = pal;
      [...palWrap.children].forEach((x) => x.classList.toggle('on', x === b));
      paintBoard();
    });
    palWrap.appendChild(b);
  });

  const board = document.createElement('div');
  board.className = 'brand-board';
  const note = document.createElement('div');
  note.className = 'prop-empty';
  const paintBoard = () => {
    board.innerHTML = '';
    state.palette.colors.forEach((c, i) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'brand-chip';
      chip.style.background = c;
      chip.title = c;
      chip.textContent = c.toUpperCase();
      chip.style.color = hexLuma(c) > 0.5 ? '#1f2937' : '#ffffff';
      chip.addEventListener('click', () => {
        const objs = canvas.getActiveObjects().filter((o) => o.type !== 'image');
        if (!objs.length) { toast('اختاري عنصر الأول عشان اللون يتطبق عليه', true); return; }
        objs.forEach((o) => { o.set('fill', c); o.dirty = true; });
        canvas.requestRenderAll();
        pushHistory();
        scheduleSave();
        const paper = (currentPage && currentPage.bgColor) || '#ffffff';
        const check = contrastNote(c, paper);
        toast('اللون اتطبق — التباين مع خلفية الصفحة ' + check.ratio + ' (' + check.level + ')');
      });
      board.appendChild(chip);
      if (i < state.palette.colors.length - 1) {
        const next = state.palette.colors[i + 1];
        const grad = document.createElement('button');
        grad.type = 'button';
        grad.className = 'brand-grad';
        grad.style.background = 'linear-gradient(90deg,' + c + ',' + next + ')';
        grad.title = 'تدرّج من اللون ده للون اللي بعده';
        grad.addEventListener('click', () => {
          const objs = canvas.getActiveObjects().filter((o) => o.type !== 'image');
          if (!objs.length) { toast('اختاري عنصر الأول', true); return; }
          objs.forEach((o) => {
            o.set('fill', buildGradient({ type: 'linear', angle: 90, stops: [
              { hex: c, alpha: 1, offset: 0 }, { hex: next, alpha: 1, offset: 1 },
            ] }));
            o.dirty = true;
          });
          canvas.requestRenderAll();
          pushHistory();
          scheduleSave();
          toast('التدرّج اتطبق');
        });
        board.appendChild(grad);
      }
    });
    const paper = (currentPage && currentPage.bgColor) || '#ffffff';
    const rows = state.palette.colors.map((c) => {
      const check = contrastNote(c, paper);
      return c.toUpperCase() + ': ' + check.ratio + ' (' + check.level + ')';
    });
    note.textContent = 'التباين مع خلفية الصفحة — ' + rows.join(' · ');
  };

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.placeholder = 'اسم النشاط';
  nameInput.className = 'brand-name';
  const styleWrap = document.createElement('div');
  styleWrap.className = 'brand-styles';
  LOGO_STYLES.forEach(([id, ar]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pack-type' + (id === state.style ? ' on' : '');
    b.textContent = ar;
    b.addEventListener('click', () => {
      state.style = id;
      [...styleWrap.children].forEach((x) => x.classList.toggle('on', x === b));
    });
    styleWrap.appendChild(b);
  });
  const go = document.createElement('button');
  go.className = 'btn btn-primary';
  go.textContent = 'حطّي اللوجو على الصفحة';
  go.addEventListener('click', () => {
    const group = logoGroup(state.style, nameInput.value, state.palette.colors[0]);
    back.remove();
    canvas.add(group);
    setTool('select');
    canvas.setActiveObject(group);
    canvas.requestRenderAll();
    pushHistory();
    scheduleSave();
    syncLayers();
    syncProps();
  });
  const close = document.createElement('button');
  close.className = 'btn btn-ghost';
  close.textContent = 'إغلاق';
  close.style.marginInlineStart = '8px';
  close.addEventListener('click', () => back.remove());
  back.addEventListener('click', (e) => { if (e.target === back) back.remove(); });
  const actions = document.createElement('div');
  actions.className = 'pack-actions';
  actions.append(go, close);
  paintBoard();
  box.append(h, sub, palWrap, board, note, nameInput, styleWrap, actions);
  back.appendChild(box);
  document.body.appendChild(back);
}

// A logo leaves the editor as a file: transparent PNG in four sizes, a white and a black
// version, and an SVG that stays sharp at any size.
async function exportSelection() {
  const objs = canvas.getActiveObjects();
  if (!objs.length) { toast('اختاري اللوجو أو العنصر الأول', true); return; }
  const bounds = objs.reduce((acc, o) => {
    const r = o.getBoundingRect(true, true);
    if (!acc) return { left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height };
    return {
      left: Math.min(acc.left, r.left), top: Math.min(acc.top, r.top),
      right: Math.max(acc.right, r.left + r.width), bottom: Math.max(acc.bottom, r.top + r.height),
    };
  }, null);
  const pad = 12;
  const w = Math.max(1, Math.round(bounds.right - bounds.left + pad * 2));
  const h = Math.max(1, Math.round(bounds.bottom - bounds.top + pad * 2));
  const render = (scale, tint) => {
    const off = new fabric.StaticCanvas(null, { width: w, height: h });
    const clones = [];
    objs.forEach((o) => {
      const c2 = fabric.util.object.clone(o);
      clones.push(c2);
    });
    off.loadFromJSON({ objects: objs.map((o) => o.toObject(['_logoStyle'])) }, () => {
      off.getObjects().forEach((o, i) => {
        o.set({ left: (o.left || 0) - bounds.left + pad, top: (o.top || 0) - bounds.top + pad });
        if (tint) {
          if (typeof o.fill === 'string' && o.fill !== 'transparent') o.set('fill', tint);
          if (o.stroke) o.set('stroke', tint);
        }
        o.setCoords();
      });
      off.renderAll();
    });
    const url = off.toDataURL({ format: 'png', multiplier: scale, left: 0, top: 0, width: w, height: h });
    off.dispose();
    return url;
  };
  // a white or a black copy is the same shape in one flat colour
  const tintOf = (url, color) => new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c2 = document.createElement('canvas');
      c2.width = img.width;
      c2.height = img.height;
      const ctx = c2.getContext('2d');
      ctx.drawImage(img, 0, 0);
      ctx.globalCompositeOperation = 'source-in';
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, c2.width, c2.height);
      resolve(c2.toDataURL('image/png'));
    };
    img.onerror = () => resolve(url);
    img.src = url;
  });
  const base = safeName() + '-logo';
  const main = render(2, null);
  download(render(1, null), base + '-512.png');
  download(main, base + '-1024.png');
  download(render(4, null), base + '-2048.png');
  download(render(8, null), base + '-4096.png');
  download(await tintOf(main, '#ffffff'), base + '-white.png');
  download(await tintOf(main, '#000000'), base + '-black.png');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '">'
    + objs.map((o) => o.toSVG()).join('') + '</svg>';
  download('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg), base + '.svg');
  toast('نزل ' + base + ' بكل المقاسات');
}

(function brandMenuEntry() {
  const pop = document.querySelector('#pop-insert');
  if (!pop) return;
  const brand = document.createElement('button');
  brand.type = 'button';
  brand.id = 'btn-brand';
  brand.innerHTML = '🎨 <span>الهوية واللوجو</span>';
  brand.addEventListener('click', () => {
    document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; });
    brandDialog();
  });
  pop.appendChild(brand);
  const exp = document.createElement('button');
  exp.type = 'button';
  exp.id = 'btn-logo-export';
  exp.innerHTML = '⬇ <span>تصدير اللوجو (PNG/SVG)</span>';
  exp.addEventListener('click', () => {
    document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; });
    exportSelection();
  });
  pop.appendChild(exp);
})();

// ---------- logo tools: merge, mirror, text on a circle, text to a shape, centring ----------
function logoSelection() {
  return canvas.getActiveObjects().filter((o) => o && o.name !== '__crop');
}

function logoMerge() {
  const objs = logoSelection();
  if (objs.length < 2) { toast('اختاري عنصرين أو أكتر الأول', true); return; }
  const idx = Math.min(...objs.map((o) => canvas.getObjects().indexOf(o)));
  const group = new fabric.Group(objs, { name: 'لوجو مدموج' });
  objs.forEach((o) => canvas.remove(o));
  canvas.add(group);
  group.moveTo(Math.max(0, Math.min(idx, canvas.getObjects().length - 1)));
  canvas.setActiveObject(group);
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncLayers();
  syncProps();
  toast('الشكلين بقوا شكل واحد');
}

function logoMirror(axis) {
  const objs = logoSelection();
  if (!objs.length) { toast('اختاري العنصر الأول', true); return; }
  objs.forEach((o) => {
    if (axis === 'x') o.set('flipX', !o.flipX);
    else o.set('flipY', !o.flipY);
    o.setCoords();
  });
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
}

function logoCenter() {
  const objs = logoSelection();
  if (!objs.length) { toast('اختاري العنصر الأول', true); return; }
  const { w, h } = pagePx();
  objs.forEach((o) => {
    const r = o.getBoundingRect(true, true);
    o.set({ left: (Number(o.left) || 0) + (w / 2 - (r.left + r.width / 2)), top: (Number(o.top) || 0) + (h / 2 - (r.top + r.height / 2)) });
    o.setCoords();
  });
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncProps();
  toast('العناصر اتوسّطت في الصفحة');
}

// A text turned into one path per letter: it can then be merged with shapes, cut, or
// stretched, and it prints the same everywhere.
function logoTextToShape() {
  const objs = logoSelection().filter((o) => o.type === 'i-text' || o.type === 'textbox' || o.type === 'text');
  if (!objs.length) { toast('اختاري نص الأول', true); return; }
  const text = objs[0];
  const rect = text.getBoundingRect(true, true);
  const scale = 4;
  const off = new fabric.StaticCanvas(null, {
    width: Math.max(1, Math.round(rect.width * scale)),
    height: Math.max(1, Math.round(rect.height * scale)),
  });
  text.clone((copy) => {
    copy.set({
      left: 0, top: 0, angle: 0, originX: 'left', originY: 'top',
      scaleX: (text.scaleX || 1) * scale, scaleY: (text.scaleY || 1) * scale,
      shadow: null,
    });
    off.add(copy);
    off.renderAll();
    const url = off.toDataURL({ format: 'png', multiplier: 1 });
    off.dispose();
    fabric.Image.fromURL(url, (img) => {
      img.set({
        left: rect.left, top: rect.top, originX: 'left', originY: 'top',
        scaleX: 1 / scale, scaleY: 1 / scale, name: 'نص كشكل',
      });
      img._origSrc = url;
      img._textShape = String(text.text || '');
      const idx = canvas.getObjects().indexOf(text);
      canvas.remove(text);
      canvas.add(img);
      if (idx >= 0) img.moveTo(Math.min(idx, canvas.getObjects().length - 1));
      img.setCoords();
      canvas.setActiveObject(img);
      canvas.requestRenderAll();
      pushHistory();
      scheduleSave();
      syncLayers();
      syncProps();
      toast('النص بقى شكلاً — بيتقص ويتلوّن كصورة، ويتصدّر مع الملف');
    });
  });
}

// Letters set on an arc: each one sits on the circle at its own angle.
function logoCurveText(radius, spread) {
  const objs = logoSelection().filter((o) => o.type === 'i-text' || o.type === 'textbox' || o.type === 'text');
  if (!objs.length) { toast('اختاري النص الأول', true); return; }
  const text = objs[0];
  const chars = String(text.text || '').split('');
  if (chars.length < 2) { toast('النص قصير جداً', true); return; }
  const R = Math.max(40, Number(radius) || 140);
  const total = Math.min(Math.PI * 1.6, Number(spread) || Math.PI * 0.9);
  const step = total / Math.max(1, chars.length - 1);
  const cx = text.getBoundingRect(true, true);
  const centerX = cx.left + cx.width / 2;
  const centerY = cx.top + cx.height / 2;
  const parts = [];
  chars.forEach((ch, i) => {
    if (!ch.trim()) return;
    const a = -total / 2 + step * i - Math.PI / 2;
    const letter = new fabric.IText(ch, {
      fontFamily: text.fontFamily, fontSize: text.fontSize, fontWeight: text.fontWeight,
      fill: text.fill, originX: 'center', originY: 'center',
      left: centerX + Math.cos(a) * R, top: centerY + Math.sin(a) * R,
      angle: (a * 180) / Math.PI + 90,
    });
    parts.push(letter);
  });
  const group = new fabric.Group(parts, { name: 'نص مقوّس' });
  const idx = canvas.getObjects().indexOf(text);
  canvas.remove(text);
  canvas.add(group);
  if (idx >= 0) group.moveTo(Math.min(idx, canvas.getObjects().length - 1));
  canvas.setActiveObject(group);
  canvas.requestRenderAll();
  pushHistory();
  scheduleSave();
  syncLayers();
  syncProps();
  toast('النص اتقوّس على دايرة');
}

// Ready logo layouts: a shape and a name, dropped on the page as one group.
const LOGO_TEMPLATES = [
  { id: 'circleRing', ar: 'دايرة مزدوجة', build: (name, ink) => {
    const t = new fabric.IText(name, { fontFamily: 'Cairo', fontSize: 46, fill: ink, originX: 'center', originY: 'center' });
    t.initDimensions();
    const r = Math.max(t.width, t.height) / 2 + 26;
    return [new fabric.Circle({ radius: r, fill: 'transparent', stroke: ink, strokeWidth: 4, originX: 'center', originY: 'center' }),
      new fabric.Circle({ radius: r - 8, fill: 'transparent', stroke: ink, strokeWidth: 1.5, originX: 'center', originY: 'center' }), t];
  } },
  { id: 'shield', ar: 'درع', build: (name, ink) => {
    const t = new fabric.IText(name, { fontFamily: 'Cairo', fontSize: 40, fill: '#ffffff', originX: 'center', originY: 'center', top: 4 });
    const pts = [{ x: 0, y: -80 }, { x: 62, y: -52 }, { x: 62, y: 18 }, { x: 0, y: 84 }, { x: -62, y: 18 }, { x: -62, y: -52 }];
    return [new fabric.Polygon(pts, { fill: ink, originX: 'center', originY: 'center' }), t];
  } },
  { id: 'ribbon', ar: 'شريط', build: (name, ink) => {
    const t = new fabric.IText(name, { fontFamily: 'Cairo', fontSize: 42, fill: '#ffffff', originX: 'center', originY: 'center' });
    t.initDimensions();
    const w = t.width + 90;
    return [new fabric.Rect({ width: w, height: 76, fill: ink, originX: 'center', originY: 'center', rx: 6, ry: 6 }),
      new fabric.Triangle({ width: 26, height: 76, fill: ink, originX: 'center', originY: 'center', left: -w / 2 - 10, angle: 180 }),
      new fabric.Triangle({ width: 26, height: 76, fill: ink, originX: 'center', originY: 'center', left: w / 2 + 10 }),
      t];
  } },
  { id: 'stackLines', ar: 'اسم وتحته خطين', build: (name, ink) => {
    const t = new fabric.IText(name, { fontFamily: 'Cairo', fontSize: 44, fill: ink, originX: 'center', originY: 'center', top: -12 });
    t.initDimensions();
    return [t,
      new fabric.Rect({ width: t.width + 20, height: 3, fill: ink, originX: 'center', originY: 'center', top: 22 }),
      new fabric.Rect({ width: (t.width + 20) * 0.6, height: 2, fill: ink, originX: 'center', originY: 'center', top: 32 })];
  } },
  { id: 'monogramBox', ar: 'حرف في مربع', build: (name, ink) => {
    const letter = new fabric.IText(String(name || 'ك').charAt(0), { fontFamily: 'Cairo', fontSize: 64, fill: '#ffffff', originX: 'center', originY: 'center', left: -78 });
    return [new fabric.Rect({ width: 96, height: 96, fill: ink, originX: 'center', originY: 'center', left: -78, rx: 14, ry: 14 }), letter,
      new fabric.IText(name, { fontFamily: 'Cairo', fontSize: 34, fill: ink, originX: 'center', originY: 'center', left: 34 })];
  } },
  { id: 'badgeStar', ar: 'نجمة', build: (name, ink) => {
    const pts = maskStarPoints(12, 84, 66);
    return [new fabric.Polygon(pts, { fill: ink, originX: 'center', originY: 'center' }),
      new fabric.IText(name, { fontFamily: 'Cairo', fontSize: 30, fill: '#ffffff', originX: 'center', originY: 'center' })];
  } },
];

function logoTemplateDialog() {
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  const box = document.createElement('div');
  box.className = 'dialog';
  box.style.cssText = 'max-width:520px;width:94vw;max-height:86vh;overflow:auto';
  const h = document.createElement('h2');
  h.textContent = 'قوالب لوجو';
  const sub = document.createElement('p');
  sub.className = 'dialog-sub';
  sub.textContent = 'اختاري القالب، واكتبي الاسم واللون — بينزل كمجموعة واحدة على الصفحة.';
  const name = document.createElement('input');
  name.type = 'text';
  name.className = 'brand-name';
  name.value = 'كيان';
  const grid = document.createElement('div');
  grid.className = 'brand-styles';
  LOGO_TEMPLATES.forEach((tpl) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pack-type';
    b.textContent = tpl.ar;
    b.addEventListener('click', () => {
      const ink = BRAND_PALETTES[0].colors[0];
      const parts = tpl.build(name.value || 'اسم النشاط', ink);
      const group = new fabric.Group(parts, { originX: 'center', originY: 'center', left: centerPos().cx, top: centerPos().cy, name: 'لوجو ' + tpl.ar });
      back.remove();
      canvas.add(group);
      setTool('select');
      canvas.setActiveObject(group);
      canvas.requestRenderAll();
      pushHistory();
      scheduleSave();
      syncLayers();
      syncProps();
    });
    grid.appendChild(b);
  });
  const close = document.createElement('button');
  close.className = 'btn btn-ghost';
  close.textContent = 'إغلاق';
  close.style.marginTop = '10px';
  close.addEventListener('click', () => back.remove());
  back.addEventListener('click', (e) => { if (e.target === back) back.remove(); });
  box.append(h, sub, name, grid, close);
  back.appendChild(box);
  document.body.appendChild(back);
}

function logoToolsDialog() {
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  const box = document.createElement('div');
  box.className = 'dialog';
  box.style.cssText = 'max-width:520px;width:94vw;max-height:86vh;overflow:auto';
  const h = document.createElement('h2');
  h.textContent = 'أدوات اللوجو';
  const sub = document.createElement('p');
  sub.className = 'dialog-sub';
  const count = () => {
    const n = logoSelection().length;
    sub.textContent = n ? ('مختار ' + n + ' عنصر — الأوامر بتتطبق عليهم.') : 'اختاري عنصر أو أكتر من الصفحة الأول، وبعدها ارجعي هنا.';
  };
  const wrap = document.createElement('div');
  wrap.className = 'brand-styles';
  const act = (fn) => {
    back.remove();
    fn();
  };
  [
    ['دمج الأشكال', () => logoMerge()],
    ['مرآة أفقية', () => logoMirror('x')],
    ['مرآة رأسية', () => logoMirror('y')],
    ['تحويل النص لشكل', () => logoTextToShape()],
    ['تقويس النص على دايرة', () => logoCurveText(140, Math.PI * 0.9)],
    ['محاذاة في المركز', () => logoCenter()],
    ['قوالب لوجو', () => logoTemplateDialog()],
  ].forEach(([label, fn]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pack-type';
    b.textContent = label;
    b.addEventListener('click', () => act(fn));
    wrap.appendChild(b);
  });
  const close = document.createElement('button');
  close.className = 'btn btn-ghost';
  close.textContent = 'إغلاق';
  close.style.marginTop = '10px';
  close.addEventListener('click', () => back.remove());
  back.addEventListener('click', (e) => { if (e.target === back) back.remove(); });
  count();
  box.append(h, sub, wrap, close);
  back.appendChild(box);
  document.body.appendChild(back);
}

(function logoMenuEntries() {
  const pop = document.querySelector('#pop-insert');
  if (!pop) return;
  const tools = document.createElement('button');
  tools.type = 'button';
  tools.id = 'btn-logo-tools';
  tools.innerHTML = '✏️ <span>أدوات اللوجو</span>';
  tools.addEventListener('click', () => {
    document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; });
    logoToolsDialog();
  });
  pop.appendChild(tools);
})();

// ---------- the identity sheet: a page that carries the whole brand, and a PDF of it ----------
async function buildIdentityPage(name, palette, style) {
  const page = await addPage(projectId);
  await loadPage(page);
  const { w, h } = pagePx();
  const ink = palette.colors[0];
  const paper = palette.colors[3];
  canvas.backgroundColor = paper;
  const margin = w * 0.09;
  const add = (obj) => { canvas.add(obj); return obj; };

  add(new fabric.Textbox(name || 'الهوية البصرية', {
    left: w / 2, top: margin, width: w - margin * 2, originX: 'center',
    fontSize: 40, fontFamily: 'Cairo', fontWeight: 'bold', fill: ink, textAlign: 'right',
    name: '__idTitle',
  }));
  add(new fabric.Textbox('هوية بصرية — اللوجو والألوان والخطوط', {
    left: w / 2, top: margin + 58, width: w - margin * 2, originX: 'center',
    fontSize: 17, fontFamily: 'Cairo', fill: '#444444', textAlign: 'right', name: '__idSub',
  }));

  // the logo in three sizes
  const logo = logoGroup(style || 'circle', name, ink);
  const sizes = [1, 0.55, 0.34];
  let y = margin + 120;
  sizes.forEach((k, i) => {
    logo.clone((copy) => {
      copy.set({ left: w - margin - 70 * k, top: y + 60 * k, originX: 'center', originY: 'center', scaleX: k, scaleY: k, name: '__idLogo' });
      copy.setCoords();
      canvas.add(copy);
    });
    add(new fabric.Textbox('حجم ' + (i + 1), {
      left: margin, top: y + 40 * k, width: w * 0.35, fontSize: 13, fontFamily: 'Cairo', fill: '#666666',
      textAlign: 'left', name: '__idNote',
    }));
    y += 150 * k + 40;
  });

  // the five colours with their codes
  const swatchTop = Math.max(y, margin + 380);
  add(new fabric.Textbox('الألوان', {
    left: w / 2, top: swatchTop, width: w - margin * 2, originX: 'center', fontSize: 22, fontFamily: 'Cairo',
    fontWeight: 'bold', fill: ink, textAlign: 'right', name: '__idHead',
  }));
  const boxW = (w - margin * 2 - 4 * 10) / 5;
  palette.colors.forEach((color, i) => {
    const x = margin + i * (boxW + 10);
    add(new fabric.Rect({ left: x, top: swatchTop + 40, width: boxW, height: 70, fill: color, stroke: '#d9d0e8', strokeWidth: 1, name: '__idSwatch' }));
    add(new fabric.Textbox(color.toUpperCase(), {
      left: x + boxW / 2, top: swatchTop + 116, width: boxW + 12, originX: 'center', fontSize: 11,
      fontFamily: 'Courier New', fill: '#333333', textAlign: 'center', name: '__idCode',
    }));
    const check = contrastNote(color, paper);
    add(new fabric.Textbox('تباين ' + check.ratio, {
      left: x + boxW / 2, top: swatchTop + 134, width: boxW + 12, originX: 'center', fontSize: 10,
      fontFamily: 'Cairo', fill: '#777777', textAlign: 'center', name: '__idCode',
    }));
  });

  // the fonts
  const fontTop = swatchTop + 190;
  add(new fabric.Textbox('الخطوط', {
    left: w / 2, top: fontTop, width: w - margin * 2, originX: 'center', fontSize: 22, fontFamily: 'Cairo',
    fontWeight: 'bold', fill: ink, textAlign: 'right', name: '__idHead',
  }));
  ['Cairo', 'Amiri', 'Reem Kufi'].forEach((family, i) => {
    add(new fabric.Textbox(name + ' — ' + family, {
      left: w - margin, top: fontTop + 38 + i * 40, width: w - margin * 2, originX: 'right', fontSize: 24,
      fontFamily: family, fill: '#1f2937', textAlign: 'right', name: '__idFont',
    }));
  });

  // a card mock so the brand is seen in use
  const cardTop = fontTop + 178;
  add(new fabric.Rect({
    left: w / 2, top: cardTop, width: w - margin * 2, height: 110, originX: 'center',
    fill: palette.colors[1], strokeWidth: 0, name: '__idCard',
  }));
  add(new fabric.Textbox(name, {
    left: w - margin - 18, top: cardTop + 24, width: w * 0.5, originX: 'right', fontSize: 26,
    fontFamily: 'Cairo', fontWeight: 'bold', fill: '#ffffff', textAlign: 'right', name: '__idCardText',
  }));
  add(new fabric.Textbox('للنشر والتوزيع', {
    left: w - margin - 18, top: cardTop + 62, width: w * 0.5, originX: 'right', fontSize: 14,
    fontFamily: 'Cairo', fill: '#f2ecfb', textAlign: 'right', name: '__idCardText',
  }));
  add(new fabric.Textbox('صفحة الهوية — كل الألوان بالأكواد والخطوط والأحجام', {
    left: w / 2, top: h - 26, width: w - margin * 2, originX: 'center', fontSize: 11,
    fontFamily: 'Cairo', fill: '#888888', textAlign: 'center', name: '__idFoot',
  }));

  canvas.requestRenderAll();
  await saveNow();
  syncLayers();
  syncProps();
  return page;
}

async function identityPagePdf() {
  await saveNow();
  if (!window.jspdf) {
    try { await loadScriptOnce('jspdf.umd.min.js'); } catch (error) { toast('مقصدتش أحمّل مصدّر PDF', true); return; }
  }
  const { jsPDF } = window.jspdf || {};
  if (!jsPDF) { toast('مقدرتش أحمّل مصدّر PDF', true); return; }
  const url = await renderPageDataUrl(currentPage, 'jpg', 0.95, 3);
  const wMm = project.widthMm;
  const hMm = project.heightMm;
  const doc = new jsPDF({ orientation: wMm > hMm ? 'landscape' : 'portrait', unit: 'mm', format: [wMm, hMm] });
  doc.addImage(url, 'JPEG', 0, 0, wMm, hMm);
  doc.save(safeName() + '-identity.pdf');
  toast('صفحة الهوية نزلت PDF');
}

function identityDialog() {
  const back = document.createElement('div');
  back.className = 'dialog-backdrop';
  const box = document.createElement('div');
  box.className = 'dialog';
  box.style.cssText = 'max-width:560px;width:94vw;max-height:86vh;overflow:auto';
  const h = document.createElement('h2');
  h.textContent = 'صفحة الهوية';
  const sub = document.createElement('p');
  sub.className = 'dialog-sub';
  sub.textContent = 'صفحة كاملة فيها اللوجو بثلاث أحجام، والألوان بأكوادها، والخطوط، ومثال كارت — وتنزل PDF.';
  const name = document.createElement('input');
  name.type = 'text';
  name.className = 'brand-name';
  name.value = 'كيان';
  const palWrap = document.createElement('div');
  palWrap.className = 'brand-palettes';
  let picked = BRAND_PALETTES[0];
  BRAND_PALETTES.forEach((pal) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'brand-palette' + (pal === picked ? ' on' : '');
    b.title = pal.ar;
    pal.colors.forEach((c) => { const dot = document.createElement('i'); dot.style.background = c; b.appendChild(dot); });
    b.addEventListener('click', () => {
      picked = pal;
      [...palWrap.children].forEach((x) => x.classList.toggle('on', x === b));
    });
    palWrap.appendChild(b);
  });
  const styleWrap = document.createElement('div');
  styleWrap.className = 'brand-styles';
  let style = 'circle';
  LOGO_STYLES.forEach(([id, ar]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pack-type' + (id === style ? ' on' : '');
    b.textContent = ar;
    b.addEventListener('click', () => {
      style = id;
      [...styleWrap.children].forEach((x) => x.classList.toggle('on', x === b));
    });
    styleWrap.appendChild(b);
  });
  const go = document.createElement('button');
  go.className = 'btn btn-primary';
  go.textContent = 'اعملي الصفحة';
  go.addEventListener('click', async () => {
    back.remove();
    await buildIdentityPage(name.value, picked, style);
    toast('صفحة الهوية جاهزة');
  });
  const pdfBtn = document.createElement('button');
  pdfBtn.className = 'btn btn-ghost';
  pdfBtn.textContent = 'صفحة الهوية PDF';
  pdfBtn.style.marginInlineStart = '8px';
  pdfBtn.addEventListener('click', () => { back.remove(); identityPagePdf().catch(() => toast('التصدير ما كملش', true)); });
  const close = document.createElement('button');
  close.className = 'btn btn-ghost';
  close.textContent = 'إغلاق';
  close.style.marginInlineStart = '8px';
  close.addEventListener('click', () => back.remove());
  back.addEventListener('click', (e) => { if (e.target === back) back.remove(); });
  const actions = document.createElement('div');
  actions.className = 'pack-actions';
  actions.append(go, pdfBtn, close);
  box.append(h, sub, name, palWrap, styleWrap, actions);
  back.appendChild(box);
  document.body.appendChild(back);
}

(function identityMenuEntry() {
  const pop = document.querySelector('#pop-insert');
  if (!pop) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'btn-identity';
  btn.innerHTML = '📄 <span>صفحة الهوية</span>';
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tool-pop').forEach((p) => { p.hidden = true; });
    identityDialog();
  });
  pop.appendChild(btn);
})();
