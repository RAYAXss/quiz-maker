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
  if (res.status === 401 && url.startsWith('/api/admin')) {
    location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
    throw new Error('Connexion requise.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Erreur ${res.status}`);
    err.status = res.status;
    throw err;
  }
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

/**
 * Call `fn` repeatedly: every `interval` ms while the page is visible, slower when hidden,
 * with back-off after network errors. `fn` may return a number to override the next delay.
 * Returns { stop, now } — `now()` triggers an immediate refresh.
 */
export function poll(fn, interval = 1000, { onError } = {}) {
  let timer = null;
  let stopped = false;
  let failures = 0;
  let running = false;
  async function run() {
    if (stopped || running) return;
    running = true;
    clearTimeout(timer);
    let delay = interval;
    try {
      const custom = await fn();
      if (typeof custom === 'number') delay = custom;
      failures = 0;
    } catch (e) {
      failures += 1;
      delay = Math.min(10000, interval * 2 ** Math.min(failures, 4));
      onError?.(e, failures);
    }
    running = false;
    if (document.hidden) delay = Math.max(delay, 4000);
    if (!stopped) timer = setTimeout(run, delay);
  }
  document.addEventListener('visibilitychange', () => !document.hidden && run());
  run();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    now: run,
  };
}

/**
 * Shrink an element's font size until its content fits its box (long questions and answers).
 * `max` and `min` are in px. Re-fits when the box is resized.
 */
export function fitText(el, { max, min = 12, box = el } = {}) {
  const fit = () => {
    let lo = min;
    let hi = max;
    el.style.fontSize = `${hi}px`;
    if (box.scrollHeight <= box.clientHeight + 1 && box.scrollWidth <= box.clientWidth + 1) return;
    while (hi - lo > 0.5) {
      const mid = (lo + hi) / 2;
      el.style.fontSize = `${mid}px`;
      if (box.scrollHeight <= box.clientHeight + 1 && box.scrollWidth <= box.clientWidth + 1) lo = mid;
      else hi = mid;
    }
    el.style.fontSize = `${lo}px`;
  };
  fit();
  document.fonts?.ready.then(fit);
  if ('ResizeObserver' in window) {
    let w = box.clientWidth;
    let hgt = box.clientHeight;
    new ResizeObserver(() => {
      if (box.clientWidth !== w || box.clientHeight !== hgt) {
        w = box.clientWidth;
        hgt = box.clientHeight;
        fit();
      }
    }).observe(box);
  }
}

/** Size tier for a text, so long questions and answers get a smaller type instead of overflowing. */
export function lengthClass(text, long, xlong) {
  const n = [...(text || '')].length;
  return n > xlong ? 'xlong' : n > long ? 'long' : '';
}

/**
 * Full-screen background image behind the question (null removes it).
 * The body gets .has-bg so text can sit on darker plates and stay readable.
 */
export function setBackdrop(url) {
  let el = document.getElementById('backdrop');
  document.body.classList.toggle('has-bg', Boolean(url));
  if (!url) {
    el?.remove();
    return;
  }
  if (!el) {
    el = h('div', { id: 'backdrop', 'aria-hidden': 'true' });
    document.body.prepend(el);
  }
  if (el.dataset.url !== url) {
    el.dataset.url = url;
    el.style.setProperty('--img', `url("${url}")`);
  }
}

/** Contained image over a blurred copy of itself: shows the whole picture without empty bars. */
export function mediaFrame(url, alt = '') {
  const frame = h('figure.media', h('img', { src: url, alt, decoding: 'async' }));
  frame.style.setProperty('--img', `url("${url}")`);
  return frame;
}
