// Print-sheet layout (millimetres). Pure functions, shared by the UI preview,
// the batch runner and the engine renderer (which receives the placements).
//
//   layoutSheet({ paper:{w,h}, items:[{w,h,copies}], margin, gap, orientation })
//     -> { pages:[{placements:[{x,y,w,h,item}]}], orientation, capacity, ... }
//
// Any number of copies works (3, 6, 9, 12, 17 ...): pages are added as needed.

const EPS = 1e-6;

export const LAYOUT_DEFAULTS = Object.freeze({
  margin: 3, // mm - printer non-printable border; 0 for borderless printers
  gap: 2, // mm - space between photos for cutting
  orientation: 'auto', // auto | portrait | landscape
  align: 'center', // center | top  ('top' keeps the unused part of the sheet in one piece for reuse)
});

export function gridFit(W, H, w, h, margin, gap) {
  const cols = Math.max(0, Math.floor((W - 2 * margin + gap + EPS) / (w + gap)));
  const rows = Math.max(0, Math.floor((H - 2 * margin + gap + EPS) / (h + gap)));
  return { cols, rows, capacity: cols * rows };
}

function orient(paper, orientation) {
  const portrait = { W: Math.min(paper.w, paper.h), H: Math.max(paper.w, paper.h), orientation: 'portrait' };
  const landscape = { W: portrait.H, H: portrait.W, orientation: 'landscape' };
  if (orientation === 'portrait') return [portrait];
  if (orientation === 'landscape') return [landscape];
  return [portrait, landscape];
}

function expand(items) {
  const seq = [];
  items.forEach((it, idx) => {
    for (let i = 0; i < Math.max(0, Math.floor(it.copies || 0)); i++) seq.push(idx);
  });
  return seq;
}

function uniform(items) {
  return items.every((it) => Math.abs(it.w - items[0].w) < EPS && Math.abs(it.h - items[0].h) < EPS);
}

export function layoutSheet(opts) {
  const o = { ...LAYOUT_DEFAULTS, ...opts };
  const items = (o.items || []).filter((it) => it.copies > 0 && it.w > 0 && it.h > 0);
  if (!items.length) return emptyResult(o);
  return uniform(items) ? gridLayout(o, items) : shelfLayout(o, items);
}

function emptyResult(o) {
  const [first] = orient(o.paper, o.orientation === 'auto' ? 'portrait' : o.orientation);
  return { pages: [], orientation: first.orientation, paperW: first.W, paperH: first.H, capacity: 0, total: 0, warnings: [] };
}

function gridLayout(o, items) {
  const { w, h } = items[0];
  const seq = expand(items);
  let best = null;
  for (const cand of orient(o.paper, o.orientation)) {
    const fit = gridFit(cand.W, cand.H, w, h, o.margin, o.gap);
    if (!best || fit.capacity > best.fit.capacity) best = { cand, fit };
  }
  const { cand, fit } = best;
  const warnings = [];
  if (fit.capacity === 0) {
    return { ...emptyResult(o), warnings: [{ code: 'too-big', message: 'Photo does not fit on this paper with the current margins' }] };
  }
  const usedW = fit.cols * w + (fit.cols - 1) * o.gap;
  const usedH = fit.rows * h + (fit.rows - 1) * o.gap;
  const x0 = (cand.W - usedW) / 2;
  const pages = [];
  for (let start = 0; start < seq.length; start += fit.capacity) {
    const chunk = seq.slice(start, start + fit.capacity);
    const rowsUsed = Math.ceil(chunk.length / fit.cols);
    const blockH = rowsUsed * h + (rowsUsed - 1) * o.gap;
    const y0 = o.align === 'top' ? o.margin : (cand.H - usedH) / 2; // full-grid centring keeps cut lines identical on every sheet
    const placements = chunk.map((item, i) => {
      const r = Math.floor(i / fit.cols);
      const c = i % fit.cols;
      return { x: round(x0 + c * (w + o.gap)), y: round(y0 + r * (h + o.gap)), w, h, item };
    });
    pages.push({ placements, used: chunk.length, free: fit.capacity - chunk.length, blockH: round(blockH) });
  }
  const last = pages[pages.length - 1];
  if (last && last.free > 0 && pages.length > 0) {
    warnings.push({ code: 'free-cells', message: `${last.free} empty space${last.free > 1 ? 's' : ''} on the last sheet - add ${last.free} more cop${last.free > 1 ? 'ies' : 'y'} at no extra paper cost` });
  }
  return {
    pages,
    orientation: cand.orientation,
    paperW: cand.W,
    paperH: cand.H,
    cols: fit.cols,
    rows: fit.rows,
    capacity: fit.capacity,
    total: seq.length,
    warnings,
  };
}

// Mixed photo sizes on one sheet (e.g. 4 passport + 4 stamp size): shelf packing.
function shelfLayout(o, items) {
  const seq = expand(items).sort((a, b) => items[b].h - items[a].h || a - b);
  let best = null;
  for (const cand of orient(o.paper, o.orientation)) {
    const pages = [];
    let page = null;
    let x = 0;
    let y = 0;
    let rowH = 0;
    const maxX = cand.W - o.margin;
    const maxY = cand.H - o.margin;
    const newPage = () => {
      page = { placements: [] };
      pages.push(page);
      x = o.margin;
      y = o.margin;
      rowH = 0;
    };
    newPage();
    let impossible = false;
    for (const idx of seq) {
      const it = items[idx];
      if (it.w > cand.W - 2 * o.margin + EPS || it.h > cand.H - 2 * o.margin + EPS) {
        impossible = true;
        break;
      }
      if (x + it.w > maxX + EPS) {
        x = o.margin;
        y += rowH + o.gap;
        rowH = 0;
      }
      if (y + it.h > maxY + EPS) newPage();
      page.placements.push({ x, y, w: it.w, h: it.h, item: idx });
      x += it.w + o.gap;
      rowH = Math.max(rowH, it.h);
    }
    if (impossible) continue;
    // centre each page's block horizontally (and vertically for 'center')
    for (const pg of pages) {
      const right = Math.max(...pg.placements.map((p) => p.x + p.w));
      const bottom = Math.max(...pg.placements.map((p) => p.y + p.h));
      const dx = (cand.W - (right - o.margin)) / 2 - o.margin;
      const dy = o.align === 'top' ? 0 : (cand.H - (bottom - o.margin)) / 2 - o.margin;
      pg.placements = pg.placements.map((p) => ({ ...p, x: round(p.x + dx), y: round(p.y + dy) }));
      pg.used = pg.placements.length;
    }
    const score = pages.length * 1000 + pages[pages.length - 1].placements.length * -1;
    if (!best || score < best.score) best = { cand, pages, score };
  }
  if (!best) {
    return { ...emptyResult(o), warnings: [{ code: 'too-big', message: 'A photo does not fit on this paper' }] };
  }
  return {
    pages: best.pages,
    orientation: best.cand.orientation,
    paperW: best.cand.W,
    paperH: best.cand.H,
    capacity: null,
    total: seq.length,
    warnings: [],
  };
}

// "12 copies -> 2 sheets of 4x6 or 1 sheet of 6x8": helps the operator pick paper.
export function suggestPapers(papers, item, copies, margin = LAYOUT_DEFAULTS.margin, gap = LAYOUT_DEFAULTS.gap) {
  return papers
    .map((p) => {
      const r = layoutSheet({ paper: p, items: [{ ...item, copies }], margin, gap });
      const sheets = r.pages.length;
      const area = (p.w * p.h) / 645.16; // sq inches
      return { paper: p, sheets, capacity: r.capacity, orientation: r.orientation, waste: sheets ? 1 - (copies * item.w * item.h) / (sheets * p.w * p.h) : 1, area };
    })
    .filter((s) => s.sheets > 0)
    .sort((a, b) => a.sheets * a.area - b.sheets * b.area);
}

// Common quick-pick counts shown as chips in the UI
export function quickCounts(capacity) {
  const base = [1, 2, 3, 4, 6, 8, 9, 12, 16, 20, 24, 30, 36];
  const set = new Set(base.filter((n) => n <= Math.max(capacity * 2, 12)));
  if (capacity) set.add(capacity);
  return [...set].sort((a, b) => a - b);
}

function round(v) {
  return Math.round(v * 1000) / 1000;
}
