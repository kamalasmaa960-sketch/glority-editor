// pdf-import.js — shared dialog: pick a PDF, preview its pages, choose which to import.
// Returns { file, buffer, pdf, selected, ptW, ptH } or null when cancelled.
import { t } from './i18n.js';
import { openPdf, renderPageThumb, readFile } from './pdfutil.js';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

export function pickPdfPages() {
  return new Promise((resolve) => {
    const backdrop = el('div', 'dialog-backdrop');
    const dialog = el('div', 'dialog pdf-import-dialog');
    dialog.innerHTML = `
      <h2>${t('importPdfTitle')}</h2>
      <p class="dialog-sub">${t('importPdfSub')}</p>
      <div class="field pdf-pick-field">
        <button class="btn" id="pdf-pick-btn">${t('choosePdf')}</button>
        <span class="pdf-file-name" id="pdf-file-name"></span>
        <input type="file" id="pdf-file-input" accept="application/pdf,.pdf" hidden>
      </div>
      <div class="pdf-thumbs" id="pdf-thumbs" hidden></div>
      <div class="pdf-thumbs-actions" id="pdf-thumbs-actions" hidden>
        <button class="btn btn-ghost btn-sm" id="pdf-sel-all">${t('selectAll')}</button>
        <button class="btn btn-ghost btn-sm" id="pdf-sel-none">${t('selectNone')}</button>
        <span class="pdf-sel-count" id="pdf-sel-count"></span>
      </div>
      <div class="dialog-actions">
        <button class="btn btn-ghost" id="pdf-cancel">${t('cancel')}</button>
        <button class="btn btn-primary" id="pdf-import" disabled>${t('importBtn')}</button>
      </div>`;
    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);

    const fileInput = dialog.querySelector('#pdf-file-input');
    const thumbsBox = dialog.querySelector('#pdf-thumbs');
    const actionsBox = dialog.querySelector('#pdf-thumbs-actions');
    const importBtn = dialog.querySelector('#pdf-import');
    const selCount = dialog.querySelector('#pdf-sel-count');

    let state = null; // { file, buffer, pdf, selected:Set, ptW, ptH }

    const close = (value) => { backdrop.remove(); resolve(value); };

    dialog.querySelector('#pdf-pick-btn').addEventListener('click', () => fileInput.click());
    dialog.querySelector('#pdf-cancel').addEventListener('click', () => close(null));
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(null); });

    const refresh = () => {
      const n = state ? state.selected.size : 0;
      selCount.textContent = state ? `${n} / ${state.pdf.numPages}` : '';
      importBtn.disabled = !state || n === 0;
      thumbsBox.querySelectorAll('.pdf-thumb').forEach((thumb) => {
        const page = Number(thumb.dataset.page);
        thumb.classList.toggle('selected', state.selected.has(page));
      });
    };

    dialog.querySelector('#pdf-sel-all').addEventListener('click', () => {
      for (let i = 1; i <= state.pdf.numPages; i++) state.selected.add(i);
      refresh();
    });
    dialog.querySelector('#pdf-sel-none').addEventListener('click', () => { state.selected.clear(); refresh(); });

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      dialog.querySelector('#pdf-file-name').textContent = file.name;
      importBtn.disabled = true;
      thumbsBox.hidden = false;
      thumbsBox.innerHTML = `<div class="pdf-loading">${t('loadingPdf')}</div>`;
      try {
        const buffer = await readFile(file);
        const pdf = await openPdf(buffer.slice(0));
        const selected = new Set();
        for (let i = 1; i <= pdf.numPages; i++) selected.add(i);
        state = { file, buffer, pdf, selected, ptW: 0, ptH: 0 };
        thumbsBox.innerHTML = '';
        for (let n = 1; n <= pdf.numPages; n++) {
          const info = await renderPageThumb(pdf, n);
          if (n === 1) { state.ptW = info.ptW; state.ptH = info.ptH; }
          const thumb = el('button', 'pdf-thumb');
          thumb.dataset.page = n;
          thumb.innerHTML = `<img src="${info.dataUrl}" alt=""><span>${n}</span>`;
          thumb.addEventListener('click', () => {
            state.selected.has(n) ? state.selected.delete(n) : state.selected.add(n);
            refresh();
          });
          thumbsBox.appendChild(thumb);
        }
        actionsBox.hidden = false;
        refresh();
      } catch (error) {
        thumbsBox.innerHTML = `<div class="pdf-loading pdf-error">${t('pdfOpenFailed')}</div>`;
        state = null;
        refresh();
      }
    });

    importBtn.addEventListener('click', () => {
      if (!state || !state.selected.size) return;
      close({
        file: state.file,
        buffer: state.buffer,
        pdf: state.pdf,
        selected: [...state.selected].sort((a, b) => a - b),
        ptW: state.ptW,
        ptH: state.ptH,
      });
    });
  });
}
