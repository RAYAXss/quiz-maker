import { io } from '/socket.io/socket.io.esm.min.js';
import { $, h, api, countdown, LETTERS, fmtInt, ordinal } from '/js/common.js';

const els = {
  join: $('#view-join'),
  game: $('#view-game'),
  form: $('#join-form'),
  pin: $('#pin'),
  name: $('#name'),
  stepPin: $('#step-pin'),
  stepName: $('#step-name'),
  quizTitle: $('#join-quiz'),
  error: $('#join-error'),
  btn: $('#join-btn'),
  stage: $('#stage'),
  barName: $('#bar-name'),
  barProgress: $('#bar-progress'),
  barScore: $('#bar-score'),
};

const tokenKey = (pin) => `qm_token_${pin}`;
let pin = null;
let stopTimer = null;
let lastState = null;
let joinedOnce = false;
const socket = io({ autoConnect: false });

/* ---------- Join flow ---------- */

const fromUrl = location.pathname.match(/^\/j(?:oin)?\/(\d{6})/)?.[1] || new URLSearchParams(location.search).get('pin');

async function checkPin(value) {
  els.error.textContent = '';
  if (!/^\d{6}$/.test(value)) {
    els.error.textContent = 'Le code contient 6 chiffres.';
    return false;
  }
  try {
    const game = await api(`/api/games/${value}`);
    pin = value;
    els.quizTitle.textContent = game.title;
    els.stepPin.hidden = true;
    els.stepName.hidden = false;
    els.btn.textContent = 'Rejoindre la partie';
    els.name.value = localStorage.getItem('qm_name') || '';
    els.name.focus();
    if (history.replaceState && !location.pathname.startsWith('/j/')) history.replaceState(null, '', `/j/${value}`);
    return true;
  } catch (e) {
    els.error.textContent = e.message;
    els.stepPin.hidden = false;
    els.stepName.hidden = true;
    els.btn.textContent = 'Continuer';
    els.pin.focus();
    return false;
  }
}

function join(name, token) {
  els.btn.disabled = true;
  if (!socket.connected) socket.connect();
  socket.emit('player:join', { pin, name, token }, (res) => {
    els.btn.disabled = false;
    if (res.error) {
      if (token) localStorage.removeItem(tokenKey(pin));
      els.join.hidden = false;
      els.game.hidden = true;
      els.error.textContent = res.error;
      return;
    }
    joinedOnce = true;
    localStorage.setItem(tokenKey(pin), res.token);
    if (name) localStorage.setItem('qm_name', name);
    els.join.hidden = true;
    els.game.hidden = false;
  });
}

els.pin.addEventListener('input', () => {
  els.pin.value = els.pin.value.replace(/\D/g, '').slice(0, 6);
});

els.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pin || !els.stepPin.hidden) {
    await checkPin(els.pin.value.trim());
    return;
  }
  join(els.name.value);
});

// Re-attach after a network drop: the token resumes the same player.
socket.on('connect', () => {
  const token = pin && localStorage.getItem(tokenKey(pin));
  if (token && joinedOnce) join(null, token);
});

/* ---------- Rendering ---------- */

function render(view, ...children) {
  if (stopTimer) stopTimer();
  stopTimer = null;
  els.stage.className = `stage ${view}`;
  els.stage.replaceChildren(...children);
}

function message(view, title, text) {
  render(view, h('div.msg', h('h2', title), text ? h('p', text) : null));
}

function answerScreen(s) {
  const timer = h('div.timer', { role: 'timer', 'aria-label': 'Temps restant' }, h('span.timer-fill'));
  const left = h('span.timer-left.num');
  const grid = h('div.answers', { class: `answers n${s.question.choices.length}` });
  s.question.choices.forEach((text, i) => {
    grid.append(
      h('button.answer', {
        class: `answer opt-${i}`,
        type: 'button',
        onclick: () => send(i, grid),
      }, h('span.letter', LETTERS[i]), h('span.answer-text', text))
    );
  });
  render('asking', h('p.q-text', s.question.text), h('div.timer-row', timer, left), grid);
  const fill = timer.firstChild;
  const total = s.remainingMs;
  stopTimer = countdown(s.remainingMs, (ms) => {
    fill.style.transform = `scaleX(${total ? ms / total : 0})`;
    left.textContent = Math.ceil(ms / 1000);
  });
}

function send(choice, grid) {
  grid.querySelectorAll('button').forEach((b) => (b.disabled = true));
  socket.emit('player:answer', { choice }, (res) => {
    if (res?.error) {
      message('waiting', 'Trop tard', res.error);
      return;
    }
    waitingAfterAnswer(choice);
  });
}

function waitingAfterAnswer(choice) {
  render(
    'waiting',
    h('div.msg',
      h('span.letter.big-letter', { class: `letter big-letter opt-${choice}` }, LETTERS[choice]),
      h('h2', 'Réponse envoyée'),
      h('p', 'On attend les autres joueurs.'))
  );
}

function resultScreen(s) {
  const r = s.result;
  const title = !r.answered ? 'Pas de réponse' : r.correct ? 'Bonne réponse' : 'Raté';
  const view = r.correct ? 'good' : 'bad';
  render(
    view,
    h('div.msg',
      h('h2.result-title', title),
      r.correct ? h('p.points.num', `+${fmtInt(r.points)}`) : h('p', 'La bonne réponse était ', h('strong', `${LETTERS[r.correctIndex]}, ${r.correctText}`)),
      r.correct && r.streak > 1 ? h('p.streak', `${r.streak} bonnes réponses d’affilée`) : null,
      h('p.rank.num', `${ordinal(s.rank)} sur ${s.playerCount}`))
  );
}

function endScreen(s) {
  const podium = s.rank <= 3;
  render(
    podium ? 'good' : 'ended',
    h('div.msg',
      h('p.final-rank.num', ordinal(s.rank)),
      h('h2', podium ? 'Sur le podium !' : 'Partie terminée'),
      h('p.num', `${fmtInt(s.score)} points, ${s.correct} bonne${s.correct > 1 ? 's' : ''} réponse${s.correct > 1 ? 's' : ''} sur ${s.total}`),
      h('a.btn.secondary', { href: '/' }, 'Rejoindre une autre partie'))
  );
}

socket.on('player:state', (s) => {
  els.barName.textContent = s.name;
  els.barScore.textContent = `${fmtInt(s.score)} pts`;
  els.barProgress.textContent = s.qIndex >= 0 ? `Question ${s.qIndex + 1}/${s.total}` : s.title;

  const key = `${s.state}:${s.qIndex}`;
  const sameQuestion = lastState === key;
  lastState = key;

  switch (s.state) {
    case 'lobby':
      render('lobby', h('div.msg', h('p.lobby-name', s.name), h('h2', 'Vous êtes dans la partie'), h('p', 'Gardez un œil sur l’écran principal : le quiz commence bientôt.')));
      break;
    case 'question':
      if (s.answered !== null) waitingAfterAnswer(s.answered);
      else if (!sameQuestion || els.stage.classList.contains('lobby')) answerScreen(s);
      break;
    case 'reveal':
      resultScreen(s);
      break;
    case 'leaderboard':
      if (!sameQuestion) resultScreen(s);
      break;
    case 'ended':
      localStorage.removeItem(tokenKey(pin));
      endScreen(s);
      break;
  }
});

socket.on('player:kicked', () => {
  localStorage.removeItem(tokenKey(pin));
  message('ended', 'Vous avez été retiré de la partie', 'L’animateur vous a retiré. Vous pouvez rejoindre une autre partie.');
  socket.disconnect();
});

socket.on('game:closed', () => {
  localStorage.removeItem(tokenKey(pin));
  if (!lastState?.startsWith('ended')) message('ended', 'Partie fermée', 'L’animateur a fermé cette partie.');
  socket.disconnect();
});

socket.on('disconnect', (reason) => {
  if (reason !== 'io client disconnect' && !els.game.hidden) {
    els.barScore.textContent = 'Reconnexion…';
  }
});

/* ---------- Boot ---------- */

(async () => {
  if (fromUrl) {
    els.pin.value = fromUrl;
    const ok = await checkPin(fromUrl);
    const token = ok && localStorage.getItem(tokenKey(fromUrl));
    if (token) {
      els.join.hidden = true;
      els.game.hidden = false;
      message('lobby', 'Reconnexion…');
      join(null, token);
    }
  } else {
    els.pin.focus();
  }
})();
