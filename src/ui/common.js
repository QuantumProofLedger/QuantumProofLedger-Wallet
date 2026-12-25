// Shared helpers for the popup and the approval window. Text is always set with
// textContent (never innerHTML), so data from sites and the chain cannot inject markup.

import { qrcode, keccak_256 } from '../lib/vendor.js';

export * from '../lib/util.js';

/** Calls the service worker. Resolves to the result or throws an Error with its message. */
export async function call(op, args = {}) {
  const resp = await chrome.runtime.sendMessage({ kind: 'ui', op, args });
  if (!resp) throw new Error('No answer from the wallet background.');
  if (resp.error) {
    const e = new Error(resp.error.message);
    e.code = resp.error.code;
    throw e;
  }
  return resp.result;
}

const SVG = 'http://www.w3.org/2000/svg';

/** h('div', {class, text, on: {click}, attrs, style}, ...children) */
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null) continue;
    if (v === false) {
      if (k in el) el[k] = false; // e.g. spellcheck, disabled
      continue;
    }
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'style') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'value' || (k in el && typeof v !== 'string')) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, kids);
  return el;
}

function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

// ------------------------------------------------------------------ icons (24×24 strokes)

const ICONS = {
  send: ['M7 17L17 7', 'M9 7h8v8'],
  receive: ['M17 7L7 17', 'M15 17H7V9'],
  copy: ['M9 9h10v11H9z', 'M5 15V4h10'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  shield: ['M12 2l8 3.5v6.2c0 4.8-3.4 9.1-8 10.3-4.6-1.2-8-5.5-8-10.3V5.5L12 2z', { d: 'M8.5 12.2l2.4 2.4 4.8-5', class: 'tk' }],
  lock: ['M6 11h12v10H6z', 'M8.5 11V8a3.5 3.5 0 017 0v3'],
  settings: ['M4 7h9', 'M17 7h3', 'M4 17h3', 'M11 17h9', { circle: [15, 7, 2] }, { circle: [9, 17, 2] }],
  plus: ['M12 5v14', 'M5 12h14'],
  import: ['M12 4v11', 'M7 10l5 5 5-5', 'M5 20h14'],
  download: ['M12 4v11', 'M7 10l5 5 5-5', 'M5 20h14'],
  globe: [{ circle: [12, 12, 9] }, 'M3 12h18', 'M12 3c3 3.2 3 14.8 0 18', 'M12 3c-3 3.2-3 14.8 0 18'],
  external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5'],
  chev: ['M6 9l6 6 6-6'],
  back: ['M15 18l-6-6 6-6'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
  eye: ['M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z', { circle: [12, 12, 3] }],
  key: [{ circle: [8, 15, 4] }, 'M11 12l9-9', 'M16 7l3 3'],
  trash: ['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 13h10l1-13', 'M9 7V4h6v3'],
  drop: ['M12 3s6 6.5 6 11a6 6 0 01-12 0c0-4.5 6-11 6-11z'],
  cube: ['M12 2l9 5v10l-9 5-9-5V7l9-5z', 'M3 7l9 5 9-5', 'M12 12v10'],
  activity: ['M3 12h4l3-8 4 16 3-8h4'],
  code: ['M8 7l-5 5 5 5', 'M16 7l5 5-5 5'],
  spark: ['M12 3v5', 'M12 16v5', 'M3 12h5', 'M16 12h5', 'M6 6l3 3', 'M15 15l3 3', 'M6 18l3-3', 'M15 9l3-3'],
  x: ['M7 7l10 10', 'M17 7L7 17'],
  user: [{ circle: [12, 8, 4] }, 'M4 21c1-4 4.5-6 8-6s7 2 8 6'],
  hex: ['M12 2l9 5v10l-9 5-9-5V7l9-5z'],
  warn: ['M12 3l10 18H2L12 3z', 'M12 10v5', 'M12 18v.5'],
  dots: [{ circle: [5, 12, 1.3] }, { circle: [12, 12, 1.3] }, { circle: [19, 12, 1.3] }],
  arrow: ['M5 12h14', 'M13 6l6 6-6 6'],
  expand: ['M4 10V4h6', 'M20 14v6h-6', 'M4 4l6 6', 'M20 20l-6-6'],
  edit: ['M4 20h4L19 9l-4-4L4 16v4z', 'M14 6l4 4'],
};

export function icon(name, cls) {
  const s = svgEl('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  if (cls) s.setAttribute('class', cls);
  for (const p of ICONS[name] || []) {
    if (typeof p === 'string') s.append(svgEl('path', { d: p }));
    else if (p.circle) s.append(svgEl('circle', { cx: p.circle[0], cy: p.circle[1], r: p.circle[2] }));
    else s.append(svgEl('path', p));
  }
  return s;
}

// ------------------------------------------------------------------ identicon

/** A symmetric 8×8 pattern with two hues taken from the address hash. */
export function identicon(address, size = 32) {
  const bytes = keccak_256(new TextEncoder().encode(String(address).toLowerCase()));
  const h1 = Math.round((bytes[0] / 255) * 360);
  const h2 = (h1 + 90 + Math.round((bytes[1] / 255) * 120)) % 360;
  const s = svgEl('svg', { viewBox: '0 0 8 8', 'shape-rendering': 'crispEdges' });
  const id = `g${bytes[2]}${bytes[3]}${bytes[4]}`;
  const defs = svgEl('defs');
  const lg = svgEl('linearGradient', { id, x1: '0', y1: '0', x2: '1', y2: '1' });
  lg.append(svgEl('stop', { offset: '0', 'stop-color': `hsl(${h1} 90% 55%)` }), svgEl('stop', { offset: '1', 'stop-color': `hsl(${h2} 90% 55%)` }));
  defs.append(lg);
  s.append(defs, svgEl('rect', { width: 8, height: 8, fill: `hsl(${h1} 60% 9%)` }));
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 4; x++) {
      const bit = (bytes[5 + y] >> x) & 1;
      if (!bit) continue;
      s.append(svgEl('rect', { x, y, width: 1, height: 1, fill: `url(#${id})` }));
      s.append(svgEl('rect', { x: 7 - x, y, width: 1, height: 1, fill: `url(#${id})` }));
    }
  }
  return h('span', { class: 'ident', style: { width: `${size}px`, height: `${size}px` } }, s);
}

// ------------------------------------------------------------------ QR code

export function qrSvg(text) {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
  const s = svgEl('svg', { viewBox: `0 0 ${n} ${n}`, 'shape-rendering': 'crispEdges', role: 'img', 'aria-label': `QR code for ${text}` });
  s.append(svgEl('path', { d, fill: '#02060a' }));
  return s;
}

// ------------------------------------------------------------------ small UI bits

export function toast(text, err = false) {
  document.querySelectorAll('.toast').forEach((t) => t.remove());
  const t = h('div', { class: `toast${err ? ' err' : ''}`, role: 'status', text });
  document.body.append(t);
  setTimeout(() => t.remove(), 2300);
}

export async function copyText(text, label = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label} ✓`);
  } catch {
    toast('Could not copy', true);
  }
}

export function timeAgo(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString();
}

export function openTab(url) {
  chrome.tabs.create({ url });
}

/** Background layers: glow, hex rings, chain logo, grid floor, scan line. */
export function background() {
  const ring = (cls) => {
    const s = svgEl('svg', { class: `ring ${cls}`, viewBox: '0 0 200 200' });
    s.append(svgEl('polygon', { points: '100,4 183,52 183,148 100,196 17,148 17,52' }));
    return s;
  };
  const logo = h('div', { class: 'logo' }, ring('a'), ring('b'), h('img', { src: '../../assets/logo.jpg', alt: '' }));
  return h('div', { class: 'bg', 'aria-hidden': 'true' }, h('div', { class: 'glow' }), logo, h('div', { class: 'floor' }), h('div', { class: 'scan' }));
}

/** Particle burst for successful actions. */
export function burst(x, y) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const colors = ['#0a9cff', '#12d6e6', '#00ffb0', '#b48cff'];
  for (let i = 0; i < 26; i++) {
    const a = (Math.PI * 2 * i) / 26 + Math.random() * 0.3;
    const d = 40 + Math.random() * 70;
    const sp = h('i', {
      class: 'spark',
      style: { left: `${x}px`, top: `${y}px`, background: colors[i % 4] },
    });
    sp.style.setProperty('--dx', `${Math.cos(a) * d}px`);
    sp.style.setProperty('--dy', `${Math.sin(a) * d}px`);
    document.body.append(sp);
    setTimeout(() => sp.remove(), 900);
  }
}

export function shieldIcon() {
  return h('div', { class: 'shield' }, icon('shield'));
}

/** Runs an async action from a button: disables it, shows busyText, reports errors in errBox (or a toast). */
export function busyButton(btn, fn, errBox, busyText) {
  btn.addEventListener('click', async (ev) => {
    if (btn.disabled) return;
    const kids = [...btn.childNodes];
    btn.disabled = true;
    if (busyText) btn.textContent = busyText;
    if (errBox) errBox.hidden = true;
    try {
      await fn(ev);
    } catch (e) {
      if (errBox) {
        errBox.textContent = e.message || String(e);
        errBox.hidden = false;
      } else toast(e.message || String(e), true);
    } finally {
      if (btn.isConnected) {
        btn.disabled = false;
        if (busyText) btn.replaceChildren(...kids);
      }
    }
  });
  return btn;
}
