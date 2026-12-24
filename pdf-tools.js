// pdf-tools.js — dashboard PDF tools: import a PDF as a book, merge PDFs, extract pages.
import { t } from './i18n.js';
import { createProject, getPages, addPage, savePage, updateProject, refreshProjectSize } from './db.js';
import { pickPdfPages } from './pdf-import.js';
import { renderPageImage, mergePdfBuffers, extractPdfPages, parseRanges, downloadBlob, readFile, openPdf } from './pdfutil.js';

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

const PT_TO_MM = 25.4 / 72;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// A page image is a few MB; the thumbnail shown in the pages bar only needs ~180px.
function smallThumb(dataUrl, maxW) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, (maxW || 180) / img.width);
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * scale));
        c.height = Math.max(1, Math.round(img.height * scale));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', 0.6));
      } catch (error) { resolve(dataUrl); }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

// Import selected PDF pages as page backgrounds of a project. Shared shape with the editor flow.
export async function importPagesIntoProject(project, picked, onProgress) {
  const pages = await getPages(project.id);
  let idx = 0;
  for (const n of picked.selected) {
    const img = await renderPageImage(picked.pdf, n, 2);
    let page;
    if (idx === 0 && pages.length === 1 && !pages[0].json && !pages[0].background) {
      page = pages[0]; // reuse the empty first page
    } else {
      page = await addPage(project.id);
    }
    page.background = img.dataUrl;
    page.thumb = await smallThumb(img.dataUrl);
    await savePage(page);
    if (onProgress) onProgress(idx + 1, picked.selected.length);
    idx++;
  }
  await refreshProjectSize(project.id);
}

async function importAsBook() {
  const picked = await pickPdfPages();
  if (!picked) return;
  toast(t('importingPages'));
  try {
    const widthMm = Math.round(picked.ptW * PT_TO_MM * 10) / 10;
    const heightMm = Math.round(picked.ptH * PT_TO_MM * 10) / 10;
    const project = await createProject({
      name: picked.file.name.replace(/\.pdf$/i, ''),
      type: 'book',
      widthMm,
      heightMm,
    });
    await importPagesIntoProject(project, picked);
    location.href = 'editor?project=' + encodeURIComponent(project.id);
  } catch (error) {
    toast(t('importFailed'), true);
  }
}

function mergeDialog() {
  const backdrop = el('div', 'dialog-backdrop');
  const dialog = el('div', 'dialog');
  dialog.innerHTML = `
    <h2>${t('mergePdfs')}</h2>
    <p class="dialog-sub">${t('mergePdfsSub')}</p>
    <div class="field">
      <button class="btn" id="mg-pick">${t('choosePdfs')}</button>
      <span class="pdf-file-name" id="mg-names"></span>
      <input type="file" id="mg-input" accept="application/pdf,.pdf" multiple hidden>
    </div>
    <div class="dialog-actions">
      <button class="btn btn-ghost" id="mg-cancel">${t('cancel')}</button>
      <button class="btn btn-primary" id="mg-go" disabled>${t('mergeBtn')}</button>
    </div>`;
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);
  const input = dialog.querySelector('#mg-input');
  const go = dialog.querySelector('#mg-go');
  let files = [];
  const close = () => backdrop.remove();
  dialog.querySelector('#mg-pick').addEventListener('click', () => input.click());
  dialog.querySelector('#mg-cancel').addEventListener('click', close);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  input.addEventListener('change', () => {
    files = [...input.files].filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
    dialog.querySelector('#mg-names').textContent = files.length ? `${files.length} ${t('filesPicked')}` : '';
    go.disabled = files.length < 2;
  });
  go.addEventListener('click', async () => {
    go.disabled = true;
    toast(t('merging'));
    try {
      const buffers = [];
      for (const f of files) buffers.push(await readFile(f));
      const bytes = await mergePdfBuffers(buffers);
      downloadBlob(new Blob([bytes], { type: 'application/pdf' }), 'merged.pdf');
      toast(t('mergeDone'));
      close();
    } catch (error) {
      toast(t('mergeFailed'), true);
      go.disabled = false;
    }
  });
}

function extractDialog() {
  const backdrop = el('div', 'dialog-backdrop');
  const dialog = el('div', 'dialog');
  dialog.innerHTML = `
    <h2>${t('extractPages')}</h2>
    <p class="dialog-sub">${t('extractPagesSub')}</p>
    <div class="field">
      <button class="btn" id="xp-pick">${t('choosePdf')}</button>
      <span class="pdf-file-name" id="xp-name"></span>
      <input type="file" id="xp-input" accept="application/pdf,.pdf" hidden>
    </div>
    <div class="field" id="xp-range-field" hidden>
      <label>${t('pageRange')}</label>
      <input type="text" id="xp-range" inputmode="numeric" placeholder="1-3,5" dir="ltr">
    </div>
    <div class="dialog-actions">
      <button class="btn btn-ghost" id="xp-cancel">${t('cancel')}</button>
      <button class="btn btn-primary" id="xp-go" disabled>${t('extractBtn')}</button>
    </div>`;
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);
  const input = dialog.querySelector('#xp-input');
  const go = dialog.querySelector('#xp-go');
  const close = () => backdrop.remove();
  let file = null;
  let pageCount = 0;
  dialog.querySelector('#xp-pick').addEventListener('click', () => input.click());
  dialog.querySelector('#xp-cancel').addEventListener('click', close);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  input.addEventListener('change', async () => {
    file = input.files && input.files[0];
    if (!file) return;
    dialog.querySelector('#xp-name').textContent = file.name;
    try {
      const pdf = await openPdf(await readFile(file));
      pageCount = pdf.numPages;
      dialog.querySelector('#xp-range-field').hidden = false;
      go.disabled = false;
    } catch (error) {
      toast(t('pdfOpenFailed'), true);
    }
  });
  go.addEventListener('click', async () => {
    const indices = parseRanges(dialog.querySelector('#xp-range').value, pageCount);
    if (!indices) { toast(t('badRange'), true); return; }
    go.disabled = true;
    toast(t('extracting'));
    try {
      const bytes = await extractPdfPages(await readFile(file), indices);
      downloadBlob(new Blob([bytes], { type: 'application/pdf' }), file.name.replace(/\.pdf$/i, '') + '-extract.pdf');
      toast(t('extractDone'));
      close();
    } catch (error) {
      toast(t('extractFailed'), true);
      go.disabled = false;
    }
  });
}

function toolsDialog() {
  const backdrop = el('div', 'dialog-backdrop');
  const dialog = el('div', 'dialog');
  dialog.innerHTML = `<h2>${t('pdfTools')}</h2>`;
  const list = el('div', 'pdf-tools-list');
  const option = (title, sub, onClick) => {
    const b = el('button', 'pdf-tool-option');
    b.innerHTML = `<b></b><span></span>`;
    b.querySelector('b').textContent = title;
    b.querySelector('span').textContent = sub;
    b.addEventListener('click', () => { close(); onClick(); });
    list.appendChild(b);
  };
  option(t('importPdfBook'), t('importPdfBookSub'), importAsBook);
  option(t('mergePdfs'), t('mergePdfsSub'), mergeDialog);
  option(t('extractPages'), t('extractPagesSub'), extractDialog);
  dialog.appendChild(list);
  const actions = el('div', 'dialog-actions');
  const cancel = el('button', 'btn btn-ghost', t('cancel'));
  cancel.addEventListener('click', () => backdrop.remove());
  actions.appendChild(cancel);
  dialog.appendChild(actions);
  backdrop.appendChild(dialog);
  const close = () => backdrop.remove();
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  document.body.appendChild(backdrop);
}

$('#btn-pdf-tools').addEventListener('click', toolsDialog);
