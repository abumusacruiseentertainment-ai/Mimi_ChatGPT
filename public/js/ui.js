/* MINI CHATGPT — UI helpers: DOM builder, markdown, toasts, modals, formatting */

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function appendChild(node, child) {
  if (child === null || child === undefined || child === false) return;
  if (Array.isArray(child)) { for (const c of child) appendChild(node, c); return; }
  if (child instanceof Node) { node.appendChild(child); return; }
  node.appendChild(document.createTextNode(String(child)));
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'value') node.value = v;
    else if (['checked', 'disabled', 'selected', 'multiple', 'required', 'readOnly'].includes(k)) node[k] = Boolean(v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  appendChild(node, children);
  return node;
}

export function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); return node; }
export function mount(node, ...children) { clear(node); appendChild(node, children); return node; }

/* ---------------- inline + block markdown (safe: input is HTML-escaped first) ---------------- */
function renderInline(s) {
  return s
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

export function md(src) {
  const escaped = escapeHtml(String(src || '').replace(/\r\n/g, '\n'));
  const fences = [];
  const withoutFences = escaped.replace(/```([\w+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    fences.push(`<pre><code class="lang-${escapeHtml(lang || 'text')}">${code.replace(/\n$/, '')}</code></pre>`);
    return `\n\u0000F${fences.length - 1}\u0000\n`;
  });
  const lines = withoutFences.split('\n');
  let html = '';
  let list = null;
  let para = [];
  const flushPara = () => {
    if (para.length) { html += `<p>${para.map(renderInline).join('<br>')}</p>`; para = []; }
  };
  const closeList = () => { if (list) { html += `</${list}>`; list = null; } };

  for (const line of lines) {
    const fm = line.trim().match(/^\u0000F(\d+)\u0000$/);
    if (fm) { flushPara(); closeList(); html += fences[Number(fm[1])]; continue; }
    if (!line.trim()) { flushPara(); closeList(); continue; }
    const hm = line.match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      flushPara(); closeList();
      const lvl = Math.min(hm[1].length + 1, 5);
      html += `<h${lvl}>${renderInline(hm[2])}</h${lvl}>`;
      continue;
    }
    if (/^\s*([-*_]){3,}\s*$/.test(line)) { flushPara(); closeList(); html += '<hr>'; continue; }
    const um = line.match(/^\s*[-*+]\s+(.*)$/);
    const om = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (um || om) {
      flushPara();
      const want = um ? 'ul' : 'ol';
      if (list !== want) { closeList(); html += `<${want}>`; list = want; }
      html += `<li>${renderInline((um || om)[1])}</li>`;
      continue;
    }
    const bm = line.match(/^&gt;\s?(.*)$/);
    if (bm) { flushPara(); closeList(); html += `<blockquote>${renderInline(bm[1])}</blockquote>`; continue; }
    if (/^\|?\s*[-:|\s]+\|?\s*$/.test(line) && line.includes('|')) continue;
    if (line.includes('|') && /^\|.*\|$/.test(line.trim())) {
      flushPara(); closeList();
      const cells = line.trim().slice(1, -1).split('|').map((c) => `<td>${renderInline(c.trim())}</td>`).join('');
      html += `<table><tr>${cells}</tr></table>`;
      continue;
    }
    closeList();
    para.push(line);
  }
  flushPara(); closeList();
  return html;
}

/* ---------------- formatting ---------------- */
export function fmtBytes(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  const b = Number(n);
  if (b < 1024) return `${b} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = b;
  let i = -1;
  do { v /= 1024; i += 1; } while (v >= 1024 && i < units.length - 1);
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

export function fmtNum(n) {
  const v = Number(n || 0);
  return v.toLocaleString('en-US');
}

export function countWords(text) {
  const t = String(text || '').trim();
  return t ? t.split(/\s+/).length : 0;
}

export function fmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function fmtDay(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function timeAgo(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)}d ago`;
  return fmtDay(ts);
}

export function truncate(s, n = 80) {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      return true;
    } catch { return false; }
  }
}

/* ---------------- toasts ---------------- */
export function toast(message, type = 'info', ms = 4200) {
  const host = document.getElementById('toasts');
  if (!host) return;
  const node = el('div', { class: `toast ${type}` }, message);
  host.appendChild(node);
  setTimeout(() => { node.style.opacity = '0'; node.style.transition = 'opacity .25s'; setTimeout(() => node.remove(), 260); }, ms);
}

/* ---------------- modals ---------------- */
export function openModal({ title, body, actions = [], onMount } = {}) {
  return new Promise((resolve) => {
    const close = (value) => { back.remove(); document.removeEventListener('keydown', onKey); resolve(value); };
    const onKey = (e) => { if (e.key === 'Escape') close(undefined); };
    const btnNodes = actions.map((a) => el('button', {
      class: `btn ${a.kind || ''}`,
      type: 'button',
      onclick: () => close(a.value),
    }, a.label));
    const modal = el('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
      title ? el('h3', {}, title) : null,
      typeof body === 'string' ? el('div', { html: md(body) }) : body,
      el('div', { class: 'modal-actions' }, btnNodes),
    );
    const back = el('div', { class: 'modal-back', onclick: (e) => { if (e.target === back) close(undefined); } }, modal);
    document.body.appendChild(back);
    document.addEventListener('keydown', onKey);
    onMount?.(modal, close);
  });
}

export function confirmDialog(title, message, { confirmLabel = 'Confirm', danger = false } = {}) {
  return openModal({
    title,
    body: el('p', { class: 'muted', style: { margin: 0 } }, message),
    actions: [
      { label: 'Cancel', value: false },
      { label: confirmLabel, value: true, kind: danger ? 'danger' : 'primary' },
    ],
  }).then((v) => Boolean(v));
}

export function promptDialog({ title, label = 'Value', value = '', placeholder = '', multiline = false, confirmLabel = 'Save' }) {
  const input = el(multiline ? 'textarea' : 'input', {
    class: multiline ? 'textarea' : 'input',
    value: value || '',
    placeholder,
  });
  let result = null;
  return openModal({
    title,
    body: el('div', { class: 'field', style: { marginBottom: 0 } }, el('label', {}, label), input),
    actions: [
      { label: 'Cancel', value: null },
      { label: confirmLabel, value: 'ok', kind: 'primary' },
    ],
    onMount: (modal, close) => {
      setTimeout(() => input.focus(), 30);
      if (modal.querySelector('.modal-actions .primary')) {
        modal.querySelector('.modal-actions .primary').addEventListener('click', () => { result = input.value; });
      }
      input.addEventListener('keydown', (e) => {
        if (!multiline && e.key === 'Enter') { e.preventDefault(); close('ok'); }
      });
    },
  }).then((v) => (v === 'ok' ? (result !== null ? result : input.value) : null));
}

export function spinnerNode(label) {
  return el('span', { class: 'stage-line' }, el('span', { class: 'spinner' }), label || 'Loading…');
}

export function badge(text, kind = '') {
  return el('span', { class: `badge ${kind}` }, text);
}

export function selectEl(options, { value, onchange, class: cls = 'select', placeholder } = {}) {
  const sel = el('select', { class: cls, onchange: onchange ? (e) => onchange(e.target.value) : undefined });
  if (placeholder !== undefined) sel.appendChild(el('option', { value: '' }, placeholder));
  for (const o of options) {
    const opt = el('option', { value: o.value }, o.label);
    if (String(o.value) === String(value ?? '')) opt.selected = true;
    sel.appendChild(opt);
  }
  return sel;
}

export function jobStatusBadge(status) {
  const map = {
    completed: ['Completed', 'ok'],
    running: ['Running', 'accent'],
    queued: ['Queued', 'warn'],
    failed: ['Failed', 'err'],
    cancelled: ['Cancelled', ''],
    interrupted: ['Interrupted', 'warn'],
  };
  const [label, kind] = map[status] || [status || 'Unknown', ''];
  return badge(label, kind);
}
