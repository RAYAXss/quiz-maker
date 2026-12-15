'use strict';

const crypto = require('crypto');
const { pairs } = require('./kv');
const { scoreFor, cleanName, applyQuestion, questionStats, rank, summarize, limitMs, ONLINE_MS } = require('./game');

/*
 * Live games, kept entirely in the key-value store so any server instance
 * (or serverless invocation) can answer any request.
 *
 *   g:{pin}            meta JSON (quiz snapshot, state, qIndex, step…)
 *   g:{pin}:p          hash  playerId -> player JSON
 *   g:{pin}:t          hash  token -> playerId
 *   g:{pin}:n          hash  lowercased name -> playerId (uniqueness)
 *   g:{pin}:s          zset  playerId scored by last poll time (presence)
 *   g:{pin}:sc         zset  playerId scored by points (ranking)
 *   g:{pin}:a:{q}      hash  playerId -> { choice, ms } (HSETNX: one answer each)
 *   g:{pin}:l:{step}   lock so each transition runs once, whoever triggers it
 *   g:{pin}:pk         peak simultaneous players
 *   games:live         set of pins
 */

const TTL = 6 * 60 * 60; // seconds
const MAX_PLAYERS = 500;
const ANSWER_GRACE_MS = 1500;
const AUTO_REVEAL_AFTER_MS = 1500;
const LIVE = 'games:live';
const ENDED_VISIBLE_MS = 15 * 60 * 1000; // finished games leave the live list after this

const K = (pin) => ({
  meta: `g:${pin}`,
  players: `g:${pin}:p`,
  tokens: `g:${pin}:t`,
  names: `g:${pin}:n`,
  seen: `g:${pin}:s`,
  scores: `g:${pin}:sc`,
  ans: (q) => `g:${pin}:a:${q}`,
  lock: (step) => `g:${pin}:l:${step}`,
  peak: `g:${pin}:pk`,
});

class GameError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const parse = (s) => (s ? JSON.parse(s) : null);
const parseHash = (flat) => Object.fromEntries(Object.entries(pairs(flat)).map(([k, v]) => [k, JSON.parse(v)]));
const zmap = (flat) => Object.fromEntries(Object.entries(pairs(flat)).map(([k, v]) => [k, Number(v)]));

function createGames(kv, store, { now = Date.now } = {}) {
  async function getMeta(pin) {
    if (!/^\d{6}$/.test(String(pin))) return null;
    const [raw] = await kv.exec([['GET', K(pin).meta]]);
    return parse(raw);
  }

  async function requireMeta(pin) {
    const meta = await getMeta(pin);
    if (!meta) throw new GameError('Aucune partie en cours avec ce code.', 404);
    return meta;
  }

  const saveMeta = (meta) => ['SET', K(meta.pin).meta, JSON.stringify(meta), 'EX', TTL];
  const expire = (key) => ['EXPIRE', key, TTL];

  /** Full state needed by the host screen and dashboards. */
  async function load(pin, { allAnswers = false } = {}) {
    const meta = await requireMeta(pin);
    const k = K(pin);
    const qs = allAnswers ? Array.from({ length: Math.max(0, meta.qIndex + 1) }, (_, i) => i) : meta.qIndex >= 0 ? [meta.qIndex] : [];
    const res = await kv.exec([
      ['HGETALL', k.players],
      ['ZRANGE', k.seen, 0, -1, 'WITHSCORES'],
      ['GET', k.peak],
      ...qs.map((q) => ['HGETALL', k.ans(q)]),
    ]);
    const players = Object.values(parseHash(res[0])).sort((a, b) => a.joinedAt - b.joinedAt);
    const answers = [];
    qs.forEach((q, i) => (answers[q] = parseHash(res[3 + i])));
    return { meta, players, seen: zmap(res[1]), peak: Number(res[2] || 0), answers };
  }

  const isOnline = (seen, id) => now() - (seen[id] || 0) < ONLINE_MS;

  /* ---------- Lifecycle ---------- */

  async function create(quiz) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const pin = String(crypto.randomInt(100000, 1000000));
      const meta = {
        pin,
        quiz,
        state: 'lobby',
        qIndex: -1,
        step: 0,
        questionStartedAt: 0,
        createdAt: now(),
        startedAt: null,
        endedAt: null,
        resultId: null,
      };
      const [ok] = await kv.exec([['SET', K(pin).meta, JSON.stringify(meta), 'NX', 'EX', TTL]]);
      if (ok) {
        await kv.exec([['SADD', LIVE, pin]]);
        return meta;
      }
    }
    throw new GameError('Impossible de créer la partie, réessayez.', 503);
  }

  async function close(pin) {
    const meta = await getMeta(pin);
    const k = K(pin);
    const keys = [k.meta, k.players, k.tokens, k.names, k.seen, k.scores, k.peak];
    if (meta) for (let q = 0; q <= meta.qIndex; q += 1) keys.push(k.ans(q));
    await kv.exec([['DEL', ...keys], ['SREM', LIVE, pin]]);
  }

  /**
   * Move the game one step forward ('next') or straight to the end ('end').
   * The lock on meta.step makes double clicks, two host tabs and automatic
   * reveals safe: whoever comes first wins, the others are no-ops.
   */
  async function advance(pin, { action = 'next', expectStep } = {}) {
    const meta = await requireMeta(pin);
    if (meta.state === 'ended') return meta;
    if (expectStep !== undefined && expectStep !== null && Number(expectStep) !== meta.step) return meta;
    const k = K(pin);
    const [locked] = await kv.exec([['SET', k.lock(meta.step), '1', 'NX', 'EX', 30]]);
    if (!locked) return meta;

    const next = { ...meta, step: meta.step + 1 };
    const cmds = [];

    const reveal = async () => {
      const { players, answers } = await load(pin);
      const q = meta.quiz.questions[meta.qIndex];
      const updated = applyQuestion(q, players, answers[meta.qIndex] || {});
      if (updated.length) {
        cmds.push(['HSET', k.players, ...updated.flatMap((p) => [p.id, JSON.stringify(p)])]);
        cmds.push(['ZADD', k.scores, ...updated.flatMap((p) => [p.score, p.id])]);
      }
      return updated;
    };

    const finish = async () => {
      next.state = 'ended';
      next.endedAt = now();
      if (meta.startedAt) {
        cmds.push(saveMeta(next));
        await kv.exec(cmds.splice(0));
        const full = await load(pin, { allAnswers: true });
        const result = await store.addResult(summarize({ ...full, now: now() }));
        next.resultId = result.id;
      }
    };

    if (action === 'end') {
      if (meta.state === 'question') await reveal();
      await finish();
    } else if (meta.state === 'lobby' || meta.state === 'leaderboard') {
      if (meta.qIndex + 1 >= meta.quiz.questions.length) {
        await finish();
      } else {
        next.qIndex = meta.qIndex + 1;
        next.state = 'question';
        next.questionStartedAt = now();
        next.startedAt = meta.startedAt || now();
      }
    } else if (meta.state === 'question') {
      await reveal();
      next.state = 'reveal';
    } else if (meta.state === 'reveal') {
      next.state = 'leaderboard';
    }

    cmds.push(saveMeta(next));
    await kv.exec(cmds);
    return next;
  }

  /** Close the question once its time is up, even if the host screen is asleep. */
  async function autoReveal(meta) {
    if (meta.state !== 'question') return meta;
    const deadline = meta.questionStartedAt + limitMs(meta.quiz.questions[meta.qIndex]) + AUTO_REVEAL_AFTER_MS;
    if (now() < deadline) return meta;
    return advance(meta.pin, { expectStep: meta.step });
  }

  /* ---------- Players ---------- */

  async function join(pin, rawName, token) {
    const meta = await requireMeta(pin);
    const k = K(pin);
    if (token) {
      const [id] = await kv.exec([['HGET', k.tokens, String(token)]]);
      if (id) {
        const [raw] = await kv.exec([['HGET', k.players, id], ['ZADD', k.seen, now(), id]]);
        if (raw) return { player: JSON.parse(raw), resumed: true };
      }
    }
    if (meta.state === 'ended') throw new GameError('Cette partie est terminée.');
    const name = cleanName(rawName);
    if (name.length < 2) throw new GameError('Choisissez un pseudo d’au moins 2 caractères.');
    const [count] = await kv.exec([['HLEN', k.players]]);
    if (count >= MAX_PLAYERS) throw new GameError('La partie est complète.');

    const player = {
      id: crypto.randomUUID(),
      token: crypto.randomBytes(18).toString('base64url'),
      name,
      score: 0,
      streak: 0,
      joinedAt: now(),
      joinedDuring: meta.qIndex,
    };
    const [free] = await kv.exec([['HSETNX', k.names, name.toLocaleLowerCase('fr'), player.id], expire(k.names)]);
    if (!free) throw new GameError(`Le pseudo « ${name} » est déjà pris dans cette partie.`);
    await kv.exec([
      ['HSET', k.players, player.id, JSON.stringify(player)],
      ['HSET', k.tokens, player.token, player.id],
      ['ZADD', k.scores, 0, player.id],
      ['ZADD', k.seen, now(), player.id],
      expire(k.players),
      expire(k.tokens),
      expire(k.scores),
      expire(k.seen),
    ]);
    return { player };
  }

  async function kick(pin, playerId) {
    const k = K(pin);
    const [raw] = await kv.exec([['HGET', k.players, String(playerId)]]);
    const p = parse(raw);
    if (!p) return false;
    await kv.exec([
      ['HDEL', k.players, p.id],
      ['HDEL', k.tokens, p.token],
      ['HDEL', k.names, p.name.toLocaleLowerCase('fr')],
      ['ZREM', k.scores, p.id],
      ['ZREM', k.seen, p.id],
    ]);
    return true;
  }

  async function authPlayer(pin, id, token) {
    const k = K(pin);
    const [rawMeta, rawPlayer] = await kv.exec([['GET', k.meta], ['HGET', k.players, String(id)]]);
    const meta = parse(rawMeta);
    if (!meta) throw new GameError('closed', 410);
    const player = parse(rawPlayer);
    if (!player || player.token !== token) throw new GameError('kicked', 403);
    return { meta, player };
  }

  async function answer(pin, id, token, qIndex, choice) {
    const { meta, player } = await authPlayer(pin, id, token);
    if (meta.state !== 'question' || Number(qIndex) !== meta.qIndex) throw new GameError('Les réponses sont fermées.', 409);
    const q = meta.quiz.questions[meta.qIndex];
    const elapsed = now() - meta.questionStartedAt;
    if (elapsed > limitMs(q) + ANSWER_GRACE_MS) throw new GameError('Temps écoulé.', 409);
    if (!Number.isInteger(choice) || choice < 0 || choice >= q.choices.length) throw new GameError('Réponse invalide.');
    const k = K(pin);
    const [ok] = await kv.exec([
      ['HSETNX', k.ans(meta.qIndex), player.id, JSON.stringify({ choice, ms: Math.min(elapsed, limitMs(q)) })],
      expire(k.ans(meta.qIndex)),
    ]);
    if (!ok) throw new GameError('Réponse déjà envoyée.', 409);

    // Everyone online has answered: no need to wait for the clock.
    const { players, seen, answers } = await load(pin);
    const online = players.filter((p) => isOnline(seen, p.id));
    const done = answers[meta.qIndex] || {};
    if (online.length && online.every((p) => done[p.id])) await advance(pin, { expectStep: meta.step });
    return { ok: true };
  }

  /** What one player's phone should show. Also records presence. */
  async function playerView(pin, id, token) {
    let { meta, player } = await authPlayer(pin, id, token);
    meta = await autoReveal(meta);
    const k = K(pin);
    const q = meta.quiz.questions[meta.qIndex];
    const res = await kv.exec([
      ['ZADD', k.seen, now(), player.id],
      ['HGET', k.players, player.id],
      ['ZREVRANK', k.scores, player.id],
      ['ZCARD', k.scores],
      meta.qIndex >= 0 ? ['HGET', k.ans(meta.qIndex), player.id] : ['GET', '__none__'],
    ]);
    player = parse(res[1]) || player;
    const myRank = res[2] === null ? null : Number(res[2]) + 1;
    const playerCount = Number(res[3]);
    const mine = parse(res[4]);

    const base = {
      state: meta.state,
      step: meta.step,
      qIndex: meta.qIndex,
      total: meta.quiz.questions.length,
      title: meta.quiz.title,
      name: player.name,
      score: player.score,
    };
    if (meta.state === 'question') {
      return {
        ...base,
        question: { text: q.text, choices: q.choices, time: q.time },
        remainingMs: Math.max(0, meta.questionStartedAt + limitMs(q) - now()),
        answered: mine ? mine.choice : null,
      };
    }
    if (meta.state === 'reveal' || meta.state === 'leaderboard') {
      return {
        ...base,
        result: {
          answered: Boolean(mine),
          correct: Boolean(mine) && mine.choice === q.correct,
          points: mine && mine.choice === q.correct ? scoreFor(mine.ms, limitMs(q)) : 0,
          correctIndex: q.correct,
          correctText: q.choices[q.correct],
          streak: player.streak,
        },
        rank: myRank,
        playerCount,
      };
    }
    if (meta.state === 'ended') {
      const answers = await kv.exec(meta.quiz.questions.slice(0, meta.qIndex + 1).map((_, i) => ['HGET', k.ans(i), player.id]));
      const correct = answers.filter((a, i) => a && JSON.parse(a).choice === meta.quiz.questions[i].correct).length;
      return { ...base, rank: myRank, playerCount, correct, answered: answers.filter(Boolean).length };
    }
    return base;
  }

  /* ---------- Host & dashboard ---------- */

  async function hostView(pin) {
    let meta = await requireMeta(pin);
    meta = await autoReveal(meta);
    const full = await load(pin, { allAnswers: meta.state === 'ended' });
    meta = full.meta;
    const { players, seen, answers } = full;
    const online = players.filter((p) => isOnline(seen, p.id)).length;
    if (online > full.peak) await kv.exec([['SET', K(pin).peak, online, 'EX', TTL]]);

    const q = meta.quiz.questions[meta.qIndex];
    const snap = {
      pin,
      title: meta.quiz.title,
      state: meta.state,
      step: meta.step,
      qIndex: meta.qIndex,
      total: meta.quiz.questions.length,
      resultId: meta.resultId,
      players: players.map((p) => ({ id: p.id, name: p.name, connected: isOnline(seen, p.id), score: p.score })),
      connectedCount: online,
    };
    if (q && meta.state !== 'lobby') {
      snap.question = { text: q.text, choices: q.choices, time: q.time };
      snap.remainingMs = meta.state === 'question' ? Math.max(0, meta.questionStartedAt + limitMs(q) - now()) : 0;
      snap.answered = Object.keys(answers[meta.qIndex] || {}).length;
    }
    if (meta.state === 'reveal' || meta.state === 'leaderboard') {
      snap.stats = questionStats(q, meta.qIndex, players, answers[meta.qIndex] || {});
    }
    if (meta.state === 'leaderboard' || meta.state === 'ended') snap.ranking = rank(players).slice(0, 10);
    if (meta.state === 'ended') snap.summary = summarize({ ...full, peak: Math.max(full.peak, online), now: now() });
    return snap;
  }

  async function overview() {
    const [pins] = await kv.exec([['SMEMBERS', LIVE]]);
    const live = [];
    for (const pin of pins) {
      let full;
      try {
        full = await load(pin, { allAnswers: true });
      } catch (e) {
        if (e.status === 404) {
          await kv.exec([['SREM', LIVE, pin]]); // expired
          continue;
        }
        throw e;
      }
      if (full.meta.state === 'ended' && full.meta.endedAt < now() - ENDED_VISIBLE_MS) {
        await kv.exec([['SREM', LIVE, pin]]); // results are saved; keys expire on their own
        continue;
      }
      const s = summarize({ ...full, now: now() });
      live.push({
        pin,
        quizTitle: full.meta.quiz.title,
        state: full.meta.state,
        qIndex: full.meta.qIndex,
        total: s.total,
        createdAt: full.meta.createdAt,
        playerCount: s.playerCount,
        connectedCount: s.connectedCount,
        peakConnected: s.peakConnected,
        answered: full.meta.state === 'question' ? Object.keys(full.answers[full.meta.qIndex] || {}).length : null,
        closedQuestions: s.questions.length,
        accuracy: s.accuracy,
        players: s.players.map((p) => ({ name: p.name, score: p.score, connected: p.connected, correct: p.correct, answered: p.answered })),
      });
    }
    live.sort((a, b) => b.createdAt - a.createdAt);
    const results = await store.listResults();
    return {
      live,
      totals: {
        liveGames: live.filter((g) => g.state !== 'ended').length,
        connectedNow: live.reduce((n, g) => n + g.connectedCount, 0),
        quizzes: await store.countQuizzes(),
        gamesPlayed: results.length,
        playersAllTime: results.reduce((n, r) => n + r.playerCount, 0),
        avgAccuracy: results.length ? results.reduce((n, r) => n + r.accuracy, 0) / results.length : 0,
      },
    };
  }

  return { create, close, advance, join, kick, answer, playerView, hostView, overview, getMeta, load };
}

module.exports = { createGames, GameError };
