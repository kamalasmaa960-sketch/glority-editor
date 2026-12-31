// worker.js — Glority control API (accounts, free trial, subscriptions, covers, AI text/images).
// Static files are served by the assets binding. Only /api/* runs this code.

const DAY = 86400000;
const TRIAL_MS = 24 * 3600000;

const enc = new TextEncoder();

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function unhex(s) {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}
// D1 hands a BLOB column back as a plain array of numbers, not as an ArrayBuffer
// (cloudflare/workers-sdk#8642), and `new Response(array)` is not a body. Everything
// that comes out of the database as bytes goes through here first.
function toBytes(value) {
  if (!value) return new Uint8Array(0);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (typeof value === 'object' && typeof value.length === 'number') {
    try { return Uint8Array.from(value); } catch (e) { return new Uint8Array(0); }
  }
  return new Uint8Array(0);
}
async function sha256(text) {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}
async function hashPassword(password, saltHex) {
  const salt = saltHex ? unhex(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256);
  return hex(salt) + ':' + hex(bits);
}
async function checkPassword(password, stored) {
  if (!stored || stored.indexOf(':') < 0) return false;
  const again = await hashPassword(password, stored.split(':')[0]);
  if (again.length !== stored.length) return false;
  let diff = 0;
  for (let i = 0; i < again.length; i++) diff |= again.charCodeAt(i) ^ stored.charCodeAt(i);
  return diff === 0;
}
function newToken() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
function fail(status, code, message) {
  return json({ ok: false, code, error: message }, status);
}

// Turn a sharing link into something a server can actually download as an image.
function normalizeImageUrl(raw) {
  const url = String(raw || '').trim();
  if (!url) return '';
  let m = url.match(/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]{10,})/);
  if (!m) m = url.match(/drive\.google\.com\/(?:open|uc)\?(?:[^#]*&)?id=([A-Za-z0-9_-]{10,})/);
  if (m) return 'https://drive.google.com/uc?export=download&id=' + m[1];
  m = url.match(/docs\.google\.com\/(document|presentation|spreadsheets)\/d\/([A-Za-z0-9_-]{10,})/);
  if (m) return 'https://docs.google.com/' + m[1] + '/d/' + m[2] + '/export?format=png';
  return url;
}

// Why did a cover image fail? The control panel shows this per cover.
async function probeCover(env, row) {
  const out = { id: row.id, title: row.title || '', url: row.url || '', ok: false, reason: '', status: 0, type: '', bytes: 0 };
  const raw = String(row.url || '');
  const local = raw.match(/^local:(\d+)$/);
  if (local) {
    try {
      const img = await env.DB.prepare('SELECT mime, length(bytes) AS n FROM cover_images WHERE id = ?').bind(parseInt(local[1], 10)).first();
      if (!img) { out.reason = 'الصورة المرفوعة مش موجودة في قاعدة البيانات'; return out; }
      out.ok = true; out.type = img.mime || ''; out.bytes = img.n || 0; out.status = 200;
      return out;
    } catch (e) { out.reason = 'جدول cover_images مش موجود — شغّلي ملف glority-sql-8'; return out; }
  }
  const target = normalizeImageUrl(raw);
  if (!/^https?:\/\//i.test(target)) { out.reason = 'الرابط مش رابط صورة صحيح'; return out; }
  let res;
  try {
    res = await fetch(target, { headers: { accept: 'image/*' }, redirect: 'follow' });
  } catch (e) {
    out.reason = 'السيرفر اللي عليه الصورة مش رادّ (ممكن الرابط مقفول أو محتاج صلاحية)';
    return out;
  }
  out.status = res.status;
  out.type = res.headers.get('content-type') || '';
  if (!res.ok) {
    out.reason = res.status === 404 ? 'الرابط مش موجود (404)' : (res.status === 403 ? 'الرابط مقفول ومش متاح للتحميل (403)' : 'الصورة رجّعت خطأ ' + res.status);
    return out;
  }
  if (!out.type.startsWith('image/')) {
    out.reason = 'الرابط مش صورة — بيرجّع ' + (out.type || 'محتوى غير معروف');
    return out;
  }
  const buf = await res.arrayBuffer();
  out.bytes = buf.byteLength;
  if (buf.byteLength > 8 * 1024 * 1024) { out.reason = 'الصورة أكبر من ٨ ميجا'; return out; }
  out.ok = true;
  return out;
}

async function body(request) {
  try {
    const data = await request.json();
    return data && typeof data === 'object' ? data : {};
  } catch (e) {
    return {};
  }
}

function clean(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max || 200);
}

async function throttled(env, key) {
  const now = Date.now();
  const row = await env.DB.prepare('SELECT count, started FROM throttle WHERE k = ?').bind(key).first();
  if (!row) return false;
  if (now - row.started > 15 * 60000) return false;
  return row.count >= 8;
}
async function noteFailure(env, key) {
  const now = Date.now();
  const row = await env.DB.prepare('SELECT count, started FROM throttle WHERE k = ?').bind(key).first();
  if (!row || now - row.started > 15 * 60000) {
    await env.DB.prepare('INSERT OR REPLACE INTO throttle (k, count, started) VALUES (?, 1, ?)').bind(key, now).run();
  } else {
    await env.DB.prepare('UPDATE throttle SET count = count + 1 WHERE k = ?').bind(key).run();
  }
}
async function clearFailures(env, key) {
  await env.DB.prepare('DELETE FROM throttle WHERE k = ?').bind(key).run();
}

async function createSession(env, kind, refId) {
  const token = newToken();
  const now = Date.now();
  await env.DB.prepare('INSERT INTO sessions (token_hash, kind, ref_id, expires) VALUES (?, ?, ?, ?)')
    .bind(await sha256(token), kind, refId, now + 30 * DAY).run();
  await env.DB.prepare('DELETE FROM sessions WHERE expires < ?').bind(now).run();
  return token;
}
async function sessionOf(env, request, kind) {
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return null;
  const row = await env.DB.prepare('SELECT kind, ref_id, expires FROM sessions WHERE token_hash = ?')
    .bind(await sha256(token)).first();
  if (!row || row.kind !== kind || row.expires < Date.now()) return null;
  return { ref: row.ref_id, tokenHash: await sha256(token) };
}

function statusOf(user, now) {
  if (user.email_verified === 0) return { status: 'unverified', trialEnd: 0, subEnd: 0, accessUntil: 0, now };
  const trialEnd = user.created_at + (user.trial_ms || TRIAL_MS) + (user.bonus_ms || 0);
  const subEnd = user.sub_end || 0;
  const accessUntil = Math.max(trialEnd, subEnd);
  let status = 'expired';
  if (user.suspended) status = 'suspended';
  else if (subEnd > now) status = 'active';
  else if (trialEnd > now) status = 'trial';
  return { status, trialEnd, subEnd, accessUntil: user.suspended ? 0 : accessUntil, now };
}

async function showControlLink(env) {
  try {
    const row = await env.DB.prepare("SELECT v FROM site_settings WHERE k = 'show_control'").first();
    return !row || row.v !== '0';
  } catch (e) { return true; }
}

async function publicInfo(env) {
  const methods = await env.DB.prepare('SELECT id, name, number, note FROM payment_methods WHERE active = 1 ORDER BY sort, id').all();
  const contacts = await env.DB.prepare('SELECT id, label, number FROM contact_numbers WHERE active = 1 ORDER BY sort, id').all();
  const plans = await env.DB.prepare('SELECT id, name, days, price FROM plans WHERE active = 1 ORDER BY sort, days').all();
  return { methods: methods.results, contacts: contacts.results, plans: plans.results, showControl: await showControlLink(env) };
}

// ---------- الصفحة الرئيسية: كل حاجة فيها بتتغيّر من تاب «الصفحة الرئيسية» في الكنترول ----------
// القيم اللي تحت هي الافتراضي بس. أي تعديل من الكنترول بيتحفظ في جدول site_settings
// وبيغلب الافتراضي، ومفيش أي رقم أو رأي مكتوب في الكود على إنه حقيقي.
const HOME_DEFAULTS = {
  siteName: 'Glority Editor',
  brandSub: 'EDITOR',
  tagline: 'منصة إبداعية متكاملة لتصميم الكتب والمذكرات والأغلفة والإعلانات والمطبوعات، بأدوات احترافية وتقنيات ذكاء اصطناعي وتجربة تصميم متطورة.',
  logo: 'logo.png',
  colors: { brand: '#82138C', shine: '#C108DF', royal: '#3B0263', deep: '#12021F', gold: '#ECC02C' },
  hero: {
    title: 'مساحتك الإبداعية',
    titleSpan: 'لتصميم بلا حدود',
    lead: 'منصة إبداعية متكاملة لتصميم الكتب والمذكرات والأغلفة والإعلانات والمطبوعات، بأدوات احترافية وتقنيات ذكاء اصطناعي وتجربة تصميم متطورة.',
    image: 'art.png',
    btn1: 'ابدأ التصميم الآن',
    btn2: 'الدخول إلى المحرر',
    btn3: 'إنشاء حساب جديد',
  },
  sections: { nav: true, hero: true, cards: true, ai: true, reviews: true, subscribe: true, footer: true, rail: true },
  cards: [
    { on: true, title: 'الخصومات والعروض', text: 'عروض حصرية لفترة محدودة', link: 'plans' },
    { on: true, title: 'آراء عملائنا', text: 'ثقتكم سر نجاحنا', link: 'reviews' },
    { on: true, title: 'أدوات التصميم بالذكاء الاصطناعي', text: 'أفكار إبداعية في ثوان', link: 'ai' },
    { on: true, title: 'معرض التصميمات', text: 'أعمالنا المميزة بين يديك', link: 'editor' },
  ],
  ai: {
    title: 'ذكاء اصطناعي',
    titleSpan: 'يطلق إبداعك',
    lead: 'كل أداة بتفتح على وظيفتها الحقيقية جوه المحرر — وبعد تسجيل الدخول بترجعك لنفس الأداة اللي اخترتيها.',
    tools: [
      { on: true, title: 'تصميم أغلفة الكتب', sub: 'مكتبة الأغلفة الجاهزة جوه المحرر', link: 'editor' },
      { on: true, title: 'تصميم صفحات الكتب والمذكرات', sub: 'صفحات بمقاسات جاهزة وترقيم تلقائي', link: 'editor' },
      { on: true, title: 'إنشاء الصور والعناصر', sub: 'توليد صور بالذكاء الاصطناعي ومكتبة صور وأشكال 3D', link: 'editor' },
      { on: true, title: 'الإعلانات والبوسترات', sub: 'تصميم جديد بمقاسات السوشيال والطباعة', link: 'editor' },
      { on: true, title: 'تنسيقات الألوان والخطوط', sub: 'كل خطوط جوجل وتدرجات الألوان', link: 'editor' },
      { on: true, title: 'تنسيق النصوص', sub: 'تباعد وتشكيل وظلال وتفريغ', link: 'editor' },
      { on: true, title: 'أفكار وتصميمات إبداعية', sub: 'اقتراح أفكار وتخطيط للصفحة بالذكاء الاصطناعي', link: 'chat' },
    ],
  },
  reviews: { title: 'ثقتكم', titleSpan: 'سر نجاحنا' },
  subscribe: { title: 'انضم الآن واستمتع بمزايا حصرية!', text: 'جرّب المحرر مجانًا، وابدأ أول تصميم في دقايق.', btn: 'إنشاء حساب' },
  offers: { title: 'الخصومات والعروض', sub: 'باقات الاشتراك الحالية — نفس الباقات اللي في الموقع.' },
  links: { whatsapp: '201040621695', phone: '01040621695', facebook: '', instagram: '', tiktok: '', youtube: '', telegram: '', email: '' },
  designer: { nameAr: 'أسماء كمال الحامدي', nameEn: 'Asmaa Kamal Al-Hamidi', phone: '01040621695' },
};

// بتمشي على شكل الافتراضي وبتاخد بس اللي شبهه: نص قصير، بولين، أو نفس عدد عناصر المصفوفة.
// أي مفتاح مش في الافتراضي بيتشال، فأي حاجة غريبة مش بتتخزن ولا بتوصل للصفحة.
function homeClean(def, val) {
  if (Array.isArray(def)) {
    if (!Array.isArray(val)) return def;
    return def.map((d, i) => homeClean(d, val[i]));
  }
  if (def && typeof def === 'object') {
    const out = {};
    Object.keys(def).forEach((k) => { out[k] = homeClean(def[k], val && typeof val === 'object' ? val[k] : undefined); });
    return out;
  }
  if (typeof def === 'boolean') return val === undefined || val === null ? def : !!val;
  if (typeof def === 'string') {
    if (typeof val !== 'string') return def;
    return val.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 700);
  }
  return def;
}

async function getHomeSettings(env) {
  let stored = {};
  try {
    const row = await env.DB.prepare("SELECT value FROM site_settings WHERE key = 'home'").first();
    if (row && row.value) stored = JSON.parse(row.value) || {};
  } catch (e) { stored = {}; }
  return homeClean(HOME_DEFAULTS, stored);
}

async function getReviews(env, onlyVisible) {
  try {
    const sql = 'SELECT id, name, text, stars, visible, created_at FROM reviews'
      + (onlyVisible ? ' WHERE visible = 1' : '') + ' ORDER BY id DESC LIMIT 60';
    const rows = await env.DB.prepare(sql).all();
    return rows.results || [];
  } catch (e) { return []; }
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 120;
}


// ---------- AI (Workers AI): text + images, only for signed-in users with active trial/subscription ----------

const AI_TEXT_MODELS = ['@cf/google/gemma-3-12b-it', '@cf/meta/llama-4-scout-17b-16e-instruct'];
const AI_TRANSLATE_MODEL = '@cf/meta/llama-3.2-3b-instruct';
const AI_IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const AI_STYLE_SUFFIX = {
  photo: ', photorealistic, DSLR photo, natural lighting, high detail',
  cartoon: ', cute cartoon style, bold outlines, bright flat colors',
  digital: ', digital art, smooth shading, vivid colors, artstation style',
  logo: ', minimal flat vector logo, clean shapes, plain white background, no text',
};
const AI_QUALITY_SUFFIX = ', bright, well lit, soft lighting, vivid colors, highly detailed, sharp focus';
const AI_IMAGE_DAILY = 3; // الحد اليومي لكل مستخدم، بيتجدد الساعة 2 بالليل بتوقيت القاهرة
const AI_LAST = new Map(); // anti-spam: last AI call per user

function aiGap(userId, kind, ms) {
  const key = kind + ':' + userId;
  const now = Date.now();
  const last = AI_LAST.get(key) || 0;
  if (now - last < ms) return Math.max(1, Math.ceil((ms - (now - last)) / 1000));
  AI_LAST.set(key, now);
  if (AI_LAST.size > 3000) AI_LAST.clear();
  return 0;
}

function aiTextFrom(obj, depth) {
  if (obj == null || depth > 5) return '';
  if (typeof obj === 'string') return obj;
  if (Array.isArray(obj)) return obj.map((x) => aiTextFrom(x, depth + 1)).join('');
  if (typeof obj !== 'object') return '';
  if (Array.isArray(obj.choices) && obj.choices.length) {
    const ch = obj.choices[0] || {};
    const t = aiTextFrom(ch.message, depth + 1) || aiTextFrom(ch.text, depth + 1);
    if (t) return t;
  }
  const keys = ['content', 'response', 'response_text', 'text', 'output_text', 'result'];
  for (let i = 0; i < keys.length; i++) {
    if (obj[keys[i]] != null) {
      const t = aiTextFrom(obj[keys[i]], depth + 1);
      if (t) return t;
    }
  }
  return '';
}

function aiQuotaError(e) {
  return /3036|429|quota|neuron|allocation/i.test(String((e && (e.message || e)) || ''));
}
const AI_QUOTA_MSG = 'خلص الحد اليومي المجاني للذكاء الاصطناعي. بيرجع تلقائي الساعة 2 بالليل بتوقيت مصر. الباقي في Glority شغال عادي.';

function aiClean(v, max) {
  return String(v == null ? '' : v).replace(/\u0000/g, '').trim().slice(0, max);
}

const AI_SYSTEM = {
  write: 'أنتِ مساعدة كتابة داخل برنامج تصميم كتب إلكترونية. اكتبي النص المطلوب مباشرة بنفس لغة الطلب (العربية افتراضيًا)، بأسلوب واضح وجاهز يتحط في صفحة كتاب. من غير مقدمات ولا شرح ولا ماركداون ولا رموز * أو #. ممكن فقرات قصيرة.',
  improve: 'أنتِ محررة لغوية داخل برنامج تصميم كتب. حسّني صياغة النص اللي هيتعطى لك: صححي الأخطاء وخلي الأسلوب أوضح وأجمل مع الحفاظ على نفس المعنى ونفس اللغة وكل التفاصيل. اكتبي النص المحسّن فقط من غير أي شرح أو ماركداون.',
  continue: 'أنتِ مساعدة كتابة داخل برنامج تصميم كتب. كمّلي النص اللي هيتعطى لك بنفس الأسلوب واللغة، فقرة أو اثنتين. اكتبي التكملة فقط من غير تكرار للنص الأصلي ومن غير شرح أو ماركداون.',
  summarize: 'لخصي النص اللي هيتعطى لك في نقاط قصيرة أو فقرة موجزة بنفس لغته، من غير شرح ومن غير ماركداون.',
  chat: 'أنتِ مساعدة ذكية ودودة داخل برنامج تصميم كتب إلكترونية اسمه Glority. جاوبي بالعربية المبسطة (أو بلغة السؤال) بإجابات مفيدة ومختصرة. ساعدي في أفكار الكتب والكتابة والتصميم. متستخدميش ماركداون ثقيل.',
};

async function aiRunText(env, messages, maxTokens) {
  let lastErr = null;
  for (let i = 0; i < AI_TEXT_MODELS.length; i++) {
    try {
      const out = await env.AI.run(AI_TEXT_MODELS[i], { messages, max_completion_tokens: maxTokens, temperature: 0.6 });
      const text = aiTextFrom(out, 0).trim();
      if (text) return text;
      lastErr = new Error('EMPTY');
    } catch (e) {
      lastErr = e;
      if (aiQuotaError(e)) throw e;
    }
  }
  throw lastErr || new Error('AI_FAIL');
}


// ---------- optional web search (Tavily) for the mini chat; TAVILY_API_KEY secret is optional ----------
const FRESH_WORDS = [
  'اليوم', 'النهاردة', 'دلوقتي', 'حالياً', 'حاليا', 'الحين', 'الآن', 'اخر', 'آخر', 'أحدث', 'احدث',
  'جديد', 'أسعار', 'اسعار', 'سعر', 'أخبار', 'اخبار', 'خبر', 'مباراة', 'نتيجة', 'طقس', 'الجو',
  'توقعات', 'امتى', 'متى', 'مين', 'من هو', 'من هي', 'كورس', 'دولار', 'جنيه',
  'today', 'now', 'current', 'latest', 'news', 'price', 'weather', 'score', 'release', 'who is'
];

function looksFresh(text) {
  const t = String(text || '').toLowerCase();
  for (let i = 0; i < FRESH_WORDS.length; i++) {
    if (t.includes(FRESH_WORDS[i])) return true;
  }
  if (/20(2[5-9]|3\d)/.test(t)) return true;
  return false;
}

async function webSearch(query, env) {
  const headers = { 'content-type': 'application/json' };
  if (env.TAVILY_API_KEY) headers['authorization'] = 'Bearer ' + env.TAVILY_API_KEY;
  else headers['x-tavily-access-mode'] = 'keyless';

  const isAr = /[\u0600-\u06FF]/.test(query);
  const payload = {
    query: query.slice(0, 400),
    search_depth: 'basic',
    max_results: 4,
    include_answer: false,
    topic: 'general'
  };
  if (isAr) { payload.country = 'egypt'; payload.language = 'ar'; }

  let data = null;
  try {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST', headers, body: JSON.stringify(payload)
    });
    if (!res.ok) return { sources: [], context: '' };
    data = await res.json();
  } catch (e) {
    return { sources: [], context: '' };
  }

  const results = (data && Array.isArray(data.results)) ? data.results.slice(0, 4) : [];
  if (!results.length) return { sources: [], context: '' };

  const sources = results.map(r => ({ title: (r.title || r.url || '').slice(0, 90), url: r.url || '' }));
  const today = new Intl.DateTimeFormat('ar-EG', { timeZone: 'Africa/Cairo', dateStyle: 'full' }).format(new Date());
  let context = '=== نتايج بحث حديثة من الإنترنت (تاريخ النهاردة: ' + today + ') ===\n';
  results.forEach((r, i) => {
    context += '[' + (i + 1) + '] ' + (r.title || '') + '\n';
    context += 'الرابط: ' + (r.url || '') + '\n';
    context += 'المقتطف: ' + String(r.content || '').replace(/\s+/g, ' ').slice(0, 600) + '\n\n';
  });
  context += '=== نهاية النتايج ===\n';
  context += 'استخدم النتايج دي للمعلومات الحديثة، واكتب رقم المصدر بين قوسين زي [1] بعد المعلومة. لو النتايج مش مفيدة قول إنك مش لاقي معلومة حديثة.';
  return { sources, context: context.slice(0, 3500) };
}
async function handleAiText(env, request, user) {
  const wait = aiGap(user.id, 'text', 3000);
  if (wait) return fail(429, 'slow_down', 'استني ' + wait + ' ثانية وجرّبي تاني.');
  const data = await body(request);
  const mode = Object.prototype.hasOwnProperty.call(AI_SYSTEM, data.mode) ? data.mode : 'write';
  const prompt = aiClean(data.prompt, 1500);
  const text = aiClean(data.text, 4000);
  if (mode === 'chat' ? !prompt : (mode === 'write' ? !prompt : !text)) {
    return fail(400, 'empty', mode === 'write' || mode === 'chat' ? 'اكتبي الأول اللي عايزاه.' : 'اختاري نص أو اكتبيه الأول.');
  }
  const messages = [{ role: 'system', content: AI_SYSTEM[mode] }];
  let sources = [];
  if (mode === 'chat') {
    const hist = Array.isArray(data.history) ? data.history.slice(-8) : [];
    hist.forEach((m) => {
      if (m && (m.role === 'user' || m.role === 'assistant')) messages.push({ role: m.role, content: aiClean(m.content, 1500) });
    });
    if (looksFresh(prompt)) {
      try {
        const found = await webSearch(prompt, env);
        if (found.context) { messages[0].content += '\n\n' + found.context; sources = found.sources; }
      } catch (e) { /* search is optional */ }
    }
    messages.push({ role: 'user', content: prompt });
  } else if (mode === 'write') {
    messages.push({ role: 'user', content: prompt + (text ? '\n\nنص مرجعي من الكتاب:\n' + text : '') });
  } else {
    messages.push({ role: 'user', content: (prompt ? 'تعليمات إضافية: ' + prompt + '\n\n' : '') + 'النص:\n' + text });
  }
  try {
    const out = await aiRunText(env, messages, mode === 'chat' ? 700 : 900);
    return json({ ok: true, text: out, sources });
  } catch (e) {
    if (aiQuotaError(e)) return fail(503, 'quota', AI_QUOTA_MSG);
    return fail(502, 'ai', 'حصلت مشكلة مؤقتة في الذكاء الاصطناعي. جرّبي تاني بعد شوية.');
  }
}

async function aiTranslate(env, prompt) {
  const ask = 'Translate this text into English for an AI image generator. Keep EVERY detail exactly as written: same objects, same order, same colors, same numbers. Do not add anything and do not summarize or shorten. Output only the English text, one line.\n\n' + prompt;
  try {
    const res = await Promise.race([
      env.AI.run(AI_TRANSLATE_MODEL, { messages: [{ role: 'user', content: ask }], max_completion_tokens: 220, temperature: 0 }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('TIMEOUT')), 5000)),
    ]);
    const en = aiTextFrom(res, 0).replace(/^["'`]+|["'`]+$/g, '').trim().split('\n')[0].trim();
    return en || prompt;
  } catch (e) {
    return prompt;
  }
}

async function aiImageBytes(out) {
  if (out && typeof out.getReader === 'function') return await new Response(out).arrayBuffer();
  if (out && typeof out.image === 'string') {
    const bin = atob(out.image);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }
  if (out instanceof ArrayBuffer) return out;
  if (ArrayBuffer.isView(out)) return out.buffer;
  throw new Error('EMPTY_IMAGE');
}


function aiDayKey() {
  // اليوم بيبدأ الساعة 2 بالليل بتوقيت القاهرة
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(Date.now() - 2 * 3600000));
}
async function aiImagesUsed(env, userId) {
  const row = await env.DB.prepare('SELECT count FROM throttle WHERE k = ?').bind('aiimg:' + userId + ':' + aiDayKey()).first();
  return row ? row.count : 0;
}
async function aiImageCount(env, userId) {
  const key = 'aiimg:' + userId + ':' + aiDayKey();
  const row = await env.DB.prepare('SELECT count FROM throttle WHERE k = ?').bind(key).first();
  if (row) {
    await env.DB.prepare('UPDATE throttle SET count = count + 1 WHERE k = ?').bind(key).run();
  } else {
    await env.DB.prepare('INSERT OR REPLACE INTO throttle (k, count, started) VALUES (?, 1, ?)').bind(key, Date.now()).run();
    await env.DB.prepare("DELETE FROM throttle WHERE k LIKE 'aiimg:%' AND started < ?").bind(Date.now() - 3 * 86400000).run();
  }
}

async function handleAiImage(env, request, user) {
  const wait = aiGap(user.id, 'image', 10000);
  if (wait) return fail(429, 'slow_down', 'استني ' + wait + ' ثانية وجرّبي تاني.');
  const data = await body(request);
  const prompt = aiClean(data.prompt, 900);
  if (!prompt) return fail(400, 'empty', 'اكتبي وصف الصورة الأول.');
  const used = await aiImagesUsed(env, user.id);
  if (used >= AI_IMAGE_DAILY) {
    return fail(429, 'daily_limit', 'وصلتي للحد اليومي (' + AI_IMAGE_DAILY + ' صور). بيتجدد الساعة 2 بالليل بتوقيت مصر. الكتابة والشات والمحرر شغالين عادي.');
  }
  let steps = parseInt(data.steps, 10);
  if (!Number.isFinite(steps) || steps < 1) steps = 4;
  if (steps > 8) steps = 8;
  const styleSuffix = AI_STYLE_SUFFIX[typeof data.style === 'string' ? data.style : ''] || '';
  let en = prompt;
  if (/[\u0600-\u06FF]/.test(prompt)) en = await aiTranslate(env, prompt);
  const finalPrompt = (en + styleSuffix + (steps >= 4 ? AI_QUALITY_SUFFIX : '')).slice(0, 2048);
  let out;
  try {
    out = await env.AI.run(AI_IMAGE_MODEL, { prompt: finalPrompt, steps });
  } catch (e) {
    if (aiQuotaError(e)) return fail(503, 'quota', AI_QUOTA_MSG);
    if (/content|moderation|safety|nsfw|filtered/i.test(String((e && e.message) || e))) return fail(400, 'safety', 'الوصف ده مرفوض من فلتر الأمان. جرّبي وصف تاني.');
    return fail(502, 'ai', 'حصلت مشكلة مؤقتة في توليد الصورة. جرّبي تاني بعد شوية.');
  }
  let bytes;
  try { bytes = await aiImageBytes(out); } catch (e) { bytes = null; }
  if (!bytes || bytes.byteLength < 100) return fail(502, 'empty', 'الصورة رجعت فاضية من الموديل. جرّبي وصف تاني.');
  await aiImageCount(env, user.id);
  return new Response(bytes, { headers: { 'content-type': 'image/png', 'cache-control': 'no-store', 'x-images-left': String(Math.max(0, AI_IMAGE_DAILY - used - 1)), 'access-control-expose-headers': 'x-images-left' } });
}


// ---------- email verification (code sent through a Google Apps Script relay) ----------
const DISPOSABLE = ['mailinator.com', 'tempmail.com', '10minutemail.com', 'guerrillamail.com', 'yopmail.com', 'trashmail.com', 'getnada.com', 'sharklasers.com', 'dispostable.com', 'maildrop.cc', 'temp-mail.org', 'throwawaymail.com'];
const CODE_TTL = 10 * 60000;
const CODE_RESEND_MS = 60000;
const CODE_MAX_TRIES = 5;
const CODE_PER_HOUR = 5;

function verifyOn(env) { return !!(env.MAIL_RELAY_URL && env.MAIL_RELAY_SECRET); }

function newCode() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return String(100000 + (a[0] % 900000));
}

const RELAY_FRIENDLY = 'مقدرناش نبعت الكود دلوقتي. جربي تاني بعد شوية';

function relayUrlProblem(url) {
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec$/.test(url)) {
    return 'شكل الرابط مش مظبوط. لازم يبدأ بـ https://script.google.com/macros/s/ وينتهي بـ /exec (رابط Web app من Deploy)';
  }
  return '';
}

async function relaySend(env, to, code) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const res = await fetch(env.MAIL_RELAY_URL, {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ secret: env.MAIL_RELAY_SECRET, to, code }),
      redirect: 'follow',
      signal: ctl.signal,
    });
    let out = null;
    try { out = await res.json(); } catch (e) { out = null; }
    if (!out) return { ok: false, code: 'relay', error: RELAY_FRIENDLY, why: 'جوجل رجعت صفحة مش متوقعة (HTTP ' + res.status + '). غالبًا النشر مش "Anyone"، أو محتاج Deploy > Manage deployments > تعديل > New version بعد أي تعديل، أو الرابط غلط' };
    if (out.ok) return { ok: true };
    if (out.error === 'quota') return { ok: false, code: 'quota', error: 'إرسال الأكواد وصل للحد النهاردة. جربي بكرة أو تواصلي معانا', why: 'حد جوجل اليومي خلص' };
    if (out.error === 'auth') return { ok: false, code: 'relay', error: RELAY_FRIENDLY, why: 'السر مش متطابق: MAIL_RELAY_SECRET في Cloudflare لازم يكون نفس النص اللي في SECRET في الكود' };
    if (out.error === 'bad') return { ok: false, code: 'relay', error: RELAY_FRIENDLY, why: 'الإيميل أو الكود مش مقبولين عند السكريبت' };
    return { ok: false, code: 'relay', error: RELAY_FRIENDLY, why: 'السكريبت رجع خطأ. افتحي Apps Script > Executions وشوفي الخطأ (غالبًا مفيش صلاحية إرسال: شغلي authorize تاني)' };
  } catch (e) {
    return { ok: false, code: 'relay', error: RELAY_FRIENDLY, why: 'السيرفر معرفش يوصل للرابط (' + (e && e.name === 'AbortError' ? 'اتأخر أكتر من 12 ثانية' : 'اتصال فاشل') + '). راجعي إن MAIL_RELAY_URL هو رابط /exec الصح' };
  } finally {
    clearTimeout(timer);
  }
}

async function sendVerifyCode(env, userId, email) {
  const now = Date.now();
  const row = await env.DB.prepare('SELECT * FROM email_codes WHERE user_id = ?').bind(userId).first();
  if (row && now - row.last_sent < CODE_RESEND_MS) {
    return { ok: false, code: 'wait', error: 'استني دقيقة قبل ما تطلبي كود جديد', wait: Math.ceil((CODE_RESEND_MS - (now - row.last_sent)) / 1000) };
  }
  let sends = 1;
  let windowStart = now;
  if (row && now - row.window_start < 3600000) {
    if (row.sends >= CODE_PER_HOUR) return { ok: false, code: 'too_many', error: 'بعتنا كودات كتير. جربي بعد ساعة' };
    sends = row.sends + 1;
    windowStart = row.window_start;
  }
  const code = newCode();
  const sent = await relaySend(env, email, code);
  if (!sent.ok) return sent;
  await env.DB.prepare('INSERT OR REPLACE INTO email_codes (user_id, code_hash, expires, attempts, last_sent, sends, window_start) VALUES (?, ?, ?, 0, ?, ?, ?)')
    .bind(userId, await sha256(userId + ':' + code), now + CODE_TTL, now, sends, windowStart).run();
  return { ok: true };
}

// runs once, right after a user verifies the email: credits the referrer (if any)
const REF_HOURS_PER_INVITE = 2; // hours the code owner gets per credited invite
const REF_MAX_INVITES = 5; // lifetime max credited invites per user
const REF_BONUS_MS = REF_HOURS_PER_INVITE * 3600000;
const REF_CAP_MS = REF_HOURS_PER_INVITE * REF_MAX_INVITES * 3600000;
const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function newRefCode() {
  const a = new Uint8Array(8);
  crypto.getRandomValues(a);
  return Array.from(a, (n) => REF_ALPHABET[n % REF_ALPHABET.length]).join('');
}

async function ensureRefCode(env, user) {
  if (user.ref_code) return user.ref_code;
  for (let i = 0; i < 5; i++) {
    const code = newRefCode();
    try {
      await env.DB.prepare('UPDATE users SET ref_code = ? WHERE id = ? AND ref_code IS NULL').bind(code, user.id).run();
      const row = await env.DB.prepare('SELECT ref_code FROM users WHERE id = ?').bind(user.id).first();
      if (row && row.ref_code) return row.ref_code;
    } catch (e) { /* code collision, try another */ }
  }
  return '';
}

async function afterVerified(env, user) {
  try {
    const me = await env.DB.prepare('SELECT id, referred_by FROM users WHERE id = ?').bind(user.id).first();
    if (!me || !me.referred_by || me.referred_by === me.id) return;
    const done = await env.DB.prepare('SELECT id FROM referrals WHERE referred_id = ?').bind(me.id).first();
    if (done) return;
    const ref = await env.DB.prepare('SELECT id, bonus_ms, suspended FROM users WHERE id = ?').bind(me.referred_by).first();
    if (!ref || ref.suspended) return;
    if ((ref.bonus_ms || 0) >= REF_CAP_MS) return;
    const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM referrals WHERE referrer_id = ?').bind(ref.id).first();
    if (total.n >= REF_MAX_INVITES) return;
    await env.DB.batch([
      env.DB.prepare('INSERT INTO referrals (referrer_id, referred_id, credited_at) VALUES (?, ?, ?)').bind(ref.id, me.id, Date.now()),
      env.DB.prepare('UPDATE users SET bonus_ms = MIN(?, COALESCE(bonus_ms, 0) + ?) WHERE id = ?').bind(REF_CAP_MS, REF_BONUS_MS, ref.id),
    ]);
  } catch (e) { /* never block verification because of a referral problem */ }
}

// ---------- device tracking (one full free trial per device, a short one for extra emails) ----------
const LIMITED_TRIAL_MS = 3600000; // 1 hour for the 2nd+ account on the same device

function deviceOf(request) {
  const ck = (request.headers.get('cookie') || '').match(/(?:^|;\s*)gl_dev=([a-z0-9]{20,64})/);
  if (ck) return ck[1];
  const h = String(request.headers.get('x-device') || '');
  return /^[a-z0-9]{20,64}$/.test(h) ? h : '';
}

// remember that this account was used on this device (never blocks anything)
async function noteDevice(env, userId, device, onlyIfStale) {
  if (!device) return;
  try {
    const now = Date.now();
    if (onlyIfStale) {
      await env.DB.prepare('INSERT INTO device_seen (device_id, user_id, first_seen, last_seen) VALUES (?1, ?2, ?3, ?3) ON CONFLICT(device_id, user_id) DO UPDATE SET last_seen = ?3 WHERE device_seen.last_seen < ?4')
        .bind(device, userId, now, now - 3600000).run();
    } else {
      await env.DB.prepare('INSERT INTO device_seen (device_id, user_id, first_seen, last_seen) VALUES (?1, ?2, ?3, ?3) ON CONFLICT(device_id, user_id) DO UPDATE SET last_seen = ?3')
        .bind(device, userId, now).run();
    }
  } catch (e) { /* table missing: ignore */ }
}

// first verified account on a device keeps the full trial, every other one gets 1 hour
async function applyDevice(env, userId) {
  try {
    const seen = await env.DB.prepare('SELECT device_id FROM device_seen WHERE user_id = ? ORDER BY first_seen LIMIT 1').bind(userId).first();
    if (!seen) return null;
    const claim = await env.DB.prepare('SELECT first_user_id FROM device_claims WHERE device_id = ?').bind(seen.device_id).first();
    if (!claim) {
      await env.DB.prepare('INSERT OR IGNORE INTO device_claims (device_id, first_user_id, created_at) VALUES (?, ?, ?)').bind(seen.device_id, userId, Date.now()).run();
      const again = await env.DB.prepare('SELECT first_user_id FROM device_claims WHERE device_id = ?').bind(seen.device_id).first();
      if (again && again.first_user_id === userId) return null;
    } else if (claim.first_user_id === userId) {
      return null;
    }
    await env.DB.prepare('UPDATE users SET trial_ms = ? WHERE id = ?').bind(LIMITED_TRIAL_MS, userId).run();
    return LIMITED_TRIAL_MS;
  } catch (e) { return null; }
}

async function markVerified(env, userId) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET email_verified = 1, created_at = ? WHERE id = ?').bind(now, userId),
    env.DB.prepare('DELETE FROM email_codes WHERE user_id = ?').bind(userId),
  ]);
  await applyDevice(env, userId);
  await afterVerified(env, { id: userId });
}

async function handleVerify(env, request, path, user) {
  if (user.email_verified !== 0) return json({ ok: true, already: true, me: statusOf(user, Date.now()), email: user.email });
  if (path === '/api/verify/resend') {
    const out = await sendVerifyCode(env, user.id, user.email);
    return out.ok ? json({ ok: true }) : fail(out.code === 'wait' ? 429 : 502, out.code, out.error);
  }
  const data = await body(request);
  const code = String(data.code || '').replace(/\D/g, '');
  const row = await env.DB.prepare('SELECT * FROM email_codes WHERE user_id = ?').bind(user.id).first();
  if (!row || row.expires < Date.now()) return fail(400, 'expired', 'الكود انتهى. اطلبي كود جديد');
  if (row.attempts >= CODE_MAX_TRIES) return fail(429, 'locked', 'جربتي كتير. اطلبي كود جديد');
  if (code.length !== 6 || (await sha256(user.id + ':' + code)) !== row.code_hash) {
    await env.DB.prepare('UPDATE email_codes SET attempts = attempts + 1 WHERE user_id = ?').bind(user.id).run();
    return fail(400, 'bad_code', 'الكود غلط');
  }
  await noteDevice(env, user.id, deviceOf(request), false);
  await markVerified(env, user.id);
  const fresh = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  return json({ ok: true, email: fresh.email, me: statusOf(fresh, Date.now()) });
}

// ---------- messages (admin <-> users) ----------
const MSG_MAX = 1000;
const MSG_PER_HOUR = 5;

async function unreadFor(env, user, status) {
  const own = await env.DB.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND from_admin = 1 AND read_at IS NULL').bind(user.id).first();
  const bc = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM messages m WHERE m.user_id IS NULL AND m.created_at >= ? AND m.audience IN ('all', ?) AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.user_id = ?)"
  ).bind(user.created_at, status, user.id).first();
  return (own ? own.n : 0) + (bc ? bc.n : 0);
}

async function handleUserMessages(env, request, path, user) {
  const method = request.method;
  const status = statusOf(user, Date.now()).status;
  if (status === 'unverified') return fail(403, 'unverified', 'أكدي الإيميل الأول');
  if (path === '/api/messages' && method === 'GET') {
    const own = await env.DB.prepare('SELECT id, from_admin, body, created_at, read_at FROM messages WHERE user_id = ? ORDER BY id DESC LIMIT 100').bind(user.id).all();
    const bc = await env.DB.prepare(
      "SELECT m.id, m.body, m.created_at, (SELECT COUNT(*) FROM message_reads r WHERE r.message_id = m.id AND r.user_id = ?) AS seen FROM messages m WHERE m.user_id IS NULL AND m.created_at >= ? AND m.audience IN ('all', ?) ORDER BY m.id DESC LIMIT 30"
    ).bind(user.id, user.created_at, status).all();
    const list = [];
    own.results.forEach((r) => list.push({ key: 'u' + r.id, kind: r.from_admin ? 'admin' : 'me', body: r.body, at: r.created_at, unread: r.from_admin && !r.read_at ? 1 : 0 }));
    bc.results.forEach((r) => list.push({ key: 'b' + r.id, kind: 'broadcast', body: r.body, at: r.created_at, unread: r.seen ? 0 : 1 }));
    list.sort((a, b) => a.at - b.at);
    return json({ ok: true, messages: list });
  }
  if (path === '/api/messages/read' && method === 'POST') {
    const now = Date.now();
    await env.DB.prepare('UPDATE messages SET read_at = ? WHERE user_id = ? AND from_admin = 1 AND read_at IS NULL').bind(now, user.id).run();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO message_reads (user_id, message_id) SELECT ?, m.id FROM messages m WHERE m.user_id IS NULL AND m.created_at >= ? AND m.audience IN ('all', ?)"
    ).bind(user.id, user.created_at, status).run();
    return json({ ok: true });
  }
  if (path === '/api/messages' && method === 'POST') {
    const data = await body(request);
    const text = clean(data.body, MSG_MAX);
    if (!text) return fail(400, 'empty', 'اكتبي الرسالة الأول');
    const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND from_admin = 0 AND created_at > ?').bind(user.id, Date.now() - 3600000).first();
    if (recent.n >= MSG_PER_HOUR) return fail(429, 'slow_down', 'بعتي رسائل كتير. استني شوية وجربي تاني');
    await env.DB.prepare('INSERT INTO messages (user_id, from_admin, body, created_at) VALUES (?, 0, ?, ?)').bind(user.id, text, Date.now()).run();
    return json({ ok: true });
  }
  return null;
}

async function handleUser(env, request, path, ip) {
  const method = request.method;

  if (path === '/api/public' && method === 'GET') {
    return json(Object.assign({ ok: true }, await publicInfo(env)));
  }

  if (path === '/api/home' && method === 'GET') {
    const settings = await getHomeSettings(env);
    const pub = await publicInfo(env);
    return json(Object.assign({ ok: true, settings, reviews: await getReviews(env, true) }, pub));
  }

  const homeImg = path.match(/^\/api\/home-image\/([a-z0-9]{16,64})$/);
  if (homeImg && method === 'GET') {
    let row = null;
    try {
      row = await env.DB.prepare('SELECT mime, bytes FROM home_images WHERE token = ?').bind(homeImg[1]).first();
    } catch (e) { return fail(503, 'no_sql', 'شغّلي ملف glority-sql-9 في D1 عشان صور الصفحة الرئيسية تشتغل'); }
    if (!row) return fail(404, 'none', 'الصورة مش موجودة');
    const raw = toBytes(row.bytes);
    if (!raw.byteLength) return fail(500, 'empty', 'الصورة محفوظة من غير بيانات');
    return new Response(raw, { headers: { 'content-type': row.mime || 'image/webp', 'cache-control': 'public, max-age=86400' } });
  }

  if (path === '/api/signup' && method === 'POST') {
    const data = await body(request);
    const email = clean(data.email, 120).toLowerCase();
    const password = String(data.password || '');
    if (!validEmail(email)) return fail(400, 'bad_email', 'الإيميل مش مظبوط');
    if (password.length < 6 || password.length > 100) return fail(400, 'bad_password', 'الباسورد لازم يكون 6 حروف على الأقل');
    const key = 'signup:' + ip;
    if (await throttled(env, key)) return fail(429, 'slow_down', 'محاولات كتير. جربي كمان شوية');
    const exists = await env.DB.prepare(verifyOn(env) ? 'SELECT id, email_verified FROM users WHERE email = ?' : 'SELECT id FROM users WHERE email = ?').bind(email).first();
    if (exists && !(verifyOn(env) && exists.email_verified === 0)) return fail(409, 'exists', 'الإيميل ده مسجل قبل كده. سجلي دخول');
    await noteFailure(env, key);
    const now = Date.now();
    const hash = await hashPassword(password);
    if (!verifyOn(env)) {
      const res = await env.DB.prepare('INSERT INTO users (email, pass, created_at, sub_end, suspended) VALUES (?, ?, ?, 0, 0)')
        .bind(email, hash, now).run();
      const id = res.meta.last_row_id;
      const token = await createSession(env, 'user', id);
      await noteDevice(env, id, deviceOf(request), false);
      const limited = await applyDevice(env, id);
      const user = { id, email, created_at: now, sub_end: 0, suspended: 0, trial_ms: limited || 0 };
      return json({ ok: true, token, email, me: statusOf(user, now) });
    }
    // verification is on: the account stays locked until the emailed code is entered
    if (DISPOSABLE.includes(email.split('@')[1])) return fail(400, 'disposable', 'استخدمي إيميل حقيقي من فضلك');
    let referredBy = null;
    const refCode = clean(data.ref, 20).toUpperCase();
    if (refCode) {
      const refUser = await env.DB.prepare('SELECT id FROM users WHERE ref_code = ?').bind(refCode).first();
      if (refUser) referredBy = refUser.id;
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM email_codes WHERE user_id IN (SELECT id FROM users WHERE email_verified = 0 AND created_at < ?)').bind(now - 2 * DAY),
      env.DB.prepare('DELETE FROM users WHERE email_verified = 0 AND created_at < ?').bind(now - 2 * DAY),
    ]);
    let id;
    if (exists) {
      id = exists.id;
      await env.DB.prepare('UPDATE users SET pass = ?, referred_by = ? WHERE id = ?').bind(hash, referredBy, id).run();
    } else {
      const res = await env.DB.prepare('INSERT INTO users (email, pass, created_at, sub_end, suspended, email_verified, referred_by) VALUES (?, ?, ?, 0, 0, 0, ?)')
        .bind(email, hash, now, referredBy).run();
      id = res.meta.last_row_id;
    }
    await noteDevice(env, id, deviceOf(request), false);
    const token = await createSession(env, 'user', id);
    const sent = await sendVerifyCode(env, id, email);
    const user = { id, email, created_at: now, sub_end: 0, suspended: 0, email_verified: 0 };
    return json({ ok: true, token, email, me: statusOf(user, now), sent: sent.ok, sendError: sent.ok ? '' : sent.error });
  }

  if (path === '/api/login' && method === 'POST') {
    const data = await body(request);
    const email = clean(data.email, 120).toLowerCase();
    const password = String(data.password || '');
    const key = 'login:' + email + ':' + ip;
    if (await throttled(env, key)) return fail(429, 'slow_down', 'محاولات كتير. جربي كمان 15 دقيقة');
    const user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
    if (!user || !(await checkPassword(password, user.pass))) {
      await noteFailure(env, key);
      return fail(401, 'bad_login', 'الإيميل أو الباسورد غلط');
    }
    await clearFailures(env, key);
    await noteDevice(env, user.id, deviceOf(request), false);
    const token = await createSession(env, 'user', user.id);
    return json({ ok: true, token, email: user.email, me: statusOf(user, Date.now()) });
  }

  const session = await sessionOf(env, request, 'user');
  if (!session) return fail(401, 'auth', 'سجلي دخول الأول');
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(session.ref).first();
  if (!user) return fail(401, 'auth', 'سجلي دخول الأول');

  if (path === '/api/logout' && method === 'POST') {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(session.tokenHash).run();
    return json({ ok: true });
  }

  if (path === '/api/me' && method === 'GET') {
    const pending = await env.DB.prepare("SELECT id FROM requests WHERE user_id = ? AND status = 'pending'").bind(user.id).first();
    await noteDevice(env, user.id, deviceOf(request), true);
    const me = statusOf(user, Date.now());
    let unread = 0;
    try { unread = await unreadFor(env, user, me.status); } catch (e) { unread = 0; }
    return json({ ok: true, email: user.email, pending: !!pending, me, unread });
  }

  if (path === '/api/verify' || path === '/api/verify/resend') {
    if (method !== 'POST') return fail(405, 'method', 'غير مسموح');
    return handleVerify(env, request, path, user);
  }

  if (path === '/api/referral' && method === 'GET') {
    if (!verifyOn(env) || user.email_verified === 0) return fail(403, 'unverified', 'الدعوات بتشتغل بعد تأكيد الإيميل');
    const code = await ensureRefCode(env, user);
    const fresh = await env.DB.prepare('SELECT bonus_ms FROM users WHERE id = ?').bind(user.id).first();
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM referrals WHERE referrer_id = ?').bind(user.id).first();
    return json({ ok: true, code, bonusHours: Math.round(((fresh && fresh.bonus_ms) || 0) / 3600000), capHours: REF_CAP_MS / 3600000, perInvite: REF_HOURS_PER_INVITE, maxInvites: REF_MAX_INVITES, count: n.n });
  }

  if (path === '/api/messages' || path === '/api/messages/read') {
    const out = await handleUserMessages(env, request, path, user);
    if (out) return out;
  }

  if (path === '/api/pay-request' && method === 'POST') {
    const data = await body(request);
    const planId = parseInt(data.plan_id, 10);
    const plan = await env.DB.prepare('SELECT id, name, days, price FROM plans WHERE id = ? AND active = 1').bind(planId).first();
    if (!plan) return fail(400, 'bad_plan', 'اختاري باقة');
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM requests WHERE user_id = ? AND status = 'pending'").bind(user.id).first();
    if (pending.n >= 3) return fail(429, 'too_many', 'عندك طلبات معلقة كتير. استني التأكيد');
    const methodName = clean(data.method, 80);
    const payer = clean(data.payer, 80);
    const contact = clean(data.contact, 120);
    const ref = clean(data.reference, 120);
    if (!payer) return fail(400, 'bad_payer', 'اكتبي اسمك');
    if (!contact) return fail(400, 'bad_contact', 'اكتبي رقم تواصل');
    await env.DB.prepare(
      "INSERT INTO requests (user_id, plan_id, plan_name, days, price, method, payer, contact, reference, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)"
    ).bind(user.id, plan.id, plan.name, plan.days, plan.price, methodName, payer, contact, ref, Date.now()).run();
    return json({ ok: true });
  }

  const st = statusOf(user, Date.now());
  if ((path === '/api/ai-text' || path === '/api/ai-image') && method === 'POST') {
    if (st.status !== 'trial' && st.status !== 'active') return fail(403, 'locked', 'الاشتراك منتهي');
    if (!env.AI) return fail(503, 'noai', 'الذكاء الاصطناعي لسه متوصلش بالموقع');
    return path === '/api/ai-text' ? handleAiText(env, request, user) : handleAiImage(env, request, user);
  }
  if (path === '/api/covers' && method === 'GET') {
    if (st.status !== 'trial' && st.status !== 'active') return fail(403, 'locked', 'الاشتراك منتهي');
    const rows = await env.DB.prepare('SELECT id, title FROM covers WHERE active = 1 ORDER BY sort, id').all();
    return json({ ok: true, covers: rows.results });
  }
  const coverImg = path.match(/^\/api\/cover-image\/(\d+)$/);
  if (coverImg && method === 'GET') {
    if (st.status !== 'trial' && st.status !== 'active') return fail(403, 'locked', 'الاشتراك منتهي');
    const row = await env.DB.prepare('SELECT id, title, url FROM covers WHERE id = ? AND active = 1').bind(parseInt(coverImg[1], 10)).first();
    if (!row) return fail(404, 'none', 'الغلاف مش موجود');
    const local = String(row.url || '').match(/^local:(\d+)$/);
    if (local) {
      let img;
      try {
        img = await env.DB.prepare('SELECT mime, bytes, length(bytes) AS n FROM cover_images WHERE id = ?').bind(parseInt(local[1], 10)).first();
      } catch (e) {
        return fail(503, 'no_sql', 'شغّلي ملف glority-sql-8 في D1 عشان الصور المرفوعة تشتغل');
      }
      if (!img) return fail(404, 'none', 'الصورة المرفوعة مش موجودة');
      const raw = toBytes(img.bytes);
      if (!raw.byteLength) return fail(500, 'empty', 'الصورة دي محفوظة من غير بيانات — ارفعيها تاني');
      return new Response(raw, { headers: { 'content-type': img.mime || 'image/jpeg', 'cache-control': 'private, max-age=3600' } });
    }
    let upstream;
    const target = normalizeImageUrl(row.url);
    try {
      upstream = await fetch(target, { headers: { accept: 'image/*' }, redirect: 'follow' });
    } catch (e) {
      return fail(502, 'fetch', 'مقدرتش أحمّل صورة الغلاف — الرابط مقفول أو مش متاح');
    }
    const type = upstream.headers.get('content-type') || '';
    if (!upstream.ok) return fail(502, 'fetch', 'صورة الغلاف رجّعت خطأ ' + upstream.status + ' — اتأكدي إن الرابط مفتوح للكل');
    if (!type.startsWith('image/')) return fail(502, 'fetch', 'رابط الغلاف مش صورة — بيرجّع ' + (type || 'محتوى غير معروف'));
    const buf = await upstream.arrayBuffer();
    if (buf.byteLength > 8 * 1024 * 1024) return fail(413, 'big', 'الصورة أكبر من ٨ ميجا');
    return new Response(buf, { headers: { 'content-type': type, 'cache-control': 'private, max-age=3600' } });
  }

  return fail(404, 'none', 'مش موجود');
}

async function handleAdmin(env, request, path, ip) {
  const method = request.method;

  if (path === '/api/admin/state' && method === 'GET') {
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM admins').first();
    return json({ ok: true, setup: row.n === 0 });
  }

  if (path === '/api/admin/setup' && method === 'POST') {
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM admins').first();
    if (row.n > 0) return fail(403, 'done', 'الكنترول متظبط قبل كده');
    const data = await body(request);
    const username = clean(data.username, 40).toLowerCase();
    const password = String(data.password || '');
    if (username.length < 3) return fail(400, 'bad_user', 'اسم المستخدم 3 حروف على الأقل');
    if (password.length < 10) return fail(400, 'bad_password', 'الباسورد لازم 10 حروف على الأقل');
    const res = await env.DB.prepare('INSERT INTO admins (username, pass) VALUES (?, ?)')
      .bind(username, await hashPassword(password)).run();
    const token = await createSession(env, 'admin', res.meta.last_row_id);
    return json({ ok: true, token });
  }

  if (path === '/api/admin/login' && method === 'POST') {
    const data = await body(request);
    const username = clean(data.username, 40).toLowerCase();
    const key = 'admin:' + ip;
    if (await throttled(env, key)) return fail(429, 'slow_down', 'محاولات كتير. جربي كمان 15 دقيقة');
    const admin = await env.DB.prepare('SELECT * FROM admins WHERE username = ?').bind(username).first();
    if (!admin || !(await checkPassword(String(data.password || ''), admin.pass))) {
      await noteFailure(env, key);
      return fail(401, 'bad_login', 'اسم المستخدم أو الباسورد غلط');
    }
    await clearFailures(env, key);
    return json({ ok: true, token: await createSession(env, 'admin', admin.id) });
  }

  const session = await sessionOf(env, request, 'admin');
  if (!session) return fail(401, 'auth', 'سجلي دخول الكنترول');
  const db = env.DB;

  if (path === '/api/admin/logout' && method === 'POST') {
    await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(session.tokenHash).run();
    return json({ ok: true });
  }

  if (path === '/api/admin/password' && method === 'POST') {
    const data = await body(request);
    const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(session.ref).first();
    if (!admin || !(await checkPassword(String(data.current || ''), admin.pass))) return fail(401, 'bad_login', 'الباسورد الحالي غلط');
    const next = String(data.next || '');
    if (next.length < 10) return fail(400, 'bad_password', 'الباسورد الجديد 10 حروف على الأقل');
    const username = clean(data.username, 40).toLowerCase() || admin.username;
    if (username.length < 3) return fail(400, 'bad_user', 'اسم المستخدم 3 حروف على الأقل');
    await db.prepare('UPDATE admins SET username = ?, pass = ? WHERE id = ?').bind(username, await hashPassword(next), admin.id).run();
    await db.prepare("DELETE FROM sessions WHERE kind = 'admin' AND token_hash != ?").bind(session.tokenHash).run();
    return json({ ok: true });
  }

  if (path === '/api/admin/overview' && method === 'GET') {
    const now = Date.now();
    const requests = await db.prepare(
      "SELECT r.id, r.plan_name, r.days, r.price, r.method, r.payer, r.contact, r.reference, r.created_at, u.email FROM requests r JOIN users u ON u.id = r.user_id WHERE r.status = 'pending' ORDER BY r.id DESC LIMIT 100"
    ).all();
    let users;
    try {
      users = await db.prepare('SELECT id, email, created_at, sub_end, suspended, trial_ms' + (verifyOn(env) ? ', email_verified, bonus_ms' : '') + ' FROM users ORDER BY id DESC LIMIT 300').all();
    } catch (e) {
      users = await db.prepare('SELECT id, email, created_at, sub_end, suspended' + (verifyOn(env) ? ', email_verified, bonus_ms' : '') + ' FROM users ORDER BY id DESC LIMIT 300').all();
    }
    let flagged = 0;
    try { flagged = (await db.prepare('SELECT COUNT(*) AS n FROM (SELECT 1 FROM device_seen GROUP BY device_id HAVING COUNT(*) >= 2)').first()).n; } catch (e) { flagged = 0; }
    const list = users.results.map((u) => Object.assign({}, u, { status: statusOf(u, now).status }));
    const methods = await db.prepare('SELECT * FROM payment_methods ORDER BY sort, id').all();
    const contacts = await db.prepare('SELECT * FROM contact_numbers ORDER BY sort, id').all();
    const plans = await db.prepare('SELECT * FROM plans ORDER BY sort, days').all();
    const covers = await db.prepare('SELECT * FROM covers ORDER BY sort, id').all();
    let unreadMsgs = 0;
    try { unreadMsgs = (await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_id IS NOT NULL AND from_admin = 0 AND read_at IS NULL').first()).n; } catch (e) { unreadMsgs = 0; }
    return json({ ok: true, now, unreadMsgs, requests: requests.results, users: list, methods: methods.results, contacts: contacts.results, plans: plans.results, covers: covers.results, flaggedDevices: flagged, showControl: await showControlLink(env) });
  }

  if (path === '/api/admin/devices' && method === 'GET') {
    let rows;
    try {
      rows = await db.prepare('SELECT s.device_id, s.last_seen, u.id, u.email, u.created_at, u.sub_end, u.suspended, u.trial_ms, u.bonus_ms, u.email_verified FROM device_seen s JOIN users u ON u.id = s.user_id WHERE s.device_id IN (SELECT device_id FROM device_seen GROUP BY device_id HAVING COUNT(*) >= 2) ORDER BY s.device_id, s.first_seen').all();
    } catch (e) { return fail(500, 'need_sql', 'شغلي ملف glority-sql-7 في D1 (Console) الأول'); }
    const now = Date.now();
    const map = {};
    rows.results.forEach((r) => {
      const d = map[r.device_id] || (map[r.device_id] = { device: r.device_id, short: r.device_id.slice(0, 6), last: 0, accounts: [] });
      d.last = Math.max(d.last, r.last_seen);
      d.accounts.push({ id: r.id, email: r.email, created_at: r.created_at, suspended: r.suspended, limited: !!r.trial_ms, status: statusOf(r, now).status });
    });
    const devices = Object.values(map).map((d) => Object.assign(d, { n: d.accounts.length, flag: d.accounts.length >= 3 ? 'red' : 'yellow' }));
    devices.sort((a, b) => b.n - a.n || b.last - a.last);
    return json({ ok: true, devices: devices.slice(0, 100) });
  }

  if (path === '/api/admin/device-suspend' && method === 'POST') {
    const data = await body(request);
    const dev = clean(data.device, 64);
    if (!/^[a-z0-9]{20,64}$/.test(dev)) return fail(400, 'bad_device', 'جهاز غير صحيح');
    await db.prepare('UPDATE users SET suspended = ? WHERE id IN (SELECT user_id FROM device_seen WHERE device_id = ?)').bind(data.suspend ? 1 : 0, dev).run();
    return json({ ok: true });
  }

  if (path === '/api/admin/mail-test' && method === 'POST') {
    const data = await body(request);
    const to = clean(data.email, 120).toLowerCase();
    if (!validEmail(to)) return fail(400, 'bad_email', 'اكتبي إيميل مظبوط');
    if (!env.MAIL_RELAY_URL || !env.MAIL_RELAY_SECRET) {
      return json({ ok: false, error: 'السيرفر مش شايف ' + (!env.MAIL_RELAY_URL ? 'MAIL_RELAY_URL' : '') + (!env.MAIL_RELAY_URL && !env.MAIL_RELAY_SECRET ? ' و ' : '') + (!env.MAIL_RELAY_SECRET ? 'MAIL_RELAY_SECRET' : '') + '. ضيفيهم كـ Secret في Cloudflare ثم اضغطي Deploy' });
    }
    const bad = relayUrlProblem(env.MAIL_RELAY_URL);
    if (bad) return json({ ok: false, error: bad });
    const r = await relaySend(env, to, '123456');
    return json(r.ok ? { ok: true, message: 'اتبعت بنجاح. شوفي الإيميل (وSpam). الكود في الرسالة 123456 للتجربة بس.' } : { ok: false, error: r.why || r.error });
  }

  if (path === '/api/admin/control-link' && method === 'POST') {
    const data = await body(request);
    const v = data.show ? '1' : '0';
    try {
      await db.prepare("INSERT INTO site_settings (k, v) VALUES ('show_control', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(v).run();
    } catch (e) { return fail(500, 'no_table', 'شغلي ملف glority-sql-6 الأول'); }
    return json({ ok: true, show: v === '1' });
  }

  if (path === '/api/admin/extend-all' && method === 'POST') {
    const data = await body(request);
    const days = parseInt(data.days, 10);
    if (!(days > 0) || days > 365) return fail(400, 'bad_days', 'اكتبي عدد أيام من 1 لـ 365');
    const audience = ['all', 'active', 'trial', 'expired'].includes(data.audience) ? data.audience : 'all';
    const now = Date.now();
    const filters = {
      all: '',
      active: ' AND sub_end > ?1',
      trial: ' AND sub_end <= ?1 AND created_at + ?3 > ?1',
      expired: ' AND sub_end <= ?1 AND created_at + ?3 <= ?1',
    };
    const where = 'suspended = 0 AND ?2 > 0 AND ?3 > 0' + (verifyOn(env) ? ' AND email_verified = 1' : '') + filters[audience];
    const cnt = await db.prepare('SELECT COUNT(*) AS n FROM users WHERE ' + where).bind(now, days * DAY, TRIAL_MS).first();
    if (data.preview) return json({ ok: true, count: cnt.n });
    await db.prepare(
      'UPDATE users SET sub_end = CASE WHEN sub_end > ?1 THEN sub_end + ?2 WHEN created_at + ?3 > ?1 THEN created_at + ?3 + ?2 ELSE ?1 + ?2 END WHERE ' + where
    ).bind(now, days * DAY, TRIAL_MS).run();
    return json({ ok: true, count: cnt.n });
  }

  if (path === '/api/admin/messages' && method === 'GET') {
    const threads = await db.prepare(
      "SELECT m.user_id, u.email, MAX(m.created_at) AS last_at, SUM(CASE WHEN m.from_admin = 0 AND m.read_at IS NULL THEN 1 ELSE 0 END) AS unread FROM messages m JOIN users u ON u.id = m.user_id WHERE m.user_id IS NOT NULL GROUP BY m.user_id ORDER BY unread DESC, last_at DESC LIMIT 100"
    ).all();
    const bc = await db.prepare('SELECT id, audience, body, created_at FROM messages WHERE user_id IS NULL ORDER BY id DESC LIMIT 20').all();
    return json({ ok: true, threads: threads.results, broadcasts: bc.results });
  }

  let mm = path.match(/^\/api\/admin\/messages\/(\d+)$/);
  if (mm && (method === 'GET' || method === 'POST')) {
    const uid = parseInt(mm[1], 10);
    const u = await db.prepare('SELECT id, email FROM users WHERE id = ?').bind(uid).first();
    if (!u) return fail(404, 'none', 'المستخدم مش موجود');
    if (method === 'POST') {
      const data = await body(request);
      const text = clean(data.body, MSG_MAX);
      if (!text) return fail(400, 'empty', 'اكتبي الرسالة الأول');
      await db.prepare('INSERT INTO messages (user_id, from_admin, body, created_at) VALUES (?, 1, ?, ?)').bind(uid, text, Date.now()).run();
    } else {
      await db.prepare('UPDATE messages SET read_at = ? WHERE user_id = ? AND from_admin = 0 AND read_at IS NULL').bind(Date.now(), uid).run();
    }
    const rows = await db.prepare('SELECT id, from_admin, body, created_at, read_at FROM messages WHERE user_id = ? ORDER BY id DESC LIMIT 100').bind(uid).all();
    return json({ ok: true, email: u.email, messages: rows.results.reverse() });
  }

  if (path === '/api/admin/broadcast' && method === 'POST') {
    const data = await body(request);
    const text = clean(data.body, MSG_MAX);
    const audience = ['all', 'active', 'trial', 'expired'].includes(data.audience) ? data.audience : 'all';
    if (!text) return fail(400, 'empty', 'اكتبي الرسالة الأول');
    await db.prepare('INSERT INTO messages (user_id, from_admin, audience, body, created_at) VALUES (NULL, 1, ?, ?, ?)').bind(audience, text, Date.now()).run();
    return json({ ok: true });
  }

  if (path === '/api/admin/broadcast/delete' && method === 'POST') {
    const data = await body(request);
    const id = parseInt(data.id, 10);
    await db.batch([
      db.prepare('DELETE FROM message_reads WHERE message_id = ?').bind(id),
      db.prepare('DELETE FROM messages WHERE id = ? AND user_id IS NULL').bind(id),
    ]);
    return json({ ok: true });
  }

  let m = path.match(/^\/api\/admin\/request\/(\d+)\/(approve|reject)$/);
  if (m && method === 'POST') {
    const id = parseInt(m[1], 10);
    const req = await db.prepare("SELECT * FROM requests WHERE id = ? AND status = 'pending'").bind(id).first();
    if (!req) return fail(404, 'none', 'الطلب مش موجود أو اتعامل معاه');
    const now = Date.now();
    if (m[2] === 'reject') {
      await db.prepare("UPDATE requests SET status = 'rejected', decided_at = ? WHERE id = ?").bind(now, id).run();
      return json({ ok: true });
    }
    const data = await body(request);
    let days = parseInt(data.days, 10);
    if (!(days > 0)) days = req.days;
    if (days > 3660) return fail(400, 'bad_days', 'المدة كبيرة');
    const user = await db.prepare('SELECT sub_end FROM users WHERE id = ?').bind(req.user_id).first();
    const base = Math.max(now, user ? user.sub_end : 0);
    await db.batch([
      db.prepare('UPDATE users SET sub_end = ?, suspended = 0 WHERE id = ?').bind(base + days * DAY, req.user_id),
      db.prepare("UPDATE requests SET status = 'approved', decided_at = ?, days = ? WHERE id = ?").bind(now, days, id),
    ]);
    return json({ ok: true });
  }

  m = path.match(/^\/api\/admin\/user\/(\d+)\/(extend|reduce|suspend|unsuspend|delete|verify|clear-bonus|full-trial)$/);
  if (m && method === 'POST') {
    const id = parseInt(m[1], 10);
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
    if (!user) return fail(404, 'none', 'المستخدم مش موجود');
    if (m[2] === 'extend') {
      const data = await body(request);
      const days = parseInt(data.days, 10);
      if (!(days > 0) || days > 3660) return fail(400, 'bad_days', 'اكتبي عدد أيام صحيح');
      const base = Math.max(Date.now(), user.sub_end || 0);
      await db.prepare('UPDATE users SET sub_end = ? WHERE id = ?').bind(base + days * DAY, id).run();
    } else if (m[2] === 'reduce') {
      const data = await body(request);
      const amount = parseFloat(data.amount);
      if (!(amount > 0) || amount > 3660) return fail(400, 'bad_amount', 'اكتبي مقدار صحيح');
      const delta = Math.round(amount * (data.unit === 'days' ? DAY : 3600000));
      const now = Date.now();
      const trialEnd = user.created_at + (user.trial_ms || TRIAL_MS) + (user.bonus_ms || 0);
      const subEnd = user.sub_end || 0;
      const access = Math.max(trialEnd, subEnd);
      if (access <= now) return fail(400, 'already_expired', 'وقت المستخدم خلص أصلًا');
      const target = Math.max(now - 1000, access - delta);
      const newSub = subEnd > target ? target : subEnd;
      const newCreated = trialEnd > target ? user.created_at - (trialEnd - target) : user.created_at;
      await db.prepare('UPDATE users SET sub_end = ?, created_at = ? WHERE id = ?').bind(newSub, newCreated, id).run();
    } else if (m[2] === 'clear-bonus') {
      await db.prepare('UPDATE users SET bonus_ms = 0 WHERE id = ?').bind(id).run();
    } else if (m[2] === 'full-trial') {
      await db.prepare('UPDATE users SET trial_ms = NULL, created_at = ? WHERE id = ?').bind(Date.now(), id).run();
    } else if (m[2] === 'verify') {
      if (user.email_verified === 0) await markVerified(env, id);
    } else if (m[2] === 'suspend' || m[2] === 'unsuspend') {
      await db.prepare('UPDATE users SET suspended = ? WHERE id = ?').bind(m[2] === 'suspend' ? 1 : 0, id).run();
    } else {
      await db.batch([
        db.prepare("DELETE FROM sessions WHERE kind = 'user' AND ref_id = ?").bind(id),
        db.prepare('DELETE FROM requests WHERE user_id = ?').bind(id),
        db.prepare('DELETE FROM referrals WHERE referrer_id = ? OR referred_id = ?').bind(id, id),
        db.prepare('DELETE FROM messages WHERE user_id = ?').bind(id),
        db.prepare('DELETE FROM message_reads WHERE user_id = ?').bind(id),
        db.prepare('DELETE FROM users WHERE id = ?').bind(id),
      ]);
      try { await db.prepare('DELETE FROM device_seen WHERE user_id = ?').bind(id).run(); } catch (e) { /* table missing */ }
    }
    return json({ ok: true });
  }

  if (path === '/api/admin/home' && method === 'GET') {
    return json({ ok: true, settings: await getHomeSettings(env), reviews: await getReviews(env, false) });
  }

  if (path === '/api/admin/home' && method === 'POST') {
    const data = await body(request);
    if (!data || typeof data.settings !== 'object' || !data.settings) return fail(400, 'bad', 'مفيش بيانات تتحفظ');
    const merged = homeClean(HOME_DEFAULTS, data.settings);
    const text = JSON.stringify(merged);
    if (text.length > 60000) return fail(413, 'big', 'الإعدادات كبيرة أوي');
    await env.DB.prepare(
      "INSERT INTO site_settings (key, value, updated_at) VALUES ('home', ?, ?) "
      + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    ).bind(text, Date.now()).run();
    return json({ ok: true, settings: merged });
  }

  // صورة من جهازها (لوجو أو صورة الهيرو) — بتتحفظ في D1 وبتتقدّم برابط مش سهل يتخمّن
  if (path === '/api/admin/home-upload' && method === 'POST') {
    const data = await body(request);
    const mime = String(data.type || '').toLowerCase();
    if (!/^image\/(png|jpeg|jpg|webp)$/.test(mime)) return fail(400, 'bad_type', 'الملف لازم يكون صورة (png أو jpg أو webp)');
    const b64 = String(data.data || '');
    if (!b64) return fail(400, 'bad_file', 'مفيش صورة');
    let bytes;
    try { bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); } catch (e) { return fail(400, 'bad_file', 'الصورة مش مقروءة'); }
    if (!bytes.byteLength) return fail(400, 'bad_file', 'الصورة وصلت فاضية — ارفعيها تاني');
    if (bytes.byteLength > 1900000) return fail(413, 'big', 'الصورة كبيرة على قاعدة البيانات (الحد ٢ ميجا) — صغّريها الأول');
    const token = hex(crypto.getRandomValues(new Uint8Array(16)));
    try {
      await env.DB.prepare('INSERT INTO home_images (token, name, mime, bytes, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(token, clean(data.name, 120) || 'image', mime, bytes, Date.now()).run();
    } catch (e) {
      return fail(503, 'no_sql', 'الصورة مش اتحفظت: شغّلي ملف glority-sql-9 في D1');
    }
    return json({ ok: true, url: 'local:' + token, bytes: bytes.byteLength });
  }

  m = path.match(/^\/api\/admin\/reviews(?:\/(\d+)(?:\/(delete))?)?$/);
  if (m && method === 'POST') {
    const data = await body(request);
    const stars = Math.max(1, Math.min(5, parseInt(data.stars, 10) || 5));
    if (m[2] && m[3] === 'delete') {
      await db.prepare('DELETE FROM reviews WHERE id = ?').bind(parseInt(m[2], 10)).run();
      return json({ ok: true });
    }
    const name = clean(data.name, 80);
    const text = clean(data.text, 1200);
    if (!name) return fail(400, 'bad_name', 'اكتبي اسم صاحب الرأي');
    if (!text) return fail(400, 'bad_text', 'اكتبي نص الرأي');
    const visible = data.visible === 0 || data.visible === false ? 0 : 1;
    if (m[2]) {
      await db.prepare('UPDATE reviews SET name = ?, text = ?, stars = ?, visible = ? WHERE id = ?')
        .bind(name, text, stars, visible, parseInt(m[2], 10)).run();
    } else {
      await db.prepare('INSERT INTO reviews (name, text, stars, visible, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(name, text, stars, visible, Date.now()).run();
    }
    return json({ ok: true });
  }

  const tables = {
    methods: { table: 'payment_methods', fields: { name: 80, number: 120, note: 300 } },
    contacts: { table: 'contact_numbers', fields: { label: 80, number: 60 } },
    plans: { table: 'plans', fields: { name: 80, price: 40 }, ints: ['days'] },
    covers: { table: 'covers', fields: { title: 80, url: 800 } },
  };
  // a picture from the admin's own device, stored in D1 so no outside host is needed
  if (path === '/api/admin/cover-upload' && method === 'POST') {
    const data = await body(request);
    const mime = String(data.type || '').toLowerCase();
    if (!/^image\/(png|jpeg|jpg|webp|gif)$/.test(mime)) return fail(400, 'bad_type', 'الملف لازم يكون صورة (png أو jpg أو webp)');
    const b64 = String(data.data || '');
    if (!b64) return fail(400, 'bad_file', 'مفيش صورة');
    let bytes;
    try { bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); } catch (e) { return fail(400, 'bad_file', 'الصورة مش مقروءة'); }
    bytes = toBytes(bytes);
    if (!bytes.byteLength) return fail(400, 'bad_file', 'الصورة وصلت فاضية — جرّبي ترفعيها تاني');
    // D1 refuses a string or a BLOB bigger than 2 MB, so anything close to it is refused
    // here with a reason the control panel can show instead of a broken picture later.
    if (bytes.byteLength > 1900000) return fail(413, 'big', 'الصورة كبيرة على قاعدة البيانات (الحد ٢ ميجا) — صغّريها الأول');
    try {
      const ins = await env.DB.prepare('INSERT INTO cover_images (name, mime, bytes, created_at) VALUES (?, ?, ?, ?)')
        .bind(clean(data.name, 120) || 'cover', mime, bytes, Date.now()).run();
      const id = ins.meta && ins.meta.last_row_id ? ins.meta.last_row_id : null;
      if (!id) return fail(500, 'save', 'مقدرتش أحفظ الصورة');
      // Read it back: a row saved without its bytes looks fine in the library but shows a
      // broken picture, so it is removed here and reported instead of kept.
      const back = await env.DB.prepare('SELECT length(bytes) AS n FROM cover_images WHERE id = ?').bind(id).first();
      if (!back || Number(back.n) !== bytes.byteLength) {
        try { await env.DB.prepare('DELETE FROM cover_images WHERE id = ?').bind(id).run(); } catch (e2) { /* ignore */ }
        return fail(500, 'save_empty', 'الصورة محصلتش كاملة في قاعدة البيانات (' + (back ? back.n : '؟') + ' من ' + bytes.byteLength + ' بايت) — جرّبي ترفعيها تاني');
      }
      return json({ ok: true, url: 'local:' + id, id, bytes: bytes.byteLength });
    } catch (e) {
      return fail(503, 'no_sql', 'الصورة مش اتحفظت: ' + (e && e.message ? String(e.message).slice(0, 160) : 'شغّلي ملف glority-sql-8 في D1'));
    }
  }

  if (path === '/api/admin/covers/check' && method === 'POST') {
    const rows = await env.DB.prepare('SELECT id, title, url FROM covers ORDER BY sort, id').all();
    const out = [];
    for (const row of rows.results || []) out.push(await probeCover(env, row));
    return json({ ok: true, covers: out });
  }

  m = path.match(/^\/api\/admin\/(methods|contacts|plans|covers)(?:\/(\d+)(?:\/(delete))?)?$/);
  if (m && method === 'POST') {
    const def = tables[m[1]];
    const data = await body(request);
    const cols = [];
    const vals = [];
    for (const f of Object.keys(def.fields)) {
      cols.push(f);
      vals.push(clean(data[f], def.fields[f]));
    }
    for (const f of def.ints || []) {
      const n = parseInt(data[f], 10);
      if (!(n > 0) || n > 3660) return fail(400, 'bad_days', 'اكتبي عدد أيام صحيح');
      cols.push(f);
      vals.push(n);
    }
    cols.push('active');
    vals.push(data.active === 0 || data.active === false ? 0 : 1);
    cols.push('sort');
    vals.push(parseInt(data.sort, 10) || 0);
    if (m[1] === 'covers') {
      const rawUrl = String(vals[1] || '').trim();
      if (!/^local:\d+$/.test(rawUrl)) {
        if (!/^https?:\/\//i.test(rawUrl)) return fail(400, 'bad_url', 'الرابط لازم يبدأ بـ https://');
        vals[1] = normalizeImageUrl(rawUrl);
      }
    }
    if (m[1] === 'methods' && !vals[0]) return fail(400, 'bad_name', 'اكتبي اسم طريقة الدفع');
    if (m[1] === 'contacts' && !vals[1]) return fail(400, 'bad_number', 'اكتبي الرقم');
    if (m[1] === 'plans' && !vals[0]) return fail(400, 'bad_name', 'اكتبي اسم الباقة');
    if (m[2] && m[3] === 'delete') {
      await db.prepare('DELETE FROM ' + def.table + ' WHERE id = ?').bind(parseInt(m[2], 10)).run();
    } else if (m[2]) {
      const sets = cols.map((c) => c + ' = ?').join(', ');
      await db.prepare('UPDATE ' + def.table + ' SET ' + sets + ' WHERE id = ?').bind(...vals, parseInt(m[2], 10)).run();
    } else {
      const marks = cols.map(() => '?').join(', ');
      await db.prepare('INSERT INTO ' + def.table + ' (' + cols.join(', ') + ') VALUES (' + marks + ')').bind(...vals).run();
    }
    return json({ ok: true });
  }

  return fail(404, 'none', 'مش موجود');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (!env.DB) return fail(503, 'nodb', 'قاعدة بيانات الكنترول لسه متوصلتش');
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    try {
      if (path.startsWith('/api/admin/')) return await handleAdmin(env, request, path, ip);
      const out = await handleUser(env, request, path, ip);
      const dev = deviceOf(request);
      if (dev && !/gl_dev=/.test(request.headers.get('cookie') || '')) {
        const r2 = new Response(out.body, out);
        r2.headers.append('set-cookie', 'gl_dev=' + dev + '; Path=/; Max-Age=63072000; HttpOnly; Secure; SameSite=Lax');
        return r2;
      }
      return out;
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/no such (table|column)/i.test(msg)) {
        if (/site_settings|home_images|reviews/i.test(msg + path)) return fail(500, 'need_sql', 'الصفحة الرئيسية محتاجة تشغيل ملف glority-sql-9 في D1 (Console). شغليه وجربي تاني');
        if (/messag|broadcast/i.test(path + msg)) return fail(500, 'need_sql', 'الرسائل محتاجة تشغيل ملف glority-sql-4 في D1 (Console). شغليه وجربي تاني');
        return fail(500, 'need_sql', 'قاعدة البيانات محتاجة تحديث. شغلي ملفات glority-sql-4 ثم 5 ثم 6 في D1 (Console)');
      }
      return fail(500, 'server', 'حصل خطأ في السيرفر. جربي تاني');
    }
  },
};
