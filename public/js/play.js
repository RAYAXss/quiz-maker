import { $, h, api, poll, countdown, LETTERS, fmtInt, ordinal, lengthClass, setBackdrop, toast } from '/js/common.js';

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

const sessionKey = (pin) => `qm_player_${pin}`;
let pin = null;
let me = null; // { id, token }
let poller = null;
let stopTimer = null;
let shownKey = null;
let knownStep = null; // step already on screen: the server answers « unchanged » cheaply
let lastBeat = 0;
let beatMs = 5000;
let lastState = 'lobby';

/* ---------- Join flow ---------- */

const fromUrl = location.pathname.match(/^\/j(?:oin)?\/(\d{6})/)?.[1] || new URLSearchParams(location.search).get('pin');

function showStep(which) {
  els.stepPin.hidden = which !== 'pin';
  els.stepName.hidden = which !== 'name';
  els.btn.textContent = which === 'pin' ? 'Continuer' : 'Rejoindre la partie';
}

async function checkPin(value) {
  els.error.textContent = '';
  if (!/^\d{6}$/.test(value)) {
    els.error.textContent = 'Le code contient 6 chiffres.';
    return false;
  }
  els.btn.disabled = true;
  try {
    const game = await api(`/api/games/${value}`);
    pin = value;
    els.quizTitle.textContent = game.title;
    showStep('name');
    els.name.value = localStorage.getItem('qm_name') || '';
    els.name.focus();
    if (!location.pathname.startsWith('/j/')) history.replaceState(null, '', `/j/${value}`);
    return true;
  } catch (e) {
    els.error.textContent = e.message;
    showStep('pin');
    els.pin.focus();
    return false;
  } finally {
    els.btn.disabled = false;
  }
}

async function join(name) {
  els.btn.disabled = true;
  els.error.textContent = '';
  try {
    me = await api(`/api/games/${pin}/join`, { method: 'POST', body: { name } });
    localStorage.setItem(sessionKey(pin), JSON.stringify(me));
    localStorage.setItem('qm_name', name);
    enterGame();
  } catch (e) {
    els.error.textContent = e.message;
  } finally {
    els.btn.disabled = false;
  }
}

function enterGame() {
  els.join.hidden = true;
  els.game.hidden = false;
  poller?.stop();
  poller = poll(refresh, 1000, {
    onError: (e, n) => {
      if (n >= 2) els.barScore.textContent = 'Reconnexion…';
    },
  });
}

function leave(view, title, text) {
  poller?.stop();
  localStorage.removeItem(sessionKey(pin));
  message(view, title, text, h('a.btn.secondary', { href: '/' }, 'Rejoindre une autre partie'));
}

let finalStats = null; // the end screen's figures, kept for the "session closed" screen

/** The host closed the session (or it expired): say so, and keep the player's final result. */
function sessionClosed() {
  poller?.stop();
  localStorage.removeItem(sessionKey(pin));
  render('ended',
    h('div.msg',
      h('p.lobby-tag', h('span.pulse.off', { 'aria-hidden': 'true' }), 'Session fermée'),
      h('h2', 'Merci d’avoir participé'),
      h('p', 'L’animateur a fermé la session. Vous pouvez fermer cette page.'),
      finalStats
        ? h('dl.final-stats',
            h('div', h('dt', 'Classement'), h('dd.mono', finalStats.rank ? ordinal(finalStats.rank) : '–')),
            h('div', h('dt', 'Score'), h('dd.mono', fmtInt(finalStats.score))),
            h('div', h('dt', 'Bonnes réponses'), h('dd.mono', `${finalStats.correct}/${finalStats.total}`)))
        : null,
      h('a.btn.secondary', { href: '/' }, 'Rejoindre une autre partie')));
}

els.pin.addEventListener('input', () => {
  els.pin.value = els.pin.value.replace(/\D/g, '').slice(0, 6);
});

els.form.addEventListener('submit', (e) => {
  e.preventDefault();
  if (els.stepName.hidden) checkPin(els.pin.value.trim());
  else join(els.name.value);
});

/* ---------- Rendering ---------- */

function render(view, ...children) {
  // The question image is the background of the answer screen only.
  setBackdrop(view === 'asking' ? currentImage : null);
  currentImage = null;
  if (stopTimer) stopTimer();
  stopTimer = null;
  els.stage.className = `stage ${view}`;
  els.stage.replaceChildren(...children.filter(Boolean));
}

function message(view, title, text, extra) {
  render(view, h('div.msg', h('h2', title), text ? h('p', text) : null, extra || null));
}

let currentImage = null;

// Picking an answer sends it right away; while the question is still open, tapping another
// answer changes it, no need to "validate" first — only the final choice counts.
function answerScreen(s) {
  currentImage = s.question.image || null;
  const noLimit = !s.question.time;
  const fill = h('span.timer-fill');
  const left = h('span.timer-left.mono');
  // Long answers do not fit a 2×2 grid on a phone: switch to a full-width list.
  const longest = Math.max(...s.question.choices.map((c) => [...c].length));
  const list = longest > 28 ? ' list' : '';
  const picked = s.answered !== null && s.answered !== undefined;
  const grid = h('div', { class: `answers n${s.question.choices.length}${list}${picked ? ' has-pick' : ''}` });
  const status = h('p.pick-status', { role: 'status', 'aria-live': 'polite' });
  if (picked) pickStatus(status, s.answered, 'saved');
  s.question.choices.forEach((text, i) => {
    grid.append(
      h('button', {
        class: `answer opt-${i}${s.answered === i ? ' picked' : ''}`,
        type: 'button',
        'aria-pressed': String(s.answered === i),
        onclick: () => send(s, i, grid, status),
      },
        h('span.letter', LETTERS[i]),
        h('span', { class: `answer-text ${lengthClass(text, 50, 90)}` }, text),
        h('span.pick-badge', { 'aria-hidden': 'true' }, '✓'))
    );
  });
  render('asking',
    h('p', { class: `q-text ${lengthClass(s.question.text, 90, 180)}` }, s.question.text),
    noLimit
      ? h('p.timer-row.unlimited', '∞ Pas de limite de temps')
      : h('div.timer-row', h('div.timer', { role: 'timer', 'aria-label': 'Temps restant' }, fill), left),
    grid,
    status);
  if (noLimit) return;
  const total = s.question.time * 1000;
  stopTimer = countdown(s.remainingMs, (ms) => {
    fill.style.transform = `scaleX(${ms / total})`;
    fill.classList.toggle('hurry', ms < 5000);
    left.textContent = String(Math.ceil(ms / 1000)).padStart(2, '0');
    // Time is up: the server closes the question; show it now rather than at the next change.
    if (ms <= 0) {
      const pickedIndex = [...grid.children].findIndex((b) => b.classList.contains('picked'));
      setTimeout(() => els.stage.contains(grid) && (pickedIndex >= 0 ? waitingAfterAnswer(pickedIndex) : message('waiting', 'Temps écoulé', 'Vous n’avez pas répondu à temps.')), 0);
    }
  });
}

/** Line under the answers saying which one is selected, and that it is already sent. */
function pickStatus(el, choice, phase) {
  el.className = `pick-status ${phase}`;
  el.replaceChildren(
    phase === 'sending' ? 'Envoi de la réponse ' : 'Réponse ',
    h('strong', { class: `opt-${choice}` }, LETTERS[choice]),
    phase === 'sending' ? '…' : ' enregistrée · touchez une autre réponse pour changer'
  );
}

let sendSeq = 0;
async function send(s, choice, grid, status) {
  grid.classList.add('has-pick');
  grid.querySelectorAll('.answer').forEach((b, i) => {
    const on = i === choice;
    b.setAttribute('aria-pressed', String(on));
    // Restart the "pop" animation even when re-tapping the same answer.
    b.classList.remove('picked');
    if (on) void b.offsetWidth;
    b.classList.toggle('picked', on);
  });
  navigator.vibrate?.(15);
  const seq = ++sendSeq;
  pickStatus(status, choice, 'sending');
  try {
    await api(`/api/games/${pin}/answer`, { method: 'POST', body: { ...me, qIndex: s.qIndex, choice } });
    if (seq === sendSeq) pickStatus(status, choice, 'saved'); // a later tap supersedes this one
  } catch (e) {
    toast(e.message);
    poller?.now();
  }
}

function waitingAfterAnswer(choice) {
  render('waiting',
    h('div.msg',
      h('span', { class: `letter big-letter opt-${choice}` }, LETTERS[choice]),
      h('h2', 'Réponse verrouillée'),
      h('p', 'En attente des autres joueurs.')));
}

function resultScreen(s) {
  const r = s.result;
  const title = !r.answered ? 'Pas de réponse' : r.correct ? 'Bonne réponse' : 'Mauvaise réponse';
  render(r.correct ? 'good' : 'bad',
    h('div.msg',
      h('p.result-kicker.mono', r.correct ? `+${fmtInt(r.points)} pts` : '+0 pt'),
      h('h2.result-title', title),
      !r.correct ? h('p', 'La bonne réponse : ', h('strong', `${LETTERS[r.correctIndex]}, ${r.correctText}`)) : null,
      r.correct && r.streak > 1 ? h('p.streak', `Série de ${r.streak} bonnes réponses`) : null,
      s.rank ? h('p.rank', 'Classement : ', h('strong.mono', `${ordinal(s.rank)}/${s.playerCount}`)) : null));
}

function endScreen(s) {
  const podium = s.rank && s.rank <= 3;
  render(podium ? 'good' : 'ended',
    h('div.msg',
      h('p.final-rank.mono', s.rank ? ordinal(s.rank) : '–'),
      h('h2', podium ? 'Sur le podium' : 'Partie terminée'),
      h('dl.final-stats',
        h('div', h('dt', 'Score'), h('dd.mono', fmtInt(s.score))),
        h('div', h('dt', 'Bonnes réponses'), h('dd.mono', `${s.correct}/${s.total}`)),
        h('div', h('dt', 'Joueurs'), h('dd.mono', fmtInt(s.playerCount)))),
      h('a.btn.secondary', { href: '/' }, 'Rejoindre une autre partie')));
}

async function refresh() {
  let s;
  try {
    const beat = Date.now() - lastBeat >= beatMs;
    const qs = new URLSearchParams({ id: me.id, token: me.token, beat: beat ? '1' : '0' });
    if (knownStep !== null) qs.set('since', knownStep);
    s = await api(`/api/games/${pin}/me?${qs}`);
    if (beat) lastBeat = Date.now();
  } catch (e) {
    if (e.status === 403) return leave('ended', 'Vous avez été retiré', 'L’animateur vous a retiré de cette partie.');
    if (e.status === 410) return sessionClosed();
    throw e;
  }

  // Poll less during the correction (the leaderboard that follows changes nothing on the phone) and in the lobby.
  // After the end, a slow check is enough: it only waits for the host to close the session.
  const pace = (state) => (state === 'ended' ? 5000 : state === 'reveal' ? 2000 : state === 'lobby' ? 1500 : 1000);
  if (s.unchanged) return pace(lastState);
  lastState = s.state;
  knownStep = s.step;
  beatMs = s.beatMs || beatMs;

  els.barName.textContent = s.name;
  els.barScore.textContent = `${fmtInt(s.score)} pts`;
  els.barProgress.textContent = s.qIndex >= 0 ? `Q${String(s.qIndex + 1).padStart(2, '0')}/${String(s.total).padStart(2, '0')}` : '';

  // The result stays on screen from the correction through the leaderboard.
  const key = s.state === 'reveal' || s.state === 'leaderboard'
    ? `result:${s.qIndex}`
    : `${s.state}:${s.qIndex}:${s.state === 'question' ? `${s.answered !== null}${s.remainingMs !== null && s.remainingMs <= 0}` : ''}`;
  if (key === shownKey) return pace(s.state);
  shownKey = key;

  switch (s.state) {
    case 'lobby':
      render('lobby',
        h('div.msg',
          h('p.lobby-tag', h('span.pulse', { 'aria-hidden': 'true' }), 'Connecté'),
          h('p.lobby-name', s.name),
          h('h2', 'Vous êtes dans la partie'),
          h('p', 'Gardez un œil sur l’écran principal : le quiz commence bientôt.')));
      break;
    case 'question':
      // While the question is open, keep showing the answers so the player can change their pick.
      if (s.remainingMs !== null && s.remainingMs <= 0) {
        if (s.answered !== null) waitingAfterAnswer(s.answered);
        else message('waiting', 'Temps écoulé', 'Vous n’avez pas répondu à temps.');
      } else {
        answerScreen(s);
      }
      break;
    case 'reveal':
    case 'leaderboard':
      resultScreen(s);
      break;
    case 'ended':
      finalStats = { rank: s.rank, score: s.score, correct: s.correct, total: s.total };
      endScreen(s);
      break;
  }
  return pace(s.state);
}

/* ---------- Boot ---------- */

(async () => {
  if (!fromUrl) {
    els.pin.focus();
    return;
  }
  els.pin.value = fromUrl;
  const saved = JSON.parse(localStorage.getItem(sessionKey(fromUrl)) || 'null');
  if (saved) {
    // Coming back (reload, phone went to sleep): resume without asking again.
    pin = fromUrl;
    me = saved;
    message('lobby', 'Reconnexion…');
    enterGame();
    return;
  }
  await checkPin(fromUrl);
})();
