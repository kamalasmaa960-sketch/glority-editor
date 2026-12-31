/* Glority — محرك تحسين الدقة (مجاني بالكامل، يعمل داخل المتصفح)
   لا APIs مدفوعة، لا مفاتيح. الموديل: ESRGAN-slim (رخصة MIT) من jsDelivr. */
(function () {
  'use strict';
  var TF_URL = 'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js';
  var MODEL_BASE = 'https://cdn.jsdelivr.net/npm/@upscalerjs/esrgan-slim@1.0.0/models/';
  var tfPromise = null, modelCache = {};

  function loadScript(src) {
    return new Promise(function (res, rej) {
      if (document.querySelector('script[data-gl-up="1"]')) return res();
      var s = document.createElement('script');
      s.src = src; s.async = true; s.setAttribute('data-gl-up', '1');
      s.onload = function () { res(); };
      s.onerror = function () { rej(new Error('تعذّر تحميل محرك التحسين')); };
      document.head.appendChild(s);
    });
  }
  function ensureTf() {
    if (tfPromise) return tfPromise;
    tfPromise = (typeof window.tf !== 'undefined')
      ? Promise.resolve(window.tf)
      : loadScript(TF_URL).then(function () {
          if (!window.tf) throw new Error('تعذّر تحميل محرك التحسين');
          return window.tf;
        });
    return tfPromise;
  }
  function getModel(scale) {
    if (modelCache[scale]) return modelCache[scale];
    modelCache[scale] = ensureTf().then(function (tf) {
      return tf.loadLayersModel(MODEL_BASE + 'x' + scale + '/model.json');
    }).catch(function (e) { delete modelCache[scale]; throw e; });
    return modelCache[scale];
  }

  /* ---------- مسار اللوجو/الخطوط: Lanczos من المتصفح + unsharp ---------- */
  function lanczos(src, scale) {
    var w = Math.round(src.width * scale), h = Math.round(src.height * scale);
    var c = document.createElement('canvas'); c.width = w; c.height = h;
    var ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, w, h);
    return c;
  }
  function unsharp(canvas, amount) {
    amount = amount || 0.6;
    var ctx = canvas.getContext('2d');
    var img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    var d = img.data, w = canvas.width, h = canvas.height;
    var out = new Uint8ClampedArray(d);
    // blur بسيط 3x3
    var blur = new Float32Array(w * h * 3);
    var k = [1, 2, 1, 2, 4, 2, 1, 2, 1], ks = 16;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        for (var ch = 0; ch < 3; ch++) {
          var s = 0;
          for (var dy = -1; dy <= 1; dy++) {
            var yy = y + dy; if (yy < 0) yy = 0; if (yy >= h) yy = h - 1;
            for (var dx = -1; dx <= 1; dx++) {
              var xx = x + dx; if (xx < 0) xx = 0; if (xx >= w) xx = w - 1;
              s += d[(yy * w + xx) * 4 + ch] * k[(dy + 1) * 3 + (dx + 1)];
            }
          }
          blur[(y * w + x) * 3 + ch] = s / ks;
        }
      }
    }
    for (var i = 0; i < w * h; i++) {
      for (var c2 = 0; c2 < 3; c2++) {
        var v = d[i * 4 + c2] + amount * (d[i * 4 + c2] - blur[i * 3 + c2]);
        out[i * 4 + c2] = v < 0 ? 0 : (v > 255 ? 255 : v);
      }
    }
    ctx.putImageData(new ImageData(out, w, h), 0, 0);
    return canvas;
  }

  /* ---------- مسار الصور: الموديل بالتقطيع ---------- */
  function modelUpscale(src, scale, opts) {
    opts = opts || {};
    var tile = opts.tile || 128, pad = opts.pad || 8;
    var onProgress = opts.onProgress || function () {};
    var shouldStop = opts.shouldStop || function () { return false; };
    return ensureTf().then(function (tf) {
      return getModel(scale).then(function (model) {
        var sw = src.width, sh = src.height;
        var outW = sw * scale, outH = sh * scale;
        var dest = document.createElement('canvas'); dest.width = outW; dest.height = outH;
        var dctx = dest.getContext('2d');
        var cols = Math.ceil(sw / tile), rows = Math.ceil(sh / tile);
        var total = cols * rows, done = 0;
        function step(i) {
          if (shouldStop()) return Promise.reject(new Error('cancelled'));
          if (i >= total) return Promise.resolve(dest);
          var cx = (i % cols) * tile, cy = Math.floor(i / cols) * tile;
          var tw = Math.min(tile, sw - cx), th = Math.min(tile, sh - cy);
          var px = Math.max(0, cx - pad), py = Math.max(0, cy - pad);
          var pw = Math.min(sw, cx + tw + pad) - px, ph = Math.min(sh, cy + th + pad) - py;
          var tin = document.createElement('canvas'); tin.width = pw; tin.height = ph;
          tin.getContext('2d').drawImage(src, px, py, pw, ph, 0, 0, pw, ph);
          var x = tf.browser.fromPixels(tin).toFloat().div(255).expandDims(0);
          var y = model.predict(x);
          return y.data().then(function (data) {
            var ow = pw * scale, oh = ph * scale;
            var buf = new Uint8ClampedArray(ow * oh * 4);
            for (var p = 0, q = 0; p < ow * oh; p++) {
              buf[q++] = data[p * 3] * 255;
              buf[q++] = data[p * 3 + 1] * 255;
              buf[q++] = data[p * 3 + 2] * 255;
              buf[q++] = 255;
            }
            var tc = document.createElement('canvas'); tc.width = ow; tc.height = oh;
            tc.getContext('2d').putImageData(new ImageData(buf, ow, oh), 0, 0);
            dctx.drawImage(tc,
              (cx - px) * scale, (cy - py) * scale, tw * scale, th * scale,
              cx * scale, cy * scale, tw * scale, th * scale);
            tf.dispose([x, y]);
            done++;
            onProgress(done / total, done, total);
            return step(i + 1);
          });
        }
        return step(0);
      });
    });
  }

  window.GlUpscale = {
    /* نوع المسار المناسب: 'photo' للموديل، 'logo' للتكبير عالي الجودة */
    isSupported: function () { return !!document.createElement('canvas').getContext('2d'); },
    /* src: canvas أو image. يرجع canvas جديد (مش بيلمس الأصل). */
    enhance: function (src, opts) {
      opts = opts || {};
      var scale = (opts.scale === 4 ? 4 : 2);
      var mode = opts.mode === 'logo' ? 'logo' : 'photo';
      var onProgress = opts.onProgress || function () {};
      var t0 = Date.now();
      var work;
      if (mode === 'logo' || !this.isSupported()) {
        work = Promise.resolve().then(function () {
          var c = lanczos(src, scale);
          unsharp(c, 0.7);
          onProgress(1, 1, 1);
          return c;
        });
      } else {
        work = modelUpscale(src, scale, opts);
      }
      return work.then(function (canvas) {
        return { canvas: canvas, mode: mode, scale: scale, ms: Date.now() - t0,
                 width: canvas.width, height: canvas.height };
      });
    },
    /* للحالات اللي الموديل مش قادر يشتغل فيها */
    fallback: function (src, scale) {
      var c = lanczos(src, scale || 2);
      unsharp(c, 0.7);
      return c;
    },
    preload: function (scale) { return getModel(scale || 2); }
  };
})();
