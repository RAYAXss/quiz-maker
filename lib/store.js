'use strict';

const crypto = require('crypto');

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
    this.expose = true;
  }
}

/* Quizzes and finished-game results, stored in the key-value backend. */

const SAMPLE = {
  title: 'Quiz d’exemple : la France',
  description: 'Cinq questions pour tester une partie. Modifiez-le ou supprimez-le.',
  questions: [
    { text: 'Quel fleuve traverse Lyon et Avignon ?', choices: ['La Loire', 'Le Rhône', 'La Seine', 'La Garonne'], correct: 1, time: 20 },
    { text: 'Combien de régions compte la France métropolitaine ?', choices: ['13', '18', '22', '27'], correct: 0, time: 20 },
    { text: 'Le mont Blanc est le plus haut sommet d’Europe occidentale.', choices: ['Vrai', 'Faux'], correct: 0, time: 10 },
    { text: 'Quelle ville accueille le Festival de Cannes ?', choices: ['Nice', 'Marseille', 'Cannes'], correct: 2, time: 15 },
    { text: 'En quelle année a eu lieu la prise de la Bastille ?', choices: ['1715', '1789', '1815', '1848'], correct: 1, time: 20 },
  ],
};

const LIMITS = { title: 120, description: 400, question: 300, choice: 120, questions: 100 };

/** Validate and normalise a quiz coming from the editor. Throws Error with a readable message. */
function validateQuiz(input) {
  // French typography: thin no-break space before ? ! : ; so marks never wrap alone.
  const str = (v, max) => String(v ?? '').trim().replace(/[ \u00a0]+([?!:;»])/g, '\u202f$1').slice(0, max);
  const title = str(input?.title, LIMITS.title);
  if (!title) throw new ValidationError('Donnez un titre au quiz.');
  const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
  if (rawQuestions.length === 0) throw new ValidationError('Ajoutez au moins une question.');
  if (rawQuestions.length > LIMITS.questions) {
    throw new ValidationError(`Un quiz peut contenir ${LIMITS.questions} questions au maximum.`);
  }
  const questions = rawQuestions.map((q, i) => {
    const n = i + 1;
    const text = str(q?.text, LIMITS.question);
    if (!text) throw new ValidationError(`La question ${n} n’a pas d’énoncé.`);
    const choices = (Array.isArray(q.choices) ? q.choices : [])
      .map((c) => str(c, LIMITS.choice));
    if (choices.length < 2 || choices.length > 4) {
      throw new ValidationError(`La question ${n} doit avoir entre 2 et 4 réponses.`);
    }
    if (choices.some((c) => !c)) throw new ValidationError(`La question ${n} a une réponse vide.`);
    const correct = Number(q.correct);
    if (!Number.isInteger(correct) || correct < 0 || correct >= choices.length) {
      throw new ValidationError(`Indiquez la bonne réponse de la question ${n}.`);
    }
    const time = Math.min(120, Math.max(5, Math.round(Number(q.time) || 20)));
    return { id: q.id && /^[\w-]{1,40}$/.test(q.id) ? q.id : crypto.randomUUID(), text, choices, correct, time };
  });
  return { title, description: str(input.description, LIMITS.description), questions };
}

const QUIZZES = 'quizzes';
const RESULTS = 'results';
const MAX_RESULTS = 200;

function createStore(kv) {
  const parse = (s) => (s ? JSON.parse(s) : null);

  return {
    async listQuizzes() {
      const [flat, seeded] = await kv.exec([['HGETALL', QUIZZES], ['GET', 'seeded']]);
      if (!seeded) {
        // First run: start with an example so the dashboard is not empty.
        const [first] = await kv.exec([['SET', 'seeded', '1', 'NX']]);
        if (first) {
          const quiz = await this.saveQuiz(null, SAMPLE);
          return [quiz];
        }
      }
      const list = [];
      for (let i = 1; i < flat.length; i += 2) list.push(JSON.parse(flat[i]));
      return list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    async getQuiz(id) {
      const [raw] = await kv.exec([['HGET', QUIZZES, String(id)]]);
      return parse(raw);
    },
    async saveQuiz(id, input) {
      const clean = validateQuiz(input);
      const now = new Date().toISOString();
      const existing = id ? await this.getQuiz(id) : null;
      const quiz = existing
        ? { ...existing, ...clean, updatedAt: now }
        : { id: crypto.randomUUID(), ...clean, createdAt: now, updatedAt: now };
      await kv.exec([['HSET', QUIZZES, quiz.id, JSON.stringify(quiz)]]);
      return quiz;
    },
    async deleteQuiz(id) {
      await kv.exec([['HDEL', QUIZZES, String(id)]]);
    },
    async countQuizzes() {
      const [n] = await kv.exec([['HLEN', QUIZZES]]);
      return n;
    },

    async listResultsRaw() {
      const [rows] = await kv.exec([['LRANGE', RESULTS, 0, -1]]);
      return rows.map((raw) => ({ raw, value: JSON.parse(raw) }));
    },
    async listResults() {
      return (await this.listResultsRaw()).map((r) => r.value);
    },
    async getResult(id) {
      return (await this.listResults()).find((r) => r.id === id) || null;
    },
    async addResult(summary) {
      const entry = { id: crypto.randomUUID(), ...summary };
      await kv.exec([
        ['LPUSH', RESULTS, JSON.stringify(entry)],
        ['LTRIM', RESULTS, 0, MAX_RESULTS - 1],
      ]);
      return entry;
    },
    async deleteResult(id) {
      const row = (await this.listResultsRaw()).find((r) => r.value.id === id);
      if (row) await kv.exec([['LREM', RESULTS, 1, row.raw]]);
    },
  };
}

module.exports = { createStore, validateQuiz, ValidationError };
