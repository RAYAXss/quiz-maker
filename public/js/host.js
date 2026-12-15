import { io } from '/socket.io/socket.io.esm.min.js';
import { $, h, api, toast, countdown, LETTERS, pct, secs, fmtInt, plural } from '/js/common.js';

const pin = location.pathname.split('/').pop();
const screen = $('#screen');
const nextBtn = $('#next');
let snap = null;
let stopTimer = null;
let renderedKey = null;
let joinUrl = '';

const socket = io();

function emit(event, data = {}) {
  socket.emit(event, { pin, ...data }, (res) => res?.error && toast(res.error));
}

/* ---------- Lobby ---------- */

function lobby(s) {
  const url = new URL(joinUrl || location.origin);
  const shortHost = url.host;
  if (renderedKey !== 'lobby') {
    renderedKey = 'lobby';
    screen.className = 'screen lobby';
    screen.replaceChildren(
      h('section.join-panel',
        h('p.join-how', 'Rejoignez la partie sur ', h('strong', shortHost)),
        h('p.join-how-2', 'puis entrez le code'),
        h('p.big-pin.num', { 'aria-label': `Code ${pin.split('').join(' ')}` }, pin.slice(0, 3), h('span.pin-gap'), pin.slice(3)),
        h('button.copy-link', { type: 'button', onclick: copyLink }, joinUrl.replace(/^https?:\/\//, ''))),
      h('figure.qr',
        h('img', { src: `/api/admin/games/${pin}/qr.svg`, alt: `QR code vers ${joinUrl}`, width: 320, height: 320 }),
        h('figcaption', 'Ou scannez avec l’appareil photo')),
      h('section.roster',
        h('h2#roster-count.num'),
        h('ul#roster.chips', { 'aria-label': 'Joueurs présents' })));
  }
  $('#roster-count').textContent = s.players.length
    ? plural(s.players.length, 'joueur', 'joueurs')
    : 'En attente des joueurs…';
  $('#roster').replaceChildren(
    ...s.players.map((p) =>
      h('li', h('button.chip', {
        type: 'button',
        class: p.connected ? 'chip' : 'chip off',
        title: `Retirer ${p.name}`,
        onclick: () => confirm(`Retirer ${p.name} de la partie ?`) && emit('host:kick', { playerId: p.id }),
      }, p.name)))
  );
}

async function copyLink() {
  try {
    await navigator.clipboard.writeText(joinUrl);
    toast('Lien copié');
  } catch {
    toast(joinUrl);
  }
}

/* ---------- Question & reveal ---------- */

function tiles(s, reveal) {
  const st = s.stats;
  const max = reveal ? Math.max(1, ...st.counts) : 1;
  return h('ol.tiles', { class: `tiles n${s.question.choices.length}` },
    s.question.choices.map((text, i) => {
      const isRight = reveal && st.correctIndex === i;
      return h('li', { class: `tile opt-${i}${reveal ? (isRight ? ' right' : ' wrong') : ''}` },
        h('span.letter', LETTERS[i]),
        h('span.tile-text', text),
        reveal
          ? h('span.tile-count.num',
              h('span.tile-bar', { style: { height: `${(st.counts[i] / max) * 100}%` }, 'aria-hidden': 'true' }),
              h('span', fmtInt(st.counts[i])))
          : null);
    }));
}

function question(s) {
  const key = `q:${s.qIndex}`;
  if (renderedKey !== key) {
    renderedKey = key;
    screen.className = 'screen asking';
    const clock = h('div.clock.num', { role: 'timer', 'aria-label': 'Secondes restantes' });
    screen.replaceChildren(
      h('h1.q-big', s.question.text),
      h('div.q-meta', clock, h('div.answered', h('span#answered.num'), h('span', 'réponses'))),
      tiles(s, false));
    if (stopTimer) stopTimer();
    stopTimer = countdown(s.remainingMs, (ms) => {
      clock.textContent = Math.ceil(ms / 1000);
      clock.classList.toggle('hurry', ms < 5000);
    });
  }
  $('#answered').textContent = `${s.answered}/${s.connectedCount}`;
}

function reveal(s) {
  const key = `r:${s.qIndex}`;
  if (renderedKey === key) return;
  renderedKey = key;
  if (stopTimer) stopTimer();
  const st = s.stats;
  screen.className = 'screen reveal';
  screen.replaceChildren(
    h('h1.q-big', s.question.text),
    h('dl.reveal-stats',
      h('div', h('dt', 'Bonnes réponses'), h('dd.num', pct(st.accuracy))),
      h('div', h('dt', 'Ont répondu'), h('dd.num', `${st.answered}/${st.eligible}`)),
      h('div', h('dt', 'Temps moyen'), h('dd.num', st.answered ? secs(st.avgMs) : '–'))),
    tiles(s, true));
}

/* ---------- Leaderboard & end ---------- */

function leaderboard(s) {
  const key = `l:${s.qIndex}`;
  if (renderedKey === key) return;
  renderedKey = key;
  screen.className = 'screen board';
  const top = s.ranking.slice(0, 5);
  const best = Math.max(1, top[0]?.score || 1);
  screen.replaceChildren(
    h('h1.board-title', 'Classement'),
    h('ol.ranking', top.map((r) =>
      h('li',
        h('span.r-rank.num', r.rank),
        h('span.r-name', r.name, r.streak > 1 ? h('small', `${r.streak} d’affilée`) : null),
        h('span.r-bar', h('span', { style: { width: `${(r.score / best) * 100}%` } })),
        h('span.r-score.num', fmtInt(r.score))))));
}

function ended(s) {
  if (renderedKey === 'end') return;
  renderedKey = 'end';
  if (stopTimer) stopTimer();
  screen.className = 'screen ended';
  const [first, second, third] = s.ranking;
  const step = (r, place) =>
    r ? h('div', { class: `step p${place}` }, h('span.step-name', r.name), h('span.step-score.num', `${fmtInt(r.score)} pts`), h('span.step-block.num', place)) : h('div');
  const sum = s.summary;
  screen.replaceChildren(
    h('h1.board-title', 'Podium'),
    h('div.podium', step(second, 2), step(first, 1), step(third, 3)),
    h('dl.reveal-stats.end-stats',
      h('div', h('dt', 'Joueurs'), h('dd.num', fmtInt(sum.playerCount))),
      h('div', h('dt', 'Bonnes réponses'), h('dd.num', pct(sum.accuracy))),
      h('div', h('dt', 'Taux de réponse'), h('dd.num', pct(sum.answerRate))),
      h('div', h('dt', 'Temps moyen'), h('dd.num', secs(sum.avgMs)))));
}

/* ---------- Controls ---------- */

const NEXT_LABEL = {
  lobby: 'Lancer le quiz',
  question: 'Afficher la correction',
  reveal: 'Voir le classement',
};

function updateControls(s) {
  const last = s.qIndex + 1 >= s.total;
  nextBtn.hidden = s.state === 'ended';
  nextBtn.textContent = s.state === 'leaderboard' ? (last ? 'Voir le podium' : 'Question suivante') : NEXT_LABEL[s.state] || '';
  nextBtn.disabled = s.state === 'lobby' && s.players.length === 0;
  $('#end').textContent = s.state === 'ended' ? 'Fermer la partie' : 'Terminer la partie';
  $('#hint').textContent =
    s.state === 'lobby' ? (s.players.length ? 'Cliquez sur un pseudo pour retirer un joueur.' : 'Le bouton s’active dès qu’un joueur arrive.')
    : s.state === 'ended' ? 'Les résultats détaillés sont enregistrés dans le tableau de bord.'
    : 'Barre d’espace : étape suivante';
  $('#h-title').textContent = s.title;
  $('#h-progress').textContent = s.qIndex >= 0 ? `Question ${Math.min(s.qIndex + 1, s.total)}/${s.total}` : `${s.total} questions`;
  $('#h-connected').textContent = `${s.connectedCount} connecté${s.connectedCount > 1 ? 's' : ''}`;
}

nextBtn.addEventListener('click', () => emit('host:next'));
document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && e.target === document.body && !nextBtn.hidden && !nextBtn.disabled) {
    e.preventDefault();
    nextBtn.click();
  }
});

$('#end').addEventListener('click', () => {
  if (snap?.state === 'ended') {
    emit('host:close');
    location.href = '/admin';
  } else if (confirm('Terminer la partie maintenant ? Les résultats obtenus jusqu’ici seront enregistrés.')) {
    emit('host:end');
  }
});

$('#fullscreen').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.();
});

/* ---------- Wiring ---------- */

socket.on('connect', () => {
  socket.emit('host:attach', { pin }, (res) => {
    if (res?.error) {
      screen.className = 'screen';
      screen.replaceChildren(h('div.gone', h('h1', 'Partie introuvable'), h('p', res.error), h('a.btn', { href: '/admin' }, 'Retour au tableau de bord')));
      nextBtn.hidden = true;
    }
  });
});

socket.on('host:state', (s) => {
  snap = s;
  updateControls(s);
  if (s.state === 'lobby') lobby(s);
  else if (s.state === 'question') question(s);
  else if (s.state === 'reveal') reveal(s);
  else if (s.state === 'leaderboard') leaderboard(s);
  else if (s.state === 'ended') ended(s);
});

api(`/api/admin/games/${pin}/link`)
  .then((r) => {
    joinUrl = r.url;
    if (snap?.state === 'lobby') {
      renderedKey = null;
      lobby(snap);
    }
  })
  .catch(() => {});
