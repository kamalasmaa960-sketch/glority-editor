// dashboard.js — projects home: create, open, rename, duplicate, favorite, folders,
// search, permanent delete with confirmation, and storage management.
import {
  createProject, listProjects, updateProject, duplicateProject, deleteProjectDeep,
  createFolder, listFolders, deleteFolder, getPages, savePage,
  storageEstimate, requestPersistence, formatBytes, refreshProjectSize,
} from './db.js';
import { t, toggleLang, getLang, applyLang } from './i18n.js';
import { listTemplates, buildTemplate } from './templates.js';
import { initBackup } from './backup.js';

const $ = (sel) => document.querySelector(sel);

const PAGE_SIZES = {
  A4: { w: 210, h: 297 },
  A5: { w: 148, h: 210 },
  A3: { w: 297, h: 420 },
  Letter: { w: 216, h: 279 },
};

let projects = [];
let folders = [];
let activeFolder = 'all'; // 'all' | 'none' | folder id
let searchTerm = '';
let pendingType = 'book';

// ---------- Theme ----------

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('es-theme', theme);
}
applyTheme(localStorage.getItem('es-theme') || 'light');
$('#btn-theme').addEventListener('click', () => {
  applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
});
$('#btn-lang').addEventListener('click', () => { toggleLang(); $('#btn-lang').textContent = getLang() === 'ar' ? 'EN' : 'ع'; renderAll(); });
$('#btn-lang').textContent = getLang() === 'ar' ? 'EN' : 'ع';

// ---------- Toast ----------

let toastTimer = null;
export function toast(message, isError) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('toast-error', Boolean(isError));
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

// ---------- Dialog helpers ----------

function openDialog(id) { $(id).hidden = false; }
function closeDialog(id) { $(id).hidden = true; }

function confirmDialog(title, text) {
  return new Promise((resolve) => {
    $('#confirm-title').textContent = title;
    $('#confirm-text').textContent = text;
    openDialog('#dialog-confirm');
    const ok = $('#confirm-ok');
    const cancel = $('#confirm-cancel');
    const done = (value) => { closeDialog('#dialog-confirm'); ok.onclick = cancel.onclick = null; resolve(value); };
    ok.onclick = () => done(true);
    cancel.onclick = () => done(false);
  });
}

function promptDialog(title, initial) {
  return new Promise((resolve) => {
    $('#prompt-title').textContent = title;
    const input = $('#prompt-input');
    input.value = initial || '';
    openDialog('#dialog-prompt');
    setTimeout(() => input.focus(), 50);
    const ok = $('#prompt-ok');
    const cancel = $('#prompt-cancel');
    const done = (value) => { closeDialog('#dialog-prompt'); ok.onclick = cancel.onclick = input.onkeydown = null; resolve(value); };
    ok.onclick = () => done(input.value.trim() || null);
    cancel.onclick = () => done(null);
    input.onkeydown = (e) => { if (e.key === 'Enter') done(input.value.trim() || null); };
  });
}

// ---------- Popup menus ----------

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
  const rtl = document.documentElement.dir === 'rtl';
  const left = rtl
    ? Math.max(8, anchorRect.right - 200)
    : Math.min(window.innerWidth - 208, anchorRect.left);
  menu.style.top = Math.min(window.innerHeight - items.length * 48 - 20, anchorRect.bottom + 6) + 'px';
  menu.style.left = left + 'px';
  openMenu = menu;
}

// ---------- Data ----------

async function reload() {
  projects = await listProjects();
  folders = await listFolders();
}

function filteredProjects() {
  let list = projects;
  if (activeFolder === 'none') list = list.filter((p) => !p.folderId);
  else if (activeFolder !== 'all') list = list.filter((p) => p.folderId === activeFolder);
  if (searchTerm) list = list.filter((p) => p.name.toLowerCase().includes(searchTerm));
  return list;
}

function timeAgo(ts) {
  const diff = Date.now() - ts;
  const minutes = Math.floor(diff / 60000);
  if (getLang() === 'ar') {
    if (minutes < 1) return 'دلوقتي';
    if (minutes < 60) return `من ${minutes} دقيقة`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `من ${hours} ساعة`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `من ${days} يوم`;
    return new Date(ts).toLocaleDateString('ar-EG');
  }
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} d ago`;
  return new Date(ts).toLocaleDateString('en-GB');
}

// ---------- Rendering ----------

function projectCard(project) {
  const card = document.createElement('div');
  card.className = 'project-card';

  const thumb = document.createElement('div');
  thumb.className = 'project-thumb';
  if (project.thumb) {
    const img = document.createElement('img');
    img.src = project.thumb;
    img.alt = '';
    thumb.appendChild(img);
  } else {
    thumb.innerHTML = '<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 5a2 2 0 0 1 2-2h6l8 8v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><path d="M12 3v8h8"/></svg>';
  }
  card.appendChild(thumb);

  const star = document.createElement('button');
  star.className = 'project-star';
  star.textContent = project.favorite ? '★' : '☆';
  star.title = project.favorite ? t('unfavorite') : t('favorite');
  star.addEventListener('click', async (e) => {
    e.stopPropagation();
    await updateProject(project.id, { favorite: !project.favorite });
    await reload();
    renderAll();
  });
  card.appendChild(star);

  const menuBtn = document.createElement('button');
  menuBtn.className = 'project-menu-btn';
  menuBtn.textContent = '⋮';
  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const items = [
      { label: t('open'), onClick: () => openProject(project.id) },
      { label: t('rename'), onClick: () => renameProject(project) },
      { label: t('duplicate'), onClick: () => duplicate(project) },
      { label: project.favorite ? t('unfavorite') : t('favorite'), onClick: async () => { await updateProject(project.id, { favorite: !project.favorite }); await reload(); renderAll(); } },
      { label: t('moveToFolder'), onClick: () => moveToFolder(project) },
      { label: t('delete'), danger: true, onClick: () => removeProject(project) },
    ];
    showMenu(menuBtn.getBoundingClientRect(), items);
  });
  card.appendChild(menuBtn);

  const info = document.createElement('div');
  info.className = 'project-info';
  info.innerHTML = `<div class="project-name"></div>
    <div class="project-meta">
      <span class="m-pages"></span>
      <span class="m-edit"></span>
      <span class="m-size"></span>
    </div>`;
  info.querySelector('.project-name').textContent = project.name;
  info.querySelector('.m-pages').textContent = `${project.pageCount || 1} ${t(project.pageCount > 2 ? 'pages' : 'page')}`;
  info.querySelector('.m-edit').textContent = `${t('lastEdit')}: ${timeAgo(project.updatedAt)}`;
  info.querySelector('.m-size').textContent = formatBytes(project.sizeBytes);
  card.appendChild(info);

  card.addEventListener('click', () => openProject(project.id));
  return card;
}

function renderFolders() {
  const wrap = $('#folder-chips');
  wrap.innerHTML = '';
  const mk = (id, label, count) => {
    const chip = document.createElement('button');
    chip.className = 'folder-chip' + (activeFolder === id ? ' active' : '');
    chip.textContent = label + (count !== undefined ? ` (${count})` : '');
    chip.addEventListener('click', () => { activeFolder = id; renderAll(); });
    return chip;
  };
  wrap.appendChild(mk('all', t('myProjects')));
  folders.forEach((folder) => {
    const chip = mk(folder.id, folder.name, projects.filter((p) => p.folderId === folder.id).length);
    chip.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showMenu(chip.getBoundingClientRect(), [
        { label: t('deleteFolder'), danger: true, onClick: async () => {
          const ok = await confirmDialog(t('deleteFolder'), t('deleteFolderWarning'));
          if (ok) { await deleteFolder(folder.id); if (activeFolder === folder.id) activeFolder = 'all'; await reload(); renderAll(); toast(t('deleted')); }
        } },
      ]);
    });
    wrap.appendChild(chip);
  });
  wrap.appendChild(mk('none', t('noFolder'), projects.filter((p) => !p.folderId).length));
  const add = document.createElement('button');
  add.className = 'folder-chip';
  add.textContent = '+ ' + t('newFolder');
  add.addEventListener('click', async () => {
    const name = await promptDialog(t('newFolder'), '');
    if (name) { await createFolder(name); await reload(); renderAll(); }
  });
  wrap.appendChild(add);
}

function renderProjects() {
  const list = filteredProjects();
  const grid = $('#project-grid');
  grid.innerHTML = '';
  $('#proj-count').textContent = list.length ? `(${list.length})` : '';
  const empty = $('#empty-state');
  if (!list.length) {
    empty.hidden = false;
    empty.textContent = searchTerm ? t('noResults') : (activeFolder !== 'all' && activeFolder !== 'none' ? t('folderEmpty') : t('noProjects'));
  } else {
    empty.hidden = true;
    list.forEach((p) => grid.appendChild(projectCard(p)));
  }

  const favs = projects.filter((p) => p.favorite && (!searchTerm || p.name.toLowerCase().includes(searchTerm)));
  $('#section-favorites').hidden = favs.length === 0;
  const favGrid = $('#fav-grid');
  favGrid.innerHTML = '';
  $('#fav-count').textContent = favs.length ? `(${favs.length})` : '';
  favs.forEach((p) => favGrid.appendChild(projectCard(p)));
}

async function renderStorage() {
  const card = $('#storage-card');
  const { usage, quota } = await storageEstimate();
  const persisted = await requestPersistence().catch(() => false);
  const totalSize = projects.reduce((sum, p) => sum + (p.sizeBytes || 0), 0);
  const pct = quota ? Math.min(100, Math.round((usage / quota) * 100)) : 0;
  const hot = quota && usage / quota > 0.8;
  card.innerHTML = `
    <div class="prop-row" style="margin-bottom:0">
      <span style="flex:1;font-weight:700">${t('storageUsed')}</span>
      <span>${usage == null ? '—' : formatBytes(usage)}</span>
    </div>
    <div class="prop-row"><span style="flex:1">${t('storageAvailable')}</span><span>${quota == null ? '—' : formatBytes(quota)}</span></div>
    <div class="prop-row"><span style="flex:1">${t('projectsCount')}</span><span>${projects.length}</span></div>
    <div class="storage-bar ${hot ? 'storage-hot' : ''}"><div style="width:${quota ? Math.max(2, pct) : 2}%"></div></div>
    ${hot ? `<div class="storage-note storage-warning">${t('storageWarning')}</div>` : ''}
    <div class="storage-note">${persisted ? t('storagePersistOn') : t('storagePersistOff')}</div>
    <div class="storage-rows"></div>`;
  const rows = card.querySelector('.storage-rows');
  const totalRow = document.createElement('div');
  totalRow.className = 'storage-row';
  totalRow.innerHTML = `<span class="row-name" style="font-weight:700">Glority Editor</span><span class="row-size">${formatBytes(totalSize)}</span>`;
  rows.appendChild(totalRow);
  projects.slice().sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0)).forEach((p) => {
    const row = document.createElement('div');
    row.className = 'storage-row';
    const name = document.createElement('span');
    name.className = 'row-name';
    name.textContent = p.name;
    const size = document.createElement('span');
    size.className = 'row-size';
    size.textContent = formatBytes(p.sizeBytes);
    const del = document.createElement('button');
    del.className = 'icon-btn';
    del.title = t('delete');
    del.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>';
    del.addEventListener('click', () => removeProject(p));
    row.appendChild(name); row.appendChild(size); row.appendChild(del);
    rows.appendChild(row);
  });
}

function renderAll() {
  applyLang();
  renderFolders();
  renderProjects();
  renderStorage();
}

// ---------- Actions ----------

function openProject(id) {
  location.href = 'editor?project=' + encodeURIComponent(id);
}

async function renameProject(project) {
  const name = await promptDialog(t('renameProject'), project.name);
  if (name) { await updateProject(project.id, { name }); await reload(); renderAll(); }
}

async function duplicate(project) {
  await duplicateProject(project.id);
  await reload();
  renderAll();
  toast(t('saved'));
}

async function moveToFolder(project) {
  const rect = { left: window.innerWidth / 2 - 100, right: window.innerWidth / 2 + 100, bottom: window.innerHeight / 2 - 60 };
  const items = [
    { label: t('noFolder'), onClick: async () => { await updateProject(project.id, { folderId: null }); await reload(); renderAll(); } },
    ...folders.map((f) => ({ label: f.name, onClick: async () => { await updateProject(project.id, { folderId: f.id }); await reload(); renderAll(); } })),
  ];
  showMenu(rect, items);
}

async function removeProject(project) {
  const ok = await confirmDialog(t('deleteTitle'), `${project.name} — ${t('deleteWarning')}`);
  if (!ok) return;
  try {
    await deleteProjectDeep(project.id);
    await reload();
    renderAll();
    toast(t('deleted'));
  } catch (error) {
    toast(t('deleteFailed'), true);
  }
}

// ---------- New project ----------

function openNewDialog(type) {
  pendingType = type;
  $('#dialog-new-title').textContent = type === 'book' ? t('newBook') : t('newDesign');
  $('#dialog-new-sub').textContent = '';
  $('#np-name').value = '';
  openDialog('#dialog-new');
  setTimeout(() => $('#np-name').focus(), 50);
}

$('#btn-new-book').addEventListener('click', () => openNewDialog('book'));
$('#btn-new-design').addEventListener('click', () => openNewDialog('design'));
$('#np-cancel').addEventListener('click', () => closeDialog('#dialog-new'));
$('#np-size').addEventListener('change', () => {
  const custom = $('#np-size').value === 'custom';
  $('#np-custom-row').hidden = !custom;
  $('#np-orientation-field').hidden = custom;
});
$('#np-create').addEventListener('click', async () => {
  const name = $('#np-name').value.trim() || t('unnamedProject');
  const size = $('#np-size').value;
  let widthMm, heightMm;
  if (size === 'custom') {
    widthMm = Math.min(1200, Math.max(30, Number($('#np-width').value) || 210));
    heightMm = Math.min(1200, Math.max(30, Number($('#np-height').value) || 297));
  } else {
    const dims = PAGE_SIZES[size];
    const landscape = $('#np-orientation').value === 'landscape';
    widthMm = landscape ? dims.h : dims.w;
    heightMm = landscape ? dims.w : dims.h;
  }
  const project = await createProject({ name, type: pendingType, widthMm, heightMm });
  closeDialog('#dialog-new');
  openProject(project.id);
});

// ---------- Search ----------

$('#search').addEventListener('input', (e) => {
  searchTerm = e.target.value.trim().toLowerCase();
  renderProjects();
});

// ---------- Templates ----------

$('#btn-templates').addEventListener('click', () => {
  const backdrop = document.createElement('div');
  backdrop.className = 'dialog-backdrop';
  const dialog = document.createElement('div');
  dialog.className = 'dialog';
  const h = document.createElement('h2');
  h.textContent = t('templatesTitle');
  dialog.appendChild(h);
  const list = document.createElement('div');
  list.className = 'pdf-tools-list';
  listTemplates().forEach((tpl) => {
    const b = document.createElement('button');
    b.className = 'pdf-tool-option tpl-option';
    b.dataset.tpl = tpl.id;
    b.innerHTML = '<b></b>';
    b.querySelector('b').textContent = t(tpl.key);
    b.addEventListener('click', async () => {
      backdrop.remove();
      const project = await createProject({ name: t(tpl.key), type: 'book', widthMm: 210, heightMm: 297 });
      const pages = await getPages(project.id);
      pages[0].json = buildTemplate(tpl.id, 210, 297);
      await savePage(pages[0]);
      openProject(project.id);
    });
    list.appendChild(b);
  });
  dialog.appendChild(list);
  const actions = document.createElement('div');
  actions.className = 'dialog-actions';
  const cancel = document.createElement('button');
  cancel.className = 'btn btn-ghost';
  cancel.textContent = t('cancel');
  cancel.addEventListener('click', () => backdrop.remove());
  actions.appendChild(cancel);
  dialog.appendChild(actions);
  backdrop.appendChild(dialog);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) backdrop.remove(); });
  document.body.appendChild(backdrop);
});

// ---------- Backup ----------

initBackup(async () => { await reload(); renderAll(); });

// ---------- PWA ----------

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// ---------- Init ----------

(async () => {
  await reload();
  // keep sizes fresh in the background
  projects.forEach((p) => { if (p.sizeBytes == null) refreshProjectSize(p.id); });
  renderAll();
})();
