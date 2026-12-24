// pdfutil.js — shared PDF helpers: page rendering with pdf.js, merge/extract with pdf-lib.
// Both libraries are vendored locally and lazy-loaded so the app stays fast and offline-first.

let pdfjsPromise = null;
export function ensurePdfjs() {
  if (pdfjsPromise) return pdfjsPromise;
  pdfjsPromise = new Promise((resolve, reject) => {
    if (window.pdfjsLib) return resolve(window.pdfjsLib);
    const s = document.createElement('script');
    s.src = 'pdf.legacy.min.js';
    s.onload = () => {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'pdf.worker.legacy.min.js';
      resolve(window.pdfjsLib);
    };
    s.onerror = () => reject(new Error('pdf.js failed to load'));
    document.head.appendChild(s);
  });
  return pdfjsPromise;
}

let pdflibPromise = null;
export function ensurePdfLib() {
  if (pdflibPromise) return pdflibPromise;
  pdflibPromise = new Promise((resolve, reject) => {
    if (window.PDFLib) return resolve(window.PDFLib);
    const s = document.createElement('script');
    s.src = 'pdf-lib.min.js';
    s.onload = () => resolve(window.PDFLib);
    s.onerror = () => reject(new Error('pdf-lib failed to load'));
    document.head.appendChild(s);
  });
  return pdflibPromise;
}

export async function openPdf(buffer) {
  const lib = await ensurePdfjs();
  return lib.getDocument({ data: buffer }).promise;
}

// Small JPEG thumbnail for the import dialog.
export async function renderPageThumb(pdf, n, targetW = 150) {
  const page = await pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: targetW / base.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d');
  // PDF pages have no background of their own: paint white, or a JPEG comes out black.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.75), ptW: base.width, ptH: base.height };
}

// Full-page JPEG used as a page background in the editor.
export async function renderPageImage(pdf, n, scale = 2) {
  const page = await pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.9), ptW: base.width, ptH: base.height };
}

// "1-3,5" -> [0,1,2,4]. Returns null on invalid input.
export function parseRanges(text, max) {
  const out = new Set();
  const parts = String(text || '').split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  for (const part of parts) {
    const m = part.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (a < 1 || b > max || a > b) return null;
    for (let i = a; i <= b; i++) out.add(i - 1);
  }
  return [...out].sort((x, y) => x - y);
}

export async function mergePdfBuffers(buffers) {
  const { PDFDocument } = await ensurePdfLib();
  const out = await PDFDocument.create();
  for (const buffer of buffers) {
    const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
    const pages = await out.copyPages(src, src.getPageIndices());
    pages.forEach((p) => out.addPage(p));
  }
  return out.save();
}

export async function extractPdfPages(buffer, indices) {
  const { PDFDocument } = await ensurePdfLib();
  const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, indices);
  pages.forEach((p) => out.addPage(p));
  return out.save();
}

export function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.dispatchEvent(new MouseEvent('click'));
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}

export function readFile(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsArrayBuffer(file);
  });
}
