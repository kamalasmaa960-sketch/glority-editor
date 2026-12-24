// templates.js — ready-made first pages for new projects. Each builder returns fabric JSON objects.
const MM = 96 / 25.4;

function txt(text, opts) {
  return Object.assign({ type: 'textbox', text, fontFamily: 'Cairo', fill: '#241a38', fontSize: 22, originX: 'center', originY: 'top', textAlign: 'center' }, opts);
}
function rect(opts) {
  return Object.assign({ type: 'rect', fill: '#efe7fb', stroke: '#b79ae0', strokeWidth: 1, originX: 'center', originY: 'top' }, opts);
}

const TEMPLATES = {
  cover: {
    key: 'tplCover',
    build(w, h) {
      return [
        rect({ left: w / 2, top: 0, width: w, height: h, fill: '#efe7fb', strokeWidth: 0 }),
        rect({ left: w / 2, top: h * 0.12, width: w * 0.76, height: h * 0.76, fill: '#ffffff', stroke: '#7c5cbf', strokeWidth: 3, rx: 18, ry: 18 }),
        txt('عنوان الكتاب', { left: w / 2, top: h * 0.3, fontSize: 54, fontWeight: 'bold', fill: '#5f3fa3', width: w * 0.66 }),
        txt('اسم الكاتبة', { left: w / 2, top: h * 0.52, fontSize: 26, fill: '#6b6180', width: w * 0.6 }),
        rect({ left: w / 2, top: h * 0.46, width: w * 0.3, height: 4, fill: '#b79ae0', strokeWidth: 0 }),
      ];
    },
  },
  title: {
    key: 'tplTitle',
    build(w, h) {
      return [
        txt('العنوان الرئيسي', { left: w / 2, top: h * 0.34, fontSize: 44, fontWeight: 'bold', fill: '#5f3fa3', width: w * 0.8 }),
        txt('العنوان الفرعي يأتي هنا', { left: w / 2, top: h * 0.45, fontSize: 24, fill: '#6b6180', width: w * 0.7 }),
        txt('التاريخ', { left: w / 2, top: h * 0.82, fontSize: 18, fill: '#6b6180', width: w * 0.5 }),
      ];
    },
  },
  worksheet: {
    key: 'tplWorksheet',
    build(w, h) {
      const objs = [
        txt('ورقة عمل', { left: w / 2, top: 40, fontSize: 34, fontWeight: 'bold', fill: '#5f3fa3', width: w * 0.6 }),
        txt('الاسم: ..........................', { left: w / 2, top: 110, fontSize: 20, width: w * 0.8 }),
      ];
      for (let i = 0; i < 8; i++) {
        objs.push(rect({ left: w / 2, top: 190 + i * 100, width: w * 0.84, height: 2, fill: '#c9b8e8', strokeWidth: 0 }));
      }
      return objs;
    },
  },
  planner: {
    key: 'tplPlanner',
    build(w, h) {
      const objs = [
        txt('مخطط اليوم', { left: w / 2, top: 40, fontSize: 34, fontWeight: 'bold', fill: '#5f3fa3', width: w * 0.6 }),
        txt('التاريخ: .... / .... / ........', { left: w / 2, top: 104, fontSize: 18, width: w * 0.7 }),
      ];
      const hours = ['٧ ص', '٩ ص', '١١ ص', '١ م', '٣ م', '٥ م', '٧ م', '٩ م'];
      hours.forEach((hour, i) => {
        const top = 170 + i * 104;
        objs.push(txt(hour, { left: w * 0.86, top: top + 24, fontSize: 18, fill: '#7c5cbf', width: w * 0.14 }));
        objs.push(rect({ left: w * 0.45, top, width: w * 0.68, height: 84, fill: '#ffffff', stroke: '#c9b8e8', rx: 10, ry: 10 }));
      });
      return objs;
    },
  },
  certificate: {
    key: 'tplCertificate',
    build(w, h) {
      return [
        rect({ left: w / 2, top: 24, width: w - 48, height: h - 48, fill: '#ffffff', stroke: '#7c5cbf', strokeWidth: 6 }),
        rect({ left: w / 2, top: 44, width: w - 88, height: h - 88, fill: 'rgba(0,0,0,0)', stroke: '#b79ae0', strokeWidth: 2 }),
        txt('شهادة تقدير', { left: w / 2, top: h * 0.18, fontSize: 48, fontWeight: 'bold', fill: '#5f3fa3', width: w * 0.7 }),
        txt('تُمنح هذه الشهادة إلى', { left: w / 2, top: h * 0.36, fontSize: 22, fill: '#6b6180', width: w * 0.6 }),
        txt('الاسم الكريم', { left: w / 2, top: h * 0.46, fontSize: 36, fontWeight: 'bold', fill: '#241a38', width: w * 0.7 }),
        txt('تقديراً لجهودها المتميزة وإنجازاتها الرائعة', { left: w / 2, top: h * 0.58, fontSize: 20, fill: '#6b6180', width: w * 0.7 }),
        txt('التوقيع', { left: w * 0.3, top: h * 0.8, fontSize: 18, fill: '#6b6180', width: w * 0.2 }),
        txt('التاريخ', { left: w * 0.7, top: h * 0.8, fontSize: 18, fill: '#6b6180', width: w * 0.2 }),
      ];
    },
  },
  todo: {
    key: 'tplTodo',
    build(w, h) {
      const objs = [
        txt('قائمة المهام', { left: w / 2, top: 40, fontSize: 34, fontWeight: 'bold', fill: '#5f3fa3', width: w * 0.6 }),
      ];
      for (let i = 0; i < 10; i++) {
        const top = 150 + i * 88;
        objs.push(rect({ left: w * 0.88, top, width: 34, height: 34, fill: '#ffffff', stroke: '#7c5cbf', strokeWidth: 2, rx: 8, ry: 8 }));
        objs.push(rect({ left: w * 0.46, top: top + 16, width: w * 0.66, height: 2, fill: '#c9b8e8', strokeWidth: 0 }));
      }
      return objs;
    },
  },
};

export function listTemplates() {
  return Object.keys(TEMPLATES).map((id) => ({ id, key: TEMPLATES[id].key }));
}

export function buildTemplate(id, widthMm, heightMm) {
  const tpl = TEMPLATES[id];
  if (!tpl) return null;
  const w = Math.round(widthMm * MM);
  const h = Math.round(heightMm * MM);
  return JSON.stringify({ version: '5.3.0', objects: tpl.build(w, h) });
}
