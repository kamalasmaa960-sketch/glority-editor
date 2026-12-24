// shapes3d.js — real 3D solids drawn offline into the page (no WebGL, no library).
// Every solid is rendered to a transparent PNG with the page's own canvas 2D API,
// so it stores, reloads, exports to PDF/PNG and prints exactly like a picture,
// while its parameters travel with it so it can be reopened and changed later.
import { getLang } from './i18n.js';

const L = (ar, en) => (getLang() === 'en' ? en : ar);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ---------------------------------------------------------------- geometry

const QUV = [[0, 0], [1, 0], [1, 1], [0, 1]];

function face(v, uv) { return { v, uv: uv || null }; }

function cubeFaces(w = 1, h = 1, d = 1) {
  const x = w / 2, y = h / 2, z = d / 2;
  return [
    face([[-x, -y, z], [x, -y, z], [x, y, z], [-x, y, z]], QUV),
    face([[x, -y, -z], [-x, -y, -z], [-x, y, -z], [x, y, -z]], QUV),
    face([[x, -y, z], [x, -y, -z], [x, y, -z], [x, y, z]], QUV),
    face([[-x, -y, -z], [-x, -y, z], [-x, y, z], [-x, y, -z]], QUV),
    face([[-x, y, z], [x, y, z], [x, y, -z], [-x, y, -z]], QUV),
    face([[-x, -y, -z], [x, -y, -z], [x, -y, z], [-x, -y, z]], QUV),
  ];
}

function pyramidFaces() {
  const s = 0.5, apex = [0, 0.58, 0];
  const b = [[-s, -0.42, s], [s, -0.42, s], [s, -0.42, -s], [-s, -0.42, -s]];
  const out = [];
  for (let i = 0; i < 4; i++) out.push(face([b[i], b[(i + 1) % 4], apex], [[0, 1], [1, 1], [0.5, 0]]));
  out.push(face([b[3], b[2], b[1], b[0]], QUV));
  return out;
}

function tetraFaces() {
  const a = 0.62;
  const v = [[a, a, a], [-a, -a, a], [-a, a, -a], [a, -a, -a]];
  const idx = [[0, 1, 2], [0, 3, 1], [0, 2, 3], [1, 3, 2]];
  return idx.map((t) => face(t.map((i) => v[i]), [[0.5, 0], [0, 1], [1, 1]]));
}

function octaFaces() {
  const a = 0.62;
  const v = [[a, 0, 0], [-a, 0, 0], [0, a, 0], [0, -a, 0], [0, 0, a], [0, 0, -a]];
  const idx = [[0, 2, 4], [2, 1, 4], [1, 3, 4], [3, 0, 4], [2, 0, 5], [1, 2, 5], [3, 1, 5], [0, 3, 5]];
  return idx.map((t) => face(t.map((i) => v[i]), [[0.5, 0], [0, 1], [1, 1]]));
}

function sphereFaces(seg = 44, rings = 22) {
  const out = [];
  const N = (i, j) => {
    const phi = (i / rings) * Math.PI;
    const theta = (j / seg) * Math.PI * 2;
    return [Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta)];
  };
  const P = (i, j) => N(i, j).map((c) => c * 0.5);
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < seg; j++) {
      const uv = [[j / seg, i / rings], [(j + 1) / seg, i / rings], [(j + 1) / seg, (i + 1) / rings], [j / seg, (i + 1) / rings]];
      const f = face([P(i, j), P(i, j + 1), P(i + 1, j + 1), P(i + 1, j)], uv);
      f.n = [N(i, j), N(i, j + 1), N(i + 1, j + 1), N(i + 1, j)];
      out.push(f);
    }
  }
  return out;
}

function cylinderFaces(seg = 44, r = 0.45, h = 1) {
  const out = [];
  const y = h / 2;
  for (let j = 0; j < seg; j++) {
    const t0 = (j / seg) * Math.PI * 2, t1 = ((j + 1) / seg) * Math.PI * 2;
    const a = [Math.cos(t0) * r, -y, Math.sin(t0) * r];
    const b = [Math.cos(t1) * r, -y, Math.sin(t1) * r];
    const c = [Math.cos(t1) * r, y, Math.sin(t1) * r];
    const d = [Math.cos(t0) * r, y, Math.sin(t0) * r];
    const f = face([a, b, c, d], [[j / seg, 1], [(j + 1) / seg, 1], [(j + 1) / seg, 0], [j / seg, 0]]);
    f.n = [[Math.cos(t0), 0, Math.sin(t0)], [Math.cos(t1), 0, Math.sin(t1)], [Math.cos(t1), 0, Math.sin(t1)], [Math.cos(t0), 0, Math.sin(t0)]];
    out.push(f);
  }
  const top = [], bottom = [], tuv = [], buv = [];
  for (let j = 0; j < seg; j++) {
    const t = (j / seg) * Math.PI * 2;
    top.push([Math.cos(t) * r, y, Math.sin(t) * r]);
    bottom.push([Math.cos(t) * r, -y, Math.sin(t) * r]);
    tuv.push([0.5 + Math.cos(t) * 0.5, 0.5 + Math.sin(t) * 0.5]);
    buv.push([0.5 + Math.cos(t) * 0.5, 0.5 + Math.sin(t) * 0.5]);
  }
  out.push(face(top, tuv));
  out.push(face(bottom, buv));
  return out;
}

function coneFaces(seg = 44, r = 0.48, h = 1) {
  const out = [];
  const y = h / 2, apex = [0, y, 0];
  for (let j = 0; j < seg; j++) {
    const t0 = (j / seg) * Math.PI * 2, t1 = ((j + 1) / seg) * Math.PI * 2;
    const tm = (t0 + t1) / 2;
    const slope = r / h;
    const nb = (t) => { const v = [Math.cos(t), slope, Math.sin(t)]; const L2 = Math.hypot(v[0], v[1], v[2]); return [v[0] / L2, v[1] / L2, v[2] / L2]; };
    const f = face([
      [Math.cos(t0) * r, -y, Math.sin(t0) * r],
      [Math.cos(t1) * r, -y, Math.sin(t1) * r],
      apex,
    ], [[j / seg, 1], [(j + 1) / seg, 1], [(j + 0.5) / seg, 0]]);
    f.n = [nb(t0), nb(t1), nb(tm)];
    out.push(f);
  }
  const base = [], buv = [];
  for (let j = 0; j < seg; j++) {
    const t = (j / seg) * Math.PI * 2;
    base.push([Math.cos(t) * r, -y, Math.sin(t) * r]);
    buv.push([0.5 + Math.cos(t) * 0.5, 0.5 + Math.sin(t) * 0.5]);
  }
  out.push(face(base, buv));
  return out;
}

function prismFaces(n = 6, r = 0.5, h = 1) {
  const out = [];
  const y = h / 2;
  for (let j = 0; j < n; j++) {
    const t0 = (j / n) * Math.PI * 2 + Math.PI / n, t1 = ((j + 1) / n) * Math.PI * 2 + Math.PI / n;
    const f = face([
      [Math.cos(t0) * r, -y, Math.sin(t0) * r],
      [Math.cos(t1) * r, -y, Math.sin(t1) * r],
      [Math.cos(t1) * r, y, Math.sin(t1) * r],
      [Math.cos(t0) * r, y, Math.sin(t0) * r],
    ], [[j / n, 1], [(j + 1) / n, 1], [(j + 1) / n, 0], [j / n, 0]]);
    f.n = [[Math.cos(t0), 0, Math.sin(t0)], [Math.cos(t1), 0, Math.sin(t1)], [Math.cos(t1), 0, Math.sin(t1)], [Math.cos(t0), 0, Math.sin(t0)]];
    out.push(f);
  }
  const top = [], bottom = [], uv = [];
  for (let j = 0; j < n; j++) {
    const t = (j / n) * Math.PI * 2 + Math.PI / n;
    top.push([Math.cos(t) * r, y, Math.sin(t) * r]);
    bottom.push([Math.cos(t) * r, -y, Math.sin(t) * r]);
    uv.push([0.5 + Math.cos(t) * 0.5, 0.5 + Math.sin(t) * 0.5]);
  }
  out.push(face(top, uv.slice()));
  out.push(face(bottom, uv.slice()));
  return out;
}

function torusFaces(segU = 36, segV = 16, R = 0.4, r = 0.16) {
  const out = [];
  const P = (i, j) => {
    const u = (i / segU) * Math.PI * 2, v = (j / segV) * Math.PI * 2;
    return [(R + r * Math.cos(v)) * Math.cos(u), r * Math.sin(v), (R + r * Math.cos(v)) * Math.sin(u)];
  };
  for (let i = 0; i < segU; i++) {
    for (let j = 0; j < segV; j++) {
      const NN = (i2, j2) => {
        const u = (i2 / segU) * Math.PI * 2, v = (j2 / segV) * Math.PI * 2;
        return [Math.cos(v) * Math.cos(u), Math.sin(v), Math.cos(v) * Math.sin(u)];
      };
      const f = face([P(i, j), P(i + 1, j), P(i + 1, j + 1), P(i, j + 1)], [
        [i / segU, j / segV], [(i + 1) / segU, j / segV], [(i + 1) / segU, (j + 1) / segV], [i / segU, (j + 1) / segV],
      ]);
      f.n = [NN(i, j), NN(i + 1, j), NN(i + 1, j + 1), NN(i, j + 1)];
      out.push(f);
    }
  }
  return out;
}

// ---- dice: a cube whose six faces carry the pip layouts (opposite faces sum to 7)
const PIPS = {
  1: [[0.5, 0.5]],
  2: [[0.26, 0.26], [0.74, 0.74]],
  3: [[0.24, 0.24], [0.5, 0.5], [0.76, 0.76]],
  4: [[0.27, 0.27], [0.73, 0.27], [0.27, 0.73], [0.73, 0.73]],
  5: [[0.25, 0.25], [0.75, 0.25], [0.5, 0.5], [0.25, 0.75], [0.75, 0.75]],
  6: [[0.28, 0.22], [0.72, 0.22], [0.28, 0.5], [0.72, 0.5], [0.28, 0.78], [0.72, 0.78]],
};

function pipTexture(value, faceColour, pipColour, px = 160) {
  const c = document.createElement('canvas');
  c.width = px; c.height = px;
  const x = c.getContext('2d');
  const pad = px * 0.02;
  x.fillStyle = faceColour;
  x.fillRect(0, 0, px, px);
  x.strokeStyle = 'rgba(0,0,0,0.16)';
  x.lineWidth = px * 0.03;
  x.strokeRect(x.lineWidth / 2, x.lineWidth / 2, px - x.lineWidth, px - x.lineWidth);
  x.fillStyle = pipColour;
  (PIPS[value] || PIPS[1]).forEach(([u, v]) => {
    x.beginPath();
    x.arc(pad + u * (px - pad * 2), pad + v * (px - pad * 2), px * 0.072, 0, Math.PI * 2);
    x.fill();
  });
  return c;
}

const PIP_CACHE = new Map();
function pipTextureCached(value, faceColour, pipColour) {
  const key = value + '|' + faceColour + '|' + pipColour;
  if (!PIP_CACHE.has(key)) PIP_CACHE.set(key, pipTexture(value, faceColour, pipColour));
  return PIP_CACHE.get(key);
}


// ---- lathe: revolve a (radius, y) profile into a solid -------------------
function lathe(profile, seg = 44, opts = {}) {
  const out = [];
  const N = profile.length;
  for (let i = 0; i < N - 1; i++) {
    const [r0, y0] = profile[i], [r1, y1] = profile[i + 1];
    if (r0 === 0 && r1 === 0) continue;
    for (let j = 0; j < seg; j++) {
      const t0 = (j / seg) * Math.PI * 2, t1 = ((j + 1) / seg) * Math.PI * 2;
      const p = (r, y, t) => [Math.cos(t) * r, y, Math.sin(t) * r];
      const n0 = [Math.cos(t0), 0, Math.sin(t0)], n1 = [Math.cos(t1), 0, Math.sin(t1)];
      const f = face([p(r0, y0, t0), p(r1, y1, t0), p(r1, y1, t1), p(r0, y0, t1)], [
        [j / seg, i / (N - 1)], [j / seg, (i + 1) / (N - 1)], [(j + 1) / seg, (i + 1) / (N - 1)], [(j + 1) / seg, i / (N - 1)],
      ]);
      f.n = [n0, n0, n1, n1];
      out.push(f);
    }
  }
  const cap = (r, y, up) => {
    if (!r) return;
    const pts = [], uv = [];
    for (let j = 0; j < seg; j++) {
      const t = (j / seg) * Math.PI * 2;
      pts.push([Math.cos(t) * r, y, Math.sin(t) * r]);
      uv.push([0.5 + Math.cos(t) * 0.5, 0.5 + Math.sin(t) * 0.5]);
    }
    const f = face(pts, uv);
    f.n = pts.map(() => [0, up ? 1 : -1, 0]);
    out.push(f);
  };
  if (opts.bottom !== false) cap(profile[0][0], profile[0][1], false);
  if (opts.top !== false) cap(profile[N - 1][0], profile[N - 1][1], true);
  return out;
}

function arcProfile(from, to, r, steps, y0, y1) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const a = from + (to - from) * (i / steps);
    pts.push([Math.cos(a) * r, y0 + (y1 - y0) * (i / steps)]);
  }
  return pts;
}

function hemisphereFaces() {
  const prof = [];
  for (let i = 0; i <= 14; i++) {
    const a = (i / 14) * Math.PI / 2;
    prof.push([Math.cos(a) * 0.5, Math.sin(a) * 0.5 - 0.25]);
  }
  prof.push([0.0001, -0.25]);
  return lathe(prof, 44, { top: false });
}

function capsuleFaces() {
  const prof = [];
  for (let i = 0; i <= 10; i++) { const a = Math.PI - (i / 10) * (Math.PI / 2); prof.push([Math.cos(a) * 0.35, 0.18 + Math.sin(a) * 0.35]); }
  for (let i = 0; i <= 10; i++) { const a = Math.PI / 2 - (i / 10) * (Math.PI / 2); prof.push([Math.cos(a) * 0.35, -0.18 - Math.sin(a) * 0.35]); }
  prof.reverse();
  return lathe(prof, 36, { bottom: false, top: false });
}

function truncConeFaces() {
  return lathe([[0.5, -0.42], [0.22, 0.42]], 44);
}

function plateFaces() {
  return lathe([[0.1, -0.16], [0.44, -0.1], [0.5, 0.02], [0.4, 0.06], [0.1, 0.06]], 40);
}

function cupFaces() {
  return lathe([[0.3, -0.4], [0.42, 0.4], [0.34, 0.4], [0.24, -0.32], [0.001, -0.32]], 40, { bottom: false });
}

// ---- polyhedra ----------------------------------------------------------
const PHI = (1 + Math.sqrt(5)) / 2;
function icosaFaces() {
  const v = [];
  [[-1, PHI, 0], [1, PHI, 0], [-1, -PHI, 0], [1, -PHI, 0],
    [0, -1, PHI], [0, 1, PHI], [0, -1, -PHI], [0, 1, -PHI],
    [PHI, 0, -1], [PHI, 0, 1], [-PHI, 0, -1], [-PHI, 0, 1]].forEach((p) => {
    const L = Math.hypot(p[0], p[1], p[2]) / 0.58;
    v.push([p[0] / L, p[1] / L, p[2] / L]);
  });
  const idx = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  return { v, idx };
}

function icosahedronFaces() {
  const { v, idx } = icosaFaces();
  return idx.map((t) => face(t.map((i) => v[i]), [[0.5, 0], [0, 1], [1, 1]]));
}

function dodecahedronFaces() {
  const { v, idx } = icosaFaces();
  const facesOf = [];
  v.forEach((_, i) => facesOf.push([]));
  idx.forEach((t) => { t.forEach((vi, k) => facesOf[vi].push(t[(k + 1) % 3], t[(k + 2) % 3])); });
  const verts = idx.map((t) => {
    const c = [0, 0, 0];
    t.forEach((i) => { c[0] += v[i][0] / 3; c[1] += v[i][1] / 3; c[2] += v[i][2] / 3; });
    const L = Math.hypot(c[0], c[1], c[2]) / 0.58;
    return [c[0] / L, c[1] / L, c[2] / L];
  });
  const out = [];
  facesOf.forEach((ring) => {
    const uniq = [...new Set(ring)];
    if (uniq.length < 3) return;
    out.push(face(uniq.map((i) => verts[i]), uniq.map((i, k) => [0.5 + 0.5 * Math.cos((k / uniq.length) * Math.PI * 2), 0.5 + 0.5 * Math.sin((k / uniq.length) * Math.PI * 2)])));
  });
  return out;
}

// ---- symbolic solids: a 2D silhouette given depth -----------------------
const SIL = {};
function silPath(key, w, h, ctx) {
  const cx = w / 2, cy = h / 2, R = Math.min(w, h) * 0.44;
  ctx.beginPath();
  if (key === 'star') {
    for (let i = 0; i < 10; i++) {
      const a = -Math.PI / 2 + (i * Math.PI) / 5;
      const r = i % 2 ? R * 0.45 : R;
      const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.closePath();
  } else if (key === 'heart') {
    ctx.moveTo(cx, cy + R * 0.85);
    ctx.bezierCurveTo(cx - R * 1.5, cy - R * 0.2, cx - R * 0.6, cy - R * 1.15, cx, cy - R * 0.42);
    ctx.bezierCurveTo(cx + R * 0.6, cy - R * 1.15, cx + R * 1.5, cy - R * 0.2, cx, cy + R * 0.85);
    ctx.closePath();
  } else if (key === 'arrow') {
    ctx.moveTo(cx + R, cy);
    ctx.lineTo(cx + R * 0.1, cy - R * 0.72);
    ctx.lineTo(cx + R * 0.1, cy - R * 0.28);
    ctx.lineTo(cx - R, cy - R * 0.28);
    ctx.lineTo(cx - R, cy + R * 0.28);
    ctx.lineTo(cx + R * 0.1, cy + R * 0.28);
    ctx.lineTo(cx + R * 0.1, cy + R * 0.72);
    ctx.closePath();
  } else if (key === 'cross') {
    const a = R * 0.34, b = R;
    ctx.moveTo(cx - a, cy - b); ctx.lineTo(cx + a, cy - b); ctx.lineTo(cx + a, cy - a);
    ctx.lineTo(cx + b, cy - a); ctx.lineTo(cx + b, cy + a); ctx.lineTo(cx + a, cy + a);
    ctx.lineTo(cx + a, cy + b); ctx.lineTo(cx - a, cy + b); ctx.lineTo(cx - a, cy + a);
    ctx.lineTo(cx - b, cy + a); ctx.lineTo(cx - b, cy - a); ctx.lineTo(cx - a, cy - a);
    ctx.closePath();
  } else if (key === 'gem') {
    ctx.moveTo(cx, cy + R);
    ctx.lineTo(cx + R * 0.85, cy + R * 0.15);
    ctx.lineTo(cx + R * 0.6, cy - R * 0.8);
    ctx.lineTo(cx - R * 0.6, cy - R * 0.8);
    ctx.lineTo(cx - R * 0.85, cy + R * 0.15);
    ctx.closePath();
  } else if (key === 'drop') {
    ctx.moveTo(cx, cy - R);
    ctx.bezierCurveTo(cx + R * 0.75, cy - R * 0.1, cx + R * 0.75, cy + R * 0.85, cx, cy + R * 0.85);
    ctx.bezierCurveTo(cx - R * 0.75, cy + R * 0.85, cx - R * 0.75, cy - R * 0.1, cx, cy - R);
    ctx.closePath();
  } else if (key === 'crescent') {
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.moveTo(cx + R * 0.85, cy);
    ctx.arc(cx + R * 0.5, cy, R * 0.88, 0, Math.PI * 2, true);
  } else if (key === 'nut') {
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      const x = cx + Math.cos(a) * R, y = cy + Math.sin(a) * R;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.closePath();
  } else if (key === 'gear') {
    const teeth = 12;
    for (let i = 0; i < teeth * 2; i++) {
      const a = (i / (teeth * 2)) * Math.PI * 2;
      const r = i % 2 ? R * 0.74 : R;
      const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.closePath();
  } else if (key === 'coin') {
    ctx.arc(cx, cy, R * 0.9, 0, Math.PI * 2);
  } else if (key === 'domino') {
    const w2 = R * 0.62, h2 = R * 1.05;
    ctx.rect(cx - w2, cy - h2, w2 * 2, h2 * 2);
  } else if (key === 'pencil') {
    ctx.moveTo(cx - R * 0.9, cy - R * 0.22);
    ctx.lineTo(cx + R * 0.45, cy - R * 0.22);
    ctx.lineTo(cx + R, cy);
    ctx.lineTo(cx + R * 0.45, cy + R * 0.22);
    ctx.lineTo(cx - R * 0.9, cy + R * 0.22);
    ctx.closePath();
  } else if (key === 'book') {
    const w2 = R * 0.78, h2 = R;
    ctx.moveTo(cx - w2, cy - h2);
    ctx.lineTo(cx + w2, cy - h2);
    ctx.lineTo(cx + w2, cy + h2);
    ctx.lineTo(cx - w2, cy + h2);
    ctx.closePath();
  } else if (key === 'letter') {
    ctx.font = 'bold ' + Math.round(R * 1.7) + 'px Cairo, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('أ', cx, cy);
  } else if (key === 'number') {
    ctx.font = 'bold ' + Math.round(R * 1.8) + 'px Cairo, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('7', cx, cy);
  } else {
    ctx.arc(cx, cy, R * 0.9, 0, Math.PI * 2);
  }
}

function silhouetteCanvas(key) {
  if (SIL[key]) return SIL[key];
  const c = document.createElement('canvas');
  c.width = 256; c.height = 256;
  const x = c.getContext('2d');
  x.fillStyle = '#ffffff';
  silPath(key, 256, 256, x);
  x.fill();
  SIL[key] = c;
  return c;
}

function symbolicMesh(key, depth) {
  const cacheKey = 'sil:' + key + ':' + Math.round(depth * 100);
  if (MESH_CACHE.has(cacheKey)) return MESH_CACHE.get(cacheKey);
  const mesh = extrudeFromCanvas(silhouetteCanvas(key), depth, 120);
  // the silhouette is white: let the front face take the chosen colour instead of the picture
  if (mesh) mesh.forEach((f) => { if (f.tex) { f.tex = null; f.uv = null; } });
  MESH_CACHE.set(cacheKey, mesh);
  return mesh;
}

function globeMesh() {
  const key = 'globe';
  if (MESH_CACHE.has(key)) return MESH_CACHE.get(key);
  const c = document.createElement('canvas');
  c.width = 512; c.height = 256;
  const x = c.getContext('2d');
  x.fillStyle = '#ffffff';
  x.fillRect(0, 0, 512, 256);
  x.strokeStyle = '#8a8a8a';
  x.lineWidth = 3;
  for (let i = 1; i < 8; i++) { x.beginPath(); x.moveTo((i / 8) * 512, 0); x.lineTo((i / 8) * 512, 256); x.stroke(); }
  for (let i = 1; i < 6; i++) { x.beginPath(); x.moveTo(0, (i / 6) * 256); x.lineTo(512, (i / 6) * 256); x.stroke(); }
  c.__id = 'globeTex';
  const mesh = sphereFaces();
  mesh.forEach((f) => { f.tex = c; });
  MESH_CACHE.set(key, mesh);
  return mesh;
}

const SYMBOLIC = {
  star3d: 'star', heart3d: 'heart', arrow3d: 'arrow', cross3d: 'cross', gem3d: 'gem',
  drop3d: 'drop', crescent3d: 'crescent', nut3d: 'nut', gear3d: 'gear', coin3d: 'coin',
  domino3d: 'domino', pencil3d: 'pencil', book3d: 'book', letter3d: 'letter', number3d: 'number',
};

const MESH_CACHE = new Map();
function meshFor(kind) {
  if (MESH_CACHE.has(kind)) return MESH_CACHE.get(kind);
  let m;
  if (kind === 'box') m = cubeFaces(1.16, 0.72, 0.9);
  else if (kind === 'sphere') m = sphereFaces();
  else if (kind === 'hemisphere') m = hemisphereFaces();
  else if (kind === 'cylinder') m = cylinderFaces();
  else if (kind === 'tube') m = cylinderFaces(44, 0.45, 1).filter((f) => f.uv && f.uv.length === 4);
  else if (kind === 'cone') m = coneFaces();
  else if (kind === 'truncCone') m = truncConeFaces();
  else if (kind === 'capsule') m = capsuleFaces();
  else if (kind === 'plate') m = plateFaces();
  else if (kind === 'cup') m = cupFaces();
  else if (kind === 'pyramid' || kind === 'pyramid4') m = pyramidFaces();
  else if (kind === 'pyramid3') m = tetraFaces();
  else if (kind === 'pyramid5') m = lathe([[0.52, -0.4], [0.0001, 0.55]], 5);
  else if (kind === 'pyramid6') m = lathe([[0.52, -0.4], [0.0001, 0.55]], 6);
  else if (kind === 'tetra') m = tetraFaces();
  else if (kind === 'octa') m = octaFaces();
  else if (kind === 'icosa') m = icosahedronFaces();
  else if (kind === 'dodeca') m = dodecahedronFaces();
  else if (kind === 'torus') m = torusFaces(36, 16, 0.4, 0.16);
  else if (kind === 'donut') m = torusFaces(36, 18, 0.34, 0.24);
  else if (kind === 'prism3') m = prismFaces(3);
  else if (kind === 'prism4') m = prismFaces(4);
  else if (kind === 'prism5') m = prismFaces(5);
  else if (kind === 'prism6') m = prismFaces(6);
  else if (kind === 'prism8') m = prismFaces(8);
  else if (kind === 'globe') m = globeMesh();
  else if (SYMBOLIC[kind]) m = symbolicMesh(SYMBOLIC[kind], 0.34);
  else m = cubeFaces();
  MESH_CACHE.set(kind, m);
  return m;
}

export const SHAPES3D = [
  { id: 'cube', group: 'basic', label: ['مكعب', 'Cube'], icon: '▣' },
  { id: 'box', group: 'basic', label: ['متوازي مستطيلات', 'Box'], icon: '▤' },
  { id: 'sphere', group: 'basic', label: ['كرة', 'Sphere'], icon: '●' },
  { id: 'hemisphere', group: 'basic', label: ['نصف كرة', 'Half sphere'], icon: '◗' },
  { id: 'cylinder', group: 'basic', label: ['أسطوانة', 'Cylinder'], icon: '▮' },
  { id: 'tube', group: 'basic', label: ['أسطوانة مفتوحة', 'Open cylinder'], icon: '▯' },
  { id: 'cone', group: 'basic', label: ['مخروط', 'Cone'], icon: '▲' },
  { id: 'truncCone', group: 'basic', label: ['مخروط مقطوع', 'Truncated cone'], icon: '⏢' },
  { id: 'capsule', group: 'basic', label: ['كبسولة', 'Capsule'], icon: '⬬' },
  { id: 'torus', group: 'basic', label: ['طوق', 'Ring'], icon: '◎' },
  { id: 'donut', group: 'basic', label: ['دونات', 'Donut'], icon: '◍' },
  { id: 'plate', group: 'basic', label: ['طبق', 'Plate'], icon: '⬭' },
  { id: 'cup', group: 'basic', label: ['كوب', 'Cup'], icon: '⏨' },

  { id: 'pyramid3', group: 'poly', label: ['هرم ثلاثي', 'Tri pyramid'], icon: '◭' },
  { id: 'pyramid4', group: 'poly', label: ['هرم رباعي', 'Pyramid'], icon: '⏶' },
  { id: 'pyramid5', group: 'poly', label: ['هرم خماسي', 'Penta pyramid'], icon: '⬟' },
  { id: 'pyramid6', group: 'poly', label: ['هرم سداسي', 'Hexa pyramid'], icon: '⬢' },
  { id: 'tetra', group: 'poly', label: ['رباعي أوجه', 'Tetra'], icon: '◮' },
  { id: 'octa', group: 'poly', label: ['ثماني أوجه', 'Octa'], icon: '◈' },
  { id: 'dodeca', group: 'poly', label: ['اثنا عشري', 'Dodeca'], icon: '⬠' },
  { id: 'icosa', group: 'poly', label: ['عشروني', 'Icosa'], icon: '⬡' },

  { id: 'prism3', group: 'prism', label: ['منشور ثلاثي', 'Tri prism'], icon: '◺' },
  { id: 'prism4', group: 'prism', label: ['منشور مربع', 'Square prism'], icon: '▥' },
  { id: 'prism5', group: 'prism', label: ['منشور خماسي', 'Penta prism'], icon: '⬟' },
  { id: 'prism6', group: 'prism', label: ['منشور سداسي', 'Hex prism'], icon: '⬡' },
  { id: 'prism8', group: 'prism', label: ['منشور ثماني', 'Octa prism'], icon: '⯃' },

  { id: 'dice', group: 'symbol', label: ['نرد', 'Dice'], icon: '⚄' },
  { id: 'star3d', group: 'symbol', label: ['نجمة', 'Star'], icon: '★' },
  { id: 'heart3d', group: 'symbol', label: ['قلب', 'Heart'], icon: '♥' },
  { id: 'arrow3d', group: 'symbol', label: ['سهم', 'Arrow'], icon: '➜' },
  { id: 'cross3d', group: 'symbol', label: ['صليب / بلس', 'Cross'], icon: '✚' },
  { id: 'gem3d', group: 'symbol', label: ['جوهرة', 'Gem'], icon: '◆' },
  { id: 'drop3d', group: 'symbol', label: ['قطرة', 'Drop'], icon: '💧' },
  { id: 'crescent3d', group: 'symbol', label: ['هلال', 'Crescent'], icon: '☾' },
  { id: 'nut3d', group: 'symbol', label: ['صامولة', 'Nut'], icon: '⬢' },
  { id: 'gear3d', group: 'symbol', label: ['ترس', 'Gear'], icon: '⚙' },
  { id: 'coin3d', group: 'symbol', label: ['عملة', 'Coin'], icon: '◉' },
  { id: 'domino3d', group: 'symbol', label: ['دومينو', 'Domino'], icon: '▯' },
  { id: 'pencil3d', group: 'symbol', label: ['قلم', 'Pencil'], icon: '✎' },
  { id: 'book3d', group: 'symbol', label: ['كتاب', 'Book'], icon: '📕' },
  { id: 'globe', group: 'symbol', label: ['كرة أرضية', 'Globe'], icon: '🌐' },
  { id: 'letter3d', group: 'symbol', label: ['حرف مجسم', 'Letter'], icon: 'أ' },
  { id: 'number3d', group: 'symbol', label: ['رقم مجسم', 'Number'], icon: '٧' },
];

export const GROUPS3D = [
  { id: 'basic', label: ['أساسية', 'Basic'] },
  { id: 'poly', label: ['متعددات أوجه', 'Polyhedra'] },
  { id: 'prism', label: ['منشورات', 'Prisms'] },
  { id: 'symbol', label: ['رمزية', 'Symbolic'] },
];

// ---------------------------------------------------------------- colour

function hexToRgb(hex) {
  const m = String(hex || '').replace('#', '').match(/^([0-9a-f]{6}|[0-9a-f]{3})$/i);
  if (!m) return { r: 183, g: 154, b: 224 };
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const rgba = (c, a) => `rgba(${Math.round(clamp(c.r, 0, 255))},${Math.round(clamp(c.g, 0, 255))},${Math.round(clamp(c.b, 0, 255))},${clamp(a, 0, 1)})`;

// ---------------------------------------------------------------- renderer

const TEX_CACHE = new Map();
function tintedTexture(src, tint) {
  const key = src.__id + '|' + Math.round(tint * 16);
  if (TEX_CACHE.has(key)) return TEX_CACHE.get(key);
  const c = document.createElement('canvas');
  c.width = src.width; c.height = src.height;
  const x = c.getContext('2d');
  x.drawImage(src, 0, 0);
  if (tint < 0) {
    x.globalCompositeOperation = 'source-atop';
    x.fillStyle = `rgba(0,0,0,${clamp(-tint, 0, 0.85)})`;
    x.fillRect(0, 0, c.width, c.height);
  } else if (tint > 0) {
    x.globalCompositeOperation = 'source-atop';
    x.fillStyle = `rgba(255,255,255,${clamp(tint, 0, 0.85)})`;
    x.fillRect(0, 0, c.width, c.height);
  }
  TEX_CACHE.set(key, c);
  return c;
}

let texSeq = 0;
function tagTexture(canvas) {
  if (!canvas.__id) canvas.__id = 'tx' + (++texSeq);
  return canvas;
}

function rotatePoint(p, cy, sy, cx, sx) {
  const x1 = p[0] * cy + p[2] * sy;
  const z1 = -p[0] * sy + p[2] * cy;
  const y2 = p[1] * cx - z1 * sx;
  const z2 = p[1] * sx + z1 * cx;
  return [x1, y2, z2];
}

function rotateDir(p, cy, sy, cx, sx) {
  const x1 = p[0] * cy + p[2] * sy;
  const z1 = -p[0] * sy + p[2] * cy;
  const y2 = p[1] * cx - z1 * sx;
  const z2 = p[1] * sx + z1 * cx;
  return [x1, y2, z2];
}

function newellNormal(v) {
  let nx = 0, ny = 0, nz = 0;
  for (let i = 0; i < v.length; i++) {
    const a = v[i], b = v[(i + 1) % v.length];
    nx += (a[1] - b[1]) * (a[2] + b[2]);
    ny += (a[2] - b[2]) * (a[0] + b[0]);
    nz += (a[0] - b[0]) * (a[1] + b[1]);
  }
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

function drawTexturedTri(ctx, dst, tex, suv) {
  const [u0, v0] = suv[0], [u1, v1] = suv[1], [u2, v2] = suv[2];
  const U0 = u0 * tex.width, V0 = v0 * tex.height;
  const U1 = u1 * tex.width, V1 = v1 * tex.height;
  const U2 = u2 * tex.width, V2 = v2 * tex.height;
  const dx1 = dst[1][0] - dst[0][0], dy1 = dst[1][1] - dst[0][1];
  const dx2 = dst[2][0] - dst[0][0], dy2 = dst[2][1] - dst[0][1];
  const du1 = U1 - U0, dv1 = V1 - V0, du2 = U2 - U0, dv2 = V2 - V0;
  const det = du1 * dv2 - du2 * dv1;
  if (!det) return;
  const a = (dx1 * dv2 - dx2 * dv1) / det;
  const c = (dx2 * du1 - dx1 * du2) / det;
  const b = (dy1 * dv2 - dy2 * dv1) / det;
  const d = (dy2 * du1 - dy1 * du2) / det;
  const e = dst[0][0] - a * U0 - c * V0;
  const f = dst[0][1] - b * U0 - d * V0;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(dst[0][0], dst[0][1]);
  ctx.lineTo(dst[1][0], dst[1][1]);
  ctx.lineTo(dst[2][0], dst[2][1]);
  ctx.closePath();
  ctx.clip();
  ctx.transform(a, b, c, d, e, f);
  ctx.drawImage(tex, 0, 0);
  ctx.restore();
}

/**
 * Render one solid. Returns a canvas with a transparent background at 2x.
 * p: { shape, colour, alpha, gloss, shadow, light, elev, rotX, rotY, size,
 *      texture (canvas|null), extrude (mesh|null) }
 */
export function render3D(p) {
  const size = Math.round(p.size || 260);
  const S = 2;
  const cv = document.createElement('canvas');
  cv.width = size * S;
  cv.height = size * S;
  const ctx = cv.getContext('2d');
  const cx = cv.width / 2, cy = cv.height / 2;
  const scale = Math.min(cv.width, cv.height) * (p.extrude ? 0.36 : 0.42);
  const F = 3.4;
  const alpha = p.alpha == null ? 100 : p.alpha;
  const alphaF = clamp(alpha / 100, 0.05, 1);
  const gloss = clamp((p.gloss == null ? 55 : p.gloss) / 100, 0, 1);
  const light = hexToRgb(p.colour || '#b79ae0');
  const az = ((p.light == null ? 135 : p.light) * Math.PI) / 180;
  const elev = ((p.elev == null ? 34 : p.elev) * Math.PI) / 180;
  const Lv = [Math.cos(elev) * Math.sin(az), Math.sin(elev), Math.cos(elev) * Math.cos(az)];
  const Hv = (() => {
    const v = [Lv[0], Lv[1], Lv[2] + 1];
    const n = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / n, v[1] / n, v[2] / n];
  })();
  const cY = Math.cos(((p.rotY || 0) * Math.PI) / 180), sY = Math.sin(((p.rotY || 0) * Math.PI) / 180);
  const cX = Math.cos(((p.rotX || 0) * Math.PI) / 180), sX = Math.sin(((p.rotX || 0) * Math.PI) / 180);

  // ground shadow
  const shadow = p.shadow == null ? 45 : p.shadow;
  if (shadow > 0) {
    const rx = scale * 0.62, ry = scale * 0.17;
    const g = ctx.createRadialGradient(cx, cy + scale * 0.72, 1, cx, cy + scale * 0.72, rx);
    g.addColorStop(0, `rgba(20,12,40,${0.34 * (shadow / 100)})`);
    g.addColorStop(1, 'rgba(20,12,40,0)');
    ctx.save();
    ctx.translate(cx, cy + scale * 0.72);
    ctx.scale(1, ry / rx);
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.fillStyle = g;
    ctx.fill();
    ctx.restore();
  }

  const mesh = p.extrude ? p.extrude : meshFor(p.shape);
  const texture = p.texture ? tagTexture(p.texture) : null;
  const pipFaces = p.shape === 'dice' ? [1, 6, 3, 4, 5, 2].map((v) => {
    const face = p.colour || '#f7f4ff';
    const c = hexToRgb(face);
    const luma = (c.r * 0.299 + c.g * 0.587 + c.b * 0.114) / 255;
    return tagTexture(pipTextureCached(v, face, luma > 0.55 ? '#2b2140' : '#ffffff'));
  }) : null;

  const items = [];
  const shin = 6 + gloss * 40;
  const shadeOf = (nx, ny, nz) => {
    const lam = Math.max(0, nx * Lv[0] + ny * Lv[1] + nz * Lv[2]);
    const sp = Math.pow(Math.max(0, nx * Hv[0] + ny * Hv[1] + nz * Hv[2]), shin) * gloss;
    return 0.66 + lam * 0.46 + sp * 0.8;
  };
  mesh.forEach((f, fi) => {
    const world = f.v.map((v) => rotatePoint(v, cY, sY, cX, sX));
    let normals = f.n ? f.n.slice() : null;
    let n = newellNormal(world);
    const centroid = world.reduce((acc, v) => [acc[0] + v[0] / world.length, acc[1] + v[1] / world.length, acc[2] + v[2] / world.length], [0, 0, 0]);
    if (n[0] * centroid[0] + n[1] * centroid[1] + n[2] * centroid[2] < 0) {
      n = [-n[0], -n[1], -n[2]];
      world.reverse();
      if (f.uv) f = Object.assign({}, f, { uv: f.uv.slice().reverse() });
      if (normals) normals.reverse();
    }
    const pts = world.map((v) => {
      const k = F / (F - v[2]);
      return [cx + v[0] * scale * k, cy - v[1] * scale * k];
    });
    const shade = shadeOf(n[0], n[1], n[2]);
    const tint = clamp(shade - 1, -0.6, 0.5);
    const sideFactor = f.side ? 0.72 : 1;
    const col = {
      r: (light.r * sideFactor) * shade,
      g: (light.g * sideFactor) * shade,
      b: (light.b * sideFactor) * shade,
    };
    let vshade = null;
    if (normals && !(pipFaces || f.tex || texture)) {
      vshade = normals.map((vn) => {
        const rn = rotateDir(vn, cY, sY, cX, sX);
        return shadeOf(rn[0], rn[1], rn[2]) * sideFactor;
      });
    }
    const tex = pipFaces ? pipFaces[fi] : (f.tex || texture);
    items.push({ pts, uv: f.uv, z: centroid[2], col, tint, tex, vshade, alpha: (f.alpha == null ? 1 : f.alpha) * alphaF });
  });

  items.sort((a, b) => a.z - b.z);
  items.forEach((it) => {
    ctx.save();
    ctx.globalAlpha = it.alpha;
    if (it.tex && it.uv && it.pts.length === it.uv.length && it.pts.length >= 3) {
      const tex = tintedTexture(it.tex, it.tint);
      for (let i = 1; i < it.pts.length - 1; i++) {
        drawTexturedTri(ctx, [it.pts[0], it.pts[i], it.pts[i + 1]], tex, [it.uv[0], it.uv[i], it.uv[i + 1]]);
      }
    } else {
      ctx.beginPath();
      ctx.moveTo(it.pts[0][0], it.pts[0][1]);
      for (let i = 1; i < it.pts.length; i++) ctx.lineTo(it.pts[i][0], it.pts[i][1]);
      ctx.closePath();
      if (it.vshade && it.vshade.length === it.pts.length) {
        let lo = 0, hi = 0;
        it.vshade.forEach((v, i) => { if (v < it.vshade[lo]) lo = i; if (v > it.vshade[hi]) hi = i; });
        if (it.vshade[hi] - it.vshade[lo] > 0.015) {
          const a = it.pts[lo], b = it.pts[hi];
          const g = ctx.createLinearGradient(a[0], a[1], b[0], b[1]);
          g.addColorStop(0, rgba({ r: light.r * it.vshade[lo], g: light.g * it.vshade[lo], b: light.b * it.vshade[lo] }, 1));
          g.addColorStop(1, rgba({ r: light.r * it.vshade[hi], g: light.g * it.vshade[hi], b: light.b * it.vshade[hi] }, 1));
          ctx.fillStyle = g;
        } else {
          ctx.fillStyle = rgba(it.col, 1);
        }
      } else {
        ctx.fillStyle = rgba(it.col, 1);
      }
      ctx.fill();
    }
    ctx.restore();
  });

  return cv;
}

// ------------------------------------------------- extrusion from a picture

// Largest alpha contour of a canvas, as points in -0.5..0.5 space (y up).
export function extrudeFromCanvas(src, depth, steps = 150) {
  const W = 96;
  const H = Math.max(8, Math.round((src.height / src.width) * W));
  const probe = document.createElement('canvas');
  probe.width = W; probe.height = H;
  const px = probe.getContext('2d');
  px.drawImage(src, 0, 0, W, H);
  const data = px.getImageData(0, 0, W, H).data;
  const on = (x, y) => (x >= 0 && y >= 0 && x < W && y < H ? data[(y * W + x) * 4 + 3] > 40 : false);

  // find a start pixel on the silhouette
  let start = null;
  for (let y = 0; y < H && !start; y++) for (let x = 0; x < W; x++) if (on(x, y)) { start = [x, y]; break; }
  if (!start) { console.warn('[3d] no silhouette in', src.width, 'x', src.height, 'probe', W, H); return null; }

  // Moore boundary tracing
  const dirs = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  const contour = [];
  let cur = start, dir = 6;
  for (let guard = 0; guard < W * H * 4; guard++) {
    contour.push(cur);
    let found = false;
    for (let k = 0; k < 8; k++) {
      const d = (dir + 6 + k) % 8;
      const nx = cur[0] + dirs[d][0], ny = cur[1] + dirs[d][1];
      if (on(nx, ny)) { cur = [nx, ny]; dir = d; found = true; break; }
    }
    if (!found) break;
    if (cur[0] === start[0] && cur[1] === start[1] && contour.length > 3) break;
  }
  if (contour.length < 6) { console.warn('[3d] contour too short', contour.length); return null; }

  // thin the contour out and put it in world space
  const step = Math.max(1, Math.floor(contour.length / steps));
  const pts = [];
  for (let i = 0; i < contour.length; i += step) {
    const [x, y] = contour[i];
    pts.push([(x / W - 0.5) * (W / Math.max(W, H)), -(y / H - 0.5) * (H / Math.max(W, H))]);
  }
  const half = Math.max(0.03, depth / 2);
  const faces = [];
  // front and back: the silhouette itself
  faces.push({ v: pts.map((q) => [q[0], q[1], half]), uv: pts.map((q) => [q[0] / (W / Math.max(W, H)) + 0.5, 0.5 - q[1] / (H / Math.max(W, H))]), tex: src, alpha: 1 });
  faces.push({ v: pts.map((q) => [q[0], q[1], -half]), uv: null, side: true, alpha: 1 });
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    faces.push({ v: [[a[0], a[1], half], [b[0], b[1], half], [b[0], b[1], -half], [a[0], a[1], -half]], uv: null, side: true, alpha: 1 });
  }
  return faces;
}

// ---------------------------------------------------------------- dialog

const DEFAULTS = {
  shape: 'cube', colour: '#8f6fd6', alpha: 100, gloss: 55, shadow: 45,
  light: 135, elev: 34, rotX: 18, rotY: 32, size: 260, depth: 34,
};

function slider(label, min, max, value, onInput, suffix) {
  const wrap = el('div', 'field');
  const row = el('div', 'field-row');
  row.appendChild(el('label', null, label));
  const out = el('span', 'field-val', String(value) + (suffix || ''));
  row.appendChild(out);
  wrap.appendChild(row);
  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min); input.max = String(max); input.value = String(value);
  input.addEventListener('input', () => { out.textContent = input.value + (suffix || ''); onInput(Number(input.value)); });
  wrap.appendChild(input);
  return { wrap, input, out };
}

function colourField(value, onChange) {
  const wrap = el('div', 'field');
  wrap.appendChild(el('label', null, L('اللون', 'Colour')));
  const row = el('div', 'colour-row');
  const pick = document.createElement('input');
  pick.type = 'color';
  pick.value = value;
  pick.className = 'colour-swatch';
  const hex = document.createElement('input');
  hex.type = 'text';
  hex.dir = 'ltr';
  hex.value = value;
  hex.className = 'hex-input';
  hex.placeholder = '#8f6fd6';
  pick.addEventListener('input', () => { hex.value = pick.value; onChange(pick.value); });
  hex.addEventListener('input', () => {
    const v = hex.value.trim();
    if (/^#?[0-9a-f]{6}$/i.test(v)) {
      const c = v.startsWith('#') ? v : '#' + v;
      pick.value = c;
      onChange(c);
    }
  });
  row.appendChild(pick);
  row.appendChild(hex);
  wrap.appendChild(row);
  return { wrap, set(v) { pick.value = v; hex.value = v; } };
}

/**
 * Open the 3D dialog. `initial` re-opens an existing solid; `source` is a canvas
 * to extrude (the object the user had selected) when they choose that tab.
 */
export function shape3dDialog(initial, source, onInsert) {
  const params = Object.assign({}, DEFAULTS, initial || {});
  let mode = initial && initial.extrudeSource ? 'custom' : 'ready';
  let extrudeMesh = initial && initial.extrudeSource ? extrudeFromCanvas(initial.extrudeSource, params.depth / 100) : null;
  let texture = initial && initial.textureCanvas ? initial.textureCanvas : null;

  const backdrop = el('div', 'dialog-backdrop');
  const dialog = el('div', 'dialog dialog-wide dialog-3d');
  backdrop.appendChild(dialog);
  dialog.appendChild(el('h2', null, L('أشكال مجسّمة', '3D shapes')));

  const tabs = el('div', 'eq-tabs');
  const tabReady = el('button', 'eq-tab active', L('أشكال جاهزة', 'Ready shapes'));
  const tabCustom = el('button', 'eq-tab', L('من عنصر عندك', 'From an element'));
  tabReady.type = 'button'; tabCustom.type = 'button';
  tabs.appendChild(tabReady); tabs.appendChild(tabCustom);
  dialog.appendChild(tabs);

  const body = el('div', 'shape3d-body');
  const previewWrap = el('div', 'shape3d-preview-wrap');
  const preview = document.createElement('canvas');
  preview.className = 'shape3d-preview';
  preview.width = 520; preview.height = 520;
  previewWrap.appendChild(preview);
  previewWrap.appendChild(el('p', 'dialog-sub', L('اسحبي على المعاينة عشان تلفّي الشكل.', 'Drag on the preview to turn the shape.')));
  body.appendChild(previewWrap);

  const side = el('div', 'shape3d-side');
  const grid = el('div', 'shape3d-grid');
  let diceTint = false;
  const chipFor = (s) => {
    const b = el('button', 'shape3d-chip');
    b.type = 'button';
    b.dataset.shape = s.id;
    b.innerHTML = `<b>${s.icon}</b><span>${L(s.label[0], s.label[1])}</span>`;
    b.addEventListener('click', () => {
      params.shape = s.id;
      params.extrude = null;
      mode = 'ready';
      // the die reads best in white; leave the user's own colour alone and give it back on the next shape
      if (s.id === 'dice' && params.colour === DEFAULTS.colour) { params.colour = '#f7f4ff'; colourBox.set('#f7f4ff'); diceTint = true; }
      else if (s.id !== 'dice' && diceTint && params.colour === '#f7f4ff') { params.colour = DEFAULTS.colour; colourBox.set(DEFAULTS.colour); diceTint = false; }
      syncChips();
      render();
    });
    return b;
  };
  const groups = {};
  SHAPES3D.forEach((s) => { (groups[s.group] = groups[s.group] || []).push(s); });
  Object.keys(groups).forEach((gid) => {
    const meta = GROUPS3D.find((g) => g.id === gid) || { label: [gid, gid] };
    grid.appendChild(el('div', 'shape3d-group', L(meta.label[0], meta.label[1])));
    const row = el('div', 'shape3d-row');
    groups[gid].forEach((s) => row.appendChild(chipFor(s)));
    grid.appendChild(row);
  });
  side.appendChild(grid);

  const customBox = el('div', 'shape3d-custom');
  const customMsg = el('p', 'dialog-sub', '');
  const useSel = el('button', 'btn', L('استخدم العنصر المحدد', 'Use the selected element'));
  useSel.type = 'button';
  useSel.disabled = !source;
  useSel.addEventListener('click', () => {
    if (!source) return;
    extrudeMesh = extrudeFromCanvas(source, params.depth / 100);
    if (!extrudeMesh) {
      customMsg.textContent = L('مفيش شكل واضح في العنصر ده — جرّبي عنصر فيه شكل أو نص واضح.', 'That element has no clear outline - try one with a visible shape or text.');
      return;
    }
    customMsg.textContent = '';
    mode = 'custom';
    params.extrude = extrudeMesh;
    syncChips();
    render();
  });
  customBox.appendChild(useSel);
  customBox.appendChild(customMsg);
  customBox.appendChild(el('p', 'dialog-sub', source
    ? L('اختاري العنصر على الصفحة الأول، وبعدين اضغطي الزرار ده عشان تطلعي منه شكل مجسّم بالسماكة اللي تحت.', 'Select the element on the page first, then press this to give it depth.')
    : L('مفيش عنصر محدد على الصفحة.', 'Nothing is selected on the page.')));
  side.appendChild(customBox);

  const colourBox = colourField(params.colour, (v) => { params.colour = v; if (v !== '#f7f4ff') diceTint = false; render(); });
  side.appendChild(colourBox.wrap);

  const sliders = el('div', 'shape3d-sliders');
  const alphaS = slider(L('الشفافية', 'Transparency'), 0, 100, params.alpha, (v) => { params.alpha = v; render(); }, '٪');
  const glossS = slider(L('اللمعة', 'Gloss'), 0, 100, params.gloss, (v) => { params.gloss = v; render(); }, '٪');
  const shadowS = slider(L('الظل', 'Shadow'), 0, 100, params.shadow, (v) => { params.shadow = v; render(); }, '٪');
  const lightS = slider(L('اتجاه الإضاءة', 'Light angle'), 0, 360, params.light, (v) => { params.light = v; render(); }, '°');
  const elevS = slider(L('ارتفاع الإضاءة', 'Light height'), 0, 85, params.elev, (v) => { params.elev = v; render(); }, '°');
  const sizeS = slider(L('الحجم', 'Size'), 80, 620, params.size, (v) => { params.size = v; render(); }, 'px');
  const depthS = slider(L('السماكة', 'Depth'), 4, 100, params.depth, (v) => { params.depth = v; if (mode === 'custom' && source) { extrudeMesh = extrudeFromCanvas(source, v / 100); params.extrude = extrudeMesh; } render(); }, '٪');
  [alphaS, glossS, shadowS, lightS, elevS, sizeS, depthS].forEach((s) => sliders.appendChild(s.wrap));
  side.appendChild(sliders);

  const texField = el('div', 'field');
  texField.appendChild(el('label', null, L('صورة أو نقش على السطح', 'Picture or engraving on the surface')));
  const texRow = el('div', 'colour-row');
  const texPick = el('button', 'btn btn-sm', L('اختاري صورة', 'Choose a picture'));
  texPick.type = 'button';
  const texClear = el('button', 'btn btn-ghost btn-sm', L('شيل', 'Remove'));
  texClear.type = 'button';
  const texInput = document.createElement('input');
  texInput.type = 'file';
  texInput.accept = 'image/*';
  texInput.hidden = true;
  texPick.addEventListener('click', () => texInput.click());
  texInput.addEventListener('change', () => {
    const file = texInput.files && texInput.files[0];
    if (!file) return;
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      const max = 512;
      const k = Math.min(1, max / Math.max(img.width, img.height));
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      texture = c;
      params.textureCanvas = c;
      render();
    };
    img.src = URL.createObjectURL(file);
  });
  texClear.addEventListener('click', () => { texture = null; params.textureCanvas = null; texInput.value = ''; render(); });
  texRow.appendChild(texPick); texRow.appendChild(texClear); texRow.appendChild(texInput);
  texField.appendChild(texRow);
  side.appendChild(texField);

  body.appendChild(side);
  dialog.appendChild(body);

  const actions = el('div', 'dialog-actions');
  const cancel = el('button', 'btn btn-ghost', L('إلغاء', 'Cancel'));
  const go = el('button', 'btn btn-primary', initial ? L('تحديث الشكل', 'Update') : L('حط في الصفحة', 'Place on page'));
  actions.appendChild(cancel); actions.appendChild(go);
  dialog.appendChild(actions);

  const close = () => backdrop.remove();
  cancel.addEventListener('click', close);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });

  const syncChips = () => {
    grid.querySelectorAll('.shape3d-chip').forEach((b) => b.classList.toggle('active', mode === 'ready' && b.dataset.shape === params.shape));
    tabReady.classList.toggle('active', mode === 'ready');
    tabCustom.classList.toggle('active', mode === 'custom');
    customBox.hidden = mode !== 'custom';
  };
  tabReady.addEventListener('click', () => { mode = 'ready'; params.extrude = null; syncChips(); render(); });
  tabCustom.addEventListener('click', () => {
    mode = 'custom';
    if (extrudeMesh) params.extrude = extrudeMesh;
    syncChips();
    render();
  });

  let frame = 0;
  const render = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const canvas = render3D(Object.assign({}, params, { texture, extrude: mode === 'custom' ? params.extrude : null }));
      const x = preview.getContext('2d');
      x.clearRect(0, 0, preview.width, preview.height);
      const k = Math.min(preview.width / canvas.width, preview.height / canvas.height);
      x.drawImage(canvas, (preview.width - canvas.width * k) / 2, (preview.height - canvas.height * k) / 2, canvas.width * k, canvas.height * k);
      preview.__canvas = canvas;
    });
  };

  let drag = null;
  preview.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, rotX: params.rotX, rotY: params.rotY }; preview.setPointerCapture(e.pointerId); });
  preview.addEventListener('pointermove', (e) => {
    if (!drag) return;
    params.rotY = drag.rotY + (e.clientX - drag.x) * 0.55;
    params.rotX = clamp(drag.rotX - (e.clientY - drag.y) * 0.55, -85, 85);
    render();
  });
  preview.addEventListener('pointerup', () => { drag = null; });

  go.addEventListener('click', () => {
    const canvas = render3D(Object.assign({}, params, { texture, extrude: mode === 'custom' ? params.extrude : null }));
    const out = Object.assign({}, params, {
      extrudeSource: mode === 'custom' && source ? source : null,
      textureCanvas: texture || null,
    });
    close();
    onInsert(canvas, out);
  });

  syncChips();
  render();
  document.body.appendChild(backdrop);
  return { close };
}
