'use strict';

const crypto = require('crypto');

const MAX_PLAYERS = 500;
const NAME_MAX = 20;

/** Points for a correct answer: 1000 when instant, down to 500 at the buzzer. */
function scoreFor(elapsedMs, limitMs) {
  const ratio = Math.min(Math.max(elapsedMs / limitMs, 0), 1);
  return Math.round(1000 * (1 - ratio / 2));
}

function cleanName(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX);
}

/**
 * One live session of a quiz. Pure state machine: the caller wires timers and sockets.
 * States: lobby -> question -> reveal -> leaderboard -> question ... -> ended
 */
class Game {
  constructor({ pin, quiz, now = Date.now }) {
    this.pin = pin;
    this.quiz = quiz;
    this.now = now;
    this.state = 'lobby';
    this.qIndex = -1;
    this.questionStartedAt = 0;
    this.players = new Map(); // id -> player
    this.createdAt = now();
    this.startedAt = null;
    this.endedAt = null;
    this.peakConnected = 0;
  }

  get question() {
    return this.quiz.questions[this.qIndex] || null;
  }

  get total() {
    return this.quiz.questions.length;
  }

  connectedPlayers() {
    return [...this.players.values()].filter((p) => p.connected);
  }

  /** Add a player, or resume one by token. Returns { player } or { error }. */
  join(rawName, token) {
    if (token) {
      const existing = [...this.players.values()].find((p) => p.token === token);
      if (existing) {
        existing.connected = true;
        this.trackPeak();
        return { player: existing, resumed: true };
      }
    }
    if (this.state === 'ended') return { error: 'Cette partie est terminée.' };
    const name = cleanName(rawName);
    if (name.length < 2) return { error: 'Choisissez un pseudo d’au moins 2 caractères.' };
    const taken = [...this.players.values()].some(
      (p) => p.name.toLocaleLowerCase('fr') === name.toLocaleLowerCase('fr')
    );
    if (taken) return { error: `Le pseudo « ${name} » est déjà pris dans cette partie.` };
    if (this.players.size >= MAX_PLAYERS) return { error: 'La partie est complète.' };

    const player = {
      id: crypto.randomUUID(),
      token: crypto.randomBytes(18).toString('base64url'),
      name,
      score: 0,
      streak: 0,
      answers: {}, // qIndex -> { choice, correct, ms, points }
      connected: true,
      joinedAt: this.now(),
      joinedDuring: this.qIndex, // -1 = lobby
    };
    this.players.set(player.id, player);
    this.trackPeak();
    return { player };
  }

  trackPeak() {
    this.peakConnected = Math.max(this.peakConnected, this.connectedPlayers().length);
  }

  disconnect(playerId) {
    const p = this.players.get(playerId);
    if (p) p.connected = false;
  }

  kick(playerId) {
    return this.players.delete(playerId);
  }

  /** Move to the next question, or end the game. */
  nextQuestion() {
    if (this.qIndex + 1 >= this.total) {
      this.end();
      return false;
    }
    if (this.startedAt === null) this.startedAt = this.now();
    this.qIndex += 1;
    this.state = 'question';
    this.questionStartedAt = this.now();
    return true;
  }

  timeLimitMs() {
    return (this.question?.time || 20) * 1000;
  }

  remainingMs() {
    if (this.state !== 'question') return 0;
    return Math.max(0, this.timeLimitMs() - (this.now() - this.questionStartedAt));
  }

  answer(playerId, choice) {
    if (this.state !== 'question') return { error: 'Les réponses sont fermées.' };
    const p = this.players.get(playerId);
    if (!p) return { error: 'Joueur inconnu.' };
    if (p.answers[this.qIndex]) return { error: 'Réponse déjà envoyée.' };
    const q = this.question;
    if (!Number.isInteger(choice) || choice < 0 || choice >= q.choices.length) {
      return { error: 'Réponse invalide.' };
    }
    const ms = Math.min(this.now() - this.questionStartedAt, this.timeLimitMs());
    const correct = choice === q.correct;
    const points = correct ? scoreFor(ms, this.timeLimitMs()) : 0;
    p.answers[this.qIndex] = { choice, correct, ms, points };
    return { ok: true };
  }

  answeredCount() {
    let n = 0;
    for (const p of this.players.values()) if (p.answers[this.qIndex]) n += 1;
    return n;
  }

  allAnswered() {
    const live = this.connectedPlayers();
    return live.length > 0 && live.every((p) => p.answers[this.qIndex]);
  }

  /** Close the current question and apply points. */
  reveal() {
    if (this.state !== 'question') return false;
    this.state = 'reveal';
    for (const p of this.players.values()) {
      const a = p.answers[this.qIndex];
      if (a && a.correct) {
        p.streak += 1;
        p.score += a.points;
      } else {
        p.streak = 0;
      }
    }
    return true;
  }

  showLeaderboard() {
    if (this.state !== 'reveal') return false;
    this.state = 'leaderboard';
    return true;
  }

  end() {
    if (this.state === 'question') this.reveal();
    this.state = 'ended';
    this.endedAt = this.now();
  }

  ranking() {
    return [...this.players.values()]
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'fr'))
      .map((p, i) => ({ rank: i + 1, id: p.id, name: p.name, score: p.score, streak: p.streak }));
  }

  rankOf(playerId) {
    return this.ranking().find((r) => r.id === playerId)?.rank ?? null;
  }

  /** Per-question figures for questions already played. */
  questionStats(index) {
    const q = this.quiz.questions[index];
    const counts = q.choices.map(() => 0);
    let answered = 0;
    let correct = 0;
    let totalMs = 0;
    let eligible = 0;
    for (const p of this.players.values()) {
      if (p.joinedDuring <= index) eligible += 1;
      const a = p.answers[index];
      if (!a) continue;
      answered += 1;
      counts[a.choice] += 1;
      totalMs += a.ms;
      if (a.correct) correct += 1;
    }
    return {
      index,
      text: q.text,
      choices: q.choices,
      correctIndex: q.correct,
      counts,
      answered,
      eligible,
      correct,
      accuracy: answered ? correct / answered : 0,
      avgMs: answered ? Math.round(totalMs / answered) : 0,
      answerRate: eligible ? answered / eligible : 0,
    };
  }

  playerStats(p) {
    const played = Math.max(0, this.state === 'question' ? this.qIndex : this.qIndex + 1);
    const list = Object.values(p.answers);
    const correct = list.filter((a) => a.correct).length;
    const totalMs = list.reduce((s, a) => s + a.ms, 0);
    return {
      id: p.id,
      name: p.name,
      score: p.score,
      connected: p.connected,
      joinedAt: p.joinedAt,
      answered: list.length,
      correct,
      accuracy: list.length ? correct / list.length : 0,
      avgMs: list.length ? Math.round(totalMs / list.length) : 0,
      missed: Math.max(0, played - list.length - Math.max(0, p.joinedDuring)),
    };
  }

  /** Whole-game summary used by dashboards and saved results. */
  summary() {
    const playedCount = this.state === 'question' ? this.qIndex : this.qIndex + 1;
    const questions = [];
    for (let i = 0; i < playedCount; i += 1) questions.push(this.questionStats(i));
    const totalAnswers = questions.reduce((s, q) => s + q.answered, 0);
    const totalCorrect = questions.reduce((s, q) => s + q.correct, 0);
    const totalEligible = questions.reduce((s, q) => s + q.eligible, 0);
    const players = [...this.players.values()].map((p) => this.playerStats(p));
    const rankMap = new Map(this.ranking().map((r) => [r.id, r.rank]));
    players.forEach((p) => (p.rank = rankMap.get(p.id)));
    players.sort((a, b) => a.rank - b.rank);
    return {
      pin: this.pin,
      quizId: this.quiz.id,
      quizTitle: this.quiz.title,
      state: this.state,
      qIndex: this.qIndex,
      total: this.total,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      playerCount: this.players.size,
      connectedCount: this.connectedPlayers().length,
      peakConnected: this.peakConnected,
      accuracy: totalAnswers ? totalCorrect / totalAnswers : 0,
      answerRate: totalEligible ? totalAnswers / totalEligible : 0,
      avgMs: totalAnswers
        ? Math.round(questions.reduce((s, q) => s + q.avgMs * q.answered, 0) / totalAnswers)
        : 0,
      questions,
      players,
    };
  }
}

function makePin(existing) {
  for (;;) {
    const pin = String(crypto.randomInt(100000, 1000000));
    if (!existing.has(pin)) return pin;
  }
}

module.exports = { Game, makePin, scoreFor, cleanName, NAME_MAX };
