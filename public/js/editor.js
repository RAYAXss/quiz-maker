import { $, h, api, toast, LETTERS, mediaFrame } from '/js/common.js';

const id = location.pathname.split('/').pop();
const isNew = id === 'new';
const TIMES = [5, 10, 15, 20, 30, 45, 60, 90, 120];

let quiz = { title: '', description: '', showLeaderboard: true, questions: [] };
let dirty = false;

const blankQuestion = () => ({ text: '', choices: ['', '', '', ''], correct: 0, time: 20, image: null });
const IMAGE_TARGET = 350 * 1024;

/** Text areas grow with their content, so long questions and answers stay readable while editing. */
function grow(el) {
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight + 2}px`;
}

function counter(value, max) {
  const el = h('span.counter.mono', `${value.length}/${max}`);
  el.classList.toggle('near', value.length > max * 0.85);
  return el;
}

function autoField({ value, max, rows = 1, placeholder, label, onInput }) {
  const count = counter(value, max);
  const area = h('textarea.field.autogrow', {
    rows,
    maxlength: max,
    placeholder,
    'aria-label': label,
    oninput: (e) => {
      onInput(e.target.value);
      grow(e.target);
      count.textContent = `${e.target.value.length}/${max}`;
      count.classList.toggle('near', e.target.value.length > max * 0.85);
      mark();
    },
  }, value);
  return { area, count };
}

/** Resize and compress in the browser: photos from a phone are often 5 MB. */
async function compress(file) {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  for (const side of [1600, 1280, 1024, 800]) {
    const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.82, 0.7, 0.6]) {
      let blob = await new Promise((r) => canvas.toBlob(r, 'image/webp', quality));
      if (!blob || blob.type !== 'image/webp') blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
      if (blob && blob.size <= IMAGE_TARGET) return blob;
    }
  }
  throw new Error('Impossible de compresser cette image : essayez une image plus petite.');
}

async function uploadImage(q, file, button) {
  if (!file.type.startsWith('image/')) return toast('Choisissez un fichier image.');
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Envoi…';
  try {
    const blob = await compress(file);
    const dataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(blob);
    });
    const { id } = await api('/api/admin/images', { method: 'POST', body: { dataUrl } });
    q.image = id;
    mark();
    renderQuestions();
  } catch (e) {
    toast(e.message);
    button.disabled = false;
    button.textContent = label;
  }
}

function imageBlock(q, qi) {
  const input = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: (e) => e.target.files[0] && uploadImage(q, e.target.files[0], pick) });
  const pick = h('button.btn.small.secondary', { type: 'button', onclick: () => input.click() }, q.image ? 'Remplacer l’image' : 'Ajouter une image de contexte');
  if (!q.image) {
    return h('div.q-image.empty-image', input, pick, h('span.hint', 'Affichée derrière la question, sur l’écran projeté et les téléphones. JPEG, PNG ou WebP, compressée automatiquement.'));
  }
  return h('div.q-image',
    mediaFrame(`/api/images/${q.image}`, `Image de la question ${qi + 1}`),
    h('div.q-image-tools', input, pick,
      h('button.btn.small.danger', { type: 'button', onclick: () => { q.image = null; mark(); renderQuestions(); } }, 'Retirer l’image')));
}

function mark() {
  dirty = true;
}

function renderQuestions() {
  requestAnimationFrame(() => document.querySelectorAll('.autogrow').forEach(grow));
  const root = $('#questions');
  const qs = quiz.questions;
  $('#count').textContent = `${qs.length} question${qs.length > 1 ? 's' : ''}`;

  root.replaceChildren(
    ...qs.map((q, qi) => {
      const group = `correct-${qi}`;
      const choiceRows = q.choices.map((c, ci) => {
        const { area: input, count } = autoField({
          value: c,
          max: 120,
          placeholder: `Réponse ${LETTERS[ci]}`,
          label: `Question ${qi + 1}, réponse ${LETTERS[ci]}`,
          onInput: (v) => (q.choices[ci] = v),
        });
        const radio = h('input', {
          type: 'radio',
          name: group,
          checked: q.correct === ci,
          onchange: () => { q.correct = ci; mark(); renderQuestions(); },
        });
        return h('div', { class: `choice opt-${ci}${q.correct === ci ? ' is-correct' : ''}` },
          h('span.letter', LETTERS[ci]),
          h('div.field-wrap', input, count),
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
          h('span.q-num', `Q${String(qi + 1).padStart(2, '0')}`),
          h('h3', 'Énoncé'),
          h('div.q-tools',
            h('button.btn.small.ghost', { type: 'button', disabled: qi === 0, onclick: () => move(-1), 'aria-label': 'Monter la question' }, 'Monter'),
            h('button.btn.small.ghost', { type: 'button', disabled: qi === qs.length - 1, onclick: () => move(1), 'aria-label': 'Descendre la question' }, 'Descendre'),
            h('button.btn.small.ghost', { type: 'button', onclick: () => { qs.splice(qi + 1, 0, structuredClone({ ...q, id: undefined })); mark(); renderQuestions(); } }, 'Dupliquer'),
            h('button.btn.small.danger', { type: 'button', disabled: qs.length === 1, onclick: () => { qs.splice(qi, 1); mark(); renderQuestions(); } }, 'Supprimer'))),
        (() => {
          const { area, count } = autoField({
            value: q.text,
            max: 300,
            rows: 2,
            placeholder: 'Ex. Quelle est la capitale de l’Australie ?',
            label: `Énoncé de la question ${qi + 1}`,
            onInput: (v) => (q.text = v),
          });
          return h('div.field-wrap', area, count);
        })(),
        imageBlock(q, qi),
        h('div.choices', choiceRows),
        h('div.q-foot',
          q.choices.length < 4
            ? h('button.btn.small.secondary', { type: 'button', onclick: () => { q.choices.push(''); mark(); renderQuestions(); } }, 'Ajouter une réponse')
            : null,
          h('span',
            h('label', { for: `time-${qi}` }, 'Temps pour répondre'),
            h('select.field', {
              id: `time-${qi}`,
              onchange: (e) => { q.time = e.target.value === 'none' ? null : Number(e.target.value); mark(); },
            },
              TIMES.map((t) => h('option', { value: t, selected: q.time === t }, `${t} s`)),
              h('option', { value: 'none', selected: q.time === null }, 'Illimité (correction au choix de l’animateur)')))));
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
$('#show-leaderboard').addEventListener('change', (e) => { quiz.showLeaderboard = e.target.checked; mark(); });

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
  $('#show-leaderboard').checked = quiz.showLeaderboard !== false;
  renderQuestions();
  if (isNew) $('#title').focus();
})();
