'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { scoreFor, cleanName } = require('../lib/game');
const { memory } = require('./support/memory-kv');
const { createStore, validateQuiz } = require('../lib/store');
const { createGames } = require('../lib/games');

const QUIZ = {
  id: 'q1',
  title: 'Test',
  questions: [
    { text: '1+1 ?', choices: ['1', '2', '3'], correct: 1, time: 10 },
    { text: 'Ciel ?', choices: ['Bleu', 'Vert'], correct: 0, time: 20 },
  ],
};

function setup() {
  let t = 1_000_000;
  const clock = { now: () => t, tick: (ms) => (t += ms) };
  const kv = memory();
  const store = createStore(kv);
  const games = createGames(kv, store, { now: clock.now });
  return { kv, store, games, clock };
}

test('score is 1000 when instant and 500 at the buzzer', () => {
  assert.equal(scoreFor(0, 10000), 1000);
  assert.equal(scoreFor(10000, 10000), 500);
  assert.equal(scoreFor(5000, 10000), 750);
});

test('names are cleaned, unique case-insensitively and length checked', async () => {
  const { games } = setup();
  assert.equal(cleanName('  Ana   Lou \n'), 'Ana Lou');
  const { pin } = await games.create(QUIZ);
  await games.join(pin, 'Ana');
  await assert.rejects(games.join(pin, 'ana'), /déjà pris/);
  await assert.rejects(games.join(pin, 'a'), /2 caractères/);
  await assert.rejects(games.join('000000', 'Bob'), /Aucune partie/);
});

test('a token resumes the same player', async () => {
  const { games } = setup();
  const { pin } = await games.create(QUIZ);
  const { player } = await games.join(pin, 'Bob');
  const again = await games.join(pin, null, player.token);
  assert.equal(again.player.id, player.id);
  assert.ok(again.resumed);
});

test('full game: scoring, auto reveal, stats, ranking and saved result', async () => {
  const { games, store, clock } = setup();
  const { pin } = await games.create(QUIZ);
  const a = (await games.join(pin, 'Alice')).player;
  const b = (await games.join(pin, 'Bruno')).player;

  await games.advance(pin, { expectStep: 0 });
  await games.advance(pin, { expectStep: 0 }); // double click: ignored
  let host = await games.hostView(pin);
  assert.equal(host.state, 'question');
  assert.equal(host.qIndex, 0);

  clock.tick(2000);
  await games.answer(pin, a.id, a.token, 0, 0); // picks the wrong answer at first...
  await games.answer(pin, a.id, a.token, 0, 1); // ...then changes their mind: allowed, and only the last pick counts
  await assert.rejects(games.answer(pin, a.id, 'bad-token', 0, 0), /kicked/);
  clock.tick(3000);
  await games.answer(pin, b.id, b.token, 0, 0);
  host = await games.hostView(pin);
  assert.equal(host.state, 'question', 'everyone answered, but the question stays open: players may still change');
  assert.equal(host.answered, 2);
  await games.advance(pin, { expectStep: host.step }); // the host shows the correction

  host = await games.hostView(pin);
  assert.equal(host.state, 'reveal');
  assert.deepEqual(host.stats.counts, [1, 1, 0]);
  assert.equal(host.stats.accuracy, 0.5);
  assert.equal(host.stats.avgMs, 3500);

  const va = await games.playerView(pin, a.id, a.token);
  assert.equal(va.result.correct, true);
  assert.equal(va.result.points, 900);
  assert.equal(va.rank, 1);
  assert.equal(va.score, 900);

  await games.advance(pin, { expectStep: host.step }); // -> leaderboard
  host = await games.hostView(pin);
  assert.equal(host.ranking[0].name, 'Alice');
  await games.advance(pin, { expectStep: host.step }); // -> question 2

  // Nobody answers; the clock runs out and any poll closes the question.
  clock.tick(20_000 + 2000);
  const vb = await games.playerView(pin, b.id, b.token);
  assert.equal(vb.state, 'reveal');
  assert.equal(vb.result.answered, false);

  host = await games.hostView(pin);
  await games.advance(pin, { expectStep: host.step }); // leaderboard
  host = await games.hostView(pin);
  await games.advance(pin, { expectStep: host.step }); // last question done: ended
  host = await games.hostView(pin);
  assert.equal(host.state, 'ended');
  assert.equal(host.summary.questions.length, 2);
  assert.equal(host.summary.answerRate, 0.5);
  assert.equal(host.summary.players[0].missed, 1);

  const results = await store.listResults();
  assert.equal(results.length, 1);
  assert.equal(results[0].id, host.resultId);
  assert.equal(results[0].players, undefined); // the list is a light index
  assert.equal((await store.getResult(host.resultId)).players[0].score, 900);
  await assert.rejects(games.join(pin, 'Zoé'), /terminée/);

  assert.equal((await games.overview()).live.length, 1);
  clock.tick(16 * 60 * 1000);
  assert.equal((await games.overview()).live.length, 0); // finished games leave the live list
});

test('a quiz with "showLeaderboard" off skips straight from the correction to the next question, and to the podium at the end', async () => {
  const { games, store } = setup();
  const quiz = await store.saveQuiz(null, { ...QUIZ, showLeaderboard: false });
  assert.equal(quiz.showLeaderboard, false);
  const { pin } = await games.create(quiz);
  await games.join(pin, 'Alice');

  await games.advance(pin); // -> question 1
  await games.advance(pin); // -> reveal
  let host = await games.hostView(pin);
  assert.equal(host.state, 'reveal');
  assert.equal(host.showLeaderboard, false);

  await games.advance(pin, { expectStep: host.step }); // no intermediate leaderboard: straight to question 2
  host = await games.hostView(pin);
  assert.equal(host.state, 'question');
  assert.equal(host.qIndex, 1);

  await games.advance(pin, { expectStep: host.step }); // -> reveal
  host = await games.hostView(pin);
  await games.advance(pin, { expectStep: host.step }); // last question: straight to the final podium
  host = await games.hostView(pin);
  assert.equal(host.state, 'ended');
  assert.ok(host.ranking);
});

test('kicked players are told so, and the dashboard counts live games', async () => {
  const { games } = setup();
  const { pin } = await games.create(QUIZ);
  const p = (await games.join(pin, 'Eve')).player;
  let o = await games.overview();
  assert.equal(o.live.length, 1);
  assert.equal(o.totals.connectedNow, 1);
  await games.kick(pin, p.id);
  await assert.rejects(games.playerView(pin, p.id, p.token), (e) => e.status === 403);
  await games.close(pin);
  await assert.rejects(games.playerView(pin, p.id, p.token), (e) => e.status === 410);
  o = await games.overview();
  assert.equal(o.live.length, 0);
});

test('late joiners are not counted as missing earlier questions', async () => {
  const { games, clock } = setup();
  const { pin } = await games.create(QUIZ);
  await games.join(pin, 'Early');
  await games.advance(pin); // q0
  await games.advance(pin); // reveal
  await games.advance(pin); // leaderboard
  await games.advance(pin); // q1
  const late = (await games.join(pin, 'Late')).player;
  clock.tick(1000);
  await games.answer(pin, late.id, late.token, 1, 0);
  await games.advance(pin, { action: 'end' });
  const { summary } = await games.hostView(pin);
  assert.equal(summary.questions[0].eligible, 1);
  assert.equal(summary.questions[1].eligible, 2);
  assert.equal(summary.players.find((p) => p.name === 'Late').missed, 0);
});

test('quiz validation explains what is wrong', () => {
  assert.throws(() => validateQuiz({ title: '', questions: [] }), /titre/);
  assert.throws(() => validateQuiz({ title: 'x', questions: [] }), /au moins une question/);
  assert.throws(() => validateQuiz({ title: 'x', questions: [{ text: 'q', choices: ['a'], correct: 0 }] }), /entre 2 et 4/);
  assert.throws(() => validateQuiz({ title: 'x', questions: [{ text: 'q', choices: ['a', 'b'], correct: 3 }] }), /bonne réponse/);
  const ok = validateQuiz({ title: ' T ', questions: [{ text: 'Vrai ?', choices: ['a', 'b'], correct: '1', time: 999 }] });
  assert.equal(ok.title, 'T');
  assert.equal(ok.questions[0].text, 'Vrai ?');
  assert.equal(ok.questions[0].time, 120);
});

test('store seeds an example quiz once and manages results', async () => {
  const store = createStore(memory());
  assert.equal((await store.listQuizzes()).length, 1);
  assert.equal((await store.listQuizzes()).length, 1);
  const r = await store.addResult({ quizTitle: 'x', playerCount: 2 });
  assert.equal((await store.getResult(r.id)).playerCount, 2);
  await store.deleteResult(r.id);
  assert.equal((await store.listResults()).length, 0);
});

test('vercel.json routes every page and the API', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  const dest = (source) => cfg.rewrites.find((r) => r.source === source)?.destination;
  assert.equal(dest('/api/(.*)'), '/api');
  // URLs the pages link to must reach an existing HTML file.
  for (const source of ['/', '/j/:pin', '/login', '/admin', '/admin/quiz/:id', '/admin/results/:id', '/host/:pin']) {
    assert.ok(dest(source), `missing rewrite ${source}`);
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'public', dest(source))), `missing page ${dest(source)}`);
  }
});

test('admin space stays closed until ADMIN_PASSWORD is set; missing Redis is explained', async () => {
  const { createApp } = require('../app');
  const call = async (app, method, url, body, cookie) => {
    const server = app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
        method,
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
    } finally {
      server.close();
    }
  };
  const saved = process.env.ADMIN_PASSWORD;
  try {
    delete process.env.ADMIN_PASSWORD;
    const closed = createApp({ kv: memory() });
    const r1 = await call(closed, 'POST', '/api/login', { password: '' });
    assert.equal(r1.status, 503);
    assert.match(r1.body.error, /ADMIN_PASSWORD/);
    assert.equal((await call(closed, 'GET', '/api/admin/quizzes')).status, 401);

    process.env.ADMIN_PASSWORD = 'secret-test';
    const open = createApp({ kv: memory() });
    assert.equal((await call(open, 'POST', '/api/login', { password: 'nope' })).status, 401);
    const ok = await call(open, 'POST', '/api/login', { password: 'secret-test' });
    assert.equal(ok.status, 200);
    const list = await call(open, 'GET', '/api/admin/quizzes', null, ok.cookie.split(';')[0]);
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 1, 'the example quiz is seeded');

    const noRedis = createApp(); // no Upstash variables in the test environment
    const r2 = await call(noRedis, 'GET', '/api/health');
    assert.equal(r2.status, 503);
    assert.match(r2.body.error, /Upstash/);
  } finally {
    if (saved === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = saved;
  }
});

/** Wraps a KV backend and counts the Redis commands sent (what Upstash bills). */
function counting(kv) {
  const c = { n: 0, kind: kv.kind, exec: (cmds) => ((c.n += cmds.length), kv.exec(cmds)) };
  return c;
}

test('an idle phone poll costs one command, three with the presence beat', async () => {
  let t = 1_000_000;
  const kv = counting(memory());
  const store = createStore(kv);
  const games = createGames(kv, store, { now: () => t });
  const { pin } = await games.create(QUIZ);
  const p = (await games.join(pin, 'Lina')).player;

  const first = await games.playerView(pin, p.id, p.token);
  assert.equal(first.state, 'lobby');

  kv.n = 0;
  const idle = await games.playerView(pin, p.id, p.token, { since: first.step, beat: false });
  assert.deepEqual(idle, { unchanged: true, step: first.step });
  assert.equal(kv.n, 1);

  kv.n = 0;
  await games.playerView(pin, p.id, p.token, { since: first.step, beat: true });
  assert.equal(kv.n, 3);

  // The game moves on: the same poll now returns the question, without the answer.
  await games.advance(pin);
  const q = await games.playerView(pin, p.id, p.token, { since: first.step, beat: false });
  assert.equal(q.state, 'question');
  assert.equal(q.question.text, '1+1 ?');
  assert.equal(JSON.stringify(q).includes('"correct"'), false);

  // Answering costs a handful of commands, not a full reload.
  t += 1000;
  kv.n = 0;
  await games.join(pin, 'Malo'); // a second player keeps the question open
  kv.n = 0;
  await games.answer(pin, p.id, p.token, 0, 1);
  assert.ok(kv.n <= 5, `answer used ${kv.n} commands`);
});

test('a removed player is detected by the presence beat', async () => {
  const { games } = setup();
  const { pin } = await games.create(QUIZ);
  const p = (await games.join(pin, 'Noé')).player;
  const v = await games.playerView(pin, p.id, p.token);
  await games.kick(pin, p.id);
  await assert.rejects(games.playerView(pin, p.id, p.token, { since: v.step, beat: true }), (e) => e.status === 403);
});

test('the time limit closes the question for phones that only poll', async () => {
  const { games, clock } = setup();
  const { pin } = await games.create(QUIZ);
  const p = (await games.join(pin, 'Ilan')).player;
  await games.join(pin, 'Rose');
  await games.advance(pin);
  const q = await games.playerView(pin, p.id, p.token);
  clock.tick(10_000 + 2000);
  const after = await games.playerView(pin, p.id, p.token, { since: q.step, beat: false });
  assert.equal(after.state, 'reveal');
  assert.equal(after.result.correctIndex, 1);
});

test('a question with no time limit never auto-closes, scores flat, and only the admin advances it', async () => {
  const { games, store, clock } = setup();
  const quiz = await store.saveQuiz(null, {
    ...QUIZ,
    questions: [{ text: 'Sans limite ?', choices: ['Oui', 'Non'], correct: 0, time: null }, QUIZ.questions[1]],
  });
  assert.equal(quiz.questions[0].time, null);
  const { pin } = await games.create(quiz);
  const p = (await games.join(pin, 'Ilan')).player;
  const other = (await games.join(pin, 'Rose')).player;
  await games.advance(pin);

  const view = await games.playerView(pin, p.id, p.token);
  assert.equal(view.question.time, null);
  assert.equal(view.remainingMs, null, 'no countdown to show without a limit');

  // A long time passes, well past any ordinary limit: the question stays open on its own.
  clock.tick(5 * 60 * 1000);
  const host = await games.hostView(pin);
  assert.equal(host.state, 'question', 'no timer, no auto-reveal');
  assert.equal(host.remainingMs, null);

  // Everyone online answers; with a time limit this closes the question early, but not here.
  await games.answer(pin, p.id, p.token, 0, 0);
  await games.answer(pin, other.id, other.token, 0, 0);
  assert.equal((await games.hostView(pin)).state, 'question', 'still waits for the admin, even once everyone answered');

  // The admin alone moves it on.
  await games.advance(pin, { expectStep: view.step });
  const after = await games.playerView(pin, p.id, p.token, { since: view.step });
  assert.equal(after.state, 'reveal');
  assert.equal(after.result.points, 1000, 'full points: no time pressure on an untimed question');
});

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('question images: upload, validation, cleanup and public state', async () => {
  const { kv, store, games } = setup();
  await assert.rejects(store.saveImage('data:text/html;base64,PGI+'), /Format/);
  await assert.rejects(store.saveImage(`data:image/png;base64,${'A'.repeat(700 * 1024)}`), /450 Ko/);

  const { id, url } = await store.saveImage(PNG_1PX);
  assert.equal(url, `/api/images/${id}`);
  const img = await store.getImage(id);
  assert.equal(img.type, 'image/png');
  assert.equal(img.body[1], 0x50); // "P" of the PNG signature
  assert.equal(await store.getImage('../etc/passwd'), null);
  const ttl = async () => (await kv.exec([['TTL', `img:${id}`]]))[0];
  assert.ok((await ttl()) > 0, 'an upload not yet saved in a quiz expires');

  const withImage = { ...QUIZ, questions: [{ ...QUIZ.questions[0], image: id }, { ...QUIZ.questions[1], image: 'not-an-id' }] };
  const quiz = await store.saveQuiz(null, withImage);
  assert.equal(quiz.questions[0].image, id);
  assert.equal(quiz.questions[1].image, null, 'unknown image ids are dropped');
  assert.equal(await ttl(), -1, 'a saved quiz keeps its image');

  const game = await games.create(quiz);
  const p = (await games.join(game.pin, 'Ada')).player;
  await games.advance(game.pin, { expectStep: 0 });
  const view = await games.playerView(game.pin, p.id, p.token, {});
  assert.equal(view.question.image, url);
  assert.equal(view.question.correct, undefined);

  // Another quiz uses the same image: removing it from the first one keeps it.
  const other = await store.saveQuiz(null, withImage);
  await store.saveQuiz(quiz.id, QUIZ);
  assert.equal(await ttl(), -1);
  await store.deleteQuiz(other.id);
  assert.ok((await ttl()) > 0, 'an image no quiz uses any more expires');
});
