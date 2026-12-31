// gate.js — sign-in, 12-hour free trial countdown and paywall for Glority.
// The server (worker.js) decides the status. This file only shows it.

// ---------- global error guard ----------
// An uncaught error used to leave a white page with no explanation. Now the page
// saves what it can, says what happened in Arabic, and reloads once; if the same
// failure keeps coming back it offers to clean the cache instead of looping.
(function () {
  if (window.__glorityGuard) return;
  window.__glorityGuard = true;
  const KEY = 'gl_err_times';
  const startedAt = Date.now();
  let shown = false;

  function stamps() {
    try { return JSON.parse(sessionStorage.getItem(KEY) || '[]'); } catch (error) { return []; }
  }
  function bump() {
    const now = Date.now();
    const list = stamps().filter((time) => now - time < 60000);
    list.push(now);
    try { sessionStorage.setItem(KEY, JSON.stringify(list)); } catch (error) { /* private mode */ }
    return list.length;
  }
  function describe(error) {
    if (!error) return '';
    if (typeof error === 'string') return error;
    const message = error.message || (error.reason && error.reason.message) || '';
    const where = error.filename ? error.filename + (error.lineno ? ':' + error.lineno : '') : '';
    return (message || 'خطأ غير معروف') + (where ? ' — ' + where : '');
  }
  function ignore(text) {
    return !text || /ResizeObserver|Script error|AbortError|NotAllowedError|The play\(\) request|The user aborted|Failed to fetch|NetworkError|Load failed/i.test(text);
  }

  async function cleanAndReload() {
    try {
      if (window.caches && caches.keys) {
        const keys = await caches.keys();
        await Promise.all(keys.map((key) => caches.delete(key)));
      }
      if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((reg) => reg.unregister()));
      }
    } catch (error) { /* ignore */ }
    location.reload();
  }
  window.__glorityCleanAndReload = cleanAndReload;

  // Once the editor is up and running, a failure is not worth losing the page over: the
  // work is saved, and a small message says what happened. The full card is kept for a
  // failure during start-up, where there is nothing on screen to go back to.
  let softTimer = 0;
  function softToast(text) {
    let box = document.getElementById('gl-soft');
    if (!box) {
      box = document.createElement('div');
      box.id = 'gl-soft';
      box.setAttribute('dir', 'rtl');
      box.style.cssText = 'position:fixed;left:50%;bottom:76px;transform:translateX(-50%);z-index:2147483646;max-width:min(92vw,460px);background:#2a2340;color:#fff;border-radius:12px;padding:11px 16px;font:600 13px Cairo,system-ui,sans-serif;line-height:1.7;box-shadow:0 6px 24px rgba(20,12,40,.35);text-align:center;display:none';
      (document.body || document.documentElement).appendChild(box);
    }
    box.textContent = text;
    box.style.display = 'block';
    clearTimeout(softTimer);
    softTimer = setTimeout(() => { box.style.display = 'none'; }, 4500);
  }
  window.__gloritySoftToast = softToast;

  function overlay(count, detail) {
    if (shown) return;
    shown = true;
    const box = document.createElement('div');
    box.id = 'gl-error';
    box.setAttribute('dir', 'rtl');
    box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#f4f1fb;display:flex;align-items:center;justify-content:center;padding:16px;font-family:Cairo,system-ui,sans-serif;direction:rtl;color:#2a2340;overflow:auto';
    const card = document.createElement('div');
    card.style.cssText = 'background:#fff;border-radius:16px;box-shadow:0 6px 30px rgba(60,40,120,.18);padding:20px;max-width:460px;width:100%;text-align:center';
    card.innerHTML = '<h2 style="margin:0 0 8px;font-size:19px;color:#5b3fa3">حصل خطأ في الصفحة</h2>'
      + '<p style="margin:6px 0;line-height:1.8;font-size:14px">شغلك محفوظ على الجهاز. اضغطي "إعادة التحميل" وكملي عادي.</p>'
      + '<p style="margin:6px 0;line-height:1.8;font-size:14px">لو الرسالة دي ظهرت أكتر من مرة، اضغطي "تنظيف الكاش" وبعدها افتحي الموقع تاني.</p>'
      + '<p id="gl-error-detail" style="margin:10px 0;font-size:11px;color:#8a80a8;word-break:break-word"></p>'
      + '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:12px">'
      + '<button type="button" id="gl-error-reload" onclick="location.reload()" style="border:0;border-radius:10px;background:#7c5cbf;color:#fff;font:700 14px Cairo,system-ui,sans-serif;padding:11px 18px;cursor:pointer">إعادة التحميل</button>'
      + '<button type="button" id="gl-error-clean" onclick="if(window.__glorityCleanAndReload){window.__glorityCleanAndReload()}else{location.reload()}" style="border:1px solid #cfc6e6;border-radius:10px;background:#fff;color:#5b3fa3;font:700 14px Cairo,system-ui,sans-serif;padding:11px 18px;cursor:pointer">تنظيف الكاش</button>'
      + '<button type="button" id="gl-error-stay" onclick="var b=document.getElementById(\'gl-error\');if(b)b.remove()" style="border:0;background:none;color:#8a80a8;font:600 12px Cairo,system-ui,sans-serif;padding:11px;cursor:pointer">إغلاق الرسالة</button>'
      + '</div>';
    box.appendChild(card);
    (document.body || document.documentElement).appendChild(box);
    const detailEl = card.querySelector('#gl-error-detail');
    if (detailEl) detailEl.textContent = count > 1 ? detail + ' (تكرر ' + count + ' مرات)' : detail;
    card.querySelector('#gl-error-reload').onclick = () => location.reload();
    card.querySelector('#gl-error-clean').onclick = () => cleanAndReload();
    card.querySelector('#gl-error-stay').onclick = () => { box.remove(); shown = false; };
    // Reload on its own only while the page is still starting up, and never in a loop.
    if (count === 1 && Date.now() - startedAt < 20000) {
      setTimeout(() => { if (document.body && document.body.contains(box)) location.reload(); }, 5000);
    }
  }

  async function handle(error, text) {
    const message = text || describe(error);
    if (ignore(message)) return;
    if (window.__glorityEditorReady || window.__glorityBusy) {
      // The editor is already open: keep it open, say it in one small line, and save
      // behind the message so the answer is instant.
      console.error(error);
      softToast('حصلت مشكلة صغيرة — جرّبي تاني.');
      try { if (typeof window.__gloritySave === 'function') await Promise.race([window.__gloritySave(), new Promise((resolve) => setTimeout(resolve, 3000))]); } catch (saveError) { /* ignore */ }
      return;
    }
    const count = bump();
    try {
      if (typeof window.__gloritySave === 'function') {
        await Promise.race([window.__gloritySave(), new Promise((resolve) => setTimeout(resolve, 3000))]);
      }
    } catch (saveError) { /* ignore */ }
    overlay(count, message);
  }

  window.addEventListener('error', (event) => {
    const target = event && event.target;
    if (target && target !== window && target.tagName === 'IMG') return;
    if (target && target !== window && (target.tagName === 'SCRIPT' || target.tagName === 'LINK')) {
      const where = target.src || target.href || '';
      // A web font that will not load is reported by the editor itself, in its own words.
      if (/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(where)) return;
      if (target.getAttribute && target.getAttribute('data-gl-quiet') === '1') return;
      handle(null, 'ملف مش محمّل: ' + where);
      return;
    }
    handle(event);
  }, true);
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event && event.reason;
    if (!reason) return;
    if (reason.name === 'AbortError') return;
    handle(null, (reason && reason.message) || String(reason));
  });
})();


const TOKEN_KEY = 'es_token';
const CACHE_KEY = 'es_me';

const css = `
#es-gate{position:fixed;inset:0;z-index:99999;background:#f4f1fb;display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:20px 12px;font-family:Cairo,system-ui,sans-serif;direction:rtl;color:#2a2340}
#es-gate .es-card{background:#fff;border-radius:16px;box-shadow:0 6px 30px rgba(60,40,120,.15);padding:22px;width:100%;max-width:460px;margin:auto}
#es-gate h2{margin:0 0 6px;font-size:20px;color:#5b3fa3}
#es-gate p{margin:6px 0;line-height:1.7;font-size:14px}
#es-gate label{display:block;font-size:13px;font-weight:700;margin:10px 0 4px}
#es-gate input,#es-gate select{width:100%;box-sizing:border-box;padding:11px;border:1px solid #cfc6e6;border-radius:10px;font:inherit;font-size:15px;background:#fff;color:inherit}
#es-gate button{font:inherit;cursor:pointer;border:0;border-radius:10px;padding:12px 16px;font-weight:700;font-size:15px}
#es-gate .es-main{background:#7c5cbf;color:#fff;width:100%;margin-top:14px}
#es-gate .es-main:disabled{opacity:.6}
#es-gate .es-link{background:none;color:#5b3fa3;padding:8px;font-size:13px;text-decoration:underline}
#es-gate .es-tabs{display:flex;gap:6px;margin:10px 0}
#es-gate .es-tabs button{flex:1;background:#ece6f7;color:#5b3fa3}
#es-gate .es-tabs button.on{background:#7c5cbf;color:#fff}
#es-gate .es-err{color:#b3261e;font-size:13px;min-height:18px;margin-top:8px}
#es-gate .es-ok{color:#1b6e3a;font-weight:700}
#es-gate .es-box{background:#f7f4fd;border-radius:10px;padding:10px;margin:8px 0;font-size:14px;line-height:1.7}
#es-gate .es-plan{display:flex;align-items:center;gap:8px;padding:10px;border:1px solid #cfc6e6;border-radius:10px;margin:6px 0;cursor:pointer}
#es-gate .es-plan input{width:auto}
#es-gate .es-plan.on{border-color:#7c5cbf;background:#f1ebfc}
#es-pill{position:fixed;bottom:10px;left:10px;z-index:9000;background:#2a2340;color:#fff;border-radius:20px;padding:6px 12px;font:700 12px Cairo,system-ui,sans-serif;direction:rtl;display:flex;gap:10px;align-items:center;opacity:.92}
#es-pill.warn{background:#b3261e}
#es-pill button{background:none;border:0;color:#d9c9ff;font:inherit;cursor:pointer;text-decoration:underline;padding:0}
#es-gate .es-code{font:700 26px monospace;letter-spacing:6px;text-align:center;direction:ltr}
#es-gate .es-link{background:none;border:0;color:#5b3fa3;text-decoration:underline;cursor:pointer;font:inherit;margin-top:8px}
#es-ctl{position:fixed;bottom:22px;left:50%;transform:translateX(-50%);z-index:100000;font:600 11px Cairo,system-ui,sans-serif;color:#7a6aa8;background:rgba(255,255,255,.85);padding:1px 10px;border-radius:10px;text-decoration:none;direction:rtl}
#es-bell{position:fixed;bottom:10px;right:10px;z-index:100000;background:#7c5cbf;color:#fff;border:0;border-radius:22px;padding:8px 14px;font:700 13px Cairo,system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.25);direction:rtl}
#es-bell b{background:#e11d48;color:#fff;border-radius:10px;padding:0 6px;margin-inline-start:6px;font-size:12px}
#es-inbox{position:fixed;inset:0;z-index:100001;background:rgba(30,20,60,.55);display:flex;align-items:flex-end;justify-content:center;direction:rtl;font-family:Cairo,system-ui,sans-serif}
#es-inbox .es-ib{background:#fff;width:100%;max-width:480px;height:80vh;border-radius:16px 16px 0 0;display:flex;flex-direction:column;overflow:hidden}
#es-inbox .es-ib-h{display:flex;justify-content:space-between;align-items:center;padding:12px 16px;background:#5b3fa3;color:#fff;font-weight:700}
#es-inbox .es-ib-h button{background:none;border:0;color:#fff;font-size:22px;cursor:pointer}
#es-inbox .es-ib-list{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:8px;background:#f7f4fd}
#es-inbox .es-m{max-width:85%;padding:8px 12px;border-radius:12px;font-size:14px;line-height:1.6;white-space:pre-wrap;word-break:break-word}
#es-inbox .es-m small{display:block;opacity:.6;font-size:11px;margin-top:2px}
#es-inbox .es-m.admin{background:#fff;border:1px solid #d9cff2;align-self:flex-start}
#es-inbox .es-m.broadcast{background:#fff7d6;border:1px solid #ecd98a;align-self:center;text-align:center}
#es-inbox .es-m.me{background:#7c5cbf;color:#fff;align-self:flex-end}
#es-inbox .es-m.new{box-shadow:0 0 0 2px #e11d48}
#es-inbox .es-ib-f{display:flex;gap:8px;padding:10px;border-top:1px solid #e3dcf5}
#es-inbox .es-ib-f textarea{flex:1;border:1px solid #cfc6e6;border-radius:10px;padding:8px;font:inherit;font-size:14px;resize:none;height:44px}
#es-inbox .es-ib-f button{background:#7c5cbf;color:#fff;border:0;border-radius:10px;padding:0 16px;font:700 14px Cairo,system-ui,sans-serif;cursor:pointer}
#es-inbox .es-ib-e{color:#b3261e;font-size:12px;padding:0 12px;min-height:16px}
#es-sub-btn{position:fixed;top:50%;right:0;transform:translateY(-50%);z-index:100002;background:#7c5cbf;color:#fff;border:0;border-radius:14px 0 0 14px;padding:14px 9px;font:700 13px Cairo,system-ui,sans-serif;cursor:pointer;box-shadow:-2px 2px 12px rgba(60,40,120,.35);writing-mode:vertical-rl;letter-spacing:2px;direction:rtl;line-height:1}
#es-sub-btn:active{background:#5b3fa3}
#es-sub{position:fixed;inset:0;z-index:100003;background:rgba(30,20,60,.55);display:flex;align-items:center;justify-content:center;direction:rtl;font-family:Cairo,system-ui,sans-serif;padding:12px}
#es-sub .es-sheet{background:#fff;border-radius:16px;width:100%;max-width:430px;max-height:88vh;overflow:auto;color:#2a2340}
#es-sub .es-sh-h{position:sticky;top:0;display:flex;align-items:center;justify-content:space-between;gap:10px;background:#5b3fa3;color:#fff;padding:12px 14px;font-weight:700;font-size:16px}
#es-sub .es-sh-x{background:none;border:0;color:#fff;font-size:24px;line-height:1;cursor:pointer;padding:0 4px}
#es-sub .es-sh-b{padding:14px}
#es-sub .es-sh-b p{margin:6px 0;line-height:1.7;font-size:14px}
#es-sub .es-sh-b label{display:block;font-size:13px;font-weight:700;margin:10px 0 4px}
#es-sub .es-sh-b input,#es-sub .es-sh-b select{width:100%;box-sizing:border-box;padding:10px;border:1px solid #cfc6e6;border-radius:10px;font:inherit;font-size:15px;background:#fff;color:inherit}
#es-sub .es-plan{display:flex;align-items:center;gap:8px;padding:10px;border:1px solid #cfc6e6;border-radius:10px;margin:6px 0;cursor:pointer;font-size:14px}
#es-sub .es-plan input{width:auto}
#es-sub .es-plan.on{border-color:#7c5cbf;background:#f1ebfc}
#es-sub .es-box{background:#f7f4fd;border-radius:10px;padding:10px;margin:8px 0;font-size:14px;line-height:1.7}
#es-sub .es-main{background:#7c5cbf;color:#fff;width:100%;border:0;border-radius:10px;padding:12px;font:700 15px Cairo,system-ui,sans-serif;margin-top:12px;cursor:pointer}
#es-sub .es-main:disabled{opacity:.6}
#es-sub .es-err{color:#b3261e;font-size:13px;min-height:18px;margin-top:8px}
#es-sub .es-ok{color:#1b6e3a;font-weight:700}
#contact-box.es-cbar{position:fixed;bottom:2px;left:50%;transform:translateX(-50%);z-index:8000;font:600 10px Cairo,system-ui,sans-serif;background:rgba(42,35,64,.78);color:#fff;padding:2px 10px;border-radius:10px;direction:rtl;white-space:nowrap;max-width:62vw;overflow:hidden;text-overflow:ellipsis}
#contact-box.es-cbar span{margin:0 6px}
`;

const style = document.createElement('style');
style.textContent = css;
document.documentElement.appendChild(style);

let gateEl = null;
let pillEl = null;
let state = null;
let tick = null;
let recheck = null;
let publicInfo = null;

function token() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

// بعد تسجيل الدخول: الرجوع للقسم اللي كانت قاصده (?next=/editor) بدل الصفحة الرئيسية.
function nextTarget() {
  try {
    const n = new URLSearchParams(location.search).get('next');
    if (!n || n.charAt(0) !== '/' || n.charAt(1) === '/' || n.indexOf(':') >= 0) return '';
    return n.slice(0, 300);
  } catch (e) { return ''; }
}

function deviceId() {
  try {
    let id = localStorage.getItem('gl_dev');
    if (!/^[a-z0-9]{20,64}$/.test(id || '')) {
      const a = new Uint8Array(16);
      crypto.getRandomValues(a);
      id = Array.from(a, (n) => n.toString(36).padStart(2, '0')).join('').slice(0, 32);
      localStorage.setItem('gl_dev', id);
    }
    return id;
  } catch (e) { return ''; }
}

async function api(path, body) {
  const headers = { 'content-type': 'application/json' };
  if (token()) headers.authorization = 'Bearer ' + token();
  headers['x-device'] = deviceId();
  // A request that never answers used to freeze the page on "جاري التحقق".
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 12000) : null;
  let res;
  try {
    res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!data) throw new Error('network');
  data.httpStatus = res.status;
  return data;
}

function el(html) {
  const d = document.createElement('div');
  d.innerHTML = html.trim();
  return d.firstChild;
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function showGate(inner) {
  const sb = document.getElementById('es-sub-btn');
  if (sb) sb.hidden = true;
  if (!gateEl) {
    gateEl = document.createElement('div');
    gateEl.id = 'es-gate';
    document.documentElement.appendChild(gateEl);
  }
  gateEl.innerHTML = '';
  gateEl.appendChild(inner);
}
function hideGate() {
  const sb = document.getElementById('es-sub-btn');
  if (sb) sb.hidden = false;
  if (gateEl) { gateEl.remove(); gateEl = null; }
}

function saveCache(me, email) {
  localStorage.setItem(CACHE_KEY, JSON.stringify({ me, email, localAt: Date.now() }));
}
function readCache() {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { return null; }
}
function serverNow(me, localAt) {
  return me.now + (Date.now() - localAt);
}

function signOutLocal() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(CACHE_KEY);
}

// One-time on this browser: old sessions made before accounts were separated are signed out, so the
// first account that signs in afterwards becomes the owner of the projects already saved here.
if (localStorage.getItem(TOKEN_KEY) && !localStorage.getItem('gl_legacy_owner')) signOutLocal();

async function logout() {
  try { await api('/api/logout', {}); } catch (e) { /* offline */ }
  signOutLocal();
  location.href = './';
}
window.__gate = { logout };

function fmt(ms) {
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return p(h) + ':' + p(m) + ':' + p(sec);
}

function savedRef() {
  try {
    const q = new URLSearchParams(location.search).get('ref');
    if (q) localStorage.setItem('gl_ref', q.slice(0, 20));
    return localStorage.getItem('gl_ref') || '';
  } catch (e) { return ''; }
}

function showVerify(me, email) {
  hideBell();
  const note = sessionStorage.getItem('gl_note') || '';
  sessionStorage.removeItem('gl_note');
  const card = el(`<div class="es-card">
    <h2>تأكيد الإيميل</h2>
    <p>بعتنالك كود من 6 أرقام على <b dir="ltr">${esc(email)}</b>. اكتبيه هنا. شوفي كمان في Spam.</p>
    <input id="es-code" class="es-code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="------">
    <div class="es-err" id="es-err">${esc(note)}</div>
    <button class="es-main" id="es-vgo">تأكيد</button>
    <button class="es-link" id="es-resend">إعادة إرسال الكود</button>
    <button class="es-link" id="es-out">خروج</button>
  </div>`);
  const err = card.querySelector('#es-err');
  const go = card.querySelector('#es-vgo');
  const rs = card.querySelector('#es-resend');
  let wait = 60;
  const t = setInterval(() => {
    if (!document.body.contains(card)) { clearInterval(t); return; }
    wait--;
    if (wait > 0) { rs.disabled = true; rs.textContent = 'إعادة الإرسال بعد ' + wait + ' ثانية'; }
    else { rs.disabled = false; rs.textContent = 'إعادة إرسال الكود'; clearInterval(t); }
  }, 1000);
  rs.disabled = true; rs.textContent = 'إعادة الإرسال بعد 60 ثانية';
  rs.onclick = async () => {
    rs.disabled = true; err.textContent = '';
    try {
      const r = await api('/api/verify/resend', {});
      if (r.ok) { err.style.color = '#1b6e3a'; err.textContent = 'بعتنا كود جديد'; }
      else { err.style.color = ''; err.textContent = r.error || 'حصل خطأ'; }
    } catch (e) { err.textContent = 'مفيش اتصال بالإنترنت'; }
    wait = 60;
    const t2 = setInterval(() => {
      if (!document.body.contains(card)) { clearInterval(t2); return; }
      wait--;
      if (wait > 0) { rs.disabled = true; rs.textContent = 'إعادة الإرسال بعد ' + wait + ' ثانية'; }
      else { rs.disabled = false; rs.textContent = 'إعادة إرسال الكود'; clearInterval(t2); }
    }, 1000);
  };
  const run = async () => {
    const code = card.querySelector('#es-code').value.replace(/\D/g, '');
    if (code.length !== 6) { err.style.color = ''; err.textContent = 'اكتبي الكود من 6 أرقام'; return; }
    go.disabled = true; err.textContent = '';
    try {
      const r = await api('/api/verify', { code });
      if (!r.ok) { err.style.color = ''; err.textContent = r.error || 'الكود غلط'; go.disabled = false; return; }
      saveCache(r.me, r.email || email);
      apply(r.me, r.email || email, false);
      api('/api/me').then((x) => { if (x && x.ok) setUnread(x.unread || 0); }).catch(() => {});
    } catch (e) { err.textContent = 'مفيش اتصال بالإنترنت'; go.disabled = false; }
  };
  go.onclick = run;
  card.querySelector('#es-code').onkeydown = (e) => { if (e.key === 'Enter') run(); };
  card.querySelector('#es-out').onclick = logout;
  showGate(card);
}

function showAuth(mode, message) {
  hideBell();
  mode = mode || 'login';
  const card = el(`<div class="es-card">
    <h2>جلوريتي إيديتور</h2>
    <p>سجلي دخول عشان تستخدمي البرنامج. أول استخدام مجاني ٢٤ ساعة.</p>
    <div class="es-tabs"><button data-m="login">دخول</button><button data-m="signup">حساب جديد</button></div>
    <label>الإيميل</label><input type="email" id="es-email" autocomplete="email" dir="ltr">
    <label>الباسورد</label><input type="password" id="es-pass" autocomplete="${mode === 'signup' ? 'new-password' : 'current-password'}" dir="ltr">
    ${mode === 'signup' ? '<label>كود الدعوة (اختياري)</label><input id="es-ref" dir="ltr" maxlength="20" autocomplete="off" value="' + esc(savedRef()) + '">' : ''}
    <div class="es-err" id="es-err">${esc(message || '')}</div>
    <button class="es-main" id="es-go">${mode === 'signup' ? 'إنشاء الحساب وبدء الفترة المجانية' : 'دخول'}</button>
  </div>`);
  card.querySelectorAll('.es-tabs button').forEach((b) => {
    if (b.dataset.m === mode) b.classList.add('on');
    b.onclick = () => showAuth(b.dataset.m);
  });
  const go = card.querySelector('#es-go');
  const run = async () => {
    const email = card.querySelector('#es-email').value.trim();
    const password = card.querySelector('#es-pass').value;
    const err = card.querySelector('#es-err');
    err.textContent = '';
    go.disabled = true;
    try {
      const payload = { email, password };
      if (mode === 'signup') { const rf = card.querySelector('#es-ref'); if (rf && rf.value.trim()) payload.ref = rf.value.trim(); }
      const res = await api(mode === 'signup' ? '/api/signup' : '/api/login', payload);
      if (!res.ok) { err.textContent = res.error || 'حصل خطأ'; go.disabled = false; return; }
      localStorage.setItem(TOKEN_KEY, res.token);
      saveCache(res.me, res.email);
      if (mode === 'signup' && res.sent === false) sessionStorage.setItem('gl_note', res.sendError || 'مقدرناش نبعت الكود. اضغطي إعادة الإرسال');
      if (!localStorage.getItem('gl_legacy_owner')) localStorage.setItem('gl_legacy_owner', String(res.email || email).toLowerCase());
      // لو جاية من قسم معيّن، نرجّعها لنفس القسم بعد الدخول
      const nx = nextTarget();
      if (nx) { location.href = nx; return; }
      // reload so the page opens this account's own local data
      location.reload();
      return;
      api('/api/me').then((r) => { if (r && r.ok && r.me.status !== 'unverified') setUnread(r.unread || 0); }).catch(() => {});
    } catch (e) {
      err.textContent = 'مفيش اتصال بالإنترنت';
      go.disabled = false;
    }
  };
  go.onclick = run;
  card.querySelector('#es-pass').onkeydown = (e) => { if (e.key === 'Enter') run(); };
  showGate(card);
}

async function loadPublic() {
  try {
    const res = await api('/api/public');
    if (res.ok) publicInfo = res;
  } catch (e) { /* keep old */ }
  return publicInfo || { methods: [], contacts: [], plans: [] };
}

async function showPaywall(me, email, pending, notice) {
  const info = await loadPublic();
  const suspended = me.status === 'suspended';
  const plans = info.plans.map((p, i) => `<label class="es-plan ${i === 0 ? 'on' : ''}"><input type="radio" name="es-plan" value="${p.id}" ${i === 0 ? 'checked' : ''}><span><b>${esc(p.name)}</b> (${p.days} يوم) ${p.price ? ' - ' + esc(p.price) : ''}</span></label>`).join('');
  const methods = info.methods.map((m) => `<div class="es-box"><b>${esc(m.name)}</b>${m.number ? '<br><span dir="ltr" style="font-weight:700">' + esc(m.number) + '</span>' : ''}${m.note ? '<br>' + esc(m.note) : ''}</div>`).join('');
  const contacts = info.contacts.map((c) => `<div>${esc(c.label)}: <b dir="ltr">${esc(c.number)}</b></div>`).join('');
  const methodOptions = info.methods.map((m) => `<option>${esc(m.name)}</option>`).join('');
  let inner;
  if (pending) {
    inner = `<h2>طلبك اتبعت</h2><p class="es-ok">استني التأكيد. أول ما يتأكد البرنامج هيفتح لوحده.</p>${contacts ? '<p>للاستعجال تواصلي:</p><div class="es-box">' + contacts + '</div>' : ''}<button class="es-link" id="es-out">خروج</button>`;
  } else {
    inner = `<h2>${suspended ? 'الحساب موقوف' : me.subEnd ? 'الاشتراك خلص' : 'الفترة المجانية خلصت'}</h2>
      <p>${suspended ? 'الحساب موقوف دلوقتي. تقدري تبعتي رسالة من زرار الرسائل أو تشتركي من هنا وهيتفتح بعد التأكيد.' : 'للاستمرار في استخدام البرنامج محتاج دفع.'} ${esc(email)}</p>
      ${info.plans.length ? '<label>اختاري الباقة</label>' + plans : '<p>الباقات لسه متضافتش. تواصلي معانا.</p>'}
      ${methods ? '<label>طرق الدفع</label>' + methods : ''}
      ${info.plans.length ? `<label>طريقة الدفع اللي هتستخدميها</label><select id="es-method">${methodOptions}</select>
      <label>اسمك</label><input id="es-payer" autocomplete="name">
      <label>رقم تواصل (واتساب أو تليفون)</label><input id="es-contact" type="tel" dir="ltr" autocomplete="tel">
      <label>رقم العملية أو الرقم اللي حولتي منه (اختياري)</label><input id="es-ref">
      <div class="es-err" id="es-err">${esc(notice || '')}</div>
      <button class="es-main" id="es-pay">حولت، ابعتي الطلب</button>` : ''}
      ${contacts ? '<label>للتواصل</label><div class="es-box">' + contacts + '</div>' : ''}
      <button class="es-link" id="es-out">خروج</button>`;
  }
  const card = el('<div class="es-card">' + inner + '</div>');
  const out = card.querySelector('#es-out');
  if (out) out.onclick = logout;
  card.querySelectorAll('.es-plan').forEach((row) => {
    row.onclick = () => {
      card.querySelectorAll('.es-plan').forEach((r) => r.classList.remove('on'));
      row.classList.add('on');
    };
  });
  const pay = card.querySelector('#es-pay');
  if (pay) {
    pay.onclick = async () => {
      const err = card.querySelector('#es-err');
      const planInput = card.querySelector('input[name="es-plan"]:checked');
      const methodSel = card.querySelector('#es-method');
      pay.disabled = true;
      err.textContent = '';
      try {
        const res = await api('/api/pay-request', {
          plan_id: planInput ? planInput.value : 0,
          method: methodSel ? methodSel.value : '',
          payer: card.querySelector('#es-payer').value,
          contact: card.querySelector('#es-contact').value,
          reference: card.querySelector('#es-ref').value,
        });
        if (!res.ok) { err.textContent = res.error || 'حصل خطأ'; pay.disabled = false; return; }
        showPaywall(me, email, true);
      } catch (e) {
        err.textContent = 'مفيش اتصال بالإنترنت';
        pay.disabled = false;
      }
    };
  }
  showGate(card);
}

// ---------- subscription sheet (side button + one automatic reminder) ----------
const SUB_KEY = 'gl_sub';
let subEl = null;
let subTimer = null;

function subState() {
  try { return JSON.parse(sessionStorage.getItem(SUB_KEY) || '{}'); } catch (e) { return {}; }
}
function setSubState(patch) {
  const next = Object.assign(subState(), patch);
  try { sessionStorage.setItem(SUB_KEY, JSON.stringify(next)); } catch (e) { /* private mode */ }
  return next;
}

function closeSubscription() {
  if (subEl) { subEl.remove(); subEl = null; }
  setSubState({ closed: true });
}

function statusLine(me) {
  const now = serverNow(me, state && state.localAt ? state.localAt : Date.now());
  const left = Math.max(0, (me.accessUntil || 0) - now);
  if (me.status === 'active') {
    const days = Math.max(1, Math.ceil(left / 86400000));
    const when = new Date(me.accessUntil).toLocaleDateString('ar-EG', { day: 'numeric', month: 'long', year: 'numeric' });
    return 'اشتراكك ساري لحد ' + when + ' (فاضل ' + days + ' يوم).';
  }
  if (me.status === 'trial') return 'انتي في الفترة التجريبية المجانية، فاضل ' + fmt(left) + '.';
  if (me.status === 'suspended') return 'الحساب موقوف دلوقتي. لو اشتركتي هيتفتح بعد تأكيد الدفع.';
  if (me.status === 'expired') return 'الاشتراك خلص. جددي عشان تكملي شغلك.';
  return 'حالة الحساب: ' + (me.status || 'غير معروفة');
}

async function openSubscription(me, email) {
  if (subEl) return;
  const info = await loadPublic();
  const plans = (info.plans || []).map((p, i) => '<label class="es-plan ' + (i === 0 ? 'on' : '') + '"><input type="radio" name="es-sub-plan" value="' + p.id + '"' + (i === 0 ? ' checked' : '') + '><span><b>' + esc(p.name) + '</b> (' + p.days + ' يوم)' + (p.price ? ' - ' + esc(p.price) : '') + '</span></label>').join('');
  const methods = (info.methods || []).map((m) => '<div class="es-box"><b>' + esc(m.name) + '</b>' + (m.number ? '<br><span dir="ltr" style="font-weight:700">' + esc(m.number) + '</span>' : '') + (m.note ? '<br>' + esc(m.note) : '') + '</div>').join('');
  const contacts = (info.contacts || []).map((c) => '<div>' + esc(c.label) + ': <b dir="ltr">' + esc(c.number) + '</b></div>').join('');
  const methodOptions = (info.methods || []).map((m) => '<option>' + esc(m.name) + '</option>').join('');
  const canAsk = Boolean(info.plans && info.plans.length);

  const box = el('<div id="es-sub"><div class="es-sheet">'
    + '<div class="es-sh-h"><span>الاشتراك</span><button class="es-sh-x" aria-label="إغلاق">×</button></div>'
    + '<div class="es-sh-b">'
    + '<div class="es-box"><b>' + esc(email || '') + '</b><br>' + esc(statusLine(me)) + '</div>'
    + (plans ? '<label>الباقات</label>' + plans : '<p>الباقات لسه متضافتش. كلميني على الأرقام اللي تحت.</p>')
    + (methods ? '<label>طرق الدفع</label>' + methods : '')
    + (canAsk ? '<label>طريقة الدفع اللي هتستخدميها</label><select class="es-sub-method">' + methodOptions + '</select>'
      + '<label>اسمك</label><input class="es-sub-payer" autocomplete="name">'
      + '<label>رقم تواصل (واتساب أو تليفون)</label><input class="es-sub-contact" type="tel" dir="ltr" autocomplete="tel">'
      + '<label>رقم العملية أو الرقم اللي حولتي منه (اختياري)</label><input class="es-sub-ref">'
      + '<div class="es-err"></div>'
      + '<button class="es-main">حولت، ابعتي الطلب</button>' : '')
    + (contacts ? '<label>للتواصل</label><div class="es-box">' + contacts + '</div>' : '')
    + '</div></div></div>');
  document.documentElement.appendChild(box);
  subEl = box;

  box.querySelector('.es-sh-x').onclick = closeSubscription;
  box.onclick = (e) => { if (e.target === box) closeSubscription(); };
  box.querySelectorAll('.es-plan').forEach((row) => {
    row.onclick = () => {
      box.querySelectorAll('.es-plan').forEach((r) => r.classList.remove('on'));
      row.classList.add('on');
    };
  });

  const pay = box.querySelector('.es-main');
  if (pay) {
    pay.onclick = async () => {
      const err = box.querySelector('.es-err');
      const plan = box.querySelector('input[name="es-sub-plan"]:checked');
      const method = box.querySelector('.es-sub-method');
      const payer = box.querySelector('.es-sub-payer');
      const contact = box.querySelector('.es-sub-contact');
      err.textContent = '';
      if (!payer.value.trim() || !contact.value.trim()) { err.textContent = 'اكتبي اسمك ورقم تواصلك.'; return; }
      pay.disabled = true;
      try {
        const res = await api('/api/pay-request', {
          plan_id: plan ? plan.value : 0,
          method: method ? method.value : '',
          payer: payer.value.trim(),
          contact: contact.value.trim(),
          reference: box.querySelector('.es-sub-ref').value.trim(),
        });
        if (!res.ok) { err.textContent = res.error || 'حصل خطأ، حاولي تاني'; pay.disabled = false; return; }
        box.querySelector('.es-sh-b').innerHTML = '<p class="es-ok">طلبك اتبعت. استني التأكيد، وأول ما يتأكد البرنامج هيفتح لوحده.</p>'
          + (contacts ? '<div class="es-box">' + contacts + '</div>' : '');
      } catch (e) {
        err.textContent = 'مفيش اتصال بالإنترنت';
        pay.disabled = false;
      }
    };
  }
}

function mountSubButton(me, email) {
  let btn = document.getElementById('es-sub-btn');
  if (!btn) {
    btn = document.createElement('button');
    btn.id = 'es-sub-btn';
    btn.type = 'button';
    btn.textContent = 'الاشتراك';
    document.documentElement.appendChild(btn);
  }
  btn.onclick = () => openSubscription(me, email);
  btn.hidden = Boolean(gateEl);
}

function scheduleSubPopup(me, email) {
  if (!subState().t) setSubState({ t: Date.now() });
  const st = subState();
  if (st.closed || st.shown) return;
  if (me.status === 'active') return;   // اشتراك ساري: مفيش تنبيه تلقائي
  if (subTimer) return;
  const wait = Math.max(2000, 30 * 60 * 1000 - (Date.now() - (st.t || Date.now())));
  subTimer = setTimeout(() => {
    subTimer = null;
    const now = subState();
    if (now.closed || now.shown) return;
    if (!state || !state.me || state.me.status === 'active') return;
    setSubState({ shown: true });
    openSubscription(state.me, state.email);
  }, wait);
}

let refAvail = null;
async function openInvite() {
  if (document.getElementById('es-inv')) return;
  const box = el('<div id="es-inv" style="position:fixed;inset:0;z-index:100001;background:rgba(30,20,60,.55);display:flex;align-items:center;justify-content:center;direction:rtl;font-family:Cairo,system-ui,sans-serif"><div style="background:#fff;border-radius:16px;padding:20px;width:92%;max-width:380px;line-height:1.8"><p>جاري التحميل...</p></div></div>');
  document.documentElement.appendChild(box);
  box.onclick = (e) => { if (e.target === box) box.remove(); };
  const inner = box.firstChild;
  try {
    const r = await api('/api/referral');
    if (!r.ok) { inner.innerHTML = '<p>' + esc(r.error || 'حصل خطأ') + '</p>'; return; }
    const link = location.origin + '/?ref=' + r.code;
    inner.innerHTML = '<h3 style="margin:0 0 8px">ادعي صحابك واكسبي وقت</h3><p style="margin:0 0 8px">كل صاحبة تسجل بالكود وتأكد إيميلها بتديكي ' + r.perInvite + ' ساعة زيادة (أقصى ' + r.maxInvites + ' دعوات، يعني ' + r.capHours + ' ساعات).</p><div style="background:#f7f4fd;border-radius:10px;padding:10px;text-align:center"><b dir="ltr" style="font-size:22px;letter-spacing:4px">' + esc(r.code) + '</b></div><p style="margin:8px 0">ساعات إضافية معاكي: <b>' + r.bonusHours + '</b> (دعوات ناجحة: ' + r.count + ')</p><button id="es-inv-c" style="width:100%;padding:10px;border:0;border-radius:10px;background:#7c5cbf;color:#fff;font:700 15px Cairo,system-ui,sans-serif">نسخ رابط الدعوة</button><div id="es-inv-m" style="text-align:center;color:#1b6e3a;min-height:20px;margin-top:6px"></div>';
    inner.querySelector('#es-inv-c').onclick = async () => {
      let ok = false;
      try { await navigator.clipboard.writeText(link); ok = true; } catch (e) { /* fall through */ }
      inner.querySelector('#es-inv-m').textContent = ok ? 'اتنسخ' : link;
    };
  } catch (e) { inner.innerHTML = '<p>مفيش اتصال بالإنترنت</p>'; }
}

function showPill(me, email) {
  if (!pillEl) {
    pillEl = document.createElement('div');
    pillEl.id = 'es-pill';
    document.documentElement.appendChild(pillEl);
  }
  const left = me.accessUntil - serverNow(me, state.localAt);
  const label = me.status === 'trial' ? 'فترة تجريبية مجانية: ' + fmt(left) : 'الاشتراك باقي: ' + Math.max(1, Math.ceil(left / 86400000)) + ' يوم';
  pillEl.className = me.status === 'trial' && left < 3600000 ? 'warn' : '';
  pillEl.innerHTML = '<span>' + label + '</span>' + (refAvail ? '<button id="es-pill-ref">🎁 دعوة</button>' : '') + '<button id="es-pill-out">خروج</button>';
  pillEl.querySelector('#es-pill-out').onclick = logout;
  const rb = pillEl.querySelector('#es-pill-ref');
  if (rb) rb.onclick = openInvite;
  if (refAvail === null) {
    refAvail = false;
    api('/api/referral').then((r) => { refAvail = !!(r && r.ok); if (refAvail && state) showPill(state.me, state.email); }).catch(() => { refAvail = null; });
  }
}
function hidePill() {
  if (pillEl) { pillEl.remove(); pillEl = null; }
}


// ---------- inbox (messages with the admin) ----------
let bellEl = null;
let unreadCount = 0;

function setUnread(n) {
  unreadCount = n || 0;
  if (!token() || (state && state.me.status === 'unverified')) { hideBell(); return; }
  if (!bellEl) {
    bellEl = document.createElement('button');
    bellEl.id = 'es-bell';
    bellEl.onclick = openInbox;
    document.documentElement.appendChild(bellEl);
  }
  bellEl.style.bottom = /editor/.test(location.pathname) ? '92px' : '10px';
  bellEl.innerHTML = '🔔 الرسائل' + (unreadCount ? '<b>' + unreadCount + '</b>' : '');
}
function hideBell() {
  if (bellEl) { bellEl.remove(); bellEl = null; }
}

async function openInbox() {
  if (document.getElementById('es-inbox')) return;
  const box = el(`<div id="es-inbox"><div class="es-ib">
    <div class="es-ib-h"><span>الرسائل</span><button id="es-ib-x" aria-label="إغلاق">×</button></div>
    <div class="es-ib-list" id="es-ib-list"><p>جاري التحميل...</p></div>
    <div class="es-ib-e" id="es-ib-e"></div>
    <div class="es-ib-f"><textarea id="es-ib-t" maxlength="1000" placeholder="اكتبي رسالة للإدارة"></textarea><button id="es-ib-s">إرسال</button></div>
  </div></div>`);
  document.documentElement.appendChild(box);
  const list = box.querySelector('#es-ib-list');
  const err = box.querySelector('#es-ib-e');
  const close = () => { box.remove(); };
  box.querySelector('#es-ib-x').onclick = close;
  box.onclick = (e) => { if (e.target === box) close(); };
  const draw = (messages) => {
    if (!messages.length) { list.innerHTML = '<p style="text-align:center;color:#777">مفيش رسائل لسه.</p>'; return; }
    list.innerHTML = messages.map((m) => `<div class="es-m ${m.kind}${m.unread ? ' new' : ''}">${esc(m.body)}<small>${m.kind === 'broadcast' ? 'من الإدارة (للجميع) - ' : m.kind === 'admin' ? 'من الإدارة - ' : ''}${new Date(m.at).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' })}</small></div>`).join('');
    list.scrollTop = list.scrollHeight;
  };
  const load = async (markRead) => {
    try {
      const res = await api('/api/messages');
      if (!res.ok) { list.innerHTML = '<p>' + esc(res.error || 'حصل خطأ') + '</p>'; return; }
      draw(res.messages);
      if (markRead) { await api('/api/messages/read', {}); setUnread(0); }
    } catch (e) {
      list.innerHTML = '<p>مفيش اتصال بالإنترنت</p>';
    }
  };
  await load(true);
  const send = box.querySelector('#es-ib-s');
  send.onclick = async () => {
    const ta = box.querySelector('#es-ib-t');
    const text = ta.value.trim();
    if (!text) return;
    send.disabled = true;
    err.textContent = '';
    try {
      const res = await api('/api/messages', { body: text });
      if (!res.ok) err.textContent = res.error || 'حصل خطأ';
      else { ta.value = ''; await load(false); }
    } catch (e) {
      err.textContent = 'مفيش اتصال بالإنترنت';
    }
    send.disabled = false;
  };
}

function stopTimers() {
  if (tick) clearInterval(tick);
  if (recheck) clearInterval(recheck);
  tick = null;
  recheck = null;
}

async function fillContacts() {
  let box = document.getElementById('contact-box');
  const info = await loadPublic();
  if (!box) {
    if (!info.contacts.length) return;
    box = document.createElement('div');
    box.id = 'contact-box';
    box.className = 'es-cbar';
    document.body.appendChild(box);
  }
  if (!info.contacts.length) { box.hidden = true; return; }
  box.innerHTML = 'للتواصل والاشتراك: ' + info.contacts.map((c) => '<span>' + esc(c.label) + ' <b dir="ltr">' + esc(c.number) + '</b></span>').join('');
  box.hidden = false;
}

function apply(me, email, fromCache) {
  stopTimers();
  state = { me, email, localAt: Date.now() };
  mountSubButton(me, email);
  scheduleSubPopup(me, email);
  if (me.status === 'trial' || me.status === 'active') {
    hideGate();
    showPill(me, email);
    fillContacts();
    tick = setInterval(() => {
      const left = me.accessUntil - serverNow(me, state.localAt);
      if (left <= 0) { refresh(); return; }
      showPill(me, email);
    }, 1000);
    recheck = setInterval(refresh, 60000);
  } else if (me.status === 'unverified') {
    hidePill();
    showVerify(me, email);
    recheck = setInterval(refresh, 30000);
  } else {
    hidePill();
    showPaywall(me, email, false);
    recheck = setInterval(refresh, 20000);
  }
}

async function refresh() {
  if (!token()) { stopTimers(); hidePill(); showAuth('login'); return; }
  try {
    const res = await api('/api/me');
    if (res.httpStatus === 401) { signOutLocal(); stopTimers(); hidePill(); showAuth('login', 'سجلي دخول تاني'); return; }
    if (!res.ok) throw new Error('bad');
    saveCache(res.me, res.email);
    if (res.me.status === 'unverified') {
      if (!state || state.me.status !== 'unverified') apply(res.me, res.email, false);
      return;
    }
    setUnread(res.unread || 0);
    if ((res.me.status === 'expired' || res.me.status === 'suspended') && res.pending) {
      stopTimers();
      state = { me: res.me, email: res.email, localAt: Date.now() };
      hidePill();
      showPaywall(res.me, res.email, true);
      recheck = setInterval(refresh, 20000);
      return;
    }
    const before = state && state.me.status;
    if (before === res.me.status && (before === 'trial' || before === 'active')) {
      state = { me: res.me, email: res.email, localAt: Date.now() };
      const keep = res.me;
      stopTimers();
      apply(keep, res.email, false);
    } else {
      apply(res.me, res.email, false);
    }
  } catch (e) {
    offlineCheck();
  }
}

function offlineCheck() {
  const cached = readCache();
  if (cached && cached.me && (cached.me.status === 'trial' || cached.me.status === 'active')) {
    const left = cached.me.accessUntil - serverNow(cached.me, cached.localAt);
    if (left > 0) {
      if (!state || !(state.me.status === 'trial' || state.me.status === 'active')) apply(cached.me, cached.email, true);
      return;
    }
  }
  stopTimers();
  hidePill();
  const card = el(`<div class="es-card"><h2>محتاج إنترنت</h2><p>مقدرناش نتأكد من الاشتراك. اتصلي بالإنترنت وحاولي تاني.</p><button class="es-main" id="es-retry">حاولي تاني</button></div>`);
  card.querySelector('#es-retry').onclick = () => { showGate(el('<div class="es-card"><p>جاري التحقق...</p></div>')); refresh(); };
  showGate(card);
}

async function showCtlLink() {
  if (/editor|control/.test(location.pathname)) return;
  try {
    const info = await loadPublic();
    const old = document.getElementById('es-ctl');
    if (info.showControl === false) { if (old) old.remove(); return; }
    if (old) return;
    const a = document.createElement('a');
    a.id = 'es-ctl';
    a.href = '/control.html';
    a.textContent = 'لوحة التحكم';
    document.documentElement.appendChild(a);
  } catch (e) { /* skip */ }
}
showCtlLink();
if (!token()) {
  showGate(el('<div class="es-card"><p>جاري التحقق...</p></div>'));
  var wantSignup = '';
  try { wantSignup = new URLSearchParams(location.search).get('auth') || ''; } catch (e) { wantSignup = ''; }
  showAuth(wantSignup === 'signup' ? 'signup' : 'login');
} else {
  // مسجلة دخول وجاية من قسم: تدخل على القسم على طول
  const nx0 = nextTarget();
  if (nx0) location.replace(nx0);
  // A saved, still-valid subscription opens the app immediately; the server check runs
  // behind it, so a slow request can no longer leave the user on a blank page.
  const cached = readCache();
  const cachedOk = cached && cached.me && (cached.me.status === 'trial' || cached.me.status === 'active')
    && (cached.me.accessUntil - serverNow(cached.me, cached.localAt)) > 0;
  if (cachedOk) apply(cached.me, cached.email, true);
  else showGate(el('<div class="es-card"><p>جاري التحقق...</p></div>'));
  refresh();
}
window.addEventListener('online', () => { if (token()) refresh(); });
// Register the offline cache on every page, not only on the dashboard.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
