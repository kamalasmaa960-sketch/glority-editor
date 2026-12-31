// ai-tools.js — AI panel for Glority: write/improve text, generate images and covers, mini chat.
// Opt-in only: nothing is sent unless the user presses a button. Only what she types
// (or the text she chose to improve) goes to the server.

const TOKEN_KEY = 'es_token';

async function aiPost(path, payload) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (localStorage.getItem(TOKEN_KEY) || '') },
    body: JSON.stringify(payload),
    cache: 'no-store',
  });
  return res;
}

async function errorMessage(res) {
  try {
    const d = await res.json();
    if (d && d.error) return d.error;
  } catch (e) { /* ignore */ }
  if (res.status === 401) return 'سجلي دخول الأول.';
  if (res.status === 403) return 'الاشتراك منتهي.';
  return 'حصلت مشكلة مؤقتة. جرّبي تاني.';
}

export function initAI(h) {
  const btn = document.getElementById('btn-ai');
  if (!btn) return;
  btn.addEventListener('click', () => openPanel(h));
  // لينك من الصفحة الرئيسية: /editor?ai=chat بيفتح اللوحة على التاب المطلوبة
  let want = '';
  try { want = new URLSearchParams(location.search).get('ai') || ''; } catch (e) { want = ''; }
  if (want) setTimeout(() => openPanel(h, want), 600);
}

function openPanel(h, startTab) {
  if (document.getElementById('ai-back')) return;
  const back = document.createElement('div');
  back.id = 'ai-back';
  back.style.cssText = 'position:fixed;inset:0;z-index:5000;background:rgba(20,10,40,.55);display:flex;align-items:center;justify-content:center;padding:10px;direction:rtl';
  const box = document.createElement('div');
  box.style.cssText = 'background:#fff;color:#2a2340;border-radius:16px;max-width:600px;width:100%;max-height:92vh;overflow:auto;padding:14px;font-family:Cairo,system-ui,sans-serif;font-size:15px';
  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <b style="font-size:18px">✨ الذكاء الاصطناعي</b>
      <button id="ai-close" class="btn btn-ghost">إغلاق</button>
    </div>
    <div id="ai-tabs" style="display:flex;gap:6px;margin-bottom:10px">
      <button data-tab="text" class="btn btn-primary" style="flex:1">✍️ نص</button>
      <button data-tab="image" class="btn btn-ghost" style="flex:1">🖼️ صورة / غلاف</button>
      <button data-tab="chat" class="btn btn-ghost" style="flex:1">💬 اسألي</button>
    </div>
    <div id="ai-body"></div>
    <p style="font-size:12px;color:#6c6486;margin:10px 0 0">بيتبعت بس اللي بتكتبيه هنا أو النص اللي بتختاريه. الكتاب نفسه مبيتبعتش. لو الحصة اليومية المجانية خلصت، المحرر يفضل شغال عادي.</p>`;
  back.appendChild(box);
  document.body.appendChild(back);
  const close = () => back.remove();
  box.querySelector('#ai-close').onclick = close;
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  const bodyEl = box.querySelector('#ai-body');
  const tabs = box.querySelectorAll('#ai-tabs button');
  function show(tab) {
    tabs.forEach((b) => { b.className = 'btn ' + (b.dataset.tab === tab ? 'btn-primary' : 'btn-ghost'); });
    bodyEl.innerHTML = '';
    if (tab === 'text') textTab(bodyEl, h, close);
    else if (tab === 'image') imageTab(bodyEl, h, close);
    else chatTab(bodyEl);
  }
  tabs.forEach((b) => { b.onclick = () => show(b.dataset.tab); });
  show(startTab === 'image' || startTab === 'chat' ? startTab : 'text');
}

const FIELD = 'width:100%;box-sizing:border-box;border:1px solid #cfc6e6;border-radius:10px;padding:8px;font:inherit;color:inherit;background:#faf8ff';

function selectedTextbox(h) {
  const c = h.getCanvas();
  const o = c && c.getActiveObject();
  if (o && (o.type === 'textbox' || o.type === 'i-text' || o.type === 'text') && typeof o.text === 'string') return o;
  return null;
}

function insertTextbox(h, text) {
  const c = h.getCanvas();
  const { w, h: ph } = h.pagePx();
  const rtl = h.getLang() === 'ar';
  const obj = new fabric.Textbox(text, {
    left: w * 0.1,
    top: ph * 0.1,
    width: w * 0.8,
    fontFamily: h.defaultFont,
    fontSize: 20,
    fontWeight: 400,
    fill: '#241a38',
    textAlign: rtl ? 'right' : 'left',
    direction: rtl ? 'rtl' : 'ltr',
    lineHeight: 1.5,
    splitByGrapheme: true,
  });
  c.add(obj);
  c.setActiveObject(obj);
  c.requestRenderAll();
  h.scheduleSave();
}

function textTab(root, h, close) {
  const sel = selectedTextbox(h);
  root.innerHTML = `
    <label style="font-size:13px;color:#6c6486">إيه اللي عايزاه؟</label>
    <select id="ai-mode" style="${FIELD}">
      <option value="write">اكتبي لي نص جديد</option>
      <option value="improve">حسّني نص</option>
      <option value="continue">كمّلي نص</option>
      <option value="summarize">لخّصي نص</option>
    </select>
    <label id="ai-p-l" style="font-size:13px;color:#6c6486;display:block;margin-top:8px">اوصفي النص (مثال: مقدمة لفصل عن الإدارة الذكية للوقت، 3 فقرات)</label>
    <textarea id="ai-prompt" rows="3" maxlength="1500" style="${FIELD}"></textarea>
    <div id="ai-src" hidden>
      <label style="font-size:13px;color:#6c6486;display:block;margin-top:8px">النص (اختاري كتابة في الصفحة قبل ما تفتحي، أو الصقيه هنا)</label>
      <textarea id="ai-text" rows="4" maxlength="4000" style="${FIELD}"></textarea>
    </div>
    <button id="ai-go" class="btn btn-primary" style="margin-top:10px;width:100%">ابدئي</button>
    <p id="ai-err" style="color:#b3261e;font-size:13px;margin:8px 0 0" hidden></p>
    <div id="ai-out" hidden style="margin-top:10px">
      <textarea id="ai-result" rows="7" style="${FIELD}"></textarea>
      <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap">
        <button id="ai-add" class="btn btn-primary" style="flex:1">إضافة للصفحة</button>
        <button id="ai-rep" class="btn btn-ghost" style="flex:1" hidden>استبدال النص المحدد</button>
      </div>
    </div>`;
  const $ = (s) => root.querySelector(s);
  const mode = $('#ai-mode');
  function sync() {
    const m = mode.value;
    $('#ai-src').hidden = m === 'write';
    $('#ai-p-l').textContent = m === 'write'
      ? 'اوصفي النص (مثال: مقدمة لفصل عن الإدارة الذكية للوقت، 3 فقرات)'
      : 'تعليمات إضافية (اختياري، مثال: بأسلوب رسمي)';
  }
  mode.onchange = sync;
  sync();
  if (sel) {
    // pre-fill with the selected text box only if the user picks improve/continue/summarize
    mode.addEventListener('change', () => {
      if (mode.value !== 'write' && !$('#ai-text').value) $('#ai-text').value = (sel.text || '').slice(0, 4000);
    });
  }
  let target = null;
  $('#ai-go').onclick = async () => {
    const m = mode.value;
    const prompt = $('#ai-prompt').value.trim();
    const text = $('#ai-text').value.trim();
    const err = $('#ai-err');
    err.hidden = true;
    if (m === 'write' && !prompt) { err.textContent = 'اكتبي وصف النص الأول.'; err.hidden = false; return; }
    if (m !== 'write' && !text) { err.textContent = 'الصقي النص أو اختاري مربع نص في الصفحة الأول.'; err.hidden = false; return; }
    const go = $('#ai-go');
    go.disabled = true;
    go.textContent = 'جاري الكتابة...';
    try {
      const res = await aiPost('/api/ai-text', { mode: m, prompt, text });
      if (!res.ok) { err.textContent = await errorMessage(res); err.hidden = false; return; }
      const d = await res.json();
      $('#ai-result').value = d.text || '';
      $('#ai-out').hidden = false;
      target = m !== 'write' ? sel : null;
      $('#ai-rep').hidden = !(sel && text && text === (sel.text || '').slice(0, 4000));
    } catch (e) {
      err.textContent = 'مفيش اتصال. الذكاء الاصطناعي محتاج إنترنت.';
      err.hidden = false;
    } finally {
      go.disabled = false;
      go.textContent = 'ابدئي';
    }
  };
  $('#ai-add').onclick = () => {
    const v = $('#ai-result').value.trim();
    if (!v) return;
    insertTextbox(h, v);
    h.toast('تمت إضافة النص للصفحة');
    close();
  };
  $('#ai-rep').onclick = () => {
    const v = $('#ai-result').value.trim();
    if (!v || !target) return;
    target.set('text', v);
    h.getCanvas().requestRenderAll();
    h.scheduleSave();
    h.toast('تم استبدال النص');
    close();
  };
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

function imageTab(root, h, close) {
  root.innerHTML = `
    <label style="font-size:13px;color:#6c6486">اوصفي الصورة أو الغلاف (بالعربي أو الإنجليزي، وكل ما كان الوصف أدق كانت النتيجة أحسن)</label>
    <textarea id="im-prompt" rows="3" maxlength="900" style="${FIELD}" placeholder="مثال: غلاف كتاب عن الفضاء، كوكب أزرق كبير ونجوم لامعة وسفينة صغيرة"></textarea>
    <div style="display:flex;gap:6px;margin-top:8px">
      <select id="im-style" style="${FIELD}">
        <option value="">بدون نمط</option>
        <option value="photo">واقعي</option>
        <option value="cartoon">كرتون</option>
        <option value="digital">رسم رقمي</option>
        <option value="logo">لوجو</option>
      </select>
      <select id="im-steps" style="${FIELD}">
        <option value="4">سريع (4)</option>
        <option value="8">جودة أعلى (8)</option>
      </select>
    </div>
    <button id="im-go" class="btn btn-primary" style="margin-top:10px;width:100%">ولّدي الصورة</button>
    <p id="im-err" style="color:#b3261e;font-size:13px;margin:8px 0 0" hidden></p>
    <p id="im-left" style="font-size:13px;color:#6c6486;margin:8px 0 0">الحد اليومي: 3 صور لكل مستخدم.</p>
    <p id="im-wait" style="font-size:13px;color:#6c6486;margin:8px 0 0" hidden>جاري التوليد... أول صورة ممكن تاخد حوالي دقيقة.</p>
    <div id="im-out" hidden style="margin-top:10px">
      <img id="im-img" alt="" style="width:100%;max-height:50vh;object-fit:contain;border-radius:10px;background:#eee">
      <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap">
        <button id="im-add" class="btn btn-primary" style="flex:1">إضافة للصفحة</button>
        <button id="im-cover" class="btn btn-ghost" style="flex:1">غلاف (صفحة جديدة في الأول)</button>
        <a id="im-dl" class="btn btn-ghost" style="flex:1;text-align:center;text-decoration:none" download="glority-image.png">تنزيل</a>
      </div>
    </div>`;
  const $ = (s) => root.querySelector(s);
  let dataUrl = null;
  $('#im-go').onclick = async () => {
    const prompt = $('#im-prompt').value.trim();
    const err = $('#im-err');
    err.hidden = true;
    if (!prompt) { err.textContent = 'اكتبي وصف الصورة الأول.'; err.hidden = false; return; }
    const go = $('#im-go');
    go.disabled = true;
    $('#im-wait').hidden = false;
    $('#im-out').hidden = true;
    try {
      const res = await aiPost('/api/ai-image', { prompt, style: $('#im-style').value, steps: parseInt($('#im-steps').value, 10) });
      if (!res.ok) { err.textContent = await errorMessage(res); err.hidden = false; return; }
      const blob = await res.blob();
      if (!blob || blob.size < 100) { err.textContent = 'الصورة رجعت فاضية. جرّبي وصف تاني.'; err.hidden = false; return; }
      const left = res.headers.get('x-images-left');
      if (left !== null) $('#im-left').textContent = 'فاضلك ' + left + ' صور النهاردة (بيتجدد الساعة 2 بالليل).';
      dataUrl = await blobToDataUrl(blob);
      $('#im-img').src = dataUrl;
      $('#im-dl').href = dataUrl;
      $('#im-out').hidden = false;
    } catch (e) {
      err.textContent = 'مفيش اتصال. توليد الصور محتاج إنترنت.';
      err.hidden = false;
    } finally {
      go.disabled = false;
      $('#im-wait').hidden = true;
    }
  };
  $('#im-add').onclick = () => {
    if (!dataUrl) return;
    const c = h.getCanvas();
    const { w, h: ph } = h.pagePx();
    fabric.Image.fromURL(dataUrl, (img) => {
      const scale = Math.min((w * 0.7) / img.width, (ph * 0.7) / img.height);
      img.set({ left: w / 2, top: ph / 2, originX: 'center', originY: 'center', scaleX: scale, scaleY: scale });
      img._origSrc = dataUrl;
      c.add(img);
      c.setActiveObject(img);
      c.requestRenderAll();
      h.scheduleSave();
      h.toast('تمت إضافة الصورة للصفحة');
      close();
    });
  };
  $('#im-cover').onclick = async () => {
    if (!dataUrl) return;
    close();
    await h.addCoverPage(dataUrl);
  };
}

function chatTab(root) {
  root.innerHTML = `
    <div id="ch-log" style="height:40vh;overflow:auto;border:1px solid #cfc6e6;border-radius:10px;padding:8px;background:#faf8ff;font-size:14px"></div>
    <div style="display:flex;gap:6px;margin-top:8px">
      <input id="ch-in" maxlength="1500" placeholder="اسألي أي حاجة عن الكتاب أو الكتابة" style="${FIELD}">
      <button id="ch-go" class="btn btn-primary">إرسال</button>
    </div>
    <p id="ch-err" style="color:#b3261e;font-size:13px;margin:8px 0 0" hidden></p>
    <p style="font-size:12px;color:#6c6486;margin:6px 0 0">لو سؤالك عن حاجة حديثة (أخبار، أسعار، نتايج) الشات بيبحث في الإنترنت لوحده، وبيتبعت بس سؤالك.</p>`;
  const $ = (s) => root.querySelector(s);
  const log = $('#ch-log');
  const history = [];
  function add(role, text, sources) {
    const d = document.createElement('div');
    d.style.cssText = 'margin:6px 0;padding:8px;border-radius:10px;white-space:pre-wrap;' + (role === 'user' ? 'background:#ece6fa' : 'background:#fff;border:1px solid #e3dcf3');
    d.textContent = text;
    if (sources && sources.length) {
      const box = document.createElement('div');
      box.style.cssText = 'margin-top:6px;font-size:12px;white-space:normal';
      sources.forEach((s, i) => {
        if (!/^https?:\/\//.test(s.url || '')) return;
        const a = document.createElement('a');
        a.href = s.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
        a.textContent = '[' + (i + 1) + '] ' + (s.title || s.url);
        a.style.cssText = 'display:block;color:#5b3fa6';
        box.appendChild(a);
      });
      d.appendChild(box);
    }
    log.appendChild(d);
    log.scrollTop = log.scrollHeight;
  }
  async function send() {
    const input = $('#ch-in');
    const q = input.value.trim();
    const err = $('#ch-err');
    err.hidden = true;
    if (!q) return;
    input.value = '';
    add('user', q);
    $('#ch-go').disabled = true;
    try {
      const res = await aiPost('/api/ai-text', { mode: 'chat', prompt: q, history });
      if (!res.ok) { err.textContent = await errorMessage(res); err.hidden = false; return; }
      const d = await res.json();
      history.push({ role: 'user', content: q }, { role: 'assistant', content: d.text });
      add('assistant', d.text, d.sources);
    } catch (e) {
      err.textContent = 'مفيش اتصال. الشات محتاج إنترنت.';
      err.hidden = false;
    } finally {
      $('#ch-go').disabled = false;
    }
  }
  $('#ch-go').onclick = send;
  $('#ch-in').addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
}
