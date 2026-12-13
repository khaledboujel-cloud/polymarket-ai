/* Une seule page, un seul appel : POST /api/ask renvoie le texte exact du CLI. */

const form = document.getElementById('ask');
const input = document.getElementById('q');
const submit = document.getElementById('submit');
const loading = document.getElementById('loading');
const errorBox = document.getElementById('error');
const errorMessage = document.getElementById('error-message');
const errorHint = document.getElementById('error-hint');
const result = document.getElementById('result');
const badge = document.getElementById('badge');
const asked = document.getElementById('asked');
const answer = document.getElementById('answer');

const BADGES = {
  field: 'Classement',
  binary: 'Marché binaire',
  none: 'Aucun marché',
};

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

/** Échappe le texte du CLI, puis rend cliquables les seuls liens Polymarket. */
function linkify(text) {
  return escapeHtml(text).replace(/https:\/\/polymarket\.com\/[^\s<]+/g, (url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
  });
}

function setState(state) {
  loading.hidden = state !== 'loading';
  errorBox.hidden = state !== 'error';
  result.hidden = state !== 'result';
  submit.disabled = state === 'loading';
  submit.textContent = state === 'loading' ? 'Interrogation…' : 'Demander';
  form.setAttribute('aria-busy', state === 'loading' ? 'true' : 'false');
}

function showError(message, hint) {
  errorMessage.textContent = message;
  errorHint.textContent = hint || '';
  errorHint.hidden = !hint;
  setState('error');
  errorMessage.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function showAnswer(data) {
  badge.textContent = BADGES[data.kind] || 'Réponse';
  badge.dataset.kind = data.kind || '';
  asked.textContent = data.question ? `« ${data.question} »` : '';
  answer.innerHTML = linkify(data.text);
  setState('result');
  result.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function ask(rawQuestion) {
  const question = String(rawQuestion || '').replace(/\s+/g, ' ').trim();
  if (!question) {
    input.focus();
    return;
  }

  input.value = question;
  setState('loading');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);

  try {
    const response = await fetch('/api/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question }),
      signal: controller.signal,
    });

    let data = null;
    try {
      data = await response.json();
    } catch {
      /* réponse illisible : traitée comme une erreur serveur */
    }

    if (!response.ok || !data || data.ok !== true) {
      showError(
        data?.error || `Le serveur a répondu ${response.status}.`,
        data?.hint || null,
      );
      return;
    }

    showAnswer(data);
  } catch (err) {
    if (err.name === 'AbortError') {
      showError('La requête a dépassé 90 secondes.', 'Polymarket est peut-être lent : réessayez.');
    } else {
      showError(
        'Impossible de joindre le serveur local.',
        'Vérifiez qu’il tourne toujours : npm run web.',
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  ask(input.value);
});

for (const chip of document.querySelectorAll('.chip')) {
  chip.addEventListener('click', () => {
    ask(chip.dataset.q || '');
  });
}

input.focus();
