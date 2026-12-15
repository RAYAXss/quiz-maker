'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Game, scoreFor, cleanName } = require('../lib/game');
const { validateQuiz } = require('../lib/store');

const quiz = {
  id: 'q1',
  title: 'Test',
  questions: [
    { text: '1+1 ?', choices: ['1', '2', '3'], correct: 1, time: 10 },
    { text: 'Ciel ?', choices: ['Bleu', 'Vert'], correct: 0, time: 20 },
  ],
};

function clockGame() {
  let t = 1_000_000;
  const game = new Game({ pin: '123456', quiz, now: () => t });
  return { game, tick: (ms) => (t += ms) };
}

test('score is 1000 when instant and 500 at the buzzer', () => {
  assert.equal(scoreFor(0, 10000), 1000);
  assert.equal(scoreFor(10000, 10000), 500);
  assert.equal(scoreFor(5000, 10000), 750);
});

test('names are trimmed, deduplicated case-insensitively and length checked', () => {
  const { game } = clockGame();
  assert.equal(cleanName('  Ana   Lou \n'), 'Ana Lou');
  assert.ok(game.join('Ana').player);
  assert.match(game.join('ana').error, /déjà pris/);
  assert.match(game.join('a').error, /2 caractères/);
});

test('token resumes the same player after a disconnect', () => {
  const { game } = clockGame();
  const { player } = game.join('Bob');
  game.disconnect(player.id);
  assert.equal(game.connectedPlayers().length, 0);
  const again = game.join(null, player.token);
  assert.equal(again.player.id, player.id);
  assert.ok(again.resumed);
  assert.equal(game.connectedPlayers().length, 1);
});

test('full game flow with scoring, stats and ranking', () => {
  const { game, tick } = clockGame();
  const a = game.join('Alice').player;
  const b = game.join('Bruno').player;

  assert.ok(game.nextQuestion());
  tick(2000);
  assert.deepEqual(game.answer(a.id, 1), { ok: true });
  assert.match(game.answer(a.id, 0).error, /déjà/);
  assert.equal(game.allAnswered(), false);
  tick(3000);
  game.answer(b.id, 0);
  assert.equal(game.allAnswered(), true);
  game.reveal();
  assert.equal(a.score, 900); // 2s of 10s
  assert.equal(b.score, 0);

  const s1 = game.questionStats(0);
  assert.deepEqual(s1.counts, [1, 1, 0]);
  assert.equal(s1.accuracy, 0.5);
  assert.equal(s1.avgMs, 3500);

  assert.ok(game.showLeaderboard());
  assert.ok(game.nextQuestion());
  assert.match(game.answer(a.id, 5).error, /invalide/);
  tick(20_000);
  game.answer(b.id, 0);
  game.reveal();
  assert.equal(b.score, 500);
  assert.equal(a.streak, 0);

  game.showLeaderboard();
  assert.equal(game.nextQuestion(), false);
  assert.equal(game.state, 'ended');

  const sum = game.summary();
  assert.equal(sum.questions.length, 2);
  assert.equal(sum.playerCount, 2);
  assert.equal(sum.answerRate, 0.75);
  assert.deepEqual(sum.players.map((p) => p.name), ['Alice', 'Bruno']);
  assert.equal(sum.players[0].missed, 1);
  assert.match(game.join('Zoé').error, /terminée/);
});

test('late joiners are not counted as missing earlier questions', () => {
  const { game } = clockGame();
  game.join('Early');
  game.nextQuestion();
  game.reveal();
  game.showLeaderboard();
  game.nextQuestion();
  const late = game.join('Late').player;
  game.answer(late.id, 0);
  game.reveal();
  assert.equal(game.questionStats(0).eligible, 1);
  assert.equal(game.questionStats(1).eligible, 2);
  assert.equal(game.playerStats(late).missed, 0);
});

test('quiz validation explains what is wrong', () => {
  assert.throws(() => validateQuiz({ title: '', questions: [] }), /titre/);
  assert.throws(() => validateQuiz({ title: 'x', questions: [] }), /au moins une question/);
  assert.throws(
    () => validateQuiz({ title: 'x', questions: [{ text: 'q', choices: ['a'], correct: 0 }] }),
    /entre 2 et 4/
  );
  assert.throws(
    () => validateQuiz({ title: 'x', questions: [{ text: 'q', choices: ['a', 'b'], correct: 3 }] }),
    /bonne réponse/
  );
  const ok = validateQuiz({ title: ' T ', questions: [{ text: 'q', choices: ['a', 'b'], correct: '1', time: 999 }] });
  assert.equal(ok.title, 'T');
  assert.equal(ok.questions[0].correct, 1);
  assert.equal(ok.questions[0].time, 120);
});
