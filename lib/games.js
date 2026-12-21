'use strict';

const crypto = require('crypto');
const { pairs } = require('./kv');
const { imageUrl } = require('./store');
const { scoreFor, cleanName, applyQuestion, questionStats, rank, summarize, limitMs, ONLINE_MS } = require('./game');

/*
 * Live games, kept entirely in the key-value store so any server instance
 * (or serverless invocation) can answer any request.
 *
 *   g:{pin}            meta JSON (quiz snapshot, state, qIndex, step…)
 *   g:{pin}:v          small public state polled by phones (no answers before the reveal)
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
const BEAT_MS = 5000; // phones confirm presence this often (see ONLINE_MS)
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
  pub: `g:${pin}:v`,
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

  /** Public, cheap-to-poll view of the game. The correct answer only appears once revealed. */
  function publicState(meta) {
    const q = meta.quiz.questions[meta.qIndex];
    const pub = {
      step: meta.step,
      state: meta.state,
      qIndex: meta.qIndex,
      total: meta.quiz.questions.length,
      title: meta.quiz.title,
      questionStartedAt: meta.questionStartedAt,
    };
    if (q) pub.question = { text: q.text, choices: q.choices, time: q.time, image: q.image ? imageUrl(q.image) : null };
    if (q && meta.state !== 'question') pub.correct = q.correct;
    return pub;
  }

  const saveMeta = (meta) => [
    ['SET', K(meta.pin).meta, JSON.stringify(meta), 'EX', TTL],
    ['SET', K(meta.pin).pub, JSON.stringify(publicState(meta)), 'EX', TTL],
  ];
  const expire = (key) => ['EXPIRE', key, TTL];

  /** Full state needed by the host screen and dashboards. */
  async function load(pin, { allAnswers = false, meta: known } = {}) {
    const meta = known || (await requireMeta(pin));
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
        await kv.exec([['SADD', LIVE, pin], saveMeta(meta)[1]]);
        return meta;
      }
    }
    throw new GameError('Impossible de créer la partie, réessayez.', 503);
  }

  async function close(pin) {
    const meta = await getMeta(pin);
    const k = K(pin);
    const keys = [k.meta, k.pub, k.players, k.tokens, k.names, k.seen, k.scores, k.peak];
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
      const { players, answers } = await load(pin, { meta });
      const q = meta.quiz.questions[meta.qIndex];
      cmds.push(expire(k.ans(meta.qIndex)));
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
        cmds.push(...saveMeta(next));
        await kv.exec(cmds.splice(0));
        const full = await load(pin, { allAnswers: true, meta: next });
        const result = await store.addResult(summarize({ ...full, now: now() }));
        next.resultId = result.id;
      }
    };

    const nextQuestionOrFinish = async () => {
      if (meta.qIndex + 1 >= meta.quiz.questions.length) {
        await finish();
      } else {
        next.qIndex = meta.qIndex + 1;
        next.state = 'question';
        next.questionStartedAt = now();
        next.startedAt = meta.startedAt || now();
      }
    };
    // Some quizzes show a ranking after every question, others only the final podium (see the
    // "showLeaderboard" toggle in the editor): then `reveal` leads straight to the next question.
    const showLeaderboard = meta.quiz.showLeaderboard !== false;

    if (action === 'end') {
      if (meta.state === 'question') await reveal();
      await finish();
    } else if (meta.state === 'lobby' || meta.state === 'leaderboard') {
      await nextQuestionOrFinish();
    } else if (meta.state === 'question') {
      await reveal();
      next.state = 'reveal';
    } else if (meta.state === 'reveal') {
      if (showLeaderboard) next.state = 'leaderboard';
      else await nextQuestionOrFinish();
    }

    cmds.push(...saveMeta(next));
    await kv.exec(cmds);
    return next;
  }

  /** Close the question once its time is up, even if the host screen is asleep. `time: null` means no limit: never auto-closes. */
  const timeIsUp = (state) =>
    state.state === 'question' &&
    Boolean(state.question.time) &&
    now() >= state.questionStartedAt + state.question.time * 1000 + AUTO_REVEAL_AFTER_MS;

  async function autoReveal(meta) {
    if (meta.state !== 'question') return meta;
    const q = meta.quiz.questions[meta.qIndex];
    if (!timeIsUp({ ...meta, question: q })) return meta;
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

  async function answer(pin, id, token, qIndex, choice) {
    const k = K(pin);
    const [rawPub, rawPlayer] = await kv.exec([['GET', k.pub], ['HGET', k.players, String(id)]]);
    const pub = parse(rawPub);
    if (!pub) throw new GameError('closed', 410);
    const player = parse(rawPlayer);
    if (!player || player.token !== token) throw new GameError('kicked', 403);
    if (pub.state !== 'question' || Number(qIndex) !== pub.qIndex) throw new GameError('Les réponses sont fermées.', 409);
    // `time: null` means no time limit: no deadline, and the admin alone decides when to move on.
    const limit = pub.question.time ? pub.question.time * 1000 : null;
    const elapsed = now() - pub.questionStartedAt;
    if (limit !== null && elapsed > limit + ANSWER_GRACE_MS) throw new GameError('Temps écoulé.', 409);
    if (!Number.isInteger(choice) || choice < 0 || choice >= pub.question.choices.length) throw new GameError('Réponse invalide.');

    // HSET (not HSETNX): a player can change their mind and pick another answer while the
    // question is still open. The hash key count (HLEN) is unaffected by an overwrite, so the
    // "everyone has answered" shortcut below still only fires once per player.
    const [, answeredCount, onlineCount] = await kv.exec([
      ['HSET', k.ans(pub.qIndex), player.id, JSON.stringify({ choice, ms: limit !== null ? Math.min(elapsed, limit) : elapsed })],
      ['HLEN', k.ans(pub.qIndex)],
      ['ZCOUNT', k.seen, now() - ONLINE_MS, '+inf'],
    ]);

    // Probably everyone online has answered: confirm precisely, then close the question early.
    // Without a time limit the admin alone decides when to move on, so skip this shortcut.
    if (limit !== null && answeredCount >= onlineCount) {
      const { players, seen, answers } = await load(pin);
      const online = players.filter((p) => isOnline(seen, p.id));
      const done = answers[pub.qIndex] || {};
      if (online.length && online.every((p) => done[p.id])) await advance(pin, { expectStep: pub.step });
    }
    return { ok: true };
  }

  /**
   * What one player's phone should show.
   * `since`: the step the phone already shows. If nothing moved, the answer costs one read.
   * `beat`: the phone also confirms it is still here (and learns if it was removed).
   */
  async function playerView(pin, id, token, { since = null, beat = true } = {}) {
    const k = K(pin);
    const cmds = [['GET', k.pub]];
    // XX: only refresh players still in the game; ZSCORE then tells whether we are one.
    if (beat) cmds.push(['ZADD', k.seen, 'XX', now(), String(id)], ['ZSCORE', k.seen, String(id)]);
    let [rawPub, , present] = await kv.exec(cmds);
    let pub = parse(rawPub);
    if (!pub) throw new GameError('closed', 410);
    if (beat && present === null) throw new GameError('kicked', 403);

    if (timeIsUp(pub)) {
      const meta = await autoReveal(await requireMeta(pin));
      pub = publicState(meta);
    }
    if (since !== null && since !== undefined && since !== '' && Number(since) === pub.step) {
      return { unchanged: true, step: pub.step };
    }

    const showResult = pub.state === 'reveal' || pub.state === 'leaderboard' || pub.state === 'ended';
    const res = await kv.exec([
      ['HGET', k.players, String(id)],
      pub.qIndex >= 0 && pub.state !== 'ended' ? ['HGET', k.ans(pub.qIndex), String(id)] : ['GET', '__none__'],
      ...(showResult ? [['ZREVRANK', k.scores, String(id)], ['ZCARD', k.scores]] : []),
      ...(pub.state === 'ended' ? Array.from({ length: pub.qIndex + 1 }, (_, i) => ['HGET', k.ans(i), String(id)]) : []),
    ]);
    const player = parse(res[0]);
    if (!player || player.token !== token) throw new GameError('kicked', 403);
    const mine = parse(res[1]);
    const myRank = showResult && res[2] !== null ? Number(res[2]) + 1 : null;
    const playerCount = showResult ? Number(res[3]) : null;

    const base = {
      state: pub.state,
      step: pub.step,
      qIndex: pub.qIndex,
      total: pub.total,
      title: pub.title,
      name: player.name,
      score: player.score,
      beatMs: BEAT_MS,
    };
    const q = pub.question;
    if (pub.state === 'question') {
      return {
        ...base,
        question: q,
        remainingMs: q.time ? Math.max(0, pub.questionStartedAt + q.time * 1000 - now()) : null,
        answered: mine ? mine.choice : null,
      };
    }
    if (pub.state === 'reveal' || pub.state === 'leaderboard') {
      const correct = Boolean(mine) && mine.choice === pub.correct;
      return {
        ...base,
        result: {
          answered: Boolean(mine),
          correct,
          points: correct ? scoreFor(mine.ms, limitMs(q)) : 0,
          correctIndex: pub.correct,
          correctText: q.choices[pub.correct],
          streak: player.streak,
        },
        rank: myRank,
        playerCount,
      };
    }
    if (pub.state === 'ended') {
      const all = res.slice(4).map(parse);
      const meta = await getMeta(pin);
      const correct = meta ? all.filter((a, i) => a && a.choice === meta.quiz.questions[i].correct).length : 0;
      return { ...base, rank: myRank, playerCount, correct, answered: all.filter(Boolean).length };
    }
    return base;
  }

  /* ---------- Host & dashboard ---------- */

  async function hostView(pin) {
    let meta = await requireMeta(pin);
    meta = await autoReveal(meta);
    const full = await load(pin, { allAnswers: meta.state === 'ended', meta });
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
      showLeaderboard: meta.quiz.showLeaderboard !== false,
      players: players.map((p) => ({ id: p.id, name: p.name, connected: isOnline(seen, p.id), score: p.score })),
      connectedCount: online,
    };
    if (q && meta.state !== 'lobby') {
      snap.question = { text: q.text, choices: q.choices, time: q.time, image: q.image ? imageUrl(q.image) : null };
      snap.remainingMs = meta.state === 'question' && q.time ? Math.max(0, meta.questionStartedAt + q.time * 1000 - now()) : null;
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
