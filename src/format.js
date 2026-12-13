/** Formatage partagé entre la réponse et l'affichage terminal. */

export function pct(value, { digits } = {}) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  const points = value * 100;
  let d = digits;
  if (d === undefined) d = points >= 10 ? 0 : points >= 1 ? 1 : 2;
  const text = points.toFixed(d).replace(/\.0+$/, '');
  return `${text.replace('.', ',')} %`;
}

export function points(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  const pts = value * 100;
  const rounded = Math.abs(pts) >= 10 ? Math.round(pts) : Math.round(pts * 10) / 10;
  return `${rounded > 0 ? '+' : ''}${String(rounded).replace('.', ',')} pts`;
}

export function money(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  const fmt = (n, unit) => `${n.toFixed(n >= 10 ? 0 : 1).replace('.', ',')} ${unit}`;
  if (value >= 1e9) return fmt(value / 1e9, 'Md$');
  if (value >= 1e6) return fmt(value / 1e6, 'M$');
  if (value >= 1e3) return fmt(value / 1e3, 'k$');
  return `${Math.round(value)}$`;
}

export function dateLabel(iso) {
  if (!iso) return 'échéance inconnue';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('fr-FR', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(d);
}

export function daysUntil(iso, now = Date.now()) {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  return Math.ceil((ts - now) / 86_400_000);
}

export function bar(probability, width = 22) {
  const clamped = Math.max(0, Math.min(1, probability ?? 0));
  const filled = Math.round(clamped * width);
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}
