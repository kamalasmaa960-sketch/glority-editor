// home.js — الصفحة الرئيسية: بتقرأ الإعدادات من /api/home وتملا الصفحة.
// كل حاجة هنا بتتغيّر من تاب «الصفحة الرئيسية» في الكنترول، ومفيش أي رقم أو رأي مكتوب هنا.
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var params = new URLSearchParams(location.search);

  /* ---------- أدوات لونية بسيطة (تفتيح/تغميق) ---------- */
  function toRgb(hex) {
    var h = String(hex || '').replace('#', '').trim();
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    if (!/^[0-9a-fA-F]{6}$/.test(h)) return null;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  function toHex(rgb) {
    return '#' + rgb.map(function (n) {
      var v = Math.max(0, Math.min(255, Math.round(n))).toString(16);
      return v.length === 1 ? '0' + v : v;
    }).join('');
  }
  function mix(hex, target, amount) {
    var a = toRgb(hex);
    if (!a) return hex;
    var b = toRgb(target) || [255, 255, 255];
    return toHex([a[0] + (b[0] - a[0]) * amount, a[1] + (b[1] - a[1]) * amount, a[2] + (b[2] - a[2]) * amount]);
  }
  function light(hex, n) { return mix(hex, '#ffffff', n); }
  function dark(hex, n) { return mix(hex, '#000000', n); }

  function applyColors(c) {
    if (!c) return;
    var brand = c.brand || '#82138C';
    var gold = c.gold || '#ECC02C';
    var deep = c.deep || '#12021F';
    var r = document.documentElement.style;
    r.setProperty('--brand', brand);
    r.setProperty('--brand-lt', light(brand, 0.34));
    r.setProperty('--shine', c.shine || '#C108DF');
    r.setProperty('--royal', c.royal || '#3B0263');
    r.setProperty('--deep', deep);
    r.setProperty('--deep2', light(deep, 0.1));
    r.setProperty('--gold', gold);
    r.setProperty('--gold-lt', light(gold, 0.45));
    r.setProperty('--gold-dk', dark(gold, 0.3));
    r.setProperty('--gold-grad', 'linear-gradient(180deg,' + light(gold, 0.6) + ' 0%,' + light(gold, 0.2) + ' 26%,' + gold + ' 58%,' + dark(gold, 0.35) + ' 100%)');
    r.setProperty('--purple-grad', 'linear-gradient(145deg,' + light(brand, 0.12) + ' 0%,' + dark(brand, 0.3) + ' 45%,' + dark(brand, 0.62) + ' 100%)');
  }

  /* ---------- صور: local:<token> بتيجي من الكنترول ---------- */
  function img(v) {
    v = String(v || '').trim();
    if (!v) return '';
    if (/^local:[a-z0-9]+$/i.test(v)) return '/api/home-image/' + v.slice(6);
    return v;
  }
  function setImg(el, v) {
    var src = img(v);
    if (!el) return;
    if (src) { el.src = src; el.hidden = false; } else { el.hidden = true; }
  }
  function setText(el, v) {
    if (el && typeof v === 'string' && v.trim()) el.textContent = v;
  }
  function wa(num) {
    var n = String(num || '').replace(/[^\d]/g, '');
    if (!n) return '';
    if (n.charAt(0) === '0') n = '2' + n;          // 01xxxxxxxxx -> 201xxxxxxxxx
    return 'https://wa.me/' + n;
  }

  var SITE_LINKS = { plans: null, reviews: '#reviews', ai: '#ai-tools', editor: 'app?next=/editor' };

  /* ---------- تطبيق الإعدادات ---------- */
  function apply(s) {
    if (!s) return;
    applyColors(s.colors);

    // اسم الموقع
    if (s.siteName) {
      setText($('brandName'), s.siteName);
      setText($('copyName'), s.siteName);
      document.title = s.siteName + ' — مساحتك الإبداعية لتصميم بلا حدود';
    }
    if (s.brandSub) setText($('brandSub'), s.brandSub);
    setImg($('brandLogo'), s.logo);

    // الوصف في الميتا
    var meta = document.querySelector('meta[name="description"]');
    if (meta && s.tagline) meta.setAttribute('content', s.tagline);

    // الهيرو
    var h = s.hero || {};
    setText($('heroTitle'), h.title);
    setText($('heroSpan'), h.titleSpan);
    setText($('heroLead'), h.lead || s.tagline);
    setImg($('heroArt'), h.image);
    var hg = document.querySelector('.hero-grid');
    if (hg) hg.classList.toggle('no-art', !img(h.image));
    setText($('heroBtn1'), h.btn1);
    setText($('heroBtn2'), h.btn2);
    setText($('heroBtn3'), h.btn3);

    // الكروت
    var cards = Array.prototype.slice.call(document.querySelectorAll('#features .card'));
    (s.cards || []).forEach(function (c, i) {
      var el = cards[i];
      if (!el) return;
      if (c.on === false) { el.hidden = true; return; }
      var t = el.querySelector('h3'), p = el.querySelector('p'), go = el.querySelector('.go');
      setText(t, c.title);
      setText(p, c.text);
      if (go && !go.hasAttribute('data-plans')) {
        var href = SITE_LINKS[c.link] || '#top';
        go.setAttribute('href', href);
      }
    });

    // أدوات المحرر
    var ai = s.ai || {};
    setText($('aiTitle'), ai.title);
    setText($('aiSpan'), ai.titleSpan);
    setText($('aiLead'), ai.lead);
    var tools = Array.prototype.slice.call(document.querySelectorAll('#ai-tools .tool'));
    (ai.tools || []).forEach(function (t, i) {
      var el = tools[i];
      if (!el) return;
      if (t.on === false) { el.hidden = true; return; }
      setText(el.querySelector('b'), t.title);
      setText(el.querySelector('small'), t.sub);
      var badge = el.querySelector('.state');
      if (badge) {
        badge.className = 'state';
        badge.textContent = 'متاحة الآن';
      }
      el.setAttribute('role', 'link');
      el.setAttribute('tabindex', '0');
      el.setAttribute('data-href', t.link === 'chat' ? 'app?next=' + encodeURIComponent('/editor?ai=chat') : 'app?next=/editor');
      el.style.cursor = 'pointer';
      el.onclick = function () { location.href = el.getAttribute('data-href'); };
      el.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); location.href = el.getAttribute('data-href'); } };
    });

    // شريط الانضمام
    var sub = s.subscribe || {};
    setText($('subTitle'), sub.title);
    setText($('subText'), sub.text);
    setText($('subBtn'), sub.btn);

    // العروض
    var off = s.offers || {};
    setText($('plansTitle'), off.title);
    setText($('plansSub'), off.sub);

    // بيانات المصمم + الرقم
    var d = s.designer || {};
    setText($('footEn'), d.nameEn);
    var phone = d.phone || (s.links && s.links.phone) || '';
    var fp = $('footPhone');
    if (fp && phone) { fp.setAttribute('href', 'tel:' + phone); setText($('footPhoneTxt'), phone); }

    // روابط التواصل
    var L = s.links || {};
    var socials = $('socials');
    if (socials) {
      var items = [
        ['whatsapp', L.whatsapp ? wa(L.whatsapp) : '', 'واتساب', 'M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2Zm0 18a8 8 0 0 1-4.1-1.1l-.3-.2-3 .8.8-2.9-.2-.3A8 8 0 1 1 12 20Zm4.5-5.9c-.2-.1-1.4-.7-1.6-.8-.2-.1-.4-.1-.5.1l-.7.9c-.1.2-.3.2-.5.1a6.5 6.5 0 0 1-3.2-2.8c-.1-.2 0-.4.1-.5l.6-.7c.1-.2.1-.3 0-.5l-.7-1.6c-.2-.4-.4-.4-.5-.4h-.5c-.2 0-.5.1-.7.3-.7.7-.9 1.6-.6 2.6.5 1.7 2.6 4.3 4.7 5.1 1.5.6 2.3.5 3-.1.4-.4.7-.9.7-1.3v-.3c0-.1-.1-.2-.2-.3Z', '#8CF3BC'],
        ['facebook', L.facebook || '', 'فيسبوك', 'M13.5 22v-8h2.7l.4-3.1h-3.1V8.9c0-.9.3-1.5 1.6-1.5h1.6V4.6c-.3 0-1.3-.1-2.4-.1-2.4 0-4 1.4-4 4.1v2.3H7.6V14h2.7v8h3.2Z', '#9DB8FF'],
        ['instagram', L.instagram || '', 'انستجرام', 'M12 7.6A4.4 4.4 0 1 0 16.4 12 4.4 4.4 0 0 0 12 7.6Zm0 7.2A2.8 2.8 0 1 1 14.8 12 2.8 2.8 0 0 1 12 14.8ZM17.6 3H6.4A3.4 3.4 0 0 0 3 6.4v11.2A3.4 3.4 0 0 0 6.4 21h11.2a3.4 3.4 0 0 0 3.4-3.4V6.4A3.4 3.4 0 0 0 17.6 3Zm1.8 14.6a1.8 1.8 0 0 1-1.8 1.8H6.4a1.8 1.8 0 0 1-1.8-1.8V6.4a1.8 1.8 0 0 1 1.8-1.8h11.2a1.8 1.8 0 0 1 1.8 1.8v11.2Zm-1.5-11.7a1.1 1.1 0 1 1-1.1-1.1 1.1 1.1 0 0 1 1.1 1.1Z', '#FFA8D8'],
        ['tiktok', L.tiktok || '', 'تيك توك', 'M16.5 3h-2.8v11.4a2.5 2.5 0 1 1-2.5-2.5c.3 0 .5 0 .8.1V9.1a5.6 5.6 0 1 0 4.5 5.5V8.9a5.4 5.4 0 0 0 3.4 1.2V7.3a2.9 2.9 0 0 1-2.9-2.9Z', '#9BE9FF'],
        ['youtube', L.youtube || '', 'يوتيوب', 'M21.6 7.6a2.5 2.5 0 0 0-1.8-1.8C18.2 5.4 12 5.4 12 5.4s-6.2 0-7.8.4A2.5 2.5 0 0 0 2.4 7.6 26 26 0 0 0 2 12a26 26 0 0 0 .4 4.4 2.5 2.5 0 0 0 1.8 1.8c1.6.4 7.8.4 7.8.4s6.2 0 7.8-.4a2.5 2.5 0 0 0 1.8-1.8A26 26 0 0 0 22 12a26 26 0 0 0-.4-4.4ZM10 15.1V8.9l5.2 3.1Z', '#FF9C9C'],
        ['telegram', L.telegram || '', 'تليجرام', 'M21.7 4.3 2.9 11.6c-.9.4-.9 1.6.1 1.9l4.6 1.5 1.7 5.4c.2.7 1.1.9 1.6.3l2.5-2.6 4.6 3.4c.6.4 1.4.1 1.6-.6l3-14.5c.2-.8-.5-1.4-1.3-1.1ZM9.3 14.6l8.3-5.9-6.7 6.8-.3 3Z', '#8ED0FF'],
        ['email', L.email ? 'mailto:' + L.email : '', 'ايميل', 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm1.6 2L12 12.4 18.4 7H5.6Z', '#C7B4FF']
      ];
      socials.innerHTML = '';
      items.forEach(function (it) {
        if (!it[1]) return;
        var a = document.createElement('a');
        a.href = it[1];
        a.setAttribute('aria-label', it[2]);
        a.setAttribute('title', it[2]);
        if (it[0] === 'whatsapp') { a.target = '_blank'; a.rel = 'noopener'; a.style.color = '#8CF3BC'; }
        if (it[0] === 'email') a.style.color = '#C7B4FF';
        a.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="' + it[3] + '"/></svg>';
        socials.appendChild(a);
      });
      var ctl = document.createElement('a');
      ctl.href = 'control';
      ctl.setAttribute('aria-label', 'لوحة الكنترول');
      ctl.setAttribute('title', 'لوحة الكنترول');
      ctl.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 13v-1a8 8 0 0 1 16 0v1"/><rect x="2.5" y="13" width="4" height="6" rx="1.6"/><rect x="17.5" y="13" width="4" height="6" rx="1.6"/><path d="M19.5 19v.5a2.5 2.5 0 0 1-2.5 2.5h-3"/></svg>';
      socials.appendChild(ctl);
    }

    // الشريط الجانبي
    var rw = $('railWa'), rc = $('railCall');
    if (rw) { var u = wa(L.whatsapp); if (u) rw.href = u; else rw.hidden = true; }
    if (rc) { if (phone) rc.href = 'tel:' + phone; else rc.hidden = true; }
    var pw = $('plansWa');
    if (pw) { var u2 = wa(L.whatsapp); if (u2) pw.href = u2 + '?text=' + encodeURIComponent('عايزة أشترك في ' + (s.siteName || '')); else pw.hidden = true; }

    // إظهار وإخفاء الأقسام
    var sec = s.sections || {};
    Object.keys(sec).forEach(function (key) {
      var on = sec[key] !== false;
      document.querySelectorAll('[data-sec="' + key + '"]').forEach(function (el) {
        if (key === 'reviews') return;           // الآراء بتتحدد بعد ما نعرف فيها آراء ولا لأ
        el.hidden = !on;
      });
    });
  }

  /* ---------- آراء العملاء ---------- */
  function renderReviews(list, s) {
    var sec = $('reviews'), box = $('revList');
    if (!sec || !box) return;
    var on = !s || !s.sections || s.sections.reviews !== false;
    if (!on || !list || !list.length) { sec.hidden = true; return; }
    box.innerHTML = '';
    list.forEach(function (r) {
      var stars = Math.max(1, Math.min(5, parseInt(r.stars, 10) || 5));
      var el = document.createElement('article');
      el.className = 'card rev';
      var av = document.createElement('div');
      av.className = 'av';
      av.textContent = String(r.name || '?').trim().charAt(0);
      var starsEl = document.createElement('div');
      starsEl.className = 'stars';
      starsEl.textContent = '★★★★★'.slice(0, stars) + '☆☆☆☆☆'.slice(0, 5 - stars);
      var p = document.createElement('p');
      p.textContent = r.text || '';
      var who = document.createElement('div');
      who.className = 'who';
      var b = document.createElement('b');
      b.textContent = r.name || '';
      who.appendChild(av); who.appendChild(b);
      el.appendChild(starsEl); el.appendChild(p); el.appendChild(who);
      box.appendChild(el);
    });
    sec.hidden = false;
  }

  /* ---------- نافذة الباقات ---------- */
  var modal = $('plansModal'), list = $('plansList');
  function renderPlans(plans) {
    if (!list) return;
    if (!plans || !plans.length) {
      list.innerHTML = '<p class="sub" style="margin:0">الباقات هتظهر هنا أول ما تتضاف من الكنترول.</p>';
      return;
    }
    list.innerHTML = plans.map(function (p) {
      var d = document.createElement('div');
      d.className = 'plan';
      var b = document.createElement('b'); b.textContent = p.name || '';
      var days = document.createElement('span'); days.className = 'days'; days.textContent = (p.days || '') + ' يوم';
      var price = document.createElement('span'); price.className = 'price'; price.textContent = p.price || '';
      d.appendChild(b); d.appendChild(days); d.appendChild(price);
      return d.outerHTML;
    }).join('');
  }
  function openPlans() {
    if (!modal) return;
    modal.classList.add('open');
    document.body.style.overflow = 'hidden';
  }
  function closePlans() { if (modal) { modal.classList.remove('open'); document.body.style.overflow = ''; } }
  document.querySelectorAll('[data-plans]').forEach(function (b) { b.addEventListener('click', openPlans); });
  if ($('plansClose')) $('plansClose').addEventListener('click', closePlans);
  if (modal) modal.addEventListener('click', function (e) { if (e.target === modal) closePlans(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closePlans(); });

  /* ---------- قائمة الموبايل ---------- */
  var burger = $('burger'), mm = $('mm');
  if (burger && mm) {
    burger.addEventListener('click', function () {
      var open = mm.classList.toggle('open');
      burger.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    mm.addEventListener('click', function (e) {
      if (e.target.tagName === 'A') { mm.classList.remove('open'); burger.setAttribute('aria-expanded', 'false'); }
    });
  }

  /* ---------- ظهور العناصر ---------- */
  function reveal() {
    var items = document.querySelectorAll('[data-reveal]:not(.in)');
    if (!('IntersectionObserver' in window)) {
      items.forEach(function (el) { el.classList.add('in'); });
      return;
    }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); }
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
    items.forEach(function (el, i) { el.style.transitionDelay = (Math.min(i, 6) * 55) + 'ms'; io.observe(el); });
    // شبكة أمان: لو الرصد مشتغلش لأي سبب، المحتوى يظهر بعد ثانيتين
    setTimeout(function () { items.forEach(function (el) { el.classList.add('in'); }); }, 2000);
  }

  if ($('yr')) $('yr').textContent = new Date().getFullYear();

  /* ---------- تحميل الإعدادات ---------- */
  fetch('/api/home', { cache: 'no-store' })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d || !d.ok) return;
      apply(d.settings || {});
      renderReviews(d.reviews || [], d.settings || {});
      renderPlans(d.plans || []);
      if (params.get('plans') === '1') openPlans();
    })
    .catch(function () {
      // مفيش نت: الصفحة بتفضل بالشكل الافتراضي، والآراء بتفضل متخفية
      renderPlans([]);
    })
    .then(function () { reveal(); });

  reveal();
})();
