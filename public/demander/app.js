/* Une seule page, un seul appel : POST /api/ask renvoie le texte exact du CLI. */
import { createLatest } from '/demander/sequence.js';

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

const latest = createLatest();

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

/** Échappe le texte du CLI, puis rend cliquables les seuls liens Polymarket. */
function linkify(text) {
  return escapeHtml(text).replace(/https:\/\/polymarket\.com\/[^\s<]+/g, (url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
  });
}

function setState(state) {
  // Les puces restent actives pendant l'attente : cliquer la deuxième annule
  // la première demande. Désactivées, le clic serait avalé et la réponse
  // affichée resterait celle de la question précédente.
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

  // Chaque demande annule la précédente : une réponse lente ne peut plus
  // écraser celle d'une question posée après elle.
  const ticket = latest.begin();
  const timer = setTimeout(() => ticket.abort(), 90_000);

  try {
    const response = await fetch('/api/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question }),
      signal: ticket.signal,
    });

    let data = null;
    try {
      data = await response.json();
    } catch {
      /* réponse illisible : traitée comme une erreur serveur */
    }

    if (!latest.isLatest(ticket.id)) return;

    if (!response.ok || !data || data.ok !== true) {
      showError(
        data?.error || `Le serveur a répondu ${response.status}.`,
        data?.hint || null,
      );
      return;
    }

    showAnswer(data);
  } catch (err) {
    if (!latest.isLatest(ticket.id)) return;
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
