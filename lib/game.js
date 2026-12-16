'use strict';

/* Pure game rules: scoring and statistics. No I/O here. */

const NAME_MAX = 20;
const ONLINE_MS = 12000; // a player who has not confirmed presence for this long is shown as disconnected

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
 * The window a question's score decays over. `time: null` means "no time limit": the
 * admin advances manually, and since there is no race to beat, every correct answer
 * scores the full 1000 points (elapsedMs / Infinity is always 0).
 */
const limitMs = (q) => (q?.time ? q.time * 1000 : q?.time === null ? Infinity : 20 * 1000);

/**
 * Apply one question's answers to players. Returns updated copies.
 * answers: { playerId: { choice, ms } }
 */
function applyQuestion(question, players, answers) {
  return players.map((p) => {
    const a = answers[p.id];
    const correct = Boolean(a) && a.choice === question.correct;
    return correct
      ? { ...p, score: p.score + scoreFor(a.ms, limitMs(question)), streak: p.streak + 1 }
      : { ...p, streak: 0 };
  });
}

function questionStats(question, index, players, answers) {
  const counts = question.choices.map(() => 0);
  let answered = 0;
  let correct = 0;
  let totalMs = 0;
  const eligible = players.filter((p) => p.joinedDuring <= index).length;
  for (const p of players) {
    const a = answers[p.id];
    if (!a) continue;
    answered += 1;
    counts[a.choice] += 1;
    totalMs += a.ms;
    if (a.choice === question.correct) correct += 1;
  }
  return {
    index,
    text: question.text,
    image: question.image || null,
    choices: question.choices,
    correctIndex: question.correct,
    counts,
    answered,
    eligible,
    correct,
    accuracy: answered ? correct / answered : 0,
    avgMs: answered ? Math.round(totalMs / answered) : 0,
    answerRate: eligible ? Math.min(1, answered / eligible) : 0,
  };
}

function rank(players) {
  return [...players]
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'fr'))
    .map((p, i) => ({ rank: i + 1, id: p.id, name: p.name, score: p.score, streak: p.streak }));
}

/** Number of questions whose results are final. */
function closedCount(meta) {
  if (meta.qIndex < 0) return 0;
  return meta.state === 'question' ? meta.qIndex : meta.qIndex + 1;
}

/**
 * Whole-game figures.
 * allAnswers: array indexed by question of { playerId: { choice, ms } }
 * seen: { playerId: lastSeenMs }
 */
function summarize({ meta, players, allAnswers: given, answers, seen = {}, peak = 0, now = Date.now() }) {
  const allAnswers = given || answers || [];
  const closed = closedCount(meta);
  const questions = [];
  for (let i = 0; i < closed; i += 1) {
    questions.push(questionStats(meta.quiz.questions[i], i, players, allAnswers[i] || {}));
  }
  const totalAnswers = questions.reduce((s, q) => s + q.answered, 0);
  const totalCorrect = questions.reduce((s, q) => s + q.correct, 0);
  const totalEligible = questions.reduce((s, q) => s + q.eligible, 0);
  const ranks = new Map(rank(players).map((r) => [r.id, r.rank]));
  const online = (p) => now - (seen[p.id] || 0) < ONLINE_MS;

  const playerRows = players
    .map((p) => {
      let answered = 0;
      let correct = 0;
      let ms = 0;
      for (let i = 0; i < closed; i += 1) {
        const a = allAnswers[i]?.[p.id];
        if (!a) continue;
        answered += 1;
        ms += a.ms;
        if (a.choice === meta.quiz.questions[i].correct) correct += 1;
      }
      const eligible = Math.max(0, closed - Math.max(0, p.joinedDuring));
      return {
        id: p.id,
        name: p.name,
        rank: ranks.get(p.id),
        score: p.score,
        connected: online(p),
        joinedAt: p.joinedAt,
        answered,
        correct,
        accuracy: answered ? correct / answered : 0,
        avgMs: answered ? Math.round(ms / answered) : 0,
        missed: Math.max(0, eligible - answered),
      };
    })
    .sort((a, b) => a.rank - b.rank);

  const connectedCount = playerRows.filter((p) => p.connected).length;
  return {
    pin: meta.pin,
    quizId: meta.quiz.id,
    quizTitle: meta.quiz.title,
    state: meta.state,
    qIndex: meta.qIndex,
    total: meta.quiz.questions.length,
    createdAt: meta.createdAt,
    startedAt: meta.startedAt,
    endedAt: meta.endedAt,
    playerCount: players.length,
    connectedCount,
    peakConnected: Math.max(peak, connectedCount),
    accuracy: totalAnswers ? totalCorrect / totalAnswers : 0,
    answerRate: totalEligible ? totalAnswers / totalEligible : 0,
    avgMs: totalAnswers
      ? Math.round(questions.reduce((s, q) => s + q.avgMs * q.answered, 0) / totalAnswers)
      : 0,
    questions,
    players: playerRows,
  };
}

module.exports = { scoreFor, cleanName, applyQuestion, questionStats, rank, summarize, closedCount, limitMs, NAME_MAX, ONLINE_MS };
