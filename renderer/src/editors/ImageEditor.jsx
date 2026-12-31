// Image editor: crop & rotate, perspective, adjustments and retouch, applied to the ORIGINAL
// photo before background removal. Nothing here changes the original file: the edit is a small
// JSON "develop" object (shared/develop.js) that is rendered to edited.jpg when you press Apply.
//
//   live preview - WebGL on a ~2400 px proxy (lib/developGL.js); every slider is instant
//   retouch      - strokes are applied by the engine on the proxy (develop.preview); the engine
//                  picks the source patch for Remove and we store it, so the full-size render
//                  copies from exactly the same place
//
// Two ways in: a tab of its own (all tools), or embedded in the photo editor's Original view
// (crop & rotate only, compact bar).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ADJUST_GROUPS, ADJUSTMENTS, ASPECTS, DEFAULT_ADJUST, DEFAULT_GEOMETRY, STYLES, apply3, aspectRatio, autoAdjust, cropInside,
  describeDevelop, geoFlipped, geoRefit, geoRotated, geoWithAngle, geoWithAspect, inv3, isIdentityDevelop, keystoneQuad, mul3,
  normalizeDevelop, safeGeometry, scale3, translate3,
} from '../../../shared/develop.js';
import * as A from '../actions.js';
import { invoke, isDemo } from '../api.js';
import { IconButton, Section, Segmented, Select, Slider } from '../components/controls.jsx';
import {
  IcAdjust, IcClone, IcCrop, IcFlipH, IcFlipV, IcHeal, IcHistogram, IcPerspective, IcRedEye, IcRotateLeft, IcRotateRight, IcStraighten,
  VscArrowSwap, VscCheck, VscDiscard, VscEye, VscInfo, VscLinkExternal, VscLoading, VscRedo, VscScreenFull, VscTrash, VscWand, VscZoomIn, VscZoomOut,
} from '../icons.jsx';
import { DevelopRenderer, histogram } from '../lib/developGL.js';
import { draftFor, dropDraft, keepDraft } from '../lib/develop-drafts.js';
import { clamp } from '../lib/format.js';
import { useStore } from '../store.js';

const IDENTITY_QUAD = [[0, 0], [1, 0], [1, 1], [0, 1]];
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const CURSORS = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', move: 'move' };
const RETOUCH = {
  heal: { label: 'Remove', icon: <IcHeal />, hint: 'Paint over a finger, blemish, stray hair or small object. It is filled from the texture around it.' },
  clone: { label: 'Clone', icon: <IcClone />, hint: 'Alt+click where to copy from, then paint where it should go.' },
  redeye: { label: 'Red-eye', icon: <IcRedEye />, hint: 'Click on each red pupil with a brush a little bigger than the pupil.' },
};

const round5 = (v) => Math.round(v * 1e5) / 1e5;
const isFull = (c) => !c || (c.x < 1e-4 && c.y < 1e-4 && c.w > 1 - 1e-4 && c.h > 1 - 1e-4);
const lerpCrop = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, w: a.w + (b.w - a.w) * t, h: a.h + (b.h - a.h) * t });
const strokeKey = (s) => JSON.stringify([s.t, s.r, s.p, s.t === 'clone' ? s.src : 0]);
const developKey = (d) => JSON.stringify([d.geometry, d.adjust, d.retouch.map(strokeKey)]);
const signed = (v) => (v > 0 ? `+${v}` : `${v}`);
const RATIO_RE = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/;

function fetchImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not load the editing preview'));
    img.src = url;
  });
}

function useSize(ref) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

// ------------------------------------------------------------------ history
/** Undo/redo for the develop object. `live` = slider drag (one step per drag), `set` = one step. */
function useHistory(initial, restored = null) {
  const [s, setS] = useState(() => (restored ? { past: restored.past, present: restored.present, future: restored.future, base: null } : { past: [], present: initial, future: [], base: null }));
  const settle = (st) => (st.base && st.base !== st.present ? { past: [...st.past, st.base].slice(-150), present: st.present, future: [], base: null } : { ...st, base: null });
  const live = useCallback((fn) => setS((st) => {
    const next = typeof fn === 'function' ? fn(st.present) : fn;
    return next === st.present ? st : { ...st, present: next, base: st.base ?? st.present, future: [] };
  }), []);
  const commit = useCallback(() => setS((st) => (st.base ? settle(st) : st)), []);
  const set = useCallback((fn) => setS((st) => {
    const next = typeof fn === 'function' ? fn(st.present) : fn;
    if (next === st.present) return st.base ? settle(st) : st;
    return { past: [...st.past, st.base ?? st.present].slice(-150), present: next, future: [], base: null };
  }), []);
  const undo = useCallback(() => setS((st0) => {
    const st = settle(st0);
    if (!st.past.length) return st;
    return { past: st.past.slice(0, -1), present: st.past[st.past.length - 1], future: [st.present, ...st.future], base: null };
  }), []);
  const redo = useCallback(() => setS((st0) => {
    const st = settle(st0);
    if (!st.future.length) return st;
    return { past: [...st.past, st.present], present: st.future[0], future: st.future.slice(1), base: null };
  }), []);
  // what to keep when the editor goes away: the history as it stands (a stroke or drag still in progress counts as done)
  const snapshot = useMemo(() => settle(s), [s]); // eslint-disable-line react-hooks/exhaustive-deps
  return { present: s.present, canUndo: s.past.length > 0 || !!s.base, canRedo: s.future.length > 0, live, commit, set, undo, redo, snapshot };
}

// Crop / rotate / flip / straighten rules: shared/develop.js (geoRotated, geoFlipped, geoWithAngle, geoWithAspect, geoRefit).

function quadOf(g) {
  if (g.corners) return g.corners;
  if (g.perspective.v || g.perspective.h) return keystoneQuad(g.perspective.v, g.perspective.h, 1, 1);
  return IDENTITY_QUAD;
}

/** Corner points must stay a convex quad in TL, TR, BR, BL order (else the picture would fold). */
function convexQuad(q, w, h) {
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = q[i];
    const [bx, by] = q[(i + 1) % 4];
    const [cx, cy] = q[(i + 2) % 4];
    const cross = (bx - ax) * w * ((cy - by) * h) - (by - ay) * h * ((cx - bx) * w);
    if (cross <= 1e-6 * w * h) return false;
  }
  return true;
}

/** Candidate crop while dragging a handle. r = pixel aspect (w/h) or null. Normalised frame units. */
function resizeCrop(c0, hd, fx, fy, r, fw, fh, minPx) {
  const L = hd.includes('w');
  const R = hd.includes('e');
  const T = hd.includes('n');
  const B = hd.includes('s');
  let x0 = c0.x;
  let y0 = c0.y;
  let x1 = c0.x + c0.w;
  let y1 = c0.y + c0.h;
  if (!r) {
    const mw = minPx / fw;
    const mh = minPx / fh;
    if (L) x0 = Math.min(fx, x1 - mw);
    if (R) x1 = Math.max(fx, x0 + mw);
    if (T) y0 = Math.min(fy, y1 - mh);
    if (B) y1 = Math.max(fy, y0 + mh);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  const minW = Math.max(minPx, minPx * r); // both sides at least minPx
  if ((L || R) && (T || B)) {
    const ax = L ? x1 : x0;
    const ay = T ? y1 : y0;
    const wpx = Math.max(0, (L ? ax - fx : fx - ax) * fw);
    const hpx = Math.max(0, (T ? ay - fy : fy - ay) * fh);
    const W = Math.max(wpx, hpx * r, minW);
    const wn = W / fw;
    const hn = W / r / fh;
    return { x: L ? ax - wn : ax, y: T ? ay - hn : ay, w: wn, h: hn };
  }
  if (L || R) {
    const ax = L ? x1 : x0;
    const W = Math.max((L ? ax - fx : fx - ax) * fw, minW);
    const wn = W / fw;
    const hn = W / r / fh;
    return { x: L ? ax - wn : ax, y: c0.y + c0.h / 2 - hn / 2, w: wn, h: hn };
  }
  const ay = T ? y1 : y0;
  const Hpx = Math.max((T ? ay - fy : fy - ay) * fh, minW / r);
  const hn = Hpx / fh;
  const wn = (Hpx * r) / fw;
  return { x: c0.x + c0.w / 2 - wn / 2, y: T ? ay - hn : ay, w: wn, h: hn };
}

/** Walk from a valid crop towards the wanted one and stop at the picture's edge. */
function towards(valid, want, inside) {
  if (inside(want)) return want;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 20; i++) {
    const m = (lo + hi) / 2;
    if (inside(lerpCrop(valid, want, m))) lo = m;
    else hi = m;
  }
  return lerpCrop(valid, want, lo);
}

// =================================================================== editor
export function ImageEditor({ id, embedded = false, onDone, initialTool = 'crop' }) {
  const photo = useStore((s) => s.photos[id]);
  if (!photo) {
    return (
      <div className="empty-state">
        <h3>Photo not found</h3>
        <p>It may have been deleted.</p>
      </div>
    );
  }
  return <ImageEditorInner key={id} photo={photo} embedded={embedded} onDone={onDone} initialTool={initialTool} />;
}

function ImageEditorInner({ photo, embedded, onDone, initialTool }) {
  const specs = useStore((s) => s.specs);
  const spec = specs.find((s) => s.id === photo.edit?.specId) || specs[0];
  const saved = useMemo(() => normalizeDevelop(photo.edit?.develop), []); // eslint-disable-line react-hooks/exhaustive-deps
  const baseKey = useMemo(() => developKey(saved), [saved]);
  const restored = useMemo(() => draftFor(photo.id, baseKey), []); // eslint-disable-line react-hooks/exhaustive-deps
  const hist = useHistory(saved, restored?.history);
  const d = hist.present;
  const dirty = useMemo(() => developKey(d) !== baseKey, [d, baseKey]);
  const finished = useRef(false); // Apply or Discard was pressed: nothing is kept
  // not applied yet: keep it for when this tab is shown again (see lib/develop-drafts.js)
  useEffect(() => {
    if (finished.current) return;
    if (dirty) keepDraft(photo.id, baseKey, { past: hist.snapshot.past, present: hist.snapshot.present, future: hist.snapshot.future }, resolved.current);
    else dropDraft(photo.id);
  }, [hist.snapshot, dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (restored) A.toast('info', 'Your unapplied edits to this photo were restored.');
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const [tool, setTool] = useState(embedded ? 'crop' : initialTool);
  const [cornerMode, setCornerMode] = useState(false);
  const [before, setBefore] = useState(false);
  const [brush, setBrush] = useState({ tool: 'heal', size: 48 });
  const [view, setView] = useState({ z: 1, x: 0, y: 0 });
  const [src, setSrc] = useState(null); // proxy { w, h } + full-size { fullW, fullH }
  const [busy, setBusy] = useState('load'); // 'load' | 'retouch' | 'apply' | null
  const [error, setError] = useState(null);
  const [frame, setFrame] = useState(0); // bumped when a texture changes
  const [drag, setDrag] = useState(null); // what the pointer is doing (for the overlay)
  const [cursor, setCursor] = useState(null);
  const [fineGrid, setFineGrid] = useState(false);
  const [cloneSrc, setCloneSrc] = useState(null); // { pt:[x,y], offset:[dx,dy]|null } normalised source
  const [histo, setHisto] = useState(null);
  const [thumbs, setThumbs] = useState({});

  const host = useRef(null);
  const canvasRef = useRef(null);
  const glRef = useRef(null);
  const dragRef = useRef(null);
  const spaceRef = useRef(false);
  const resolved = useRef(restored?.resolved || new Map()); // strokeKey -> stroke as the engine resolved it (src / fill)
  const syncedKey = useRef(null);
  const pending = useRef(null);
  const inflight = useRef(false);
  const gridTimer = useRef(null);
  const demoNoted = useRef(false);
  const size = useSize(host);
  const dpr = window.devicePixelRatio || 1;
  const PAD = embedded ? 28 : 44;
  const mode = tool === 'crop' ? (cornerMode ? 'corners' : 'frame') : 'output';
  const g = d.geometry;

  // ------------------------------------------------------------ renderer
  useEffect(() => {
    try {
      glRef.current = new DevelopRenderer(canvasRef.current);
    } catch (e) {
      setError(e.message);
    }
    return () => {
      glRef.current?.dispose();
      glRef.current = null;
    };
  }, []);

  const withResolved = useCallback((s) => resolved.current.get(strokeKey(s)) || s, []);
  const noteResolved = (list) => {
    for (const s of list || []) resolved.current.set(strokeKey(s), s);
  };

  // first load: proxy of the original (+ the existing retouch strokes)
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await invoke('photos.developPreview', photo.id, saved.retouch);
        const raw = await fetchImage(r.raw.url);
        if (!alive || !glRef.current) return;
        glRef.current.setSource(raw, { raw: true });
        noteResolved(r.retouch);
        if (r.retouched) glRef.current.setSource(await fetchImage(r.retouched.url));
        else glRef.current.useRawAsSource();
        if (!alive) return;
        syncedKey.current = JSON.stringify(saved.retouch.map(strokeKey));
        setSrc({ w: raw.naturalWidth, h: raw.naturalHeight, fullW: r.full?.width || raw.naturalWidth, fullH: r.full?.height || raw.naturalHeight });
        setFrame((f) => f + 1);
      } catch (e) {
        if (alive) setError(e.message);
      } finally {
        if (alive) setBusy(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [photo.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // keep the retouched proxy in step with the strokes (one engine call at a time, latest wins)
  const syncRetouch = useCallback(
    async (list) => {
      pending.current = list;
      if (inflight.current) return;
      inflight.current = true;
      setBusy((b) => b || 'retouch');
      try {
        while (pending.current) {
          const want = pending.current;
          pending.current = null;
          const r = await invoke('photos.developPreview', photo.id, want.map(withResolved));
          noteResolved(r.retouch);
          const img = r.retouched ? await fetchImage(r.retouched.url) : null;
          if (!glRef.current) return;
          if (!pending.current) {
            if (img) glRef.current.setSource(img);
            else glRef.current.useRawAsSource();
          }
          if (isDemo && want.length && !demoNoted.current) {
            demoNoted.current = true;
            A.toast('info', 'Retouch previews need the processing engine of the desktop app. Strokes are kept and applied there.');
          }
          setFrame((f) => f + 1);
        }
      } catch (e) {
        A.toast('error', e.message);
      } finally {
        inflight.current = false;
        setBusy((b) => (b === 'retouch' ? null : b));
      }
    },
    [photo.id, withResolved],
  );

  useEffect(() => {
    if (!src) return;
    const k = JSON.stringify(d.retouch.map(strokeKey));
    if (k === syncedKey.current) return;
    syncedKey.current = k;
    syncRetouch(d.retouch);
  }, [d.retouch, src, syncRetouch]);

  // ------------------------------------------------------------- geometry
  const geo = useMemo(() => (src ? safeGeometry(g, src.w, src.h) : null), [g, src]);
  const fullGeo = useMemo(() => (src ? safeGeometry(g, src.fullW, src.fullH) : null), [g, src]);
  const fitScale = (w, h) => Math.max(0.01, Math.min((size.w - PAD * 2) / w, (size.h - PAD * 2) / h));
  const maxZoom = geo ? Math.max(2, 8 / fitScale(geo.outW, geo.outH)) : 8;

  const clampView = useCallback(
    (v) => {
      if (!geo) return v;
      const z = clamp(v.z, 1, maxZoom);
      const k = fitScale(geo.outW, geo.outH) * z;
      const mx = Math.max(0, (geo.outW * k - (size.w - PAD * 2)) / 2);
      const my = Math.max(0, (geo.outH * k - (size.h - PAD * 2)) / 2);
      return { z, x: clamp(v.x, -mx, mx), y: clamp(v.y, -my, my) };
    },
    [geo, size.w, size.h, maxZoom], // eslint-disable-line react-hooks/exhaustive-deps
  );
  useEffect(() => setView((v) => clampView(v)), [clampView]);

  /** Where things are on screen. M: proxy source px -> stage CSS px. */
  const disp = useMemo(() => {
    if (!geo || !size.w || !size.h) return null;
    if (mode === 'corners') {
      const k = fitScale(src.w, src.h);
      const ox = (size.w - src.w * k) / 2;
      const oy = (size.h - src.h * k) / 2;
      return { M: mul3(translate3(ox, oy), scale3(k)), k, ox, oy, rect: [ox, oy, ox + src.w * k, oy + src.h * k], vig: [ox, oy, src.w * k, src.h * k] };
    }
    if (mode === 'frame') {
      const k = fitScale(geo.frameW, geo.frameH);
      const fw = geo.frameW * k;
      const fh = geo.frameH * k;
      const ox = (size.w - fw) / 2;
      const oy = (size.h - fh) / 2;
      const c = geo.crop;
      return { M: mul3(translate3(ox, oy), mul3(scale3(k), geo.toFrame)), k, ox, oy, fw, fh, rect: [ox, oy, ox + fw, oy + fh], vig: [ox + c.x * fw, oy + c.y * fh, c.w * fw, c.h * fh] };
    }
    const k = fitScale(geo.outW, geo.outH) * view.z;
    const x0 = size.w / 2 + view.x - (geo.outW * k) / 2;
    const y0 = size.h / 2 + view.y - (geo.outH * k) / 2;
    return { M: mul3(translate3(x0, y0), mul3(scale3(k), geo.M)), k, rect: [x0, y0, x0 + geo.outW * k, y0 + geo.outH * k], vig: [x0, y0, geo.outW * k, geo.outH * k] };
  }, [geo, size.w, size.h, mode, view, src]); // eslint-disable-line react-hooks/exhaustive-deps

  const dispInv = useMemo(() => {
    try {
      return disp ? inv3(disp.M) : null;
    } catch {
      return null;
    }
  }, [disp]);

  // --------------------------------------------------------------- draw
  useEffect(() => {
    const r = glRef.current;
    const c = canvasRef.current;
    if (!r || !c || !disp || !dispInv) return undefined;
    const W = Math.max(1, Math.round(size.w * dpr));
    const H = Math.max(1, Math.round(size.h * dpr));
    if (c.width !== W) c.width = W;
    if (c.height !== H) c.height = H;
    const raf = requestAnimationFrame(() => {
      if (!r.ready) return;
      const s = (a) => a.map((v) => v * dpr);
      r.render({ minv: mul3(dispInv, scale3(1 / dpr)), adjust: d.adjust, out: s(disp.rect), vig: s(disp.vig), neutral: before, raw: before });
    });
    return () => cancelAnimationFrame(raf);
  }, [disp, dispInv, d.adjust, before, frame, size.w, size.h, dpr]);

  // histogram of what will be saved (small off-screen render)
  useEffect(() => {
    if (embedded || tool !== 'adjust' || !geo || !glRef.current?.ready) return undefined;
    const t = setTimeout(() => {
      const r = glRef.current;
      if (!r?.ready) return;
      const s = 220 / Math.max(geo.outW, geo.outH);
      const w = Math.max(2, Math.round(geo.outW * s));
      const h = Math.max(2, Math.round(geo.outH * s));
      setHisto(histogram(r.readOutput({ minv: inv3(mul3(scale3(s), geo.M)), w, h, adjust: d.adjust })));
    }, 80);
    return () => clearTimeout(t);
  }, [embedded, tool, geo, d.adjust, frame]);

  // style thumbnails (re-made when the picture or crop changes, not on every slider move)
  useEffect(() => {
    if (embedded || tool !== 'adjust' || !geo || !glRef.current?.ready) return undefined;
    const t = setTimeout(() => {
      const r = glRef.current;
      if (!r?.ready) return;
      const s = (96 * Math.min(2, dpr)) / Math.max(geo.outW, geo.outH);
      const w = Math.max(2, Math.round(geo.outW * s));
      const h = Math.max(2, Math.round(geo.outH * s));
      const minv = inv3(mul3(scale3(s), geo.M));
      const cv = document.createElement('canvas');
      cv.width = w;
      cv.height = h;
      const x = cv.getContext('2d');
      const out = {};
      for (const st of STYLES) {
        const px = r.readOutput({ minv, w, h, adjust: { ...DEFAULT_ADJUST, ...st.adjust } });
        const im = x.createImageData(w, h);
        for (let row = 0; row < h; row++) im.data.set(px.subarray((h - 1 - row) * w * 4, (h - row) * w * 4), row * w * 4); // GL rows are bottom-up
        x.putImageData(im, 0, 0);
        out[st.id] = cv.toDataURL('image/jpeg', 0.82);
      }
      setThumbs(out);
    }, 260);
    return () => clearTimeout(t);
  }, [embedded, tool, geo, frame, dpr]);

  // ------------------------------------------------------------ editing
  const setGeo = (fn, { live = false } = {}) => (live ? hist.live : hist.set)((cur) => ({ ...cur, geometry: fn(cur.geometry) }));
  const setAdjust = (patch, { live = false } = {}) => (live ? hist.live : hist.set)((cur) => ({ ...cur, adjust: { ...cur.adjust, ...patch } }));
  const W0 = src?.w || 1;
  const H0 = src?.h || 1;

  const rotate = (dir) => setGeo((cur) => geoRotated(cur, dir, W0, H0, spec));
  const flip = (axis) => setGeo((cur) => geoFlipped(cur, axis));
  const setAngle = (v, opts) => {
    setGeo((cur) => geoWithAngle(cur, v, W0, H0), opts);
    setFineGrid(true);
    clearTimeout(gridTimer.current);
    gridTimer.current = setTimeout(() => setFineGrid(false), 900);
  };
  const setAspect = (id) => setGeo((cur) => geoWithAspect(cur, id, W0, H0, spec));
  const swapAspect = () => {
    const m = RATIO_RE.exec(g.aspect);
    if (m && m[1] !== m[2]) setAspect(`${m[2]}:${m[1]}`);
  };
  const setPerspective = (patch, opts) => setGeo((cur) => geoRefit({ ...cur, corners: null, perspective: { ...cur.perspective, ...patch } }, W0, H0, spec), opts);
  const resetGeometry = () => setGeo(() => ({ ...DEFAULT_GEOMETRY, perspective: { v: 0, h: 0 } }));
  const resetAll = () => hist.set(normalizeDevelop(null));
  useEffect(() => () => clearTimeout(gridTimer.current), []);
  // keyboard shortcuts work straight away
  useEffect(() => {
    if (src) host.current?.focus({ preventScroll: true });
  }, [src]);

  const applyStyle = (st) => hist.set((cur) => ({ ...cur, adjust: { ...DEFAULT_ADJUST, ...st.adjust }, style: st.id === 'none' ? null : st.id }));
  const activeStyle = STYLES.find((st) => ADJUSTMENTS.every((a) => (st.adjust[a.key] || 0) === d.adjust[a.key]) && !!st.adjust.mono === d.adjust.mono)?.id;
  const runAuto = () => {
    const r = glRef.current;
    if (!r?.ready || !geo) return;
    const s = 220 / Math.max(geo.outW, geo.outH);
    const w = Math.max(2, Math.round(geo.outW * s));
    const h = Math.max(2, Math.round(geo.outH * s));
    const { stats } = histogram(r.readOutput({ minv: inv3(mul3(scale3(s), geo.M)), w, h, adjust: DEFAULT_ADJUST }));
    if (!stats) return;
    hist.set((cur) => ({ ...cur, adjust: { ...autoAdjust(stats), mono: cur.adjust.mono }, style: null }));
  };

  // --------------------------------------------------------------- apply
  const tabSelf = A.tabId({ type: 'imageEditor', ref: photo.id });
  const leave = () => {
    finished.current = true;
    dropDraft(photo.id);
    if (embedded) onDone?.();
    else {
      A.openTab({ type: 'photo', ref: photo.id }, { pinned: true });
      A.closeTab(tabSelf);
    }
  };
  const apply = async () => {
    if (busy === 'apply' || busy === 'load') return;
    if (!dirty) return leave();
    const final = normalizeDevelop({ ...d, retouch: d.retouch.map(withResolved) });
    if (fullGeo && (fullGeo.outW < 16 || fullGeo.outH < 16)) return A.toast('error', 'The crop is too small');
    setBusy('apply');
    try {
      const r = await invoke('photos.applyDevelop', photo.id, final);
      const cleared = isIdentityDevelop(final);
      A.toast('success', cleared ? 'Edits removed. Using the original photo again' : r?.reprocessing ? 'Edits saved. Removing the background again…' : 'Edits saved');
      leave();
    } catch (e) {
      A.toast('error', e.message);
      setBusy(null);
    }
  };
  const cancel = async () => {
    if (dirty && !(await A.confirmDialog({ title: 'Discard your edits?', message: 'The changes you made to this photo will be lost.', confirm: 'Discard', danger: true }))) return;
    leave();
  };

  // ------------------------------------------------------------ pointer
  const local = (e) => {
    const b = host.current.getBoundingClientRect();
    return [e.clientX - b.left, e.clientY - b.top];
  };
  const toSource = (sx, sy) => {
    const [x, y] = apply3(dispInv, sx, sy);
    return [x / src.w, y / src.h];
  };
  const toScreen = (nx, ny) => apply3(disp.M, nx * src.w, ny * src.h);
  /** Normalised brush radius at a screen point (perspective changes the scale across the picture). */
  const brushRadius = (sx, sy) => {
    const a = apply3(dispInv, sx, sy);
    const b = apply3(dispInv, sx + 1, sy);
    const c = apply3(dispInv, sx, sy + 1);
    const perPx = Math.sqrt(Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])));
    return clamp(((brush.size / 2) * perPx) / Math.max(src.w, src.h), 0.0005, 0.25);
  };
  const inOutput = (sx, sy) => disp && sx >= disp.rect[0] && sy >= disp.rect[1] && sx <= disp.rect[2] && sy <= disp.rect[3];
  const frameXY = (sx, sy) => [(sx - disp.ox) / disp.fw, (sy - disp.oy) / disp.fh];
  const insideFrame = (c) => cropInside(c, g.angle, geo.frameW, geo.frameH, 1e-7);

  const onPointerDown = (e) => {
    if (!disp || !dispInv || busy === 'load' || busy === 'apply' || error) return;
    host.current.focus({ preventScroll: true });
    const [sx, sy] = local(e);
    const panButton = e.button === 1 || (e.button === 0 && spaceRef.current);
    if (mode === 'output' && (panButton || (tool === 'adjust' && e.button === 0 && view.z > 1))) {
      dragRef.current = { kind: 'pan', sx, sy, v0: view };
    } else if (e.button !== 0) {
      return;
    } else if (mode === 'frame') {
      const hd = e.target.closest?.('[data-h]')?.dataset.h;
      const c0 = geo.crop;
      const [fx, fy] = frameXY(sx, sy);
      if (hd === 'move' && !isFull(g.crop)) dragRef.current = { kind: 'move', fx, fy, c0 };
      else if (hd && hd !== 'move') dragRef.current = { kind: 'resize', hd, c0 };
      else {
        const pt = { x: fx, y: fy, w: 0, h: 0 };
        if (!insideFrame(pt)) return;
        dragRef.current = { kind: 'new', ax: fx, ay: fy, c0, moved: false };
      }
    } else if (mode === 'corners') {
      const i = Number(e.target.closest?.('[data-q]')?.dataset.q);
      if (!Number.isInteger(i)) return;
      dragRef.current = { kind: 'corner', i, q0: quadOf(g).map((p) => [...p]) };
    } else if (tool === 'retouch') {
      if (!inOutput(sx, sy)) return;
      const pt = toSource(sx, sy).map((v) => round5(clamp(v, 0, 1)));
      if (brush.tool === 'clone' && e.altKey) {
        setCloneSrc({ pt, offset: null });
        return;
      }
      if (brush.tool === 'clone' && !cloneSrc) {
        A.toast('info', 'Alt+click on the photo first, to choose where to copy from.');
        return;
      }
      let srcOff;
      if (brush.tool === 'clone') {
        srcOff = cloneSrc.offset || [round5(cloneSrc.pt[0] - pt[0]), round5(cloneSrc.pt[1] - pt[1])];
        if (!cloneSrc.offset) setCloneSrc({ ...cloneSrc, offset: srcOff });
      }
      dragRef.current = { kind: 'paint', t: brush.tool, r: round5(brushRadius(sx, sy)), p: [pt], screen: [[sx, sy]], src: srcOff };
    } else return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ ...dragRef.current });
  };

  const onPointerMove = (e) => {
    if (!disp) return;
    const [sx, sy] = local(e);
    if (mode === 'output') setCursor([sx, sy]);
    const dr = dragRef.current;
    if (!dr) return;
    if (dr.kind === 'pan') {
      setView(clampView({ z: dr.v0.z, x: dr.v0.x + sx - dr.sx, y: dr.v0.y + sy - dr.sy }));
      return;
    }
    if (dr.kind === 'paint') {
      if (dr.t === 'redeye') return;
      const last = dr.screen[dr.screen.length - 1];
      if (Math.hypot(sx - last[0], sy - last[1]) < Math.max(1.5, brush.size * 0.12) || dr.p.length >= 2000) return;
      dr.p.push(toSource(sx, sy).map((v) => round5(clamp(v, 0, 1))));
      dr.screen.push([sx, sy]);
      setDrag({ ...dr });
      return;
    }
    if (dr.kind === 'corner') {
      const q = dr.q0.map((p) => [...p]);
      q[dr.i] = toSource(sx, sy).map((v) => round5(clamp(v, 0, 1)));
      if (!convexQuad(q, src.w, src.h)) return;
      dr.q0 = q;
      const identity = q.every((p, i) => Math.abs(p[0] - IDENTITY_QUAD[i][0]) < 1e-4 && Math.abs(p[1] - IDENTITY_QUAD[i][1]) < 1e-4);
      setGeo((cur) => geoRefit({ ...cur, corners: identity ? null : q, perspective: { v: 0, h: 0 } }, W0, H0, spec), { live: true });
      setDrag({ ...dr });
      return;
    }
    // crop
    const [fx, fy] = frameXY(sx, sy);
    const fw = geo.frameW;
    const fh = geo.frameH;
    const r = aspectRatio(g.aspect, { frameW: fw, frameH: fh, spec });
    const minPx = Math.max(0.03 * Math.min(fw, fh), 24 / disp.k);
    let next;
    if (dr.kind === 'move') {
      const want = { ...dr.c0, x: dr.c0.x + fx - dr.fx, y: dr.c0.y + fy - dr.fy };
      next = towards(dr.c0, want, insideFrame);
      next = towards(next, { ...next, x: want.x }, insideFrame); // slide along the edge
      next = towards(next, { ...next, y: want.y }, insideFrame);
    } else if (dr.kind === 'resize') {
      next = towards(dr.c0, resizeCrop(dr.c0, dr.hd, fx, fy, r, fw, fh, minPx), insideFrame);
    } else {
      const hd = (fy < dr.ay ? 'n' : 's') + (fx < dr.ax ? 'w' : 'e');
      const seed = { x: dr.ax, y: dr.ay, w: 0, h: 0 };
      next = towards(seed, resizeCrop(seed, hd, fx, fy, r, fw, fh, minPx), insideFrame);
      dr.moved = true;
      dr.small = next.w * fw < minPx * 0.6 || next.h * fh < minPx * 0.6;
    }
    setGeo((cur) => ({ ...cur, crop: next }), { live: true });
  };

  const endDrag = () => {
    const dr = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (!dr) return;
    if (dr.kind === 'paint') {
      const stroke = { t: dr.t, r: dr.r, p: dr.t === 'redeye' ? dr.p.slice(0, 1) : dr.p };
      if (dr.src) stroke.src = dr.src;
      hist.set((cur) => ({ ...cur, retouch: [...cur.retouch, stroke] }));
    } else if (dr.kind === 'new' && (!dr.moved || dr.small)) {
      setGeo((cur) => ({ ...cur, crop: isFull(dr.c0) ? null : dr.c0 }), { live: true });
      hist.commit();
    } else if (dr.kind !== 'pan') {
      // tidy: a crop of the whole frame is no crop
      hist.live((cur) => (isFull(cur.geometry.crop) && cur.geometry.crop ? { ...cur, geometry: { ...cur.geometry, crop: null } } : cur));
      hist.commit();
    }
  };

  const onWheel = (e) => {
    if (mode !== 'output' || !disp) return;
    const [sx, sy] = local(e);
    zoomAt(sx, sy, Math.exp(-e.deltaY * 0.0015));
  };
  const zoomAt = (sx, sy, factor) =>
    setView((v) => {
      const z = clamp(v.z * factor, 1, maxZoom);
      const cx = size.w / 2 + v.x;
      const cy = size.h / 2 + v.y;
      return clampView({ z, x: sx - (sx - cx) * (z / v.z) - size.w / 2, y: sy - (sy - cy) * (z / v.z) - size.h / 2 });
    });
  const zoomPct = disp && src && mode === 'output' ? Math.round((100 * disp.k * src.w) / src.fullW) : null;
  const zoomTo100 = () => {
    if (!geo || !src) return;
    const z = (src.fullW / src.w) / fitScale(geo.outW, geo.outH);
    setView(clampView({ z, x: view.x, y: view.y }));
  };

  // ----------------------------------------------------------- keyboard
  const onKeyDown = (e) => {
    const t = e.target;
    const typing = t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA';
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    let handled = true;
    if (mod && k === 'z' && !e.shiftKey) hist.undo();
    else if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) hist.redo();
    else if (typing && t.type !== 'range') handled = false;
    else if (k === 'enter' && !mod) apply();
    else if (k === 'escape') (cornerMode ? setCornerMode(false) : embedded ? cancel() : (handled = false));
    else if (k === '\\') setBefore(true);
    else if (k === ' ' && t === host.current) spaceRef.current = true;
    else if (k === 'c' && !mod && !embedded) setTool('crop');
    else if (k === 'a' && !mod && !embedded) setTool('adjust');
    else if (k === 'j' && !mod && !embedded) setTool('retouch');
    else if (k === 'f' && !mod) setView({ z: 1, x: 0, y: 0 });
    else if (k === '[' && tool === 'retouch') setBrush((b) => ({ ...b, size: Math.max(6, Math.round(b.size / 1.15)) }));
    else if (k === ']' && tool === 'retouch') setBrush((b) => ({ ...b, size: Math.min(300, Math.round(b.size * 1.15)) }));
    else if (mode === 'frame' && t === host.current && k.startsWith('arrow') && geo) {
      const step = e.shiftKey ? 0.05 : 0.005;
      const c0 = geo.crop;
      const want = { ...c0, x: c0.x + (k === 'arrowleft' ? -step : k === 'arrowright' ? step : 0), y: c0.y + (k === 'arrowup' ? -step : k === 'arrowdown' ? step : 0) };
      setGeo((cur) => ({ ...cur, crop: towards(c0, want, insideFrame) }));
    } else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    } else if (embedded) e.stopPropagation(); // don't let the photo editor switch views mid-crop
  };
  const onKeyUp = (e) => {
    if (e.key === '\\') setBefore(false);
    if (e.key === ' ') spaceRef.current = false;
  };

  // ------------------------------------------------------------- render
  const cropAspectR = geo ? aspectRatio(g.aspect, { frameW: geo.frameW, frameH: geo.frameH, spec }) : null;
  const ghosts = d.retouch.filter((s) => !resolved.current.has(strokeKey(s)));
  const describe = describeDevelop(d);
  const outPx = fullGeo ? `${Math.round(fullGeo.outW)} × ${Math.round(fullGeo.outH)} px` : '';
  let stageCursor = 'default';
  if (mode === 'output') {
    if (drag?.kind === 'pan') stageCursor = 'grabbing';
    else if (tool === 'retouch') stageCursor = cursor && inOutput(...cursor) ? 'none' : 'default';
    else if (view.z > 1) stageCursor = 'grab';
  } else if (mode === 'frame') stageCursor = drag ? CURSORS[drag.hd] || (drag.kind === 'move' ? 'move' : 'crosshair') : 'crosshair';

  const hint =
    mode === 'frame'
      ? 'Drag the corners or edges to crop · drag inside to move · drag outside to draw a new crop'
      : mode === 'corners'
        ? 'Drag the 4 points onto the corners of something that should be rectangular, like a document or a wall. Press Done to see the result.'
        : tool === 'retouch'
          ? RETOUCH[brush.tool].hint
          : 'Hold \\ (or the eye button) to see the photo before your edits · scroll to zoom';

  const stage = (
    <div
      ref={host}
      className="ie-stage"
      tabIndex={0}
      role="application"
      aria-label={`Image editor preview. ${hint}`}
      style={{ cursor: stageCursor }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onPointerLeave={() => setCursor(null)}
      onWheel={onWheel}
    >
      <canvas ref={canvasRef} className="ie-canvas" aria-hidden="true" />
      {disp && dispInv && !error && busy !== 'load' && (
        <svg className="ie-overlay" width={size.w} height={size.h} aria-hidden="true">
          {mode === 'frame' && <CropOverlay disp={disp} crop={geo.crop} dragging={!!drag} fineGrid={fineGrid} size={size} />}
          {mode === 'corners' && <CornerOverlay quad={quadOf(g)} toScreen={toScreen} size={size} active={drag?.kind === 'corner' ? drag.i : -1} />}
          {mode === 'output' && tool === 'retouch' && (
            <RetouchOverlay disp={disp} src={src} ghosts={ghosts} drag={drag} brush={brush} cursor={cursor && inOutput(...cursor) ? cursor : null} cloneSrc={cloneSrc} toScreen={toScreen} toSource={toSource} />
          )}
        </svg>
      )}
      {before && mode === 'output' && <span className="ie-tag">Before</span>}
      {(busy === 'retouch' || busy === 'apply') && (
        <span className="ie-busy" role="status">
          <VscLoading className="spin" /> {busy === 'apply' ? 'Saving full-size photo…' : 'Retouching…'}
        </span>
      )}
      {busy === 'load' && !error && (
        <div className="ie-center" role="status">
          <VscLoading className="spin big" />
          <span>Opening the original photo…</span>
        </div>
      )}
      {error && (
        <div className="ie-center" role="alert">
          <h3>The image editor could not start</h3>
          <p className="muted">{error}</p>
        </div>
      )}
      {!error && busy !== 'load' && !embedded && (
        <div className="pe-hint">
          <VscInfo /> {hint}
        </div>
      )}
    </div>
  );

  // ---------------------------------------------------- embedded (crop bar)
  if (embedded) {
    const ratioAspect = RATIO_RE.exec(g.aspect);
    return (
      <div className="image-editor embedded" onKeyDown={onKeyDown} onKeyUp={onKeyUp}>
        {stage}
        <div className="ie-cropbar" role="toolbar" aria-label="Crop and rotate">
          <Select ariaLabel="Crop shape" value={g.aspect} onChange={setAspect} options={ASPECTS.map((a) => [a.id, a.id === 'spec' ? `Photo size (${spec.widthMm}×${spec.heightMm})` : a.label])} />
          <IconButton icon={<VscArrowSwap />} label="Swap portrait / landscape" onClick={swapAspect} disabled={!ratioAspect || ratioAspect[1] === ratioAspect[2]} />
          <span className="tb-sep" />
          <IconButton icon={<IcRotateLeft />} label="Rotate left" onClick={() => rotate(-1)} />
          <IconButton icon={<IcRotateRight />} label="Rotate right" onClick={() => rotate(1)} />
          <IconButton icon={<IcFlipH />} label="Flip horizontally" active={g.flipH} onClick={() => flip('h')} />
          <span className="tb-sep" />
          <label className="ie-mini-slider" title="Straighten (double-click to reset)" onDoubleClick={() => setAngle(0)}>
            <IcStraighten />
            <input
              className="slider"
              type="range"
              min={-45}
              max={45}
              step={0.1}
              value={g.angle}
              aria-label="Straighten"
              style={{ '--pct': `${((g.angle + 45) / 90) * 100}%` }}
              onChange={(e) => setAngle(Number(e.target.value), { live: true })}
              onPointerUp={() => hist.commit()}
              onKeyUp={() => hist.commit()}
            />
            <span className="val">{g.angle.toFixed(1)}°</span>
          </label>
          <IconButton icon={<VscDiscard />} label="Reset crop and rotation" onClick={resetGeometry} />
          <span className="grow" />
          <span className="subtle tb-meta">{outPx}</span>
          <IconButton icon={<VscLinkExternal />} label="More tools: adjustments, perspective, remove fingers and objects" onClick={() => A.openImageEditor(photo.id)} />
          <button type="button" className="btn sm" onClick={cancel}>
            Cancel
          </button>
          <button type="button" className="btn sm primary" onClick={apply} disabled={busy === 'apply' || busy === 'load'}>
            {busy === 'apply' ? <VscLoading className="spin" /> : <VscCheck />} Apply
          </button>
        </div>
      </div>
    );
  }

  // --------------------------------------------------------- full editor
  return (
    <div className="image-editor" onKeyDown={onKeyDown} onKeyUp={onKeyUp}>
      <div className="pe-stage-col">
        <div className="pe-toolbar" role="toolbar" aria-label="Image editor tools">
          <Segmented
            label="Tool"
            value={tool}
            onChange={(v) => {
              setTool(v);
              setCornerMode(false);
            }}
            options={[
              { value: 'crop', label: 'Crop & rotate', icon: <IcCrop />, title: 'Crop, rotate, straighten, perspective (C)' },
              { value: 'adjust', label: 'Adjust', icon: <IcAdjust />, title: 'Light, colour, detail, styles (A)' },
              { value: 'retouch', label: 'Retouch', icon: <IcHeal />, title: 'Remove fingers and blemishes, clone, red-eye (J)' },
            ]}
          />
          <span className="tb-sep" />
          <IconButton icon={<VscDiscard />} label="Undo" keys="Mod+Z" onClick={hist.undo} disabled={!hist.canUndo} />
          <IconButton icon={<VscRedo />} label="Redo" keys="Mod+Y" onClick={hist.redo} disabled={!hist.canRedo} />
          <IconButton
            icon={<VscEye />}
            label="Hold to see before (\)"
            active={before}
            disabled={mode !== 'output'}
            onPointerDown={() => setBefore(true)}
            onPointerUp={() => setBefore(false)}
            onPointerLeave={() => setBefore(false)}
          />
          {mode === 'output' && (
            <>
              <span className="tb-sep" />
              <IconButton icon={<VscZoomOut />} label="Zoom out" onClick={() => zoomAt(size.w / 2, size.h / 2, 1 / 1.4)} disabled={view.z <= 1} />
              <button type="button" className="btn sm ghost ie-zoom" onClick={() => (view.z > 1 ? setView({ z: 1, x: 0, y: 0 }) : zoomTo100())} title="Fit (F) / 100%">
                {zoomPct != null ? `${zoomPct}%` : 'Fit'}
              </button>
              <IconButton icon={<VscZoomIn />} label="Zoom in" onClick={() => zoomAt(size.w / 2, size.h / 2, 1.4)} disabled={view.z >= maxZoom} />
              <IconButton icon={<VscScreenFull />} label="Fit to window (F)" onClick={() => setView({ z: 1, x: 0, y: 0 })} disabled={view.z === 1} />
            </>
          )}
          <span className="grow" />
          <span className="subtle tb-meta" title="Size of the edited photo">
            {outPx}
          </span>
          <button type="button" className="btn sm" onClick={cancel}>
            Cancel
          </button>
          <button type="button" className="btn sm primary" onClick={apply} disabled={busy === 'apply' || busy === 'load' || !!error} title="Save the edits and remove the background again (Enter)">
            {busy === 'apply' ? <VscLoading className="spin" /> : <VscCheck />} Apply
          </button>
        </div>
        {stage}
        <div className="pe-infobar">
          <span className="row" style={{ gap: 6 }}>
            <IcAdjust /> {describe || 'No edits yet'}
          </span>
          <span className="subtle">The original file is never changed. Head-size framing for the print is worked out again after you apply.</span>
          <span className="grow" />
          <button type="button" className="btn sm ghost" onClick={resetAll} disabled={isIdentityDevelop(d)}>
            <VscTrash /> Reset all
          </button>
        </div>
      </div>

      <aside className="pe-props ie-props" aria-label="Image editor settings">
        {tool === 'crop' && (
          <CropPanel
            g={g}
            spec={spec}
            cornerMode={cornerMode}
            setCornerMode={setCornerMode}
            setAspect={setAspect}
            swapAspect={swapAspect}
            rotate={rotate}
            flip={flip}
            setAngle={setAngle}
            setPerspective={setPerspective}
            commit={hist.commit}
            resetGeometry={resetGeometry}
            clearCorners={() => setGeo((cur) => geoRefit({ ...cur, corners: null }, W0, H0, spec))}
            outPx={outPx}
            cropAspectR={cropAspectR}
          />
        )}
        {tool === 'adjust' && (
          <AdjustPanel adjust={d.adjust} histo={histo} thumbs={thumbs} activeStyle={activeStyle} applyStyle={applyStyle} setAdjust={setAdjust} commit={hist.commit} runAuto={runAuto} reset={() => hist.set((cur) => ({ ...cur, adjust: { ...DEFAULT_ADJUST }, style: null }))} />
        )}
        {tool === 'retouch' && (
          <RetouchPanel
            brush={brush}
            setBrush={setBrush}
            count={d.retouch.length}
            cloneSrc={cloneSrc}
            undoLast={() => hist.set((cur) => ({ ...cur, retouch: cur.retouch.slice(0, -1) }))}
            clearAll={() => hist.set((cur) => ({ ...cur, retouch: [] }))}
          />
        )}
      </aside>
    </div>
  );
}

// ================================================================= overlays
function CropOverlay({ disp, crop, dragging, fineGrid, size }) {
  const x = disp.ox + crop.x * disp.fw;
  const y = disp.oy + crop.y * disp.fh;
  const w = crop.w * disp.fw;
  const h = crop.h * disp.fh;
  const arm = Math.min(18, w / 3, h / 3);
  const hit = 22;
  const grid = fineGrid ? 8 : 3;
  const lines = [];
  for (let i = 1; i < grid; i++) {
    lines.push(<line key={`v${i}`} x1={x + (w * i) / grid} x2={x + (w * i) / grid} y1={y} y2={y + h} />);
    lines.push(<line key={`h${i}`} x1={x} x2={x + w} y1={y + (h * i) / grid} y2={y + (h * i) / grid} />);
  }
  const pos = { nw: [x, y], n: [x + w / 2, y], ne: [x + w, y], e: [x + w, y + h / 2], se: [x + w, y + h], s: [x + w / 2, y + h], sw: [x, y + h], w: [x, y + h / 2] };
  return (
    <g>
      <path className="ie-dim" fillRule="evenodd" d={`M0 0H${size.w}V${size.h}H0Z M${x} ${y}V${y + h}H${x + w}V${y}Z`} />
      <rect className="ie-crop hit" data-h="move" x={x} y={y} width={w} height={h} style={{ cursor: 'move' }} />
      <g className={`ie-grid${dragging || fineGrid ? ' on' : ''}`}>{lines}</g>
      {/* edge hit strips first, corner squares on top */}
      <rect className="hit" data-h="n" x={x + hit / 2} y={y - hit / 2} width={Math.max(0, w - hit)} height={hit} fill="transparent" style={{ cursor: CURSORS.n }} />
      <rect className="hit" data-h="s" x={x + hit / 2} y={y + h - hit / 2} width={Math.max(0, w - hit)} height={hit} fill="transparent" style={{ cursor: CURSORS.s }} />
      <rect className="hit" data-h="w" x={x - hit / 2} y={y + hit / 2} width={hit} height={Math.max(0, h - hit)} fill="transparent" style={{ cursor: CURSORS.w }} />
      <rect className="hit" data-h="e" x={x + w - hit / 2} y={y + hit / 2} width={hit} height={Math.max(0, h - hit)} fill="transparent" style={{ cursor: CURSORS.e }} />
      {HANDLES.map((hd) => {
        const [px, py] = pos[hd];
        const sx = hd.includes('w') ? 1 : hd.includes('e') ? -1 : 0;
        const sy = hd.includes('n') ? 1 : hd.includes('s') ? -1 : 0;
        const d = hd.length === 2 ? `M${px} ${py + sy * arm}V${py}H${px + sx * arm}` : sx ? `M${px} ${py - 10}V${py + 10}` : `M${px - 10} ${py}H${px + 10}`;
        return (
          <g key={hd} className="hit" data-h={hd} style={{ cursor: CURSORS[hd] }}>
            <rect x={px - hit / 2} y={py - hit / 2} width={hit} height={hit} fill="transparent" />
            <path className="ie-handle" d={d} />
          </g>
        );
      })}
    </g>
  );
}

const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];

function CornerOverlay({ quad, toScreen, size, active }) {
  const pts = quad.map(([x, y]) => toScreen(x, y));
  const poly = pts.map((p) => p.join(',')).join(' ');
  return (
    <g>
      <path className="ie-dim soft" fillRule="evenodd" d={`M0 0H${size.w}V${size.h}H0Z M${pts.map((p) => p.join(' ')).join(' L')}Z`} />
      <polygon className="ie-quad" points={poly} />
      {/* guide lines through the middle, to line up with straight edges in the photo */}
      {[
        [mid(pts[0], pts[1]), mid(pts[3], pts[2])],
        [mid(pts[0], pts[3]), mid(pts[1], pts[2])],
      ].map(([p, q], i) => (
        <line key={i} className="ie-quad-guide" x1={p[0]} y1={p[1]} x2={q[0]} y2={q[1]} />
      ))}
      {pts.map(([x, y], i) => (
        <g key={i} className="hit" data-q={i} style={{ cursor: 'grab' }}>
          <circle cx={x} cy={y} r={16} fill="transparent" />
          <circle className={`ie-qpt${active === i ? ' on' : ''}`} cx={x} cy={y} r={7} />
        </g>
      ))}
    </g>
  );
}

function RetouchOverlay({ disp, src, ghosts, drag, brush, cursor, cloneSrc, toScreen, toSource }) {
  const L = Math.max(src.w, src.h);
  const pathOf = (pts) => pts.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join('') + (pts.length === 1 ? `L${pts[0][0] + 0.01} ${pts[0][1]}` : '');
  let marker = null;
  if (brush.tool === 'clone' && cloneSrc) {
    let at = null;
    if (!cloneSrc.offset) at = toScreen(...cloneSrc.pt);
    else if (cursor) {
      const [nx, ny] = toSource(...cursor);
      at = toScreen(nx + cloneSrc.offset[0], ny + cloneSrc.offset[1]);
    }
    if (at) marker = at;
  }
  return (
    <g>
      {ghosts.map((s, i) => (
        <path key={i} className={`ie-stroke ${s.t} ghost`} d={pathOf(s.p.map(([x, y]) => toScreen(x, y)))} strokeWidth={Math.max(2, 2 * s.r * L * disp.k)} />
      ))}
      {drag?.kind === 'paint' && <path className={`ie-stroke ${drag.t}`} d={pathOf(drag.screen)} strokeWidth={brush.size} />}
      {marker && (
        <g className="ie-clone-src">
          <circle cx={marker[0]} cy={marker[1]} r={brush.size / 2} />
          <path d={`M${marker[0] - 6} ${marker[1]}H${marker[0] + 6}M${marker[0]} ${marker[1] - 6}V${marker[1] + 6}`} />
        </g>
      )}
      {cursor && (
        <g className={`ie-brush ${brush.tool}`}>
          <circle cx={cursor[0]} cy={cursor[1]} r={brush.size / 2} />
          <circle cx={cursor[0]} cy={cursor[1]} r={1.2} className="dot" />
        </g>
      )}
    </g>
  );
}

// =================================================================== panels
function CropPanel({ g, spec, cornerMode, setCornerMode, setAspect, swapAspect, rotate, flip, setAngle, setPerspective, commit, resetGeometry, clearCorners, outPx, cropAspectR }) {
  const ratio = RATIO_RE.exec(g.aspect);
  return (
    <>
      <Section id="ie-crop" title="Crop">
        <div className="pp-body">
          <div className="ie-chips" role="group" aria-label="Crop shape">
            {ASPECTS.map((a) => (
              <button key={a.id} type="button" className="chip" aria-pressed={g.aspect === a.id || (a.id !== 'free' && RATIO_RE.test(a.id) && ratio && `${ratio[2]}:${ratio[1]}` === a.id)} onClick={() => setAspect(a.id)}>
                {a.id === 'spec' ? `${spec.widthMm}×${spec.heightMm} mm` : a.label}
              </button>
            ))}
            <IconButton icon={<VscArrowSwap />} label="Swap portrait / landscape" onClick={swapAspect} disabled={!ratio || ratio[1] === ratio[2]} />
          </div>
          <p className="pp-hint">
            {g.aspect === 'spec' ? `Same shape as the ${spec.name} photo.` : cropAspectR ? `Ratio ${cropAspectR >= 1 ? cropAspectR.toFixed(2) + ' : 1' : '1 : ' + (1 / cropAspectR).toFixed(2)}.` : 'Any shape.'} Result {outPx}.
          </p>
        </div>
      </Section>
      <Section id="ie-rotate" title="Rotate & straighten">
        <div className="pp-body">
          <div className="ie-btn-row">
            <button type="button" className="btn sm" onClick={() => rotate(-1)} title="Rotate left 90°">
              <IcRotateLeft /> Left
            </button>
            <button type="button" className="btn sm" onClick={() => rotate(1)} title="Rotate right 90°">
              <IcRotateRight /> Right
            </button>
            <IconButton icon={<IcFlipH />} label="Flip horizontally (mirror)" active={g.flipH} onClick={() => flip('h')} />
            <IconButton icon={<IcFlipV />} label="Flip vertically" active={g.flipV} onClick={() => flip('v')} />
          </div>
          <Slider label="Straighten" value={Math.round(g.angle * 10) / 10} min={-45} max={45} step={0.1} defaultValue={0} format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}°`} onChange={(v) => setAngle(v, { live: true })} onCommit={commit} help="A fine grid appears while you drag: line it up with a door frame, wall or horizon." />
        </div>
      </Section>
      <Section id="ie-persp" title="Perspective">
        <div className="pp-body">
          {g.corners ? (
            <p className="pp-hint">Using 4 corner points. The sliders are off while the points are set.</p>
          ) : (
            <>
              <Slider label="Vertical" value={g.perspective.v} min={-100} max={100} defaultValue={0} format={signed} onChange={(v) => setPerspective({ v }, { live: true })} onCommit={commit} help="Right fixes a building or wall that leans back (narrower at the top)." />
              <Slider label="Horizontal" value={g.perspective.h} min={-100} max={100} defaultValue={0} format={signed} onChange={(v) => setPerspective({ h: v }, { live: true })} onCommit={commit} />
            </>
          )}
          <div className="ie-btn-row">
            <button type="button" className={`btn sm${cornerMode ? ' primary' : ''}`} onClick={() => setCornerMode(!cornerMode)} aria-pressed={cornerMode}>
              {cornerMode ? <VscCheck /> : <IcPerspective />} {cornerMode ? 'Done' : 'Corner points'}
            </button>
            {g.corners && (
              <button type="button" className="btn sm ghost" onClick={clearCorners}>
                <VscDiscard /> Remove points
              </button>
            )}
          </div>
          <p className="pp-hint">Corner points straighten a document, ID card or certificate photographed at an angle.</p>
        </div>
      </Section>
      <div className="pp-body">
        <button type="button" className="btn sm" onClick={resetGeometry}>
          <VscDiscard /> Reset crop & rotation
        </button>
      </div>
    </>
  );
}

function Histogram({ h }) {
  const paths = useMemo(() => {
    if (!h?.n) return null;
    let peak = 1;
    for (const ch of [h.r, h.g, h.b]) for (let i = 1; i < 255; i++) peak = Math.max(peak, ch[i]);
    const line = (ch) => {
      let s = 'M0 64';
      for (let i = 0; i < 256; i++) s += `L${i} ${64 - Math.min(1, Math.sqrt(ch[i] / peak)) * 62}`;
      return `${s}L255 64Z`;
    };
    return { r: line(h.r), g: line(h.g), b: line(h.b) };
  }, [h]);
  return (
    <div className="ie-hist" role="img" aria-label={h?.stats ? `Histogram. ${Math.round(h.clipLow * 100)}% pure black, ${Math.round(h.clipHigh * 100)}% pure white.` : 'Histogram'}>
      <svg viewBox="0 0 256 64" preserveAspectRatio="none">
        {paths && (
          <>
            <path d={paths.r} className="r" />
            <path d={paths.g} className="g" />
            <path d={paths.b} className="b" />
          </>
        )}
      </svg>
      {h && h.clipLow > 0.01 && <span className="ie-clip low" title={`${(h.clipLow * 100).toFixed(1)}% of the photo is pure black`} />}
      {h && h.clipHigh > 0.01 && <span className="ie-clip high" title={`${(h.clipHigh * 100).toFixed(1)}% of the photo is pure white`} />}
    </div>
  );
}

function AdjustPanel({ adjust, histo, thumbs, activeStyle, applyStyle, setAdjust, commit, runAuto, reset }) {
  return (
    <>
      <div className="pp-body ie-adjust-top">
        <Histogram h={histo} />
        <div className="ie-btn-row">
          <button type="button" className="btn sm" onClick={runAuto} title="Automatic exposure, contrast and white balance">
            <VscWand /> Auto
          </button>
          <button type="button" className={`btn sm${adjust.mono ? ' primary' : ''}`} aria-pressed={adjust.mono} onClick={() => setAdjust({ mono: !adjust.mono })}>
            B&amp;W
          </button>
          <span className="grow" />
          <button type="button" className="btn sm ghost" onClick={reset}>
            <VscDiscard /> Reset
          </button>
        </div>
      </div>
      <Section id="ie-styles" title="Styles">
        <div className="pp-body">
          <div className="ie-styles" role="group" aria-label="Styles">
            {STYLES.map((st) => (
              <button key={st.id} type="button" className="ie-style" aria-pressed={activeStyle === st.id} onClick={() => applyStyle(st)}>
                <span className="ie-style-img">{thumbs[st.id] ? <img src={thumbs[st.id]} alt="" /> : <IcHistogram />}</span>
                <span className="ellipsis">{st.name}</span>
              </button>
            ))}
          </div>
        </div>
      </Section>
      {ADJUST_GROUPS.map((grp) => (
        <Section key={grp} id={`ie-adj-${grp}`} title={grp} defaultOpen={grp !== 'Effects'}>
          <div className="pp-body">
            {ADJUSTMENTS.filter((a) => a.group === grp).map((a) => (
              <Slider
                key={a.key}
                label={a.label}
                value={adjust[a.key]}
                min={a.min}
                max={a.max}
                defaultValue={0}
                format={a.key === 'exposure' ? (v) => `${v > 0 ? '+' : ''}${(v / 50).toFixed(2)} EV` : signed}
                help={a.help}
                onChange={(v) => setAdjust({ [a.key]: v }, { live: true })}
                onCommit={commit}
              />
            ))}
          </div>
        </Section>
      ))}
    </>
  );
}

function RetouchPanel({ brush, setBrush, count, cloneSrc, undoLast, clearAll }) {
  return (
    <>
      <Section id="ie-retouch" title="Retouch">
        <div className="pp-body">
          <Segmented full label="Retouch tool" value={brush.tool} onChange={(t) => setBrush({ ...brush, tool: t })} options={Object.entries(RETOUCH).map(([value, r]) => ({ value, label: r.label, icon: r.icon }))} />
          <p className="pp-hint">{RETOUCH[brush.tool].hint}</p>
          {brush.tool === 'clone' && <p className={`pp-hint${cloneSrc ? '' : ' warn'}`}>{cloneSrc ? 'Source chosen. Alt+click again to pick another spot.' : 'No source yet: hold Alt and click the area to copy from.'}</p>}
          <Slider label="Brush size" value={brush.size} min={6} max={300} defaultValue={48} format={(v) => `${v} px`} onChange={(v) => setBrush({ ...brush, size: v })} help="[ and ] change the size. Paint a little wider than the thing you remove." />
        </div>
      </Section>
      <Section id="ie-retouch-list" title="Strokes" count={count}>
        <div className="pp-body">
          <div className="ie-btn-row">
            <button type="button" className="btn sm" onClick={undoLast} disabled={!count}>
              <VscDiscard /> Undo last
            </button>
            <button type="button" className="btn sm ghost" onClick={clearAll} disabled={!count}>
              <VscTrash /> Clear all
            </button>
          </div>
          <p className="pp-hint">Tip: zoom in (scroll) for small blemishes. Hold Space and drag to move around.</p>
        </div>
      </Section>
    </>
  );
}
