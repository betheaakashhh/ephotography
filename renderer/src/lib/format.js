export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function bytes(n) {
  if (!n && n !== 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function ago(t) {
  if (!t) return 'never';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return new Date(t).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function clock(t) {
  const d = new Date(t);
  return d.toLocaleTimeString('en-GB', { hour12: false });
}

export function ms(n) {
  if (n == null) return '';
  return n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(1)} s`;
}

export function rupees(n) {
  if (n == null) return '';
  return '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 0 });
}

export function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'ST';
  return (parts[0][0] + (parts[1]?.[0] || parts[0][1] || '')).toUpperCase();
}

export function stripExt(n) {
  return String(n || '').replace(/\.[^.]+$/, '');
}

export function mmLabel(spec) {
  if (!spec) return '';
  return `${spec.widthMm}×${spec.heightMm} mm`;
}

// fuzzy match for the command palette: returns {score, hits[]} or null
export function fuzzy(query, text) {
  if (!query) return { score: 0, hits: [] };
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const idx = t.indexOf(q);
  if (idx >= 0) return { score: 100 - idx + (idx === 0 ? 50 : 0), hits: Array.from({ length: q.length }, (_, i) => idx + i) };
  let ti = 0;
  const hits = [];
  for (const ch of q) {
    if (ch === ' ') continue;
    ti = t.indexOf(ch, ti);
    if (ti < 0) return null;
    hits.push(ti++);
  }
  let gaps = 0;
  for (let i = 1; i < hits.length; i++) gaps += hits[i] - hits[i - 1] - 1;
  return { score: 50 - gaps, hits };
}

export function highlight(text, hits) {
  if (!hits?.length) return [text];
  const set = new Set(hits);
  const out = [];
  let buf = '';
  let on = false;
  for (let i = 0; i < text.length; i++) {
    const h = set.has(i);
    if (h !== on) {
      if (buf) out.push(on ? { m: buf } : buf);
      buf = '';
      on = h;
    }
    buf += text[i];
  }
  if (buf) out.push(on ? { m: buf } : buf);
  return out;
}

export const isMac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform);

export function keyLabel(keys) {
  if (!keys) return [];
  return keys.split('+').map((k) => {
    if (k === 'Mod') return isMac ? '⌘' : 'Ctrl';
    if (k === 'Shift') return isMac ? '⇧' : 'Shift';
    if (k === 'Alt') return isMac ? '⌥' : 'Alt';
    if (k === 'Delete') return isMac ? '⌫' : 'Del';
    return k.length === 1 ? k.toUpperCase() : k;
  });
}
