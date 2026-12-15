import { $, h, api, poll, toast, pct, secs, fmtInt, fmtDate, plural, STATE_LABEL } from '/js/common.js';

/* ---------- Live overview ---------- */

const openDetails = new Set(); // keep player lists open across refreshes

function renderStats(t) {
  const items = [
    ['Joueurs connectés', fmtInt(t.connectedNow), 'live'],
    ['Parties en cours', fmtInt(t.liveGames), ''],
    ['Parties jouées', fmtInt(t.gamesPlayed), ''],
    ['Participants au total', fmtInt(t.playersAllTime), ''],
    ['Bonnes réponses (moy.)', t.gamesPlayed ? pct(t.avgAccuracy) : '–', ''],
  ];
  $('#stats').replaceChildren(
    ...items.map(([label, value, cls]) => h('div.stat', { class: `stat ${cls}` }, h('dt', label), h('dd', value)))
  );
}

function playersTable(players) {
  if (!players.length) return h('p.muted', { style: { margin: '0.5rem 0 0' } }, 'Personne pour l’instant.');
  return h('div.table-wrap',
    h('table',
      h('thead', h('tr', h('th', 'Joueur'), h('th.n', 'Score'), h('th.n', 'Bonnes réponses'))),
      h('tbody', players.map((p) =>
        h('tr',
          h('td', h('span', { class: p.connected ? 'pulse' : 'pulse off', title: p.connected ? 'En ligne' : 'Hors ligne', style: { marginRight: '0.6em' } }), p.name),
          h('td.n.mono', fmtInt(p.score)),
          h('td.n.mono', `${p.correct}/${p.answered}`))
      )))
  );
}

function renderLive(games) {
  const root = $('#live');
  if (!games.length) {
    root.replaceChildren(h('div.panel.empty', h('p', 'Aucune partie en cours. Lancez un quiz depuis la liste ci-dessous : les joueurs apparaîtront ici en temps réel.')));
    return;
  }
  root.replaceChildren(
    ...games.map((g) => {
      const progress = g.qIndex >= 0 ? `Question ${g.qIndex + 1} sur ${g.total}` : `${g.total} questions`;
      const answeredLine = g.answered !== null
        ? h('span', 'Réponses : ', h('strong', `${g.answered}/${g.connectedCount}`))
        : null;
      const details = h('details.players', {
        open: openDetails.has(g.pin),
        ontoggle: (e) => (e.target.open ? openDetails.add(g.pin) : openDetails.delete(g.pin)),
      }, h('summary', `Voir les ${plural(g.playerCount, 'joueur', 'joueurs')}`), playersTable(g.players));

      return h('article.panel.live-game',
        h('div.live-head',
          h('span.live-pin', { 'aria-label': `Code ${g.pin}` }, g.pin),
          h('span.live-title', g.quizTitle),
          h('span', { class: `badge ${g.state}` }, STATE_LABEL[g.state]),
          h('a.btn.small', { href: `/host/${g.pin}` }, 'Ouvrir l’écran de jeu')),
        h('p.live-figures',
          h('span', 'Connectés : ', h('strong', `${g.connectedCount}/${g.playerCount}`)),
          h('span', 'Pic : ', h('strong', fmtInt(g.peakConnected))),
          h('span', progress),
          answeredLine,
          g.closedQuestions > 0 ? h('span', 'Bonnes réponses : ', h('strong', pct(g.accuracy))) : null),
        h('div.meter', { role: 'progressbar', 'aria-label': 'Avancement', 'aria-valuemin': 0, 'aria-valuemax': g.total, 'aria-valuenow': g.qIndex + 1 },
          h('span', { style: { width: `${g.state === 'ended' ? 100 : ((g.qIndex + 1) / g.total) * 100}%` } })),
        details);
    })
  );
}

let gamesPlayed = null;
poll(async () => {
  const o = await api('/api/admin/overview');
  $('#live-status').replaceChildren(h('span.pulse', { 'aria-hidden': 'true' }), ' Actualisé en continu');
  renderStats(o.totals);
  renderLive(o.live);
  if (gamesPlayed !== null && gamesPlayed !== o.totals.gamesPlayed) loadHistory();
  gamesPlayed = o.totals.gamesPlayed;
  return 5000;
}, 5000, {
  onError: (e) => $('#live-status').replaceChildren(h('span.pulse.warn', { 'aria-hidden': 'true' }), ` ${e.message}`),
});

api('/api/admin/session').then((s) => {
  if (s.defaultPassword) {
    $('#notice').hidden = false;
    $('#notice').replaceChildren(h('strong', 'Mot de passe par défaut. '), 'Définissez la variable ADMIN_PASSWORD (sur Vercel : Settings → Environment Variables) puis redéployez.');
  }
}).catch(() => {});

/* ---------- Quizzes ---------- */

async function launch(quiz) {
  try {
    const { pin } = await api('/api/admin/games', { method: 'POST', body: { quizId: quiz.id } });
    location.href = `/host/${pin}`;
  } catch (e) {
    toast(e.message);
  }
}

async function remove(quiz) {
  if (!confirm(`Supprimer « ${quiz.title} » ? Les résultats déjà enregistrés sont conservés.`)) return;
  await api(`/api/admin/quizzes/${quiz.id}`, { method: 'DELETE' });
  toast('Quiz supprimé');
  loadQuizzes();
}

async function loadQuizzes() {
  const list = await api('/api/admin/quizzes');
  const root = $('#quizzes');
  if (!list.length) {
    root.replaceChildren(h('div.empty', h('p', 'Vous n’avez pas encore de quiz.'), h('a.btn', { href: '/admin/quiz/new' }, 'Créer mon premier quiz')));
    return;
  }
  root.replaceChildren(
    h('div.table-wrap',
      h('table',
        h('thead', h('tr', h('th', 'Quiz'), h('th.n', 'Questions'), h('th', 'Modifié le'), h('th', h('span.sr-only', 'Actions')))),
        h('tbody', list.map((q) =>
          h('tr',
            h('td.title-cell', q.title, q.description ? h('small', q.description) : null),
            h('td.n', q.questionCount),
            h('td', fmtDate(q.updatedAt)),
            h('td.actions',
              h('button.btn.small', { type: 'button', onclick: () => launch(q) }, 'Lancer'),
              h('a.btn.small.secondary', { href: `/admin/quiz/${q.id}` }, 'Modifier'),
              h('button.btn.small.danger', { type: 'button', onclick: () => remove(q) }, 'Supprimer')))
        ))))
  );
}

/* ---------- History ---------- */

async function loadHistory() {
  const list = await api('/api/admin/results');
  const root = $('#history');
  if (!list.length) {
    root.replaceChildren(h('div.empty', h('p', 'Les résultats de chaque partie s’enregistrent ici à la fin du quiz.')));
    return;
  }
  root.replaceChildren(
    h('div.table-wrap',
      h('table',
        h('thead', h('tr', h('th', 'Date'), h('th', 'Quiz'), h('th.n', 'Joueurs'), h('th.n', 'Bonnes réponses'), h('th.n', 'Taux de réponse'), h('th.n', 'Temps moyen'), h('th', h('span.sr-only', 'Actions')))),
        h('tbody', list.map((r) =>
          h('tr',
            h('td', fmtDate(r.endedAt || r.createdAt)),
            h('td.title-cell', r.quizTitle),
            h('td.n', fmtInt(r.playerCount)),
            h('td.n', h('span.bar', h('span', { style: { width: pct(r.accuracy).replace(' ', '') } })), pct(r.accuracy)),
            h('td.n', pct(r.answerRate)),
            h('td.n', secs(r.avgMs)),
            h('td.actions', h('a.btn.small.secondary', { href: `/admin/results/${r.id}` }, 'Voir le détail')))
        ))))
  );
}

$('#logout').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' });
  location.href = '/login';
});

loadQuizzes().catch((e) => toast(e.message));
loadHistory().catch((e) => toast(e.message));
