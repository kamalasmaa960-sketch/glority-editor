// db.js — IndexedDB storage layer. All projects, pages and settings live on the device.
// Stores: projects, folders, pages, assets, settings.

const DB_NAME = 'ebook-studio';
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (!db.objectStoreNames.contains('projects')) {
        db.createObjectStore('projects', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('folders')) {
        db.createObjectStore('folders', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('pages')) {
        const pages = db.createObjectStore('pages', { keyPath: 'id' });
        pages.createIndex('projectId', 'projectId', { unique: false });
      }
      if (!db.objectStoreNames.contains('assets')) {
        const assets = db.createObjectStore('assets', { keyPath: 'id' });
        assets.createIndex('projectId', 'projectId', { unique: false });
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(db, store, mode) {
  return db.transaction(store, mode).objectStore(store);
}

function asPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('transaction aborted'));
  });
}

export function uid(prefix) {
  return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
}

// ---------- Projects ----------

export async function createProject({ name, type, widthMm, heightMm }) {
  const db = await openDB();
  const now = Date.now();
  const project = {
    id: uid('p'),
    name: name || 'مشروع بدون اسم',
    type: type || 'book',
    folderId: null,
    favorite: false,
    createdAt: now,
    updatedAt: now,
    pageCount: 1,
    sizeBytes: 0,
    widthMm,
    heightMm,
    thumb: null,
  };
  const page = {
    id: uid('pg'),
    projectId: project.id,
    index: 0,
    json: null,
    thumb: null,
    updatedAt: now,
  };
  const transaction = db.transaction(['projects', 'pages'], 'readwrite');
  transaction.objectStore('projects').put(project);
  transaction.objectStore('pages').put(page);
  await txDone(transaction);
  return project;
}

export async function getProject(id) {
  const db = await openDB();
  return asPromise(tx(db, 'projects', 'readonly').get(id));
}

export async function listProjects() {
  const db = await openDB();
  const all = await asPromise(tx(db, 'projects', 'readonly').getAll());
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function updateProject(id, patch) {
  const db = await openDB();
  const store = tx(db, 'projects', 'readwrite');
  const project = await asPromise(store.get(id));
  if (!project) return null;
  Object.assign(project, patch, { updatedAt: patch.updatedAt !== undefined ? patch.updatedAt : Date.now() });
  await asPromise(store.put(project));
  return project;
}

export async function duplicateProject(id) {
  const db = await openDB();
  const original = await asPromise(tx(db, 'projects', 'readonly').get(id));
  if (!original) return null;
  const now = Date.now();
  const copy = Object.assign({}, original, {
    id: uid('p'),
    name: original.name + ' (نسخة)',
    createdAt: now,
    updatedAt: now,
  });
  const pages = await getPages(id);
  const transaction = db.transaction(['projects', 'pages'], 'readwrite');
  transaction.objectStore('projects').put(copy);
  pages.forEach((page) => {
    transaction.objectStore('pages').put(Object.assign({}, page, {
      id: uid('pg'),
      projectId: copy.id,
      updatedAt: now,
    }));
  });
  await txDone(transaction);
  await adoptAssets(pages, copy.id);
  await refreshProjectSize(copy.id);
  return copy;
}

// Images live once in the `assets` store and pages point at them by id, so a copied
// project must share the same assets instead of letting a later delete remove them.
async function adoptAssets(pages, projectId) {
  const ids = new Set();
  const pattern = /asset:(a-[0-9a-z]+-[0-9a-z]+-[0-9a-z]+)/g;
  pages.forEach((page) => {
    const text = String(page.json || '') + ' ' + String(page.background || '');
    let match = pattern.exec(text);
    while (match) { ids.add(match[1]); match = pattern.exec(text); }
  });
  if (!ids.size) return;
  const db = await openDB();
  const transaction = db.transaction('assets', 'readwrite');
  const store = transaction.objectStore('assets');
  ids.forEach((assetId) => {
    const req = store.get(assetId);
    req.onsuccess = () => {
      const asset = req.result;
      if (!asset) return;
      const list = Array.isArray(asset.projectIds) ? asset.projectIds : [asset.projectId];
      if (list.indexOf(projectId) < 0) store.put(Object.assign({}, asset, { projectIds: list.concat(projectId) }));
    };
  });
  await txDone(transaction);
}

// Permanent delete: project row, every page, and assets used only by this project.
export async function deleteProjectDeep(id) {
  const db = await openDB();
  const pages = await getPages(id);
  const assets = await getAssets(id);
  const transaction = db.transaction(['projects', 'pages', 'assets'], 'readwrite');
  transaction.objectStore('projects').delete(id);
  pages.forEach((page) => transaction.objectStore('pages').delete(page.id));
  for (const asset of assets) {
    const usedBy = (asset.projectIds || []).filter((pid) => pid !== id);
    if (usedBy.length === 0) {
      transaction.objectStore('assets').delete(asset.id);
    } else {
      transaction.objectStore('assets').put(Object.assign({}, asset, { projectIds: usedBy }));
    }
  }
  await txDone(transaction);
}

// ---------- Folders ----------

export async function createFolder(name) {
  const db = await openDB();
  const folder = { id: uid('f'), name, createdAt: Date.now() };
  await asPromise(tx(db, 'folders', 'readwrite').put(folder));
  return folder;
}

export async function listFolders() {
  const db = await openDB();
  const all = await asPromise(tx(db, 'folders', 'readonly').getAll());
  return all.sort((a, b) => a.createdAt - b.createdAt);
}

export async function deleteFolder(id) {
  const db = await openDB();
  const projects = await listProjects();
  const transaction = db.transaction(['folders', 'projects'], 'readwrite');
  transaction.objectStore('folders').delete(id);
  projects.filter((p) => p.folderId === id).forEach((p) => {
    transaction.objectStore('projects').put(Object.assign({}, p, { folderId: null }));
  });
  await txDone(transaction);
}

// ---------- Pages ----------

export async function getPages(projectId) {
  const db = await openDB();
  const pages = await asPromise(tx(db, 'pages', 'readonly').index('projectId').getAll(projectId));
  return pages.sort((a, b) => a.index - b.index);
}

export async function getPage(id) {
  const db = await openDB();
  return asPromise(tx(db, 'pages', 'readonly').get(id));
}

export async function savePage(page) {
  const db = await openDB();
  page.updatedAt = Date.now();
  await asPromise(tx(db, 'pages', 'readwrite').put(page));
}

export async function addPage(projectId, afterIndex) {
  const db = await openDB();
  const pages = await getPages(projectId);
  const insertAt = afterIndex === undefined ? pages.length : afterIndex + 1;
  const now = Date.now();
  const transaction = db.transaction('pages', 'readwrite');
  pages.forEach((page) => {
    if (page.index >= insertAt) {
      transaction.objectStore('pages').put(Object.assign({}, page, { index: page.index + 1, updatedAt: now }));
    }
  });
  const page = { id: uid('pg'), projectId, index: insertAt, json: null, thumb: null, updatedAt: now };
  transaction.objectStore('pages').put(page);
  await txDone(transaction);
  return page;
}

export async function deletePage(pageId) {
  const db = await openDB();
  const page = await asPromise(tx(db, 'pages', 'readonly').get(pageId));
  if (!page) return;
  const pages = await getPages(page.projectId);
  if (pages.length <= 1) return; // a project keeps at least one page
  const transaction = db.transaction('pages', 'readwrite');
  transaction.objectStore('pages').delete(pageId);
  pages.filter((p) => p.index > page.index).forEach((p) => {
    transaction.objectStore('pages').put(Object.assign({}, p, { index: p.index - 1 }));
  });
  await txDone(transaction);
  await updateProject(page.projectId, { pageCount: pages.length - 1 });
}

export async function duplicatePage(pageId) {
  const db = await openDB();
  const page = await asPromise(tx(db, 'pages', 'readonly').get(pageId));
  if (!page) return null;
  const copy = await addPage(page.projectId, page.index);
  await savePage(Object.assign({}, copy, { json: page.json, thumb: page.thumb }));
  await updateProject(page.projectId, {});
  return copy;
}

export async function movePage(projectId, fromIndex, toIndex) {
  if (fromIndex === toIndex) return;
  const db = await openDB();
  const pages = await getPages(projectId);
  const transaction = db.transaction('pages', 'readwrite');
  pages.forEach((page) => {
    let index = page.index;
    if (page.index === fromIndex) index = toIndex;
    else if (fromIndex < toIndex && page.index > fromIndex && page.index <= toIndex) index = page.index - 1;
    else if (toIndex < fromIndex && page.index >= toIndex && page.index < fromIndex) index = page.index + 1;
    if (index !== page.index) {
      transaction.objectStore('pages').put(Object.assign({}, page, { index }));
    }
  });
  await txDone(transaction);
}

// ---------- Assets (images/files, used from Phase 2-3 on) ----------

export async function getAssets(projectId) {
  const db = await openDB();
  return asPromise(tx(db, 'assets', 'readonly').index('projectId').getAll(projectId));
}

// ---------- Settings ----------

export async function getSetting(key) {
  const db = await openDB();
  const row = await asPromise(tx(db, 'settings', 'readonly').get(key));
  return row ? row.value : null;
}

export async function setSetting(key, value) {
  const db = await openDB();
  await asPromise(tx(db, 'settings', 'readwrite').put({ key, value }));
}

// ---------- Size accounting ----------

function byteLength(value) {
  if (value == null) return 0;
  if (typeof value === 'string') return value.length;
  if (value instanceof Blob) return value.size;
  try { return JSON.stringify(value).length; } catch { return 0; }
}

// Walks the pages with a cursor so a big book is never held in memory at once.
export async function refreshProjectSize(projectId) {
  const db = await openDB();
  const totals = await new Promise((resolve, reject) => {
    let size = 0;
    let count = 0;
    const req = db.transaction('pages', 'readonly').objectStore('pages').index('projectId').openCursor(IDBKeyRange.only(projectId));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) { resolve({ size, count }); return; }
      const page = cursor.value;
      size += byteLength(page.json) + byteLength(page.thumb) + byteLength(page.background);
      count += 1;
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
  const assetsSize = await new Promise((resolve, reject) => {
    let size = 0;
    const req = db.transaction('assets', 'readonly').objectStore('assets').index('projectId').openCursor(IDBKeyRange.only(projectId));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) { resolve(size); return; }
      size += byteLength(cursor.value.dataUrl);
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
  await updateProject(projectId, { sizeBytes: totals.size + assetsSize, pageCount: totals.count });
  return totals.size + assetsSize;
}

export async function storageEstimate() {
  if (!navigator.storage || !navigator.storage.estimate) return { usage: null, quota: null };
  try {
    const estimate = await navigator.storage.estimate();
    return { usage: estimate.usage || 0, quota: estimate.quota || 0 };
  } catch {
    return { usage: null, quota: null };
  }
}

export async function requestPersistence() {
  if (!navigator.storage || !navigator.storage.persist) return false;
  try {
    const persisted = await navigator.storage.persisted();
    if (persisted) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export function formatBytes(bytes) {
  if (bytes == null) return '—';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}
