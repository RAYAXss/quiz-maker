import { $, h, api, poll, toast, countdown, LETTERS, pct, secs, fmtInt, plural, fitText, lengthClass, setBackdrop } from '/js/common.js';

const pin = location.pathname.split('/').pop();
const screen = $('#screen');
const nextBtn = $('#next');
let snap = null;
let stopTimer = null;
let renderedKey = null;
let busy = false;
let poller = null;
let lastRoster = null;
const knownPlayers = new Set();

async function act(path, body = {}) {
  if (busy) return;
  busy = true;
  nextBtn.disabled = true;
  try {
    await api(`/api/admin/games/${pin}/${path}`, { method: 'POST', body });
  } catch (e) {
    toast(e.message);
  } finally {
    busy = false;
    poller?.now();
  }
}

/* ---------- Lobby: the code is the hero ---------- */

function lobby(s) {
  if (renderedKey !== 'lobby') {
    renderedKey = 'lobby';
    const url = new URL(s.joinUrl);
    screen.className = 'screen lobby';
    screen.replaceChildren(
      h('section.join-panel',
        h('p.join-how', 'Rejoignez sur ', h('strong.mono', url.host), ' avec le code'),
        h('div.pin-frame',
          h('p.big-pin.mono', { 'aria-label': `Code ${pin.split('').join(' ')}` }, pin.slice(0, 3), h('span.pin-gap'), pin.slice(3))),
        h('button.copy-link.mono', { type: 'button', onclick: () => copy(s.joinUrl) }, s.joinUrl.replace(/^https?:\/\//, ''))),
      h('figure.qr',
        h('div.qr-frame', h('img', { src: `/api/admin/games/${pin}/qr.svg`, alt: `QR code vers ${s.joinUrl}`, width: 300, height: 300 })),
        h('figcaption', 'Scannez avec l’appareil photo')),
      h('section.roster',
        h('div.roster-head', h('h2#roster-count'), h('span.hint', 'Cliquez sur un pseudo pour retirer le joueur')),
        h('ul#roster.chips', { 'aria-label': 'Joueurs présents' })));
  }
  $('#roster-count').replaceChildren(
    s.players.length ? h('span', h('span.mono', fmtInt(s.players.length)), s.players.length > 1 ? ' joueurs' : ' joueur') : 'En attente des joueurs…'
  );
  const rosterKey = s.players.map((p) => `${p.id}:${p.connected}`).join(',');
  if (rosterKey === lastRoster) return;
  lastRoster = rosterKey;
  $('#roster').replaceChildren(
    ...s.players.map((p) => {
      const fresh = !knownPlayers.has(p.id);
      knownPlayers.add(p.id);
      return h('li', h('button', {
        type: 'button',
        class: `chip${p.connected ? '' : ' off'}${fresh ? ' fresh' : ''}`,
        title: `Retirer ${p.name}`,
        onclick: () => confirm(`Retirer ${p.name} de la partie ?`) && act('kick', { playerId: p.id }),
      }, p.name));
    })
  );
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Lien copié');
  } catch {
    toast(text);
  }
}

/* ---------- Question & reveal ---------- */

function tiles(s, reveal) {
  const st = s.stats;
  const max = reveal ? Math.max(1, ...st.counts) : 1;
  return h('ol', { class: `tiles n${s.question.choices.length}` },
    s.question.choices.map((text, i) => {
      const state = reveal ? (st.correctIndex === i ? ' right' : ' wrong') : '';
      return h('li', { class: `tile opt-${i}${state}` },
        h('span.letter', LETTERS[i]),
        h('span', { class: `tile-text ${lengthClass(text, 45, 90)}` }, text),
        reveal
          ? h('span.tile-count',
              h('span.tile-bar', { style: { height: `${(st.counts[i] / max) * 100}%` }, 'aria-hidden': 'true' }),
              h('span.mono', fmtInt(st.counts[i])))
          : null);
    }));
}

/** Fit every answer inside its tile once the tiles are on screen. */
function fitTiles() {
  for (const tile of screen.querySelectorAll('.tile')) {
    const text = tile.querySelector('.tile-text');
    const base = parseFloat(getComputedStyle(text).fontSize);
    fitText(text, { max: base, min: 13, box: tile });
  }
}

/** Question text; with a background image it sits on a dark plate to stay readable. */
function questionHead(s) {
  return h('h1', { class: `q-big ${lengthClass(s.question.text, 90, 180)}` }, s.question.text);
}

/** The question image fills the screen behind the question and the answers. */
function backdrop(s) {
  setBackdrop(['question', 'reveal'].includes(s.state) ? s.question?.image || null : null);
}

function question(s) {
  const key = `q:${s.qIndex}`;
  if (renderedKey !== key) {
    renderedKey = key;
    screen.className = 'screen asking';
    const noLimit = !s.question.time;
    const ring = noLimit
      ? h('div.clock.unlimited', { 'aria-label': 'Pas de limite de temps' }, h('span.clock-infinity', '∞'))
      : h('div.clock', { role: 'timer', 'aria-label': 'Secondes restantes' }, h('span.clock-num.mono'));
    screen.replaceChildren(
      h('p.q-index.mono', `Question ${String(s.qIndex + 1).padStart(2, '0')} / ${String(s.total).padStart(2, '0')}`),
      questionHead(s),
      h('div.q-meta',
        ring,
        h('div.answered', h('span#answered.mono'), h('span', 'réponses reçues'))),
      tiles(s, false));
    fitTiles();
    if (stopTimer) stopTimer();
    if (!noLimit) {
      const total = s.question.time * 1000;
      stopTimer = countdown(s.remainingMs, (ms) => {
        ring.firstChild.textContent = Math.ceil(ms / 1000);
        ring.style.setProperty('--p', ms / total);
        ring.classList.toggle('hurry', ms < 5000);
      });
    }
  }
  $('#answered').textContent = `${s.answered}/${s.connectedCount}`;
  // The question stays open so players can still change their pick: tell the host when all are in.
  const all = s.connectedCount > 0 && s.answered >= s.connectedCount;
  const box = $('#answered').parentElement;
  box.classList.toggle('all', all);
  box.lastChild.textContent = all ? 'tout le monde a répondu' : 'réponses reçues';
}

function reveal(s) {
  const key = `r:${s.qIndex}`;
  if (renderedKey === key) return;
  renderedKey = key;
  if (stopTimer) stopTimer();
  const st = s.stats;
  screen.className = 'screen reveal';
  screen.replaceChildren(
    h('p.q-index.mono', `Question ${String(s.qIndex + 1).padStart(2, '0')} / ${String(s.total).padStart(2, '0')}`),
    questionHead(s),
    h('dl.kpis',
      h('div', h('dt', 'Bonnes réponses'), h('dd.mono', pct(st.accuracy))),
      h('div', h('dt', 'Ont répondu'), h('dd.mono', `${st.answered}/${st.eligible}`)),
      h('div', h('dt', 'Temps moyen'), h('dd.mono', st.answered ? secs(st.avgMs) : '–'))),
    tiles(s, true));
  fitTiles();
}

/* ---------- Leaderboard & podium ---------- */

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
        h('span.r-rank.mono', String(r.rank).padStart(2, '0')),
        h('span.r-name', r.name, r.streak > 1 ? h('small', `série de ${r.streak}`) : null),
        h('span.r-bar', h('span', { style: { width: `${(r.score / best) * 100}%` } })),
        h('span.r-score.mono', fmtInt(r.score))))));
}

function ended(s) {
  if (renderedKey === 'end') return;
  renderedKey = 'end';
  if (stopTimer) stopTimer();
  screen.className = 'screen ended';
  const [first, second, third] = s.ranking;
  const step = (r, place) =>
    r
      ? h('div', { class: `step p${place}` },
          h('span.step-name', r.name),
          h('span.step-score.mono', `${fmtInt(r.score)} pts`),
          h('span.step-block.mono', String(place).padStart(2, '0')))
      : h('div');
  const sum = s.summary;
  screen.replaceChildren(
    h('h1.board-title', 'Podium'),
    h('div.podium', step(second, 2), step(first, 1), step(third, 3)),
    h('dl.kpis',
      h('div', h('dt', 'Joueurs'), h('dd.mono', fmtInt(sum.playerCount))),
      h('div', h('dt', 'Bonnes réponses'), h('dd.mono', pct(sum.accuracy))),
      h('div', h('dt', 'Taux de réponse'), h('dd.mono', pct(sum.answerRate))),
      h('div', h('dt', 'Temps moyen'), h('dd.mono', secs(sum.avgMs)))));
}

/* ---------- Controls ---------- */

const NEXT_LABEL = { lobby: 'Lancer le quiz', question: 'Afficher la correction', reveal: 'Voir le classement' };

function updateControls(s) {
  const last = s.qIndex + 1 >= s.total;
  nextBtn.hidden = s.state === 'ended';
  // With no per-question leaderboard, "reveal" leads straight to the next question (or the podium).
  const skipsLeaderboard = s.state === 'reveal' && s.showLeaderboard === false;
  nextBtn.textContent = s.state === 'leaderboard' || skipsLeaderboard ? (last ? 'Voir le podium' : 'Question suivante') : NEXT_LABEL[s.state] || '';
  nextBtn.disabled = busy || (s.state === 'lobby' && s.players.length === 0);
  $('#end').textContent = s.state === 'ended' ? 'Fermer la partie' : 'Terminer la partie';
  $('#hint').replaceChildren(
    s.state === 'lobby'
      ? (s.players.length ? 'Tout le monde est là ? Lancez le quiz.' : 'Le bouton s’active dès qu’un joueur arrive.')
      : s.state === 'ended'
        ? h('span', 'Résultats enregistrés. ', s.resultId ? h('a', { href: `/admin/results/${s.resultId}` }, 'Voir le rapport détaillé') : null)
        : h('span', h('kbd', 'Espace'), ' pour passer à l’étape suivante')
  );
  $('#h-title').textContent = s.title;
  $('#h-progress').textContent = s.qIndex >= 0 ? `Q${String(Math.min(s.qIndex + 1, s.total)).padStart(2, '0')}/${String(s.total).padStart(2, '0')}` : `${s.total} questions`;
  $('#h-connected').textContent = `${s.connectedCount} en ligne`;
}

nextBtn.addEventListener('click', () => act('next', { step: snap?.step }));
document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !['INPUT', 'TEXTAREA', 'BUTTON'].includes(e.target.tagName) && !nextBtn.hidden && !nextBtn.disabled) {
    e.preventDefault();
    nextBtn.click();
  }
});

$('#end').addEventListener('click', async () => {
  if (snap?.state === 'ended') {
    await act('close');
    location.href = '/admin';
  } else if (confirm('Terminer la partie maintenant ? Les résultats obtenus jusqu’ici seront enregistrés.')) {
    act('end');
  }
});

$('#fullscreen').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.();
});

/* ---------- Polling ---------- */

poller = poll(async () => {
  let s;
  try {
    s = await api(`/api/admin/games/${pin}`);
  } catch (e) {
    if (e.status === 404) {
      poller.stop();
      screen.className = 'screen';
      screen.replaceChildren(h('div.gone', h('h1', 'Partie introuvable'), h('p.muted', 'Elle a peut-être été fermée ou a expiré.'), h('a.btn', { href: '/admin' }, 'Retour au tableau de bord')));
      nextBtn.hidden = true;
      return;
    }
    throw e;
  }
  snap = s;
  $('#h-pulse').className = 'pulse';
  updateControls(s);
  backdrop(s);
  if (s.state === 'lobby') lobby(s);
  else if (s.state === 'question') question(s);
  else if (s.state === 'reveal') reveal(s);
  else if (s.state === 'leaderboard') leaderboard(s);
  else if (s.state === 'ended') {
    ended(s);
    return 5000;
  }
  return s.state === 'question' ? 1000 : 1500;
}, 1000, {
  onError: (e, n) => {
    $('#h-pulse').className = 'pulse warn';
    if (n === 3) toast(`Connexion instable : ${e.message}`);
  },
});
