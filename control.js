// ---------- global error guard ----------
// A crash in the control panel used to leave a blank page; show the reason instead.
(function () {
  if (window.__glorityGuard) return;
  window.__glorityGuard = true;
  function show(text) {
    let box = document.getElementById('gl-error');
    if (!box) {
      box = document.createElement('div');
      box.id = 'gl-error';
      box.setAttribute('dir', 'rtl');
      box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#f4f1fb;display:flex;align-items:center;justify-content:center;padding:16px;font-family:Cairo,system-ui,sans-serif;direction:rtl;color:#2a2340';
      box.innerHTML = '<div style="background:#fff;border-radius:16px;padding:20px;max-width:440px;width:100%;text-align:center;box-shadow:0 6px 30px rgba(60,40,120,.18)">'
        + '<h2 style="margin:0 0 8px;font-size:18px;color:#5b3fa3">حصل خطأ في لوحة التحكم</h2>'
        + '<p style="margin:6px 0;font-size:14px;line-height:1.8">اضغطي "تحديث الصفحة". لو المشكلة استمرت، الرسالة اللي تحت بتقول السبب.</p>'
        + '<p id="gl-error-detail" style="font-size:11px;color:#8a80a8;word-break:break-word;margin:10px 0"></p>'
        + '<button onclick="location.reload()" style="border:0;border-radius:10px;background:#7c5cbf;color:#fff;font:700 14px Cairo,system-ui,sans-serif;padding:11px 18px;cursor:pointer">تحديث الصفحة</button>'
        + '</div>';
      (document.body || document.documentElement).appendChild(box);
    }
    const detail = document.getElementById('gl-error-detail');
    if (detail) detail.textContent = text || '';
  }
  window.addEventListener('error', (event) => {
    const target = event && event.target;
    if (target && target !== window && target.tagName === 'IMG') return;
    show((event && event.message) || 'خطأ غير معروف');
  }, true);
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event && event.reason;
    if (reason && reason.name === 'AbortError') return;
    show((reason && reason.message) || String(reason || ''));
  });
})();

const TOKEN_KEY = 'es_admin_token';
const app = document.getElementById('app');
let data = null;
let tab = 'requests';
let openThread = null;
let S = null;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(msg) {
  let t = document.getElementById('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.textContent = msg;
  t.style.display = 'block';
  setTimeout(() => { t.style.display = 'none'; }, 2500);
}
async function api(path, body) {
  const headers = { 'content-type': 'application/json' };
  const tk = localStorage.getItem(TOKEN_KEY);
  if (tk) headers.authorization = 'Bearer ' + tk;
  const res = await fetch(path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
  let j = null;
  try { j = await res.json(); } catch (e) { j = { ok: false, error: 'مفيش اتصال' }; }
  if (res.status === 401 && tk && path !== '/api/admin/login') { localStorage.removeItem(TOKEN_KEY); start(); throw new Error('auth'); }
  return j;
}
function fdate(ms) {
  if (!ms) return '-';
  return new Date(ms).toLocaleString('ar-EG', { dateStyle: 'medium', timeStyle: 'short' });
}

async function start() {
  const st = await api('/api/admin/state');
  if (st.code === 'nodb') {
    app.innerHTML = '<div class="card"><h1>قاعدة البيانات لسه متوصلتش</h1><p>اتبعي خطوات ملف UPDATE-README.</p></div>';
    return;
  }
  if (!st.ok) { app.innerHTML = '<div class="card"><p>مفيش اتصال بالسيرفر. جربي تاني.</p></div>'; return; }
  if (st.setup) return authForm(true);
  if (!localStorage.getItem(TOKEN_KEY)) return authForm(false);
  load();
}

function authForm(setup) {
  app.innerHTML = `<div class="card"><h1>${setup ? 'إعداد الكنترول لأول مرة' : 'دخول الكنترول'}</h1>
    ${setup ? '<p class="muted">اختاري اسم مستخدم وباسورد قوي (10 حروف على الأقل). اكتبيهم هنا بس، ومتبعتيهمش لحد.</p>' : ''}
    <label>اسم المستخدم</label><input id="u" autocomplete="username" dir="ltr">
    <label>الباسورد</label><input id="p" type="password" autocomplete="${setup ? 'new-password' : 'current-password'}" dir="ltr">
    <div class="err" id="e"></div>
    <button id="go" style="width:100%;margin-top:10px">${setup ? 'حفظ ودخول' : 'دخول'}</button></div>`;
  const go = async () => {
    const res = await api(setup ? '/api/admin/setup' : '/api/admin/login', { username: document.getElementById('u').value, password: document.getElementById('p').value });
    if (!res.ok) { document.getElementById('e').textContent = res.error || 'حصل خطأ'; return; }
    localStorage.setItem(TOKEN_KEY, res.token);
    load();
  };
  document.getElementById('go').onclick = go;
  document.getElementById('p').onkeydown = (e) => { if (e.key === 'Enter') go(); };
}

async function load() {
  const res = await api('/api/admin/overview');
  if (!res.ok) return;
  data = res;
  render();
}

function render() {
  const tabs = [
    ['requests', 'الطلبات (' + data.requests.length + ')'],
    ['users', 'المستخدمين (' + data.users.length + ')'],
    ['devices', 'أجهزة مشبوهة' + (data.flaggedDevices ? ' (' + data.flaggedDevices + ')' : '')],
    ['messages', 'الرسائل' + (data.unreadMsgs ? ' (' + data.unreadMsgs + ' جديدة)' : '')],
    ['plans', 'الباقات'],
    ['methods', 'طرق الدفع'],
    ['contacts', 'أرقام التواصل'],
    ['home', 'الصفحة الرئيسية'],
    ['covers', 'الأغلفة'],
    ['account', 'حسابي'],
  ];
  app.innerHTML = `<div class="top"><h1>كنترول Glority Editor</h1><button class="ghost sm" id="out">خروج</button></div>
    <div class="tabs">${tabs.map((t) => `<button data-t="${t[0]}" class="${t[0] === tab ? 'on' : ''}">${t[1]}</button>`).join('')}</div>
    <div id="body"></div>`;
  app.querySelectorAll('.tabs button').forEach((b) => { b.onclick = () => { tab = b.dataset.t; openThread = null; render(); }; });
  document.getElementById('out').onclick = async () => { await api('/api/admin/logout', {}); localStorage.removeItem(TOKEN_KEY); start(); };
  const body = document.getElementById('body');
  views[tab](body);
}

async function act(path, payload, okMsg) {
  const res = await api(path, payload || {});
  if (!res.ok) { toast(res.error || 'حصل خطأ'); return false; }
  toast(okMsg || 'تم');
  await load();
  return true;
}

const views = {

  // ---------- الصفحة الرئيسية ----------
  home(body) {
    const get = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
    const set = (o, p, v) => {
      const ks = p.split('.');
      const last = ks.pop();
      let t = o;
      ks.forEach((k) => { if (!t[k] || typeof t[k] !== 'object') t[k] = {}; t = t[k]; });
      t[last] = v;
    };
    const imgSrc = (v) => {
      const x = String(v || '');
      if (/^local:[a-z0-9]+$/i.test(x)) return '/api/home-image/' + x.slice(6);
      return x || '';
    };
    const T = (p, label, hint) => `<label>${label}</label><input data-p="${p}" value="${esc(get(S, p) || '')}">`
      + (hint ? `<div class="muted" style="font-size:12px;margin-top:2px">${hint}</div>` : '');
    const A = (p, label) => `<label>${label}</label><textarea data-p="${p}" rows="3" style="width:100%;box-sizing:border-box;padding:10px;border:1px solid #cfc6e6;border-radius:10px;font:inherit;background:#fff;color:inherit">${esc(get(S, p) || '')}</textarea>`;
    const C = (p, label) => `<label>${label}</label><input data-p="${p}" type="color" value="${esc(get(S, p) || '#000000')}" style="height:42px;padding:3px">`;
    const K = (p, label) => `<label style="display:flex;gap:8px;align-items:center;margin:10px 0;font-weight:700"><input data-p="${p}" type="checkbox" ${get(S, p) ? 'checked' : ''} style="width:auto;margin:0"> ${label}</label>`;
    const IMG = (p, label, hint) => `<label>${label}</label>
      <div class="row" style="align-items:center;gap:8px">
        <input data-p="${p}" value="${esc(get(S, p) || '')}" placeholder="رابط صورة أو ارفعيها من الجهاز" style="flex:1">
        <input type="file" accept="image/png,image/jpeg,image/webp" data-up="${p}" style="width:auto">
      </div>
      ${hint ? `<div class="muted" style="font-size:12px;margin-top:2px">${hint}</div>` : ''}
      <img data-prev="${p}" src="${imgSrc(get(S, p))}" alt="" style="max-height:74px;border-radius:10px;margin-top:6px;${get(S, p) ? '' : 'display:none'}">`;

    body.innerHTML = '<div class="card muted">جاري تحميل إعدادات الصفحة الرئيسية...</div>';
    (async () => {
      const res = await api('/api/admin/home');
      if (!res.ok) {
        body.innerHTML = `<div class="card"><b>${esc(res.error || 'مش عارف أحمّل الإعدادات')}</b>
          <p class="muted">لو الرسالة بتقول شغّلي ملف glority-sql-9، شغّليه في D1 (Console) وبعدين حدّثي الصفحة.</p></div>`;
        return;
      }
      S = res.settings;

      const links = [['plans', 'نافذة العروض والباقات'], ['reviews', 'قسم آراء العملاء'], ['ai', 'قسم أدوات الذكاء الاصطناعي'], ['editor', 'المحرر'], ['chat', 'المحرر — لوحة الذكاء الاصطناعي']];
      const opts = (v) => links.map((l) => `<option value="${l[0]}" ${l[0] === v ? 'selected' : ''}>${l[1]}</option>`).join('');
      const cardRow = (i, c) => `<div class="card" style="margin:8px 0">
        ${K('cards.' + i + '.on', 'إظهار الكارت')}
        ${T('cards.' + i + '.title', 'العنوان')}
        ${T('cards.' + i + '.text', 'الوصف')}
        <label>الزرار يودّي على</label><select data-p="cards.${i}.link">${opts(c.link)}</select>
      </div>`;
      const toolRow = (i, t) => `<div class="card" style="margin:8px 0">
        ${K('ai.tools.' + i + '.on', 'إظهار الأداة')}
        ${T('ai.tools.' + i + '.title', 'اسم الأداة')}
        ${T('ai.tools.' + i + '.sub', 'الوصف الصغير')}
        <label>تفتح على</label><select data-p="ai.tools.${i}.link">${opts(t.link)}</select>
      </div>`;

      body.innerHTML = `
      <div class="card">
        <h2>اسم الموقع والوصف</h2>
        ${T('siteName', 'اسم الموقع')}
        ${T('brandSub', 'السطر الصغير تحت الاسم (زي EDITOR)')}
        ${A('tagline', 'وصف الموقع')}
        ${IMG('logo', 'اللوجو', 'سيبيه فاضي لاستخدام أيقونة الموقع الحالية.')}
      </div>

      <div class="card">
        <h2>الألوان</h2>
        <div class="row" style="gap:10px;flex-wrap:wrap">
          <div style="flex:1;min-width:140px">${C('colors.brand', 'اللون الأساسي (بنفسجي)')}</div>
          <div style="flex:1;min-width:140px">${C('colors.shine', 'اللمعة (موف فاتح)')}</div>
          <div style="flex:1;min-width:140px">${C('colors.royal', 'الملكي الغامق')}</div>
          <div style="flex:1;min-width:140px">${C('colors.deep', 'الخلفية الداكنة')}</div>
          <div style="flex:1;min-width:140px">${C('colors.gold', 'الذهبي')}</div>
        </div>
        <div class="muted" style="font-size:12px">التغيير بيظهر على الصفحة بعد الحفظ على طول.</div>
      </div>

      <div class="card">
        <h2>الهيرو</h2>
        ${T('hero.title', 'العنوان')}
        ${T('hero.titleSpan', 'السطر التاني من العنوان (الملوّن)')}
        ${A('hero.lead', 'الوصف تحت العنوان')}
        ${IMG('hero.image', 'صورة الهيرو', 'لو سيبتيها فاضية بتظهر الصورة الحالية.')}
        ${T('hero.btn1', 'الزرار الذهبي — النص')}
        ${T('hero.btn2', 'الزرار البنفسجي — النص')}
        ${T('hero.btn3', 'زرار إنشاء حساب — النص')}
      </div>

      <div class="card">
        <h2>إظهار وإخفاء الأقسام</h2>
        ${K('sections.nav', 'الشريط العلوي')}
        ${K('sections.hero', 'الهيرو')}
        ${K('sections.cards', 'الكروت الأربعة')}
        ${K('sections.ai', 'قسم أدوات المحرر والذكاء الاصطناعي')}
        ${K('sections.reviews', 'قسم آراء العملاء (بيظهر تلقائيًا أول ما يكون فيه آراء)')}
        ${K('sections.subscribe', 'شريط «انضم الآن»')}
        ${K('sections.footer', 'التذييل')}
        ${K('sections.rail', 'شريط التواصل الجانبي')}
      </div>

      <div class="card"><h2>الكروت الأربعة</h2>${S.cards.map(cardRow).join('')}</div>

      <div class="card">
        <h2>أدوات المحرر</h2>
        ${T('ai.title', 'عنوان القسم')}
        ${T('ai.titleSpan', 'السطر الملوّن')}
        ${A('ai.lead', 'الوصف')}
        ${S.ai.tools.map(toolRow).join('')}
      </div>

      <div class="card">
        <h2>العروض</h2>
        ${T('offers.title', 'عنوان نافذة العروض')}
        ${T('offers.sub', 'الوصف')}
        <div class="muted" style="font-size:12px">الباقات نفسها وأسعارها بتتعدل من تاب «الباقات».</div>
      </div>

      <div class="card">
        <h2>شريط «انضم الآن»</h2>
        ${T('subscribe.title', 'العنوان')}
        ${T('subscribe.text', 'الوصف')}
        ${T('subscribe.btn', 'نص الزرار')}
      </div>

      <div class="card">
        <h2>روابط التواصل</h2>
        ${T('links.whatsapp', 'واتساب (بصيغة دولية: 2010... أو 010...)')}
        ${T('links.phone', 'رقم الاتصال')}
        ${T('links.facebook', 'فيسبوك')}
        ${T('links.instagram', 'انستجرام')}
        ${T('links.tiktok', 'تيك توك')}
        ${T('links.youtube', 'يوتيوب')}
        ${T('links.telegram', 'تليجرام')}
        ${T('links.email', 'الإيميل')}
        <div class="muted" style="font-size:12px">أي خانة فاضية أيقونتها بتختفي من الصفحة.</div>
      </div>

      <div class="card">
        <h2>بيانات المصمم والرقم</h2>
        ${T('designer.nameAr', 'الاسم بالعربي')}
        ${T('designer.nameEn', 'الاسم بالإنجليزي')}
        ${T('designer.phone', 'الرقم في التذييل')}
      </div>

      <div class="card">
        <button id="home-save" style="width:100%">حفظ كل التعديلات</button>
        <div class="muted" style="font-size:12px;margin-top:6px">الحفظ بيطبّق على الصفحة الرئيسية على طول، ومش بيلمس المحرر ولا حسابات المستخدمين.</div>
      </div>

      <div class="card">
        <h2>آراء العملاء</h2>
        <div class="muted" style="font-size:12px;margin-bottom:8px">القسم بيختفي من الصفحة وهو فاضي، وبيظهر لوحده أول ما تضيفي رأي.</div>
        <div id="rv-new">
          <label>اسم صاحب الرأي</label><input data-r="name">
          <label>نص الرأي</label><textarea data-r="text" rows="3" style="width:100%;box-sizing:border-box;padding:10px;border:1px solid #cfc6e6;border-radius:10px;font:inherit"></textarea>
          <label>النجوم (1-5)</label><input data-r="stars" type="number" min="1" max="5" value="5">
          <button id="rv-add" style="margin-top:8px">إضافة الرأي</button>
        </div>
        <div id="rv-list" style="margin-top:12px">${res.reviews.length ? res.reviews.map((r) => `
          <div class="card item" data-rv="${r.id}" style="margin:8px 0">
            <b>${esc(r.name)}</b> <span class="muted">${'★'.repeat(r.stars)}${'☆'.repeat(5 - r.stars)}${r.visible ? '' : ' — متخفي'}</span>
            <details><summary class="muted">تعديل</summary>
              <label>الاسم</label><input data-r="name" value="${esc(r.name)}">
              <label>الرأي</label><textarea data-r="text" rows="3" style="width:100%;box-sizing:border-box;padding:10px;border:1px solid #cfc6e6;border-radius:10px;font:inherit">${esc(r.text)}</textarea>
              <label>النجوم</label><input data-r="stars" type="number" min="1" max="5" value="${r.stars}">
              <div class="row"><button class="sm save">حفظ</button><button class="sm ghost tog">${r.visible ? 'إخفاء' : 'إظهار'}</button><button class="sm red del">حذف</button></div>
            </details>
          </div>`).join('') : '<div class="muted">مفيش آراء لسه.</div>'}
        </div>
      </div>`;

      // رفع صورة (لوجو أو صورة الهيرو)
      body.querySelectorAll('input[data-up]').forEach((inp) => {
        inp.onchange = () => {
          const file = inp.files && inp.files[0];
          if (!file) return;
          if (file.size > 3 * 1024 * 1024) { toast('الصورة أكبر من ٣ ميجا — صغّريها الأول'); inp.value = ''; return; }
          const rd = new FileReader();
          rd.onload = async () => {
            const b64 = String(rd.result || '').split(',')[1] || '';
            const r = await api('/api/admin/home-upload', { name: file.name, type: file.type, data: b64 });
            if (!r.ok) { toast(r.error || 'الصورة مش اترفعت'); return; }
            const field = body.querySelector('[data-p="' + inp.dataset.up + '"]');
            if (field) field.value = r.url;
            const prev = body.querySelector('[data-prev="' + inp.dataset.up + '"]');
            if (prev) { prev.src = imgSrc(r.url); prev.style.display = ''; }
            toast('الصورة اترفعت — اضغطي «حفظ كل التعديلات»');
          };
          rd.readAsDataURL(file);
        };
      });

      // حفظ الإعدادات
      document.getElementById('home-save').onclick = async () => {
        const out = JSON.parse(JSON.stringify(S));
        body.querySelectorAll('[data-p]').forEach((i) => {
          set(out, i.dataset.p, i.type === 'checkbox' ? i.checked : i.value);
        });
        const r = await api('/api/admin/home', { settings: out });
        if (!r.ok) { toast(r.error || 'مش اتحفظ'); return; }
        S = r.settings;
        toast('اتحفظت — افتحي الصفحة الرئيسية وشوفيها');
      };

      // الآراء
      const readRv = (box) => {
        const o = {};
        box.querySelectorAll('[data-r]').forEach((i) => { o[i.dataset.r] = i.value; });
        return o;
      };
      document.getElementById('rv-add').onclick = async () => {
        const payload = readRv(document.getElementById('rv-new'));
        if (!payload.name || !payload.text) { toast('اكتبي الاسم والرأي'); return; }
        const r = await api('/api/admin/reviews', payload);
        if (!r.ok) { toast(r.error || 'مش اتضاف'); return; }
        toast('اتضاف — القسم هيظهر على الصفحة');
        views.home(body);
      };
      body.querySelectorAll('[data-rv]').forEach((card) => {
        const id = card.dataset.rv;
        card.querySelector('.save').onclick = async () => {
          const payload = readRv(card);
          const r = await api('/api/admin/reviews/' + id, payload);
          if (!r.ok) { toast(r.error || 'مش اتحفظ'); return; }
          toast('اتحفظ');
          views.home(body);
        };
        card.querySelector('.tog').onclick = async () => {
          const payload = readRv(card);
          payload.visible = card.querySelector('.tog').textContent.indexOf('إخفاء') === 0 ? 0 : 1;
          const r = await api('/api/admin/reviews/' + id, payload);
          if (!r.ok) { toast(r.error || 'مش اتعمل'); return; }
          views.home(body);
        };
        card.querySelector('.del').onclick = async () => {
          if (!confirm('هل أنت متأكد أنك تريد حذف هذا الرأي؟')) return;
          const r = await api('/api/admin/reviews/' + id + '/delete', {});
          if (!r.ok) { toast(r.error || 'مش اتحذف'); return; }
          toast('اتحذف');
          views.home(body);
        };
      });
    })();
  },
  requests(body) {
    if (!data.requests.length) { body.innerHTML = '<div class="card muted">مفيش طلبات معلقة.</div>'; return; }
    body.innerHTML = data.requests.map((r) => `<div class="card" data-id="${r.id}">
      <b>${esc(r.email)}</b> <span class="muted">${fdate(r.created_at)}</span>
      <div>الباقة: <b>${esc(r.plan_name)}</b> ${r.price ? '(' + esc(r.price) + ')' : ''}</div>
      <div>طريقة الدفع: ${esc(r.method) || '-'}</div>
      <div>الاسم: <b>${esc(r.payer)}</b></div><div>رقم التواصل: <b dir="ltr">${esc(r.contact)}</b></div>${r.reference ? '<div>رقم العملية / حول من: ' + esc(r.reference) + '</div>' : ''}
      <div class="row"><input type="number" min="1" class="days" value="${r.days}" title="عدد الأيام"><button class="green ok">موافقة</button><button class="red no">رفض</button></div></div>`).join('');
    body.querySelectorAll('.card').forEach((c) => {
      const id = c.dataset.id;
      c.querySelector('.ok').onclick = () => { const dd = c.querySelector('.days').value; if (confirm('هل أنت متأكد أنك تريد الموافقة على الطلب وتفعيل ' + dd + ' يوم لهذا المستخدم؟')) act('/api/admin/request/' + id + '/approve', { days: dd }, 'تمت الموافقة'); };
      c.querySelector('.no').onclick = () => { if (confirm('هل أنت متأكد أنك تريد رفض هذا الطلب؟')) act('/api/admin/request/' + id + '/reject', {}, 'اترفض'); };
    });
  },
  users(body) {
    const names = { trial: 'تجربة', active: 'مشترك', expired: 'منتهي', suspended: 'موقوف', unverified: 'غير مؤكد' };
    const bulk = `<div class="card"><h2>زيادة مدة للكل</h2>
      <label>عدد الأيام</label><input type="number" min="1" max="365" id="bd" value="7">
      <label>تتطبق على</label><select id="ba"><option value="all">كل المستخدمين (غير الموقوفين)</option><option value="trial">اللي في الفترة التجريبية بس</option><option value="active">المشتركين بس</option><option value="expired">اللي خلص وقتهم بس</option></select>
      <p class="muted">الأيام بتتضاف فوق الوقت اللي باقي لكل مستخدم. اللي وقته خلص بيبدأ من دلوقتي.</p>
      <button id="bgo">زيادة</button></div>`;
    body.innerHTML = bulk + (data.users.length ? '' : '<div class="card muted">مفيش مستخدمين لسه.</div>') + data.users.map((u) => `<div class="card" data-id="${u.id}">
      <b dir="ltr">${esc(u.email)}</b> <span class="badge ${u.status}">${names[u.status]}</span>
      <div class="muted">سجل: ${fdate(u.created_at)} | الاشتراك لحد: ${u.sub_end > data.now ? fdate(u.sub_end) : '-'}${u.bonus_ms ? ' | ساعات دعوات: ' + Math.round(u.bonus_ms / 3600000) : ''}${u.trial_ms ? ' | <b style="color:#b3261e">تجربة محدودة (ساعة)</b>' : ''}</div>
      <div class="row"><input type="number" min="1" class="days" placeholder="أيام" value="30"><button class="sm ext">زودي أيام</button>
      <input type="number" min="1" class="rn" placeholder="مقدار" value="1" style="max-width:70px"><select class="ru"><option value="hours">ساعات</option><option value="days">أيام</option></select><button class="sm red rd">قللي</button>
      <button class="sm msg">رسالة</button>${u.email_verified === 0 ? '<button class="sm vf">تأكيد يدوي</button>' : ''}${u.trial_ms ? '<button class="sm fl">تجربة كاملة</button>' : ''}${u.bonus_ms ? '<button class="sm ghost cb">إلغاء ساعات الدعوات</button>' : ''}<button class="sm ghost sus">${u.suspended ? 'إلغاء الإيقاف' : 'إيقاف'}</button><button class="sm red del">حذف</button></div></div>`).join('');
    document.getElementById('bgo').onclick = async () => {
      const payload = { days: document.getElementById('bd').value, audience: document.getElementById('ba').value };
      const pre = await api('/api/admin/extend-all', Object.assign({ preview: true }, payload));
      if (!pre.ok) { toast(pre.error || 'حصل خطأ'); return; }
      if (!pre.count) { toast('مفيش مستخدمين مطابقين'); return; }
      if (!confirm('هتزيدي ' + payload.days + ' يوم لـ ' + pre.count + ' مستخدم. تأكيد؟')) return;
      await act('/api/admin/extend-all', payload, 'اتزادت المدة لـ ' + pre.count + ' مستخدم');
    };
    body.querySelectorAll('.card[data-id]').forEach((c) => {
      const id = c.dataset.id;
      const u = data.users.find((x) => String(x.id) === id);
      c.querySelector('.ext').onclick = () => { const dd = c.querySelector('.days').value; if (confirm('هل أنت متأكد أنك تريد تزويد ' + dd + ' يوم لهذا المستخدم؟')) act('/api/admin/user/' + id + '/extend', { days: dd }, 'اتزودت الأيام'); };
      c.querySelector('.msg').onclick = () => { openThread = Number(id); tab = 'messages'; render(); };
      const vf = c.querySelector('.vf');
      if (vf) vf.onclick = () => { if (confirm('هل أنت متأكد أنك تريد تأكيد إيميل هذا المستخدم يدويًا؟')) act('/api/admin/user/' + id + '/verify', {}, 'اتأكد'); };
      const fl = c.querySelector('.fl');
      if (fl) fl.onclick = () => { if (confirm('هل أنت متأكد أنك تريد إعطاء هذا المستخدم تجربة كاملة 12 ساعة من الآن؟')) act('/api/admin/user/' + id + '/full-trial', {}, 'اتعطت'); };
      c.querySelector('.rd').onclick = () => {
        const amount = c.querySelector('.rn').value;
        const unit = c.querySelector('.ru').value;
        if (confirm('هل أنت متأكد أنك تريد تقليل ' + amount + (unit === 'days' ? ' يوم' : ' ساعة') + ' من وقت هذا المستخدم؟ (لن يقل عن الانتهاء)')) act('/api/admin/user/' + id + '/reduce', { amount, unit }, 'اتقلل الوقت');
      };
      const cb = c.querySelector('.cb');
      if (cb) cb.onclick = () => { if (confirm('هل أنت متأكد أنك تريد إلغاء ساعات الدعوات لهذا المستخدم؟')) act('/api/admin/user/' + id + '/clear-bonus', {}, 'اتلغت'); };
      c.querySelector('.sus').onclick = () => { if (confirm(u.suspended ? 'هل أنت متأكد أنك تريد إلغاء إيقاف هذا المستخدم؟' : 'هل أنت متأكد أنك تريد إيقاف هذا المستخدم؟')) act('/api/admin/user/' + id + '/' + (u.suspended ? 'unsuspend' : 'suspend'), {}, 'تم'); };
      c.querySelector('.del').onclick = () => { if (confirm('هل أنت متأكد أنك تريد حذف هذا الشخص؟ الحذف نهائي ومش هيرجع.')) act('/api/admin/user/' + id + '/delete', {}, 'اتحذف'); };
    });
  },
  async devices(body) {
    body.innerHTML = '<div class="card muted">جاري التحميل...</div>';
    const res = await api('/api/admin/devices');
    if (!res.ok) { body.innerHTML = '<div class="card" style="color:#b3261e">' + esc(res.error || 'حصل خطأ') + '</div>'; return; }
    const names = { trial: 'تجربة', active: 'مشترك', expired: 'منتهي', suspended: 'موقوف', unverified: 'غير مؤكد' };
    body.innerHTML = '<div class="card muted">الأجهزة اللي اتسجل عليها أكتر من إيميل. 🔴 3 حسابات أو أكتر، 🟡 حسابين. ده تنبيه ليكي بس، مفيش إيقاف تلقائي. الجهاز المشترك (عيلة) ممكن يظهر.</div>' +
      (res.devices.length ? res.devices.map((d) => `<div class="card" data-d="${esc(d.device)}">
        <b>${d.flag === 'red' ? '🔴' : '🟡'} جهاز <span dir="ltr">${esc(d.short)}</span></b> <span class="muted">(${d.n} حسابات، آخر ظهور ${fdate(d.last)})</span>
        ${d.accounts.map((a) => '<div style="margin:6px 0"><span dir="ltr">' + esc(a.email) + '</span> <span class="badge ' + a.status + '">' + names[a.status] + '</span>' + (a.limited ? ' <small>(محدود)</small>' : '') + ' <small class="muted">' + fdate(a.created_at) + '</small> <button class="sm ghost rh" data-u="' + a.id + '">قللي ساعات</button></div>').join('')}
        <div class="row"><button class="sm red ds">إيقاف كل حسابات الجهاز</button><button class="sm ghost du">إلغاء الإيقاف</button></div></div>`).join('') : '<div class="card muted">مفيش أجهزة عليها أكتر من حساب.</div>');
    body.querySelectorAll('.rh').forEach((b) => {
      b.onclick = () => {
        const h = prompt('كام ساعة تقللي من وقت الحساب ده؟', '1');
        if (h && confirm('هل أنت متأكد أنك تريد تقليل ' + h + ' ساعة من وقت هذا المستخدم؟ (لن يقل عن الانتهاء)')) act('/api/admin/user/' + b.dataset.u + '/reduce', { amount: h, unit: 'hours' }, 'اتقلل الوقت');
      };
    });
    body.querySelectorAll('.card[data-d]').forEach((c) => {
      const dev = c.dataset.d;
      c.querySelector('.ds').onclick = () => { if (confirm('هل أنت متأكد أنك تريد إيقاف كل الحسابات على هذا الجهاز؟')) act('/api/admin/device-suspend', { device: dev, suspend: true }, 'اتوقفوا'); };
      c.querySelector('.du').onclick = () => { if (confirm('هل أنت متأكد أنك تريد إلغاء إيقاف كل الحسابات على هذا الجهاز؟')) act('/api/admin/device-suspend', { device: dev, suspend: false }, 'اتفعلوا'); };
    });
  },
  async messages(body) {
    if (openThread) return threadView(body, openThread);
    body.innerHTML = '<div class="card muted">جاري التحميل...</div>';
    const res = await api('/api/admin/messages');
    if (!res.ok) { body.innerHTML = '<div class="card" style="color:#b3261e">' + esc(res.error || 'حصل خطأ') + '</div>'; return; }
    const names = { all: 'الكل', active: 'المشتركين', trial: 'التجربة', expired: 'المنتهي اشتراكهم' };
    body.innerHTML = `<div class="card"><h2>رسالة لمجموعة</h2>
      <label>تروح لـ</label><select id="aud"><option value="all">كل المستخدمين</option><option value="active">المشتركين</option><option value="trial">اللي في الفترة التجريبية</option><option value="expired">اللي خلص اشتراكهم</option></select>
      <label>الرسالة</label><textarea id="bt" maxlength="1000" rows="3" style="width:100%;box-sizing:border-box"></textarea>
      <button id="bsend" style="margin-top:8px">إرسال</button></div>
      <div class="card"><h2>المحادثات</h2>${res.threads.length ? res.threads.map((t) => `<div class="row" style="justify-content:space-between"><span dir="ltr">${esc(t.email)}</span><span class="muted">${fdate(t.last_at)}</span><button class="sm th" data-u="${t.user_id}">${t.unread ? 'جديد (' + t.unread + ')' : 'فتح'}</button></div>`).join('') : '<p class="muted">مفيش محادثات. تقدري تبدأي من تبويب المستخدمين بزرار رسالة.</p>'}</div>
      ${res.broadcasts.length ? '<div class="card"><h2>آخر الرسائل الجماعية</h2>' + res.broadcasts.map((b) => `<div class="row" style="justify-content:space-between"><span>${esc(b.body)} <span class="muted">(${names[b.audience] || b.audience} - ${fdate(b.created_at)})</span></span><button class="sm red bd" data-id="${b.id}">حذف</button></div>`).join('') + '</div>' : ''}`;
    document.getElementById('bsend').onclick = async () => {
      const text = document.getElementById('bt').value.trim();
      if (!text) { toast('اكتبي الرسالة'); return; }
      if (!confirm('إرسال الرسالة لـ ' + names[document.getElementById('aud').value] + '؟')) return;
      await act('/api/admin/broadcast', { body: text, audience: document.getElementById('aud').value }, 'اتبعتت');
    };
    body.querySelectorAll('.th').forEach((b) => { b.onclick = () => { openThread = Number(b.dataset.u); render(); }; });
    body.querySelectorAll('.bd').forEach((b) => { b.onclick = () => { if (confirm('هل أنت متأكد أنك تريد حذف هذه الرسالة الجماعية؟')) act('/api/admin/broadcast/delete', { id: b.dataset.id }, 'اتحذفت'); }; });
  },
  plans: crud('plans', 'باقة', [['name', 'اسم الباقة'], ['days', 'عدد الأيام', 'number'], ['price', 'السعر (نص، مثلًا 100 جنيه)']], (r) => esc(r.name) + ' - ' + r.days + ' يوم - ' + esc(r.price)),
  methods: crud('methods', 'طريقة دفع', [['name', 'الاسم (مثلًا فودافون كاش)'], ['number', 'الرقم أو الحساب'], ['note', 'ملاحظة للعميل']], (r) => esc(r.name) + ' - <span dir="ltr">' + esc(r.number) + '</span>'),
  contacts: crud('contacts', 'رقم تواصل', [['label', 'الاسم (مثلًا واتساب)'], ['number', 'الرقم']], (r) => esc(r.label) + ' - <span dir="ltr">' + esc(r.number) + '</span>'),
  covers: crud('covers', 'غلاف', [['title', 'اسم الغلاف'], ['url', 'رابط الصورة (https://...)']], (r) => '<img class="cv" src="' + esc(r.url) + '" alt=""> ' + esc(r.title)),
  account(body) {
    body.innerHTML = `<div class="card"><h2>رابط الكنترول في أسفل الموقع</h2>
      <p class="muted">الرابط الصغير ده بيظهر لأي زائر (سواء مسجل دخول أو لا). الدخول للكنترول لسه بباسورد. إخفاء الرابط مش حماية، هو بس بيخفي الزرار.</p>
      <label><input type="checkbox" id="slink" style="width:auto" ${data.showControl === false ? '' : 'checked'}> إظهار الرابط</label></div>
      <div class="card"><h2>اختبار إرسال كود الإيميل</h2>
      <p class="muted">بيبعت رسالة تجربة ويقولك بالظبط لو في مشكلة في الربط مع Apps Script.</p>
      <label>إيميل للتجربة</label><input id="mt" type="email" dir="ltr">
      <div id="mr" style="margin-top:8px;line-height:1.7"></div><button id="mgo" style="margin-top:8px">ابعتي تجربة</button></div>
      <div class="card"><h2>تغيير الباسورد واسم المستخدم</h2><div class="card"><h2>تغيير الباسورد واسم المستخدم</h2>
      <label>الباسورد الحالي</label><input id="c" type="password" autocomplete="current-password" dir="ltr">
      <label>اسم المستخدم (سيبيه فاضي لو مش هتغيريه)</label><input id="n" autocomplete="username" dir="ltr">
      <label>الباسورد الجديد (10 حروف على الأقل)</label><input id="x" type="password" autocomplete="new-password" dir="ltr">
      <div class="err" id="e"></div><button id="save" style="margin-top:8px">حفظ</button></div>`;
    document.getElementById('mgo').onclick = async () => {
      const out = document.getElementById('mr');
      out.style.color = '';
      out.textContent = 'جاري الإرسال...';
      const r = await api('/api/admin/mail-test', { email: document.getElementById('mt').value.trim() });
      out.style.color = r.ok ? '#1b6e3a' : '#b3261e';
      out.textContent = r.ok ? r.message : (r.error || 'حصل خطأ');
    };
    document.getElementById('slink').onchange = async (e) => {
      const r = await api('/api/admin/control-link', { show: e.target.checked });
      if (!r.ok) { toast(r.error || 'حصل خطأ'); e.target.checked = !e.target.checked; return; }
      data.showControl = r.show;
      toast(r.show ? 'الرابط ظاهر' : 'الرابط مخفي');
    };
    document.getElementById('save').onclick = async () => {
      const res = await api('/api/admin/password', { current: document.getElementById('c').value, username: document.getElementById('n').value, next: document.getElementById('x').value });
      if (!res.ok) { document.getElementById('e').textContent = res.error || 'حصل خطأ'; return; }
      toast('اتغير');
      document.getElementById('c').value = document.getElementById('x').value = '';
    };
  },
};

async function threadView(body, uid, send) {
  const res = send ? await api('/api/admin/messages/' + uid, { body: send }) : await api('/api/admin/messages/' + uid);
  if (!res.ok) { toast(res.error || 'حصل خطأ'); if (!send) { openThread = null; render(); } return; }
  body.innerHTML = `<div class="card"><button class="sm ghost" id="back">رجوع</button> <b dir="ltr">${esc(res.email)}</b>
    <div id="msgs" style="margin:10px 0;max-height:50vh;overflow:auto">${res.messages.length ? res.messages.map((m) => `<div style="margin:6px 0;text-align:${m.from_admin ? 'left' : 'right'}"><span style="display:inline-block;max-width:85%;padding:6px 10px;border-radius:10px;white-space:pre-wrap;background:${m.from_admin ? '#7c5cbf' : '#efe9fb'};color:${m.from_admin ? '#fff' : '#222'}">${esc(m.body)}</span><div class="muted" style="font-size:11px">${m.from_admin ? 'إنتِ' : 'المستخدم'} - ${fdate(m.created_at)}</div></div>`).join('') : '<p class="muted">مفيش رسائل لسه.</p>'}</div>
    <textarea id="rt" maxlength="1000" rows="3" placeholder="اكتبي الرد" style="width:100%;box-sizing:border-box"></textarea>
    <button id="rsend" style="margin-top:8px">إرسال</button></div>`;
  const box = document.getElementById('msgs');
  box.scrollTop = box.scrollHeight;
  document.getElementById('back').onclick = async () => { openThread = null; await load(); };
  document.getElementById('rsend').onclick = () => {
    const text = document.getElementById('rt').value.trim();
    if (!text) { toast('اكتبي الرد'); return; }
    threadView(body, uid, text);
  };
}

function crud(key, noun, fields, summary) {
  return (body) => {
    const form = (r) => fields.map((f) => `<label>${f[1]}</label><input data-f="${f[0]}" type="${f[2] || 'text'}" value="${esc(r ? r[f[0]] : '')}">`).join('')
      + `<label>الترتيب (رقم)</label><input data-f="sort" type="number" value="${r ? r.sort : 0}">`;
    const collect = (box) => {
      const out = {};
      box.querySelectorAll('[data-f]').forEach((i) => { out[i.dataset.f] = i.value; });
      return out;
    };
    const isCovers = key === 'covers';
    const uploadField = (r) => isCovers
      ? `<label>أو ارفعي صورة من الجهاز (png / jpg / webp — لحد ٣ ميجا)</label>
         <input type="file" accept="image/*" class="up" data-f="__upload">
         <div class="muted" style="font-size:12px;margin-top:4px">${r && /^local:\d+$/.test(String(r.url || '')) ? 'الصورة محفوظة في قاعدة البيانات ✓' : 'لو رفعتي صورة، مش محتاجة رابط.'}</div>`
      : '';
    body.innerHTML = `<div class="card"><h2>إضافة ${noun}</h2><div id="new">${form(null)}${uploadField(null)}</div><button id="add" style="margin-top:8px">إضافة</button></div>`
      + (isCovers ? `<div class="card"><button id="check-covers" class="sm">اختبر كل الأغلفة</button><div id="cover-report" style="margin-top:10px;font-size:13px"></div></div>` : '')
      + data[key].map((r) => `<div class="card item ${r.active ? '' : 'off'}" data-id="${r.id}"><div><b>${summary(r)}</b></div>
        <details><summary class="muted">تعديل</summary>${form(r)}${uploadField(r)}
        <div class="row"><button class="sm save">حفظ</button><button class="sm ghost tog">${r.active ? 'إخفاء' : 'إظهار'}</button><button class="sm red del">حذف</button></div></details></div>`).join('');

    // a picture from the device goes to D1 and fills the url field with local:<id>
    const wireUpload = (scope) => {
      const input = scope.querySelector('input.up');
      if (!input) return;
      input.onchange = () => {
        const file = input.files && input.files[0];
        if (!file) return;
        if (file.size > 3 * 1024 * 1024) { toast('الصورة أكبر من ٣ ميجا — صغّريها الأول'); input.value = ''; return; }
        const reader = new FileReader();
        reader.onload = async () => {
          const b64 = String(reader.result || '').split(',')[1] || '';
          const res = await api('/api/admin/cover-upload', { name: file.name, type: file.type, data: b64 });
          if (!res.ok) { toast(res.error || 'مش اترفعت'); return; }
          const urlInput = scope.querySelector('[data-f="url"]');
          if (urlInput) urlInput.value = res.url;
          toast('الصورة اترفعت — اضغطي حفظ');
        };
        reader.readAsDataURL(file);
      };
    };
    wireUpload(document.getElementById('new'));
    body.querySelectorAll('.item').forEach((c) => wireUpload(c));

    if (isCovers) {
      const btn = document.getElementById('check-covers');
      const report = document.getElementById('cover-report');
      btn.onclick = async () => {
        btn.disabled = true;
        report.textContent = 'بختبر الأغلفة...';
        const res = await api('/api/admin/covers/check', {});
        btn.disabled = false;
        if (!res.ok) { report.textContent = res.error || 'مش عارف أختبر'; return; }
        const bad = res.covers.filter((c) => !c.ok);
        report.innerHTML = res.covers.map((c) => `<div style="margin-bottom:6px">${c.ok ? '✅' : '❌'} <b>${esc(c.title || ('#' + c.id))}</b> — ${c.ok ? 'تمام' + (c.bytes ? ' (' + Math.round(c.bytes / 1024) + ' كيلو)' : '') : esc(c.reason)}</div>`).join('')
          + `<div class="muted">${res.covers.length} غلاف — ${bad.length} فيهم مشكلة.</div>`;
      };
    }
    document.getElementById('add').onclick = () => act('/api/admin/' + key, collect(document.getElementById('new')), 'اتضافت');
    body.querySelectorAll('.item').forEach((c) => {
      const id = c.dataset.id;
      const r = data[key].find((x) => String(x.id) === id);
      c.querySelector('.save').onclick = () => act('/api/admin/' + key + '/' + id, Object.assign(collect(c), { active: r.active }), 'اتحفظ');
      c.querySelector('.tog').onclick = () => { if (confirm(r.active ? 'هل أنت متأكد أنك تريد إخفاء هذا العنصر؟' : 'هل أنت متأكد أنك تريد إظهار هذا العنصر؟')) act('/api/admin/' + key + '/' + id, Object.assign(collect(c), { active: r.active ? 0 : 1 }), 'تم'); };
      c.querySelector('.del').onclick = () => { if (confirm('هل أنت متأكد أنك تريد الحذف؟')) act('/api/admin/' + key + '/' + id + '/delete', Object.assign(collect(c), {}), 'اتحذف'); };
    });
  };
}

start();
