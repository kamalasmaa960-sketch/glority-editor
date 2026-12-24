// backup.js — full local backup: export every project/page/folder/asset to one JSON file, and restore it.
import { t } from './i18n.js';
import { openDB, uid } from './db.js';
import { downloadBlob, readFile } from './pdfutil.js';

const $ = (s) => document.querySelector(s);

let toastTimer = null;
function toast(message, isError) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('toast-error', Boolean(isError));
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function dumpStore(db, name) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(name, 'readonly').objectStore(name).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function exportBackup() {
  const db = await openDB();
  const data = {
    app: 'ebook-studio',
    backupVersion: 1,
    exportedAt: new Date().toISOString(),
    projects: await dumpStore(db, 'projects'),
    pages: await dumpStore(db, 'pages'),
    folders: await dumpStore(db, 'folders'),
    assets: await dumpStore(db, 'assets'),
  };
  const day = new Date().toISOString().slice(0, 10);
  downloadBlob(new Blob([JSON.stringify(data)], { type: 'application/json' }), `ebook-studio-backup-${day}.json`);
  toast(t('backupExported'));
}

function putAll(db, store, rows) {
  return new Promise((resolve, reject) => {
    if (!rows.length) return resolve();
    const tx = db.transaction(store, 'readwrite');
    rows.forEach((row) => tx.objectStore(store).put(row));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// Restore with fresh ids so an imported backup never overwrites existing work.
async function importBackup(file) {
  let data;
  try {
    data = JSON.parse(await readFileText(file));
  } catch {
    toast(t('backupBadFile'), true);
    return false;
  }
  if (!data || data.app !== 'ebook-studio' || !Array.isArray(data.projects) || !Array.isArray(data.pages)) {
    toast(t('backupBadFile'), true);
    return false;
  }
  const db = await openDB();
  const projectIdMap = {};
  const folderIdMap = {};
  const projects = data.projects.map((p) => {
    const id = uid('p');
    projectIdMap[p.id] = id;
    return Object.assign({}, p, { id, folderId: p.folderId ? (folderIdMap[p.folderId] || p.folderId) : null });
  });
  const folders = (data.folders || []).map((f) => {
    if (!folderIdMap[f.id]) folderIdMap[f.id] = uid('f');
    return Object.assign({}, f, { id: folderIdMap[f.id] });
  });
  projects.forEach((p) => { if (p.folderId && folderIdMap[p.folderId]) p.folderId = folderIdMap[p.folderId]; });
  const pages = data.pages.map((pg) => Object.assign({}, pg, { id: uid('pg'), projectId: projectIdMap[pg.projectId] || pg.projectId }));
  // Asset ids are content hashes and pages point at them, so they are kept as they are.
  const assets = (data.assets || []).map((a) => Object.assign({}, a, {
    projectId: projectIdMap[a.projectId] || a.projectId,
    projectIds: (a.projectIds || []).map((pid) => projectIdMap[pid] || pid),
  }));
  await putAll(db, 'folders', folders);
  await putAll(db, 'projects', projects);
  await putAll(db, 'pages', pages);
  await putAll(db, 'assets', assets);
  toast(t('backupImported'));
  return true;
}

function readFileText(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsText(file);
  });
}

export function initBackup(onChanged) {
  $('#btn-backup-export').addEventListener('click', exportBackup);
  const input = $('#backup-input');
  $('#btn-backup-import').addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    const ok = await importBackup(file);
    if (ok && onChanged) onChanged();
  });
}
