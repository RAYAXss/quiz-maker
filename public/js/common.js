// Small helpers shared by every page. No framework: the DOM is built with textContent only.

export const $ = (sel, root = document) => root.querySelector(sel);

/** h('div.class#id', {attrs}, ...children) */
export function h(tag, attrs, ...children) {
  const [, name = 'div', rest = ''] = tag.match(/^([a-z0-9]*)(.*)$/i);
  const el = document.createElement(name || 'div');
  for (const part of rest.match(/[.#][^.#]+/g) || []) {
    if (part[0] === '.') el.classList.add(part.slice(1));
    else el.id = part.slice(1);
  }
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export async function api(url, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  if (res.status === 401 && !url.endsWith('/login')) {
    location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
    throw new Error('Connexion requise.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
  return data;
}

let toastTimer;
export function toast(message) {
  let el = $('.toast');
  if (!el) {
    el = h('div.toast', { role: 'status', 'aria-live': 'polite' });
    document.body.append(el);
  }
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2600);
}

export const pct = (x) => `${Math.round((x || 0) * 100)} %`;
export const secs = (ms) => `${((ms || 0) / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 1, minimumFractionDigits: 1 })} s`;
export const fmtInt = (n) => (n || 0).toLocaleString('fr-FR');
export const LETTERS = ['A', 'B', 'C', 'D'];

export function fmtDate(ts) {
  return new Date(ts).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
}

export function plural(n, one, many) {
  return `${fmtInt(n)} ${n > 1 ? many : one}`;
}

/** Countdown driven by local clock, from a server-provided remaining duration. */
export function countdown(remainingMs, onTick) {
  const end = performance.now() + remainingMs;
  let raf;
  const tick = () => {
    const left = Math.max(0, end - performance.now());
    onTick(left);
    if (left > 0) raf = requestAnimationFrame(tick);
  };
  tick();
  return () => cancelAnimationFrame(raf);
}

export const STATE_LABEL = {
  lobby: 'Salle d’attente',
  question: 'Question en cours',
  reveal: 'Correction',
  leaderboard: 'Classement',
  ended: 'Terminée',
};

/** 1 -> « 1er », 2 -> « 2e » */
export const ordinal = (n) => (n === 1 ? '1er' : `${n}e`);
