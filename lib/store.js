'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** Tiny JSON-file store. Good enough for one server; swap for a database later. */
class JsonStore {
  constructor(file, fallback) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      this.data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      this.data = fallback;
    }
  }

  save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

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
  if (!title) throw new Error('Donnez un titre au quiz.');
  const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
  if (rawQuestions.length === 0) throw new Error('Ajoutez au moins une question.');
  if (rawQuestions.length > LIMITS.questions) {
    throw new Error(`Un quiz peut contenir ${LIMITS.questions} questions au maximum.`);
  }
  const questions = rawQuestions.map((q, i) => {
    const n = i + 1;
    const text = str(q?.text, LIMITS.question);
    if (!text) throw new Error(`La question ${n} n’a pas d’énoncé.`);
    const choices = (Array.isArray(q.choices) ? q.choices : [])
      .map((c) => str(c, LIMITS.choice));
    if (choices.length < 2 || choices.length > 4) {
      throw new Error(`La question ${n} doit avoir entre 2 et 4 réponses.`);
    }
    if (choices.some((c) => !c)) throw new Error(`La question ${n} a une réponse vide.`);
    const correct = Number(q.correct);
    if (!Number.isInteger(correct) || correct < 0 || correct >= choices.length) {
      throw new Error(`Indiquez la bonne réponse de la question ${n}.`);
    }
    const time = Math.min(120, Math.max(5, Math.round(Number(q.time) || 20)));
    return { id: q.id && /^[\w-]{1,40}$/.test(q.id) ? q.id : crypto.randomUUID(), text, choices, correct, time };
  });
  return { title, description: str(input.description, LIMITS.description), questions };
}

function createStores(dir) {
  const quizzes = new JsonStore(path.join(dir, 'quizzes.json'), null);
  if (!quizzes.data) {
    // First run: start with an example so the dashboard is not empty.
    const now = new Date().toISOString();
    quizzes.data = { quizzes: [{ id: crypto.randomUUID(), ...validateQuiz(SAMPLE), createdAt: now, updatedAt: now }] };
    quizzes.save();
  }
  const results = new JsonStore(path.join(dir, 'results.json'), { results: [] });

  return {
    listQuizzes() {
      return quizzes.data.quizzes;
    },
    getQuiz(id) {
      return quizzes.data.quizzes.find((q) => q.id === id) || null;
    },
    saveQuiz(id, input) {
      const clean = validateQuiz(input);
      const now = new Date().toISOString();
      let quiz = id ? this.getQuiz(id) : null;
      if (quiz) {
        Object.assign(quiz, clean, { updatedAt: now });
      } else {
        quiz = { id: crypto.randomUUID(), ...clean, createdAt: now, updatedAt: now };
        quizzes.data.quizzes.unshift(quiz);
      }
      quizzes.save();
      return quiz;
    },
    deleteQuiz(id) {
      const before = quizzes.data.quizzes.length;
      quizzes.data.quizzes = quizzes.data.quizzes.filter((q) => q.id !== id);
      quizzes.save();
      return quizzes.data.quizzes.length < before;
    },
    listResults() {
      return results.data.results;
    },
    getResult(id) {
      return results.data.results.find((r) => r.id === id) || null;
    },
    addResult(summary) {
      const entry = { id: crypto.randomUUID(), ...summary };
      results.data.results.unshift(entry);
      results.data.results = results.data.results.slice(0, 500);
      results.save();
      return entry;
    },
    deleteResult(id) {
      results.data.results = results.data.results.filter((r) => r.id !== id);
      results.save();
    },
  };
}

module.exports = { createStores, validateQuiz };
