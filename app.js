'use strict';

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const { createKV, KvError } = require('./lib/kv');
const { createStore } = require('./lib/store');
const { createGames, GameError } = require('./lib/games');

/**
 * The HTTP API. Stateless: every request reads and writes the key-value store,
 * so it runs the same on one local server or on many Vercel function instances.
 */
function createApp({ kv = createKV({ file: process.env.DATA_FILE || path.join(__dirname, 'data', 'kv.json') }) } = {}) {
  const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
  const SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update(`quiz:${ADMIN_PASSWORD}`).digest('hex');
  const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
  const store = createStore(kv);
  const games = createGames(kv, store);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use('/api', express.json({ limit: '2mb' }), (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  /* ---------- Admin session: signed cookie, no server memory ---------- */

  const COOKIE = 'qm_admin';
  const SESSION_HOURS = 12;
  const sign = (payload) => crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');

  function makeToken() {
    const payload = String(Date.now() + SESSION_HOURS * 3600 * 1000);
    return `${payload}.${sign(payload)}`;
  }

  function isAdmin(req) {
    const raw = (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`));
    if (!raw) return false;
    const [payload, sig] = decodeURIComponent(raw.slice(COOKIE.length + 1)).split('.');
    if (!payload || !sig) return false;
    const expected = sign(payload);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
    return Number(payload) > Date.now();
  }

  const sameSecret = (a, b) =>
    crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());

  function cookie(req, value, maxAge) {
    const secure = req.secure ? '; Secure' : '';
    return `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
  }

  app.post('/api/login', (req, res) => {
    if (!sameSecret(req.body?.password ?? '', ADMIN_PASSWORD)) {
      return res.status(401).json({ error: 'Mot de passe incorrect.' });
    }
    res.setHeader('Set-Cookie', cookie(req, makeToken(), SESSION_HOURS * 3600));
    res.json({ ok: true });
  });

  app.post('/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', cookie(req, '', 0));
    res.json({ ok: true });
  });

  app.get('/api/health', wrap(async (req, res) => {
    await kv.exec([['GET', 'seeded']]);
    res.json({ ok: true, storage: kv.kind, defaultPassword: !process.env.ADMIN_PASSWORD });
  }));

  /* ---------- Question images (public: phones show them) ---------- */

  app.get('/api/images/:id', wrap(async (req, res) => {
    const img = await store.getImage(req.params.id);
    if (!img) return res.status(404).end();
    // Content never changes for an id: let browsers and the Vercel CDN keep it.
    res.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
    res.type(img.type).send(img.body);
  }));

  /* ---------- Players (public) ---------- */

  app.get('/api/games/:pin', wrap(async (req, res) => {
    const meta = await games.getMeta(req.params.pin);
    if (!meta || meta.state === 'ended') return res.status(404).json({ error: 'Aucune partie en cours avec ce code.' });
    res.json({ pin: meta.pin, title: meta.quiz.title, state: meta.state });
  }));

  app.post('/api/games/:pin/join', wrap(async (req, res) => {
    const { player } = await games.join(req.params.pin, req.body?.name, req.body?.token);
    res.json({ id: player.id, token: player.token });
  }));

  app.get('/api/games/:pin/me', wrap(async (req, res) => {
    const { id = '', token = '', since = null, beat } = req.query;
    res.json(await games.playerView(req.params.pin, String(id), String(token), { since, beat: beat !== '0' }));
  }));

  app.post('/api/games/:pin/answer', wrap(async (req, res) => {
    const { id, token, qIndex, choice } = req.body || {};
    res.json(await games.answer(req.params.pin, String(id), String(token), Number(qIndex), Number(choice)));
  }));

  /* ---------- Admin ---------- */

  const admin = express.Router();
  admin.use((req, res, next) => (isAdmin(req) ? next() : res.status(401).json({ error: 'Connexion admin requise.' })));

  admin.get('/session', (req, res) => res.json({ ok: true, defaultPassword: !process.env.ADMIN_PASSWORD }));

  admin.get('/quizzes', wrap(async (req, res) => {
    const list = await store.listQuizzes();
    res.json(list.map(({ questions, ...q }) => ({ ...q, questionCount: questions.length })));
  }));
  admin.get('/quizzes/:id', wrap(async (req, res) => {
    const quiz = await store.getQuiz(req.params.id);
    return quiz ? res.json(quiz) : res.status(404).json({ error: 'Quiz introuvable.' });
  }));
  admin.post('/quizzes', wrap(async (req, res) => {
    res.status(201).json(await store.saveQuiz(null, req.body));
  }));
  admin.put('/quizzes/:id', wrap(async (req, res) => {
    if (!(await store.getQuiz(req.params.id))) return res.status(404).json({ error: 'Quiz introuvable.' });
    res.json(await store.saveQuiz(req.params.id, req.body));
  }));
  admin.delete('/quizzes/:id', wrap(async (req, res) => {
    await store.deleteQuiz(req.params.id);
    res.json({ ok: true });
  }));

  admin.post('/images', wrap(async (req, res) => {
    res.status(201).json(await store.saveImage(req.body?.dataUrl));
  }));

  function joinUrl(req, pin) {
    const host = req.get('x-forwarded-host') || req.get('host');
    return `${PUBLIC_URL || `${req.protocol}://${host}`}/j/${pin}`;
  }

  admin.post('/games', wrap(async (req, res) => {
    const quiz = await store.getQuiz(req.body?.quizId);
    if (!quiz) return res.status(404).json({ error: 'Quiz introuvable.' });
    const meta = await games.create(quiz); // the quiz is copied: later edits do not affect this game
    res.status(201).json({ pin: meta.pin });
  }));

  admin.get('/games/:pin', wrap(async (req, res) => {
    res.json({ ...(await games.hostView(req.params.pin)), joinUrl: joinUrl(req, req.params.pin) });
  }));

  admin.get('/games/:pin/qr.svg', wrap(async (req, res) => {
    const meta = await games.getMeta(req.params.pin);
    if (!meta) return res.status(404).end();
    const svg = await QRCode.toString(joinUrl(req, meta.pin), {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#070B14', light: '#FFFFFF' },
    });
    res.set('Cache-Control', 'private, max-age=3600').type('image/svg+xml').send(svg);
  }));

  admin.post('/games/:pin/next', wrap(async (req, res) => {
    const meta = await games.getMeta(req.params.pin);
    if (meta?.state === 'lobby') {
      const { players } = await games.load(meta.pin);
      if (!players.length) return res.status(409).json({ error: 'Attendez qu’au moins un joueur rejoigne la partie.' });
    }
    await games.advance(req.params.pin, { expectStep: req.body?.step });
    res.json({ ok: true });
  }));
  admin.post('/games/:pin/end', wrap(async (req, res) => {
    await games.advance(req.params.pin, { action: 'end' });
    res.json({ ok: true });
  }));
  admin.post('/games/:pin/close', wrap(async (req, res) => {
    const meta = await games.getMeta(req.params.pin);
    if (meta && meta.state !== 'ended') await games.advance(meta.pin, { action: 'end' });
    await games.close(req.params.pin);
    res.json({ ok: true });
  }));
  admin.post('/games/:pin/kick', wrap(async (req, res) => {
    await games.kick(req.params.pin, req.body?.playerId);
    res.json({ ok: true });
  }));

  admin.get('/overview', wrap(async (req, res) => res.json(await games.overview())));

  admin.get('/results', wrap(async (req, res) => {
    res.json((await store.listResults()).map(({ questions, players, ...r }) => r));
  }));
  admin.get('/results/:id', wrap(async (req, res) => {
    const r = await store.getResult(req.params.id);
    return r ? res.json(r) : res.status(404).json({ error: 'Résultat introuvable.' });
  }));
  admin.delete('/results/:id', wrap(async (req, res) => {
    await store.deleteResult(req.params.id);
    res.json({ ok: true });
  }));
  admin.get('/results/:id/csv', wrap(async (req, res) => {
    const r = await store.getResult(req.params.id);
    if (!r) return res.status(404).end();
    const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const lines = [
      ['Rang', 'Pseudo', 'Score', 'Bonnes réponses', 'Réponses', 'Précision %', 'Sans réponse', 'Temps moyen (s)'].map(esc).join(';'),
      ...r.players.map((p) =>
        [p.rank, p.name, p.score, p.correct, p.answered, Math.round(p.accuracy * 100), p.missed, (p.avgMs / 1000).toFixed(1).replace('.', ',')]
          .map(esc)
          .join(';')
      ),
    ];
    const name = r.quizTitle.normalize('NFD').replace(/[^\w-]+/g, '_').replace(/_+/g, '_').slice(0, 40) || 'resultats';
    res.setHeader('Content-Disposition', `attachment; filename="${name}-${r.pin}.csv"`);
    res.type('text/csv; charset=utf-8').send('﻿' + lines.join('\r\n'));
  }));

  app.use('/api/admin', admin);

  app.use('/api', (req, res) => res.status(404).json({ error: 'Route inconnue.' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof GameError) return res.status(err.status).json({ error: err.message });
    if (err instanceof KvError) {
      console.error(err);
      return res.status(503).json({ error: err.message });
    }
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Requête invalide.' });
    if (err.expose && err.status) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Erreur interne du serveur.' });
  });

  return app;
}

module.exports = { createApp };
