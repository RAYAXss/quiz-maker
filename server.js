'use strict';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const { Game, makePin } = require('./lib/game');
const { createStores } = require('./lib/store');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const GAME_TTL_MS = 6 * 60 * 60 * 1000;

if (!process.env.ADMIN_PASSWORD) {
  console.warn('⚠  ADMIN_PASSWORD non défini : le mot de passe admin est « admin ».');
}

const store = createStores(DATA_DIR);
const games = new Map(); // pin -> { game, timer, hostSockets:Set }

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

/* ---------- Admin auth (cookie session, in memory) ---------- */

const sessions = new Set();
const COOKIE = 'qm_admin';

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isAdmin(cookieHeader) {
  const token = parseCookies(cookieHeader)[COOKIE];
  return Boolean(token && sessions.has(token));
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function requireAdmin(req, res, next) {
  if (isAdmin(req.headers.cookie)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Connexion admin requise.' });
  return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
}

app.post('/api/login', (req, res) => {
  if (!safeEqual(req.body?.password ?? '', ADMIN_PASSWORD)) {
    return res.status(401).json({ error: 'Mot de passe incorrect.' });
  }
  const token = crypto.randomBytes(24).toString('base64url');
  sessions.add(token);
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200${secure}`);
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  sessions.delete(parseCookies(req.headers.cookie)[COOKIE]);
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

/* ---------- Pages ---------- */

const page = (name) => path.join(__dirname, 'public', `${name}.html`);
app.get('/', (req, res) => res.sendFile(page('index')));
app.get('/login', (req, res) => res.sendFile(page('login')));
app.get(['/join/:pin', '/j/:pin'], (req, res) => res.sendFile(page('index')));
app.get('/admin', requireAdmin, (req, res) => res.sendFile(page('admin')));
app.get('/admin/quiz/:id', requireAdmin, (req, res) => res.sendFile(page('editor')));
app.get('/admin/results/:id', requireAdmin, (req, res) => res.sendFile(page('report')));
app.get('/host/:pin', requireAdmin, (req, res) => res.sendFile(page('host')));

app.use('/fonts/bricolage', express.static(
  path.join(__dirname, 'node_modules/@fontsource-variable/bricolage-grotesque/files'),
  { maxAge: '30d', immutable: true }
));
app.use('/fonts/atkinson', express.static(
  path.join(__dirname, 'node_modules/@fontsource/atkinson-hyperlegible/files'),
  { maxAge: '30d', immutable: true }
));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

/* ---------- Public API ---------- */

function joinUrl(req, pin) {
  const base = PUBLIC_URL || `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
  return `${base}/j/${pin}`;
}

app.get('/api/games/:pin', (req, res) => {
  const entry = games.get(req.params.pin);
  if (!entry || entry.game.state === 'ended') {
    return res.status(404).json({ error: 'Aucune partie en cours avec ce code.' });
  }
  res.json({ pin: entry.game.pin, title: entry.game.quiz.title, state: entry.game.state });
});

/* ---------- Admin API ---------- */

const admin = express.Router();
admin.use(requireAdmin);

admin.get('/quizzes', (req, res) => {
  res.json(store.listQuizzes().map(({ questions, ...q }) => ({ ...q, questionCount: questions.length })));
});
admin.get('/quizzes/:id', (req, res) => {
  const quiz = store.getQuiz(req.params.id);
  return quiz ? res.json(quiz) : res.status(404).json({ error: 'Quiz introuvable.' });
});
admin.post('/quizzes', (req, res) => {
  try {
    res.status(201).json(store.saveQuiz(null, req.body));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
admin.put('/quizzes/:id', (req, res) => {
  if (!store.getQuiz(req.params.id)) return res.status(404).json({ error: 'Quiz introuvable.' });
  try {
    res.json(store.saveQuiz(req.params.id, req.body));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
admin.delete('/quizzes/:id', (req, res) => {
  store.deleteQuiz(req.params.id);
  res.json({ ok: true });
});

admin.post('/games', (req, res) => {
  const quiz = store.getQuiz(req.body?.quizId);
  if (!quiz) return res.status(404).json({ error: 'Quiz introuvable.' });
  const pin = makePin(games);
  // Snapshot the quiz so edits during a game do not change it.
  const game = new Game({ pin, quiz: JSON.parse(JSON.stringify(quiz)) });
  games.set(pin, { game, timer: null });
  broadcastAdmin();
  res.status(201).json({ pin });
});

admin.get('/games/:pin/qr.svg', async (req, res) => {
  if (!games.has(req.params.pin)) return res.status(404).end();
  const svg = await QRCode.toString(joinUrl(req, req.params.pin), {
    type: 'svg',
    margin: 1,
    errorCorrectionLevel: 'M',
    color: { dark: '#14183A', light: '#FFFFFF' },
  });
  res.type('image/svg+xml').send(svg);
});

admin.get('/games/:pin/link', (req, res) => {
  if (!games.has(req.params.pin)) return res.status(404).json({ error: 'Partie introuvable.' });
  res.json({ url: joinUrl(req, req.params.pin) });
});

admin.get('/overview', (req, res) => res.json(overview()));

admin.get('/results', (req, res) => {
  res.json(store.listResults().map(({ questions, players, ...r }) => r));
});
admin.get('/results/:id', (req, res) => {
  const r = store.getResult(req.params.id);
  return r ? res.json(r) : res.status(404).json({ error: 'Résultat introuvable.' });
});
admin.delete('/results/:id', (req, res) => {
  store.deleteResult(req.params.id);
  res.json({ ok: true });
});
admin.get('/results/:id/csv', (req, res) => {
  const r = store.getResult(req.params.id);
  if (!r) return res.status(404).end();
  const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const lines = [
    ['Rang', 'Pseudo', 'Score', 'Bonnes réponses', 'Réponses', 'Précision %', 'Temps moyen (s)'].map(esc).join(';'),
    ...r.players.map((p) =>
      [p.rank, p.name, p.score, p.correct, p.answered, Math.round(p.accuracy * 100), (p.avgMs / 1000).toFixed(1)]
        .map(esc)
        .join(';')
    ),
  ];
  const name = r.quizTitle.replace(/[^\w-]+/g, '_').slice(0, 40) || 'resultats';
  res.setHeader('Content-Disposition', `attachment; filename="${name}-${r.pin}.csv"`);
  res.type('text/csv; charset=utf-8').send('﻿' + lines.join('\r\n'));
});

app.use('/api/admin', admin);

/* ---------- Live game orchestration ---------- */

function overview() {
  const live = [...games.values()].map(({ game }) => {
    const s = game.summary();
    return {
      pin: game.pin,
      quizTitle: game.quiz.title,
      state: game.state,
      qIndex: game.qIndex,
      total: game.total,
      createdAt: game.createdAt,
      playerCount: s.playerCount,
      connectedCount: s.connectedCount,
      peakConnected: s.peakConnected,
      answered: game.state === 'question' ? game.answeredCount() : null,
      accuracy: s.accuracy,
      players: s.players.map((p) => ({ name: p.name, score: p.score, connected: p.connected, correct: p.correct, answered: p.answered })),
    };
  });
  const results = store.listResults();
  return {
    live,
    totals: {
      liveGames: live.filter((g) => g.state !== 'ended').length,
      connectedNow: live.reduce((n, g) => n + g.connectedCount, 0),
      quizzes: store.listQuizzes().length,
      gamesPlayed: results.length,
      playersAllTime: results.reduce((n, r) => n + r.playerCount, 0),
      avgAccuracy: results.length ? results.reduce((n, r) => n + r.accuracy, 0) / results.length : 0,
    },
  };
}

let adminTick = null;
function broadcastAdmin() {
  // Coalesce bursts (many players answering at once) into one update.
  if (adminTick) return;
  adminTick = setTimeout(() => {
    adminTick = null;
    io.to('admin').emit('admin:overview', overview());
  }, 250);
}

function hostSnapshot(game) {
  const q = game.question;
  const snap = {
    pin: game.pin,
    title: game.quiz.title,
    state: game.state,
    qIndex: game.qIndex,
    total: game.total,
    players: [...game.players.values()].map((p) => ({ id: p.id, name: p.name, connected: p.connected, score: p.score })),
    connectedCount: game.connectedPlayers().length,
  };
  if (q && game.state !== 'lobby') {
    snap.question = { text: q.text, choices: q.choices, time: q.time };
    snap.remainingMs = game.remainingMs();
    snap.answered = game.answeredCount();
  }
  if (game.state === 'reveal' || game.state === 'leaderboard') {
    snap.stats = game.questionStats(game.qIndex);
  }
  if (game.state === 'leaderboard' || game.state === 'ended') {
    snap.ranking = game.ranking().slice(0, 10);
  }
  if (game.state === 'ended') snap.summary = game.summary();
  return snap;
}

function pushHost(game) {
  io.to(`host:${game.pin}`).emit('host:state', hostSnapshot(game));
  broadcastAdmin();
}

function playerView(game, player) {
  const base = { state: game.state, qIndex: game.qIndex, total: game.total, title: game.quiz.title, name: player.name, score: player.score };
  const q = game.question;
  if (game.state === 'question') {
    return { ...base, question: { text: q.text, choices: q.choices }, remainingMs: game.remainingMs(), answered: game.question && player.answers[game.qIndex] ? player.answers[game.qIndex].choice : null };
  }
  if (game.state === 'reveal' || game.state === 'leaderboard') {
    const a = player.answers[game.qIndex];
    return {
      ...base,
      result: { answered: Boolean(a), correct: Boolean(a?.correct), points: a?.points || 0, correctIndex: q.correct, correctText: q.choices[q.correct], streak: player.streak },
      rank: game.rankOf(player.id),
      playerCount: game.players.size,
    };
  }
  if (game.state === 'ended') {
    const s = game.playerStats(player);
    return { ...base, rank: game.rankOf(player.id), playerCount: game.players.size, correct: s.correct, answered: s.answered };
  }
  return base;
}

function pushPlayers(game) {
  for (const p of game.players.values()) {
    io.to(`player:${p.id}`).emit('player:state', playerView(game, p));
  }
}

function sync(game) {
  pushHost(game);
  pushPlayers(game);
}

function clearTimer(entry) {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
}

function revealNow(entry) {
  clearTimer(entry);
  if (entry.game.reveal()) sync(entry.game);
}

function finish(entry) {
  clearTimer(entry);
  entry.game.end();
  if (entry.game.startedAt && !entry.saved) {
    store.addResult(entry.game.summary());
    entry.saved = true;
  }
  sync(entry.game);
}

function advance(entry) {
  const { game } = entry;
  if (game.state === 'question') return revealNow(entry);
  if (game.state === 'reveal') {
    game.showLeaderboard();
    return sync(game);
  }
  if (game.state === 'lobby' || game.state === 'leaderboard') {
    if (!game.nextQuestion()) return finish(entry);
    clearTimer(entry);
    entry.timer = setTimeout(() => revealNow(entry), game.timeLimitMs() + 300);
    return sync(game);
  }
}

// Drop stale games.
setInterval(() => {
  const cutoff = Date.now() - GAME_TTL_MS;
  for (const [pin, entry] of games) {
    if (entry.game.createdAt < cutoff) {
      clearTimer(entry);
      io.to(`game:${pin}`).emit('game:closed');
      games.delete(pin);
    }
  }
  broadcastAdmin();
}, 10 * 60 * 1000).unref();

/* ---------- Sockets ---------- */

io.on('connection', (socket) => {
  const admin = isAdmin(socket.handshake.headers.cookie);
  let me = null; // { pin, playerId }

  socket.on('admin:subscribe', () => {
    if (!admin) return;
    socket.join('admin');
    socket.emit('admin:overview', overview());
  });

  socket.on('host:attach', ({ pin } = {}, ack) => {
    const entry = games.get(String(pin));
    if (!admin) return ack?.({ error: 'Connexion admin requise.' });
    if (!entry) return ack?.({ error: 'Partie introuvable. Elle a peut-être expiré.' });
    socket.join(`host:${pin}`);
    ack?.({ ok: true });
    socket.emit('host:state', hostSnapshot(entry.game));
  });

  const hostAction = (fn) => ({ pin, ...rest } = {}, ack) => {
    const entry = games.get(String(pin));
    if (!admin || !entry) return ack?.({ error: 'Action impossible.' });
    fn(entry, rest);
    ack?.({ ok: true });
  };

  socket.on('host:next', hostAction((entry) => {
    if (entry.game.state === 'lobby' && entry.game.players.size === 0) return;
    advance(entry);
  }));
  socket.on('host:end', hostAction((entry) => finish(entry)));
  socket.on('host:close', hostAction((entry) => {
    if (entry.game.state !== 'ended') finish(entry);
    io.to(`game:${entry.game.pin}`).emit('game:closed');
    games.delete(entry.game.pin);
    broadcastAdmin();
  }));
  socket.on('host:kick', hostAction((entry, { playerId }) => {
    if (entry.game.kick(playerId)) {
      io.to(`player:${playerId}`).emit('player:kicked');
      io.in(`player:${playerId}`).socketsLeave(`game:${entry.game.pin}`);
      sync(entry.game);
    }
  }));

  socket.on('player:join', ({ pin, name, token } = {}, ack) => {
    if (typeof ack !== 'function') return;
    const entry = games.get(String(pin || '').trim());
    if (!entry) return ack({ error: 'Aucune partie en cours avec ce code.' });
    const result = entry.game.join(name, token);
    if (result.error) return ack({ error: result.error });
    const { player } = result;
    me = { pin: entry.game.pin, playerId: player.id };
    socket.join([`game:${entry.game.pin}`, `player:${player.id}`]);
    ack({ ok: true, token: player.token, pin: entry.game.pin });
    socket.emit('player:state', playerView(entry.game, player));
    pushHost(entry.game);
  });

  socket.on('player:answer', ({ choice } = {}, ack) => {
    const entry = me && games.get(me.pin);
    if (!entry) return ack?.({ error: 'Vous ne participez à aucune partie.' });
    const r = entry.game.answer(me.playerId, Number(choice));
    ack?.(r);
    if (r.error) return;
    if (entry.game.allAnswered()) return revealNow(entry);
    pushHost(entry.game);
  });

  socket.on('player:leave', () => {
    const entry = me && games.get(me.pin);
    if (entry) {
      entry.game.kick(me.playerId);
      pushHost(entry.game);
    }
    me = null;
  });

  socket.on('disconnect', () => {
    const entry = me && games.get(me.pin);
    if (!entry) return;
    // Another tab may still hold this player.
    const stillHere = io.sockets.adapter.rooms.get(`player:${me.playerId}`)?.size;
    if (!stillHere) entry.game.disconnect(me.playerId);
    pushHost(entry.game);
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Quiz prêt sur http://localhost:${PORT}  (admin : /admin)`);
  });
}

module.exports = { app, server, io, games };
