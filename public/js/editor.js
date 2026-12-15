import { $, h, api, toast, LETTERS } from '/js/common.js';

const id = location.pathname.split('/').pop();
const isNew = id === 'new';
const TIMES = [5, 10, 15, 20, 30, 45, 60, 90, 120];

let quiz = { title: '', description: '', questions: [] };
let dirty = false;

const blankQuestion = () => ({ text: '', choices: ['', '', '', ''], correct: 0, time: 20 });

function mark() {
  dirty = true;
}

function renderQuestions() {
  const root = $('#questions');
  const qs = quiz.questions;
  $('#count').textContent = `${qs.length} question${qs.length > 1 ? 's' : ''}`;

  root.replaceChildren(
    ...qs.map((q, qi) => {
      const group = `correct-${qi}`;
      const choiceRows = q.choices.map((c, ci) => {
        const input = h('input.field', {
          value: c,
          maxlength: 120,
          placeholder: `Réponse ${LETTERS[ci]}`,
          'aria-label': `Question ${qi + 1}, réponse ${LETTERS[ci]}`,
          oninput: (e) => { q.choices[ci] = e.target.value; mark(); },
        });
        const radio = h('input', {
          type: 'radio',
          name: group,
          checked: q.correct === ci,
          onchange: () => { q.correct = ci; mark(); renderQuestions(); },
        });
        return h('div', { class: `choice opt-${ci}${q.correct === ci ? ' is-correct' : ''}` },
          h('span.letter', { style: { background: 'var(--opt)', color: 'var(--opt-fg, #fff)' } }, LETTERS[ci]),
          input,
          h('label.correct-toggle', radio, 'Bonne réponse'),
          q.choices.length > 2
            ? h('button.btn.small.ghost', {
                type: 'button',
                'aria-label': `Retirer la réponse ${LETTERS[ci]}`,
                onclick: () => {
                  q.choices.splice(ci, 1);
                  if (q.correct === ci) q.correct = 0;
                  else if (q.correct > ci) q.correct -= 1;
                  mark();
                  renderQuestions();
                },
              }, 'Retirer')
            : h('span'));
      });

      const move = (delta) => {
        const to = qi + delta;
        [qs[qi], qs[to]] = [qs[to], qs[qi]];
        mark();
        renderQuestions();
      };

      return h('article.panel.q-card', { 'aria-label': `Question ${qi + 1}` },
        h('div.q-card-head',
          h('span.q-num', qi + 1),
          h('h3', 'Énoncé'),
          h('div.q-tools',
            h('button.btn.small.ghost', { type: 'button', disabled: qi === 0, onclick: () => move(-1), 'aria-label': 'Monter la question' }, 'Monter'),
            h('button.btn.small.ghost', { type: 'button', disabled: qi === qs.length - 1, onclick: () => move(1), 'aria-label': 'Descendre la question' }, 'Descendre'),
            h('button.btn.small.ghost', { type: 'button', onclick: () => { qs.splice(qi + 1, 0, structuredClone({ ...q, id: undefined })); mark(); renderQuestions(); } }, 'Dupliquer'),
            h('button.btn.small.danger', { type: 'button', disabled: qs.length === 1, onclick: () => { qs.splice(qi, 1); mark(); renderQuestions(); } }, 'Supprimer'))),
        h('textarea.field', {
          rows: 2,
          maxlength: 300,
          placeholder: 'Ex. Quelle est la capitale de l’Australie ?',
          'aria-label': `Énoncé de la question ${qi + 1}`,
          oninput: (e) => { q.text = e.target.value; mark(); },
        }, q.text),
        h('div.choices', choiceRows),
        h('div.q-foot',
          q.choices.length < 4
            ? h('button.btn.small.secondary', { type: 'button', onclick: () => { q.choices.push(''); mark(); renderQuestions(); } }, 'Ajouter une réponse')
            : null,
          h('span',
            h('label', { for: `time-${qi}` }, 'Temps pour répondre'),
            h('select.field', {
              id: `time-${qi}`,
              onchange: (e) => { q.time = Number(e.target.value); mark(); },
            }, TIMES.map((t) => h('option', { value: t, selected: q.time === t }, `${t} s`))))));
    })
  );
}

$('#add-q').addEventListener('click', () => {
  quiz.questions.push(blankQuestion());
  mark();
  renderQuestions();
  const cards = document.querySelectorAll('.q-card textarea');
  cards[cards.length - 1]?.focus();
});

$('#title').addEventListener('input', (e) => { quiz.title = e.target.value; mark(); });
$('#description').addEventListener('input', (e) => { quiz.description = e.target.value; mark(); });

$('#editor').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#error').textContent = '';
  $('#save').disabled = true;
  try {
    const saved = isNew
      ? await api('/api/admin/quizzes', { method: 'POST', body: quiz })
      : await api(`/api/admin/quizzes/${id}`, { method: 'PUT', body: quiz });
    dirty = false;
    toast('Quiz enregistré');
    if (isNew) history.replaceState(null, '', `/admin/quiz/${saved.id}`);
    setTimeout(() => (location.href = '/admin'), 500);
  } catch (err) {
    $('#error').textContent = err.message;
  } finally {
    $('#save').disabled = false;
  }
});

window.addEventListener('beforeunload', (e) => {
  if (dirty) e.preventDefault();
});

(async () => {
  if (!isNew) {
    try {
      quiz = await api(`/api/admin/quizzes/${id}`);
      $('#page-title').textContent = 'Modifier le quiz';
      document.title = `${quiz.title} · Modifier`;
    } catch (e) {
      toast(e.message);
      return;
    }
  } else {
    quiz.questions.push(blankQuestion());
  }
  $('#title').value = quiz.title;
  $('#description').value = quiz.description || '';
  renderQuestions();
  if (isNew) $('#title').focus();
})();
