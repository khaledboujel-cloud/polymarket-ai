/* Single page, single call: POST /api/ask returns the exact CLI text. */
import { createLatest } from '/ask/sequence.js';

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
  field: 'Ranking',
  binary: 'Binary market',
  none: 'No market',
};

const latest = createLatest();

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

/** Escapes the CLI text, then turns only Polymarket links into clickable links. */
function linkify(text) {
  return escapeHtml(text).replace(/https:\/\/polymarket\.com\/[^\s<]+/g, (url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
  });
}

function setState(state) {
  // Chips stay active while waiting: clicking the second one cancels the
  // first request. If disabled, the click would be swallowed and the displayed
  // answer would remain the one for the previous question.
  loading.hidden = state !== 'loading';
  errorBox.hidden = state !== 'error';
  result.hidden = state !== 'result';
  submit.disabled = state === 'loading';
  submit.textContent = state === 'loading' ? 'Querying…' : 'Ask';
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
  badge.textContent = BADGES[data.kind] || 'Answer';
  badge.dataset.kind = data.kind || '';
  asked.textContent = data.question ? `“${data.question}”` : '';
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

  // Each request cancels the previous one: a slow answer can no longer
  // overwrite the one for a question asked after it.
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
      /* unreadable response: treated as a server error */
    }

    if (!latest.isLatest(ticket.id)) return;

    if (!response.ok || !data || data.ok !== true) {
      showError(
        data?.error || `The server responded ${response.status}.`,
        data?.hint || null,
      );
      return;
    }

    showAnswer(data);
  } catch (err) {
    if (!latest.isLatest(ticket.id)) return;
    if (err.name === 'AbortError') {
      showError('The request exceeded 90 seconds.', 'Polymarket may be slow: try again.');
    } else {
      showError(
        'Could not reach the local server.',
        'Check that it is still running: npm run web.',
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
