// Photo editor: live, print-accurate preview + properties panel.
//   Final    - exactly what prints (same crop maths as the engine, shared/crop.js)
//   Cut-out  - the transparent subject; Erase / Restore brush for touch-ups
//   Original - the uploaded photo with the crop frame drawn on it; "Crop & rotate" edits the
//              original itself (embedded ImageEditor), "Edit image" opens the full editor tab
//   Compare  - before / after slider
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { computeCrop, cropCorners } from '../../../shared/crop.js';
import { describeDevelop, isIdentityDevelop } from '../../../shared/develop.js';
import * as A from '../actions.js';
import { invoke } from '../api.js';
import { Badge, ColorField, IconButton, Progress, Section, Segmented, Select, Slider, Stepper, TextInput, ToggleRow } from '../components/controls.jsx';
import {
  IcAdjust, IcBrush, IcCompare, IcCrop, IcEraser, IcHead, IcPrint, IcSheet, VscCheck, VscCloud, VscDebugRestart, VscDiscard, VscError, VscExport,
  VscEye, VscInfo, VscLoading, VscMove, VscRefresh, VscScreenFull, VscWand, VscWarning, VscZoomIn,
} from '../icons.jsx';
import { createAutosave, flushOnClose } from '../lib/autosave.js';
import { applyCropTransform, drawChecker, loadImage, renderPhoto } from '../lib/composite.js';
import { ImageEditor } from './ImageEditor.jsx';
import { clamp, ms } from '../lib/format.js';
import { useStore } from '../store.js';

const DEFAULT_GRADIENT = { type: 'gradient', from: '#FFFFFF', to: '#BFD8F2', angle: 90 };

export function PhotoEditor({ id }) {
  const photo = useStore((s) => s.photos[id]);
  if (!photo) return <div className="empty-state"><h3>Photo not found</h3><p>It may have been deleted.</p></div>;
  return <PhotoEditorInner photo={photo} />;
}

function useImages(photo) {
  const [imgs, setImgs] = useState({ work: null, cutout: null, original: null });
  useEffect(() => {
    let alive = true;
    const u = photo.urls;
    // "original" = what background removal starts from: the image-editor result when there is one
    Promise.all([loadImage(u.work).catch(() => null), loadImage(u.cutout).catch(() => null), loadImage(u.edited || u.original).catch(() => null)]).then(([work, cutout, original]) => {
      if (alive) setImgs({ work, cutout, original });
    });
    return () => {
      alive = false;
    };
  }, [photo.urls.work, photo.urls.cutout, photo.urls.original, photo.urls.edited]);
  return imgs;
}

function useSize(ref) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

function PhotoEditorInner({ photo }) {
  const specs = useStore((s) => s.specs);
  const settings = useStore((s) => s.settings);
  const jobs = useStore((s) => s.jobs);
  const [edit, setEdit] = useState(photo.edit);
  const [view, setView] = useState('final');
  const [tool, setTool] = useState('move');
  const [guides, setGuides] = useState(true);
  const [brush, setBrush] = useState({ size: 36, hardness: 0.6 });
  const [maskDirty, setMaskDirty] = useState(false);
  const [cropping, setCropping] = useState(false); // embedded crop & rotate of the original
  const dirty = useRef(false);
  const latest = useRef(edit); // the edit including changes React has not rendered yet
  latest.current = edit;
  // one per editor: the component is keyed by photo, so photo.id never changes under it
  const [autosave] = useState(() => {
    const saver = createAutosave(async (next) => {
      try {
        await invoke('photos.saveEdit', photo.id, next);
      } catch (err) {
        if (!/Photo not found/.test(err.message)) A.toast('error', err.message); // deleted while the save waited
        throw err;
      } finally {
        if (!saver.waiting()) dirty.current = false;
      }
    }, 350);
    return saver;
  });
  const imgs = useImages(photo);
  const done = photo.status === 'done' && imgs.cutout && imgs.work;

  // pick up edits made elsewhere (other window, sync, batch defaults) unless mid-edit
  useEffect(() => {
    if (!dirty.current) setEdit(photo.edit);
  }, [photo.edit]);

  const spec = specs.find((s) => s.id === edit.specId) || specs[0];
  const face = photo.result?.face || null;
  const work = photo.result?.work || { width: photo.width, height: photo.height };
  const cropRes = useMemo(() => computeCrop(face, work, spec, { ...edit.crop, captionRatio: edit.caption.enabled ? edit.caption.heightRatio : 0 }), [face, work, spec, edit.crop, edit.caption.enabled, edit.caption.heightRatio]);

  const update = useCallback(
    (patch) => {
      dirty.current = true;
      latest.current = { ...latest.current, ...patch };
      setEdit(latest.current);
      autosave.schedule(latest.current);
    },
    [autosave],
  );
  const setCrop = (p) => update({ crop: { ...edit.crop, ...p } });
  // closing the tab or the window saves the last change instead of dropping it
  useEffect(() => flushOnClose(autosave, window), [autosave]);

  const runningItem = useMemo(() => {
    for (const j of jobs) for (const it of j.items || []) if (it.photoId === photo.id && (it.status === 'running' || it.status === 'queued')) return it;
    return null;
  }, [jobs, photo.id]);

  const keyHandler = (e) => {
    if (cropping) return;
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
    const k = e.key.toLowerCase();
    if (k === '1') setView('final');
    else if (k === '2') setView('cutout');
    else if (k === '3') setView('original');
    else if (k === '4') setView('compare');
    else if (k === 'v') setTool('move');
    else if (k === 'e') (setView('cutout'), setTool('erase'));
    else if (k === 'r' && !e.ctrlKey && !e.metaKey) (setView('cutout'), setTool('restore'));
    else if (k === 'g') setGuides((g) => !g);
    else if (k === '[') setBrush((b) => ({ ...b, size: Math.max(4, b.size - 4) }));
    else if (k === ']') setBrush((b) => ({ ...b, size: Math.min(200, b.size + 4) }));
    else if (view === 'final' && ['arrowleft', 'arrowright', 'arrowup', 'arrowdown'].includes(k)) {
      e.preventDefault();
      const step = e.shiftKey ? 0.02 : 0.004;
      const c = edit.crop;
      if (k === 'arrowleft') setCrop({ offsetX: c.offsetX + step });
      if (k === 'arrowright') setCrop({ offsetX: c.offsetX - step });
      if (k === 'arrowup') setCrop({ offsetY: c.offsetY + step });
      if (k === 'arrowdown') setCrop({ offsetY: c.offsetY - step });
    } else if (view === 'final' && (k === '=' || k === '+')) setCrop({ headScale: clamp(edit.crop.headScale + 0.01, 0.7, 1.3) });
    else if (view === 'final' && k === '-') setCrop({ headScale: clamp(edit.crop.headScale - 0.01, 0.7, 1.3) });
  };

  const brushMode = view === 'cutout' && (tool === 'erase' || tool === 'restore');

  return (
    <div className="photo-editor" onKeyDown={keyHandler}>
      <div className="pe-stage-col">
        <div className="pe-toolbar" role="toolbar" aria-label="Photo tools">
          {cropping ? (
            <span className="row tb-cropping">
              <IcCrop /> <b>Crop &amp; rotate the original photo</b>
              <span className="subtle">Head-size framing for the print is applied again afterwards</span>
            </span>
          ) : (
          <>
          <Segmented
            label="View"
            value={view}
            onChange={(v) => {
              setView(v);
              if (v !== 'cutout' && tool !== 'move') setTool('move');
            }}
            options={[
              { value: 'final', label: 'Final', icon: <IcCrop />, title: 'Final print (1)' },
              { value: 'cutout', label: 'Cut-out', icon: <IcBrush />, title: 'Cut-out & touch-up (2)' },
              { value: 'original', label: 'Original', icon: <VscEye />, title: 'Original photo (3)' },
              { value: 'compare', label: 'Compare', icon: <IcCompare />, title: 'Before / after (4)' },
            ]}
          />
          <span className="tb-sep" />
          {view === 'final' && (
            <>
              <IconButton icon={<VscMove />} label="Drag to reposition (arrow keys nudge, wheel zooms)" active={tool === 'move'} onClick={() => setTool('move')} />
              <IconButton icon={<IcHead />} label="Head-size guides (G)" active={guides} onClick={() => setGuides(!guides)} />
              <IconButton icon={<VscDiscard />} label="Reset position and size" onClick={() => setCrop({ headScale: 1, offsetX: 0, offsetY: 0, rotate: 0 })} />
            </>
          )}
          {view === 'original' && (
            <>
              <button type="button" className="btn sm" onClick={() => setCropping(true)} title="Crop, rotate or straighten the original photo. Background removal runs again afterwards.">
                <IcCrop /> Crop &amp; rotate
              </button>
              <button type="button" className="btn sm ghost" onClick={() => A.openImageEditor(photo.id)} title="Full image editor: adjustments, perspective, remove fingers and blemishes (Ctrl+I)">
                <IcAdjust /> Edit image…
              </button>
            </>
          )}
          {view === 'cutout' && done && (
            <>
              <IconButton icon={<VscMove />} label="View only (V)" active={tool === 'move'} onClick={() => setTool('move')} />
              <IconButton icon={<IcEraser />} label="Erase background left behind (E)" active={tool === 'erase'} onClick={() => setTool('erase')} />
              <IconButton icon={<IcBrush />} label="Restore missing hair or clothing (R)" active={tool === 'restore'} onClick={() => setTool('restore')} />
              {brushMode && (
                <div className="row tb-brush">
                  <label htmlFor="brush-size" className="subtle">Size</label>
                  <input id="brush-size" className="slider" type="range" min={4} max={200} value={brush.size} style={{ width: 90, '--pct': `${((brush.size - 4) / 196) * 100}%` }} onChange={(e) => setBrush({ ...brush, size: Number(e.target.value) })} />
                  <label htmlFor="brush-hard" className="subtle">Softness</label>
                  <input id="brush-hard" className="slider" type="range" min={0} max={0.95} step={0.05} value={1 - brush.hardness} style={{ width: 70, '--pct': `${((1 - brush.hardness) / 0.95) * 100}%` }} onChange={(e) => setBrush({ ...brush, hardness: 1 - Number(e.target.value) })} />
                </div>
              )}
            </>
          )}
          <span className="grow" />
          {photo.result?.timings && (
            <span className="subtle tb-meta" title={`Model: ${photo.result.model?.id || photo.model} · ${photo.result.providers?.[0] || ''}`}>
              {photo.result.model?.id || photo.model || 'classic'} · {ms(photo.result.timings.total)}
            </span>
          )}
          <button type="button" className="btn sm ghost" onClick={() => A.processPhotos([photo.id])} disabled={!!runningItem} title="Run background removal again (Ctrl+Enter)">
            <VscRefresh /> Re-process
          </button>
          </>
          )}
        </div>

        <div className="pe-stage" tabIndex={0} aria-label="Photo preview. Arrow keys move the subject, plus and minus change head size.">
          {cropping ? (
            <ImageEditor id={photo.id} embedded onDone={() => setCropping(false)} />
          ) : photo.status !== 'done' ? (
            <ProcessingState photo={photo} item={runningItem} imgs={imgs} onCrop={() => setCropping(true)} />
          ) : !done ? (
            <div className="empty-state">
              <VscLoading className="spin big" />
            </div>
          ) : view === 'final' ? (
            <FinalView imgs={imgs} crop={cropRes.crop} edit={edit} spec={spec} guides={guides} cropRes={cropRes} face={face} onCrop={setCrop} checker={settings['ui.checkerboard'] !== false} />
          ) : view === 'cutout' ? (
            <CutoutView photo={photo} imgs={imgs} tool={tool} brush={brush} onDirty={setMaskDirty} checker={settings['ui.checkerboard'] !== false} />
          ) : view === 'original' ? (
            <OriginalView imgs={imgs} crop={cropRes.crop} face={face} edited={!!photo.urls.edited} />
          ) : (
            <CompareView imgs={imgs} crop={cropRes.crop} edit={edit} spec={spec} />
          )}
        </div>
        <InfoBar photo={photo} spec={spec} cropRes={cropRes} view={view} maskDirty={maskDirty} />
      </div>
      <Properties photo={photo} edit={edit} spec={spec} specs={specs} update={update} setCrop={setCrop} cropRes={cropRes} face={face} imgs={imgs} flush={autosave.flush} />
    </div>
  );
}

// ------------------------------------------------------------ processing
function ProcessingState({ photo, item, imgs, onCrop }) {
  const st = photo.status;
  return (
    <div className="pe-processing">
      {imgs.original && <img src={imgs.original.src} alt="" className="pe-ghost" />}
      <div className="pe-processing-card" role="status">
        {st === 'processing' || st === 'queued' ? (
          <>
            <VscLoading className="spin" style={{ width: 28, height: 28, color: 'var(--cyan)' }} />
            <h3>{st === 'queued' ? 'Waiting in queue…' : 'Removing background…'}</h3>
            <p className="muted">Face detection, AI segmentation at head-and-shoulders resolution, then edge refinement and colour decontamination.</p>
            <Progress value={item?.progress || 0} cyan indeterminate={st === 'queued'} label="Processing progress" />
          </>
        ) : st === 'error' ? (
          <>
            <VscError style={{ width: 28, height: 28, color: 'var(--danger)' }} />
            <h3>Processing failed</h3>
            <p className="muted">{photo.error || 'Unknown error'}</p>
            <button type="button" className="btn primary" onClick={() => A.processPhotos([photo.id])}>
              <VscDebugRestart /> Try again
            </button>
            <EditFirst photo={photo} onCrop={onCrop} />
          </>
        ) : (
          <>
            <VscWand style={{ width: 28, height: 28, color: 'var(--accent-text)' }} />
            <h3>Background not removed yet</h3>
            <p className="muted">Runs offline on this PC. Usually 1–3 seconds.</p>
            <button type="button" className="btn primary lg" onClick={() => A.processPhotos([photo.id])}>
              <VscWand /> Remove background
            </button>
            <EditFirst photo={photo} onCrop={onCrop} />
          </>
        )}
      </div>
    </div>
  );
}

function EditFirst({ photo, onCrop }) {
  return (
    <div className="pe-edit-first">
      <span className="subtle">or edit the photo first</span>
      <div className="row" style={{ gap: 6, justifyContent: 'center' }}>
        <button type="button" className="btn sm" onClick={onCrop}>
          <IcCrop /> Crop &amp; rotate
        </button>
        <button type="button" className="btn sm" onClick={() => A.openImageEditor(photo.id)}>
          <IcAdjust /> Edit image…
        </button>
      </div>
    </div>
  );
}

// --------------------------------------------------------------- final
function fitBox(boxW, boxH, aspect, pad = 48) {
  const aw = Math.max(50, boxW - pad * 2);
  const ah = Math.max(50, boxH - pad * 2);
  let w = aw;
  let h = w / aspect;
  if (h > ah) {
    h = ah;
    w = h * aspect;
  }
  return { w: Math.floor(w), h: Math.floor(h) };
}

function useHiDpiCanvas(ref, w, h) {
  const dpr = window.devicePixelRatio || 1;
  useLayoutEffect(() => {
    const c = ref.current;
    if (!c) return;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    c.style.width = `${w}px`;
    c.style.height = `${h}px`;
  }, [ref, w, h, dpr]);
  return dpr;
}

function FinalView({ imgs, crop, edit, spec, guides, cropRes, face, onCrop, checker }) {
  const host = useRef(null);
  const canvas = useRef(null);
  const size = useSize(host);
  const aspect = spec.widthMm / spec.heightMm;
  const box = fitBox(size.w, size.h, aspect);
  const dpr = useHiDpiCanvas(canvas, box.w, box.h);
  const drag = useRef(null);

  useEffect(() => {
    const c = canvas.current;
    if (!c || !box.w) return;
    const ctx = c.getContext('2d');
    renderPhoto(ctx, { work: imgs.work, cutout: imgs.cutout, crop, edit, outW: c.width, outH: c.height, checker });
  }, [imgs, crop, edit, box.w, box.h, dpr, checker]);

  const capRatio = edit.caption.enabled ? edit.caption.heightRatio : 0;
  const photoH = box.h * (1 - capRatio);
  const topRatio = spec.topRatio ?? (1 - (cropRes.headRatio || 0.7)) * 0.35;
  const crownY = (topRatio - edit.crop.offsetY) * photoH;
  const chinY = crownY + (cropRes.headRatio || 0) * photoH;
  const cx = (0.5 - edit.crop.offsetX) * box.w;
  const [lo, hi] = spec.headRange || [0, 1];
  const inRange = cropRes.headRatio == null || (cropRes.headRatio >= lo - 1e-6 && cropRes.headRatio <= hi + 1e-6);

  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, ox: edit.crop.offsetX, oy: edit.crop.offsetY };
  };
  const onPointerMove = (e) => {
    const d = drag.current;
    if (!d) return;
    onCrop({ offsetX: d.ox - (e.clientX - d.x) / box.w, offsetY: d.oy - (e.clientY - d.y) / photoH });
  };
  const onWheel = (e) => {
    onCrop({ headScale: clamp(edit.crop.headScale * (1 - e.deltaY * 0.0008), 0.7, 1.3) });
  };

  return (
    <div ref={host} className="pe-canvas-host">
      <div className="pe-paper" style={{ width: box.w, height: box.h }}>
        <canvas ref={canvas} className="pe-canvas" style={{ cursor: drag.current ? 'grabbing' : 'grab' }} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={() => (drag.current = null)} onPointerCancel={() => (drag.current = null)} onWheel={onWheel} aria-label="Final photo preview - drag to reposition, scroll to resize head" role="img" />
        {guides && face && (
          <svg className="pe-guides" width={box.w} height={box.h} aria-hidden="true">
            <line x1={cx} x2={cx} y1={0} y2={photoH} className="g-center" />
            <line x1={0} x2={box.w} y1={crownY} y2={crownY} className={inRange ? 'g-ok' : 'g-bad'} />
            <line x1={0} x2={box.w} y1={chinY} y2={chinY} className={inRange ? 'g-ok' : 'g-bad'} />
            <g className={inRange ? 'g-ok' : 'g-bad'}>
              <line x1={box.w + 10} x2={box.w + 10} y1={crownY} y2={chinY} />
              <line x1={box.w + 6} x2={box.w + 14} y1={crownY} y2={crownY} />
              <line x1={box.w + 6} x2={box.w + 14} y1={chinY} y2={chinY} />
            </g>
            {spec.headRange && (
              <rect x={-14} width={4} y={crownY + lo * photoH} height={Math.max(0, (hi - lo) * photoH)} className="g-range" rx={2}>
                <title>Allowed chin position</title>
              </rect>
            )}
          </svg>
        )}
        {guides && face && (
          <div className={`pe-headlabel ${inRange ? 'ok' : 'bad'}`} style={{ top: (crownY + chinY) / 2, left: box.w + 20 }}>
            <b>{cropRes.headMm?.toFixed(1)} mm</b>
            <span>{Math.round((cropRes.headRatio || 0) * 100)}% head</span>
          </div>
        )}
        <div className="pe-dims" style={{ top: box.h + 10 }}>
          {spec.widthMm} × {spec.heightMm} mm
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------- cut-out
function CutoutView({ photo, imgs, tool, brush, onDirty, checker }) {
  const host = useRef(null);
  const canvas = useRef(null);
  const size = useSize(host);
  const W = imgs.work.naturalWidth || imgs.work.width;
  const H = imgs.work.naturalHeight || imgs.work.height;
  const box = fitBox(size.w, size.h, W / H, 28);
  const dpr = useHiDpiCanvas(canvas, box.w, box.h);
  const alpha = useRef(null); // canvas at work resolution: alpha channel = mask
  const undo = useRef([]);
  const [ready, setReady] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [cursor, setCursor] = useState(null);
  const painting = useRef(null);
  const editing = tool !== 'move';

  // load mask -> alpha canvas
  const loadMask = useCallback(async () => {
    setReady(false);
    const m = await loadImage(photo.urls.mask).catch(() => null);
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const x = c.getContext('2d', { willReadFrequently: true });
    if (m) {
      x.drawImage(m, 0, 0, W, H);
      try {
        const d = x.getImageData(0, 0, W, H);
        const a = d.data;
        for (let i = 0; i < a.length; i += 4) {
          a[i + 3] = a[i];
          a[i] = a[i + 1] = a[i + 2] = 255;
        }
        x.putImageData(d, 0, 0);
      } catch {
        /* cross-origin mask (demo) - fall back to cut-out alpha */
        x.clearRect(0, 0, W, H);
        x.drawImage(imgs.cutout, 0, 0, W, H);
        x.globalCompositeOperation = 'source-in';
        x.fillStyle = '#fff';
        x.fillRect(0, 0, W, H);
      }
    } else {
      x.drawImage(imgs.cutout, 0, 0, W, H);
      x.globalCompositeOperation = 'source-in';
      x.fillStyle = '#fff';
      x.fillRect(0, 0, W, H);
    }
    alpha.current = c;
    undo.current = [];
    setDirty(false);
    onDirty(false);
    setReady(true);
  }, [photo.urls.mask, imgs.cutout, W, H, onDirty]);

  useEffect(() => {
    loadMask();
  }, [loadMask]);

  const draw = useCallback(() => {
    const c = canvas.current;
    if (!c || !box.w) return;
    const ctx = c.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    if (checker) drawChecker(ctx, 0, 0, c.width, c.height, Math.round(10 * dpr));
    else {
      ctx.fillStyle = '#2b2b33';
      ctx.fillRect(0, 0, c.width, c.height);
    }
    const sx = c.width / W;
    if (editing && alpha.current) {
      // quick-mask: faint original + work colours through the live mask
      ctx.globalAlpha = 0.22;
      ctx.drawImage(imgs.work, 0, 0, c.width, c.height);
      ctx.globalAlpha = 1;
      const tmp = document.createElement('canvas');
      tmp.width = c.width;
      tmp.height = c.height;
      const t = tmp.getContext('2d');
      t.drawImage(imgs.work, 0, 0, c.width, c.height);
      t.globalCompositeOperation = 'destination-in';
      t.drawImage(alpha.current, 0, 0, c.width, c.height);
      ctx.drawImage(tmp, 0, 0);
    } else {
      ctx.drawImage(imgs.cutout, 0, 0, W * sx, H * sx);
    }
  }, [box.w, box.h, dpr, checker, editing, imgs, W, H]);

  useEffect(() => {
    if (ready) draw();
  }, [ready, draw]);

  const toWork = (e) => {
    const r = canvas.current.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * W, ((e.clientY - r.top) / r.height) * H];
  };
  const radiusWork = (brush.size / 2) * (W / box.w);

  const dab = (x, y) => {
    const a = alpha.current.getContext('2d');
    const g = a.createRadialGradient(x, y, radiusWork * brush.hardness, x, y, radiusWork);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    a.globalCompositeOperation = tool === 'erase' ? 'destination-out' : 'source-over';
    a.fillStyle = g;
    a.beginPath();
    a.arc(x, y, radiusWork, 0, Math.PI * 2);
    a.fill();
  };

  const onPointerDown = (e) => {
    if (!editing || !ready || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const a = alpha.current.getContext('2d', { willReadFrequently: true });
    undo.current.push(a.getImageData(0, 0, W, H));
    if (undo.current.length > 12) undo.current.shift();
    const [x, y] = toWork(e);
    painting.current = { x, y };
    dab(x, y);
    draw();
    if (!dirty) {
      setDirty(true);
      onDirty(true);
    }
  };
  const onPointerMove = (e) => {
    const r = canvas.current.getBoundingClientRect();
    setCursor({ x: e.clientX - r.left, y: e.clientY - r.top });
    const p = painting.current;
    if (!p) return;
    const [x, y] = toWork(e);
    const dist = Math.hypot(x - p.x, y - p.y);
    const step = Math.max(1, radiusWork * 0.25);
    for (let d = step; d <= dist; d += step) dab(p.x + ((x - p.x) * d) / dist, p.y + ((y - p.y) * d) / dist);
    if (dist >= step) painting.current = { x, y };
    draw();
  };
  const endStroke = () => {
    painting.current = null;
  };

  const doUndo = useCallback(() => {
    const d = undo.current.pop();
    if (!d) return;
    alpha.current.getContext('2d').putImageData(d, 0, 0);
    draw();
    if (!undo.current.length) {
      setDirty(false);
      onDirty(false);
    }
  }, [draw, onDirty]);

  useEffect(() => {
    const k = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && dirty) {
        e.preventDefault();
        doUndo();
      }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [doUndo, dirty]);

  const apply = async () => {
    setSaving(true);
    try {
      // alpha -> opaque grey PNG (mask.png format the engine expects)
      const out = document.createElement('canvas');
      out.width = W;
      out.height = H;
      const o = out.getContext('2d');
      o.fillStyle = '#000';
      o.fillRect(0, 0, W, H);
      o.drawImage(alpha.current, 0, 0);
      const blob = await new Promise((r) => out.toBlob(r, 'image/png'));
      const buf = new Uint8Array(await blob.arrayBuffer());
      await invoke('photos.saveMask', photo.id, buf);
      setDirty(false);
      onDirty(false);
      A.toast('success', 'Touch-up applied - edges re-cleaned');
    } catch (e) {
      A.toast('error', `Could not save touch-up: ${e.message}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div ref={host} className="pe-canvas-host">
      <div className="pe-paper flat" style={{ width: box.w, height: box.h }}>
        <canvas
          ref={canvas}
          className="pe-canvas"
          style={{ cursor: editing ? 'none' : 'default' }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endStroke}
          onPointerCancel={endStroke}
          onPointerLeave={() => setCursor(null)}
          role="img"
          aria-label={editing ? `${tool === 'erase' ? 'Erase' : 'Restore'} brush on cut-out` : 'Transparent cut-out'}
        />
        {editing && cursor && <div className={`brush-cursor ${tool}`} style={{ left: cursor.x, top: cursor.y, width: brush.size, height: brush.size }} />}
      </div>
      {(dirty || saving) && (
        <div className="pe-float-actions" role="group" aria-label="Touch-up actions">
          <span className="subtle">Unsaved touch-up</span>
          <button type="button" className="btn sm" onClick={doUndo} disabled={saving}>
            Undo
          </button>
          <button type="button" className="btn sm" onClick={loadMask} disabled={saving}>
            <VscDiscard /> Discard
          </button>
          <button type="button" className="btn sm primary" onClick={apply} disabled={saving}>
            {saving ? <VscLoading className="spin" /> : <VscCheck />} Apply
          </button>
        </div>
      )}
      {!editing && (
        <div className="pe-hint">
          <VscInfo /> Use <b>Erase</b> (E) for leftover background and <b>Restore</b> (R) for missing hair. Edges are re-cleaned automatically when you apply.
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------ original
function OriginalView({ imgs, crop, face, edited }) {
  const host = useRef(null);
  const canvas = useRef(null);
  const size = useSize(host);
  const W = imgs.work.naturalWidth;
  const H = imgs.work.naturalHeight;
  const box = fitBox(size.w, size.h, W / H, 28);
  const dpr = useHiDpiCanvas(canvas, box.w, box.h);
  useEffect(() => {
    const c = canvas.current;
    if (!c || !box.w) return;
    const ctx = c.getContext('2d');
    const s = c.width / W;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.drawImage(imgs.work, 0, 0, c.width, c.height);
    const pts = cropCorners(crop).map(([x, y]) => [x * s, y * s]);
    // dim outside the crop
    ctx.save();
    ctx.fillStyle = 'rgba(10,10,14,.55)';
    ctx.beginPath();
    ctx.rect(0, 0, c.width, c.height);
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (const p of pts.slice(1).reverse()) ctx.lineTo(p[0], p[1]);
    ctx.closePath();
    ctx.fill('evenodd');
    ctx.restore();
    ctx.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#8b5cf6';
    ctx.lineWidth = 2 * dpr;
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
    ctx.closePath();
    ctx.stroke();
    if (face?.box) {
      ctx.setLineDash([4 * dpr, 4 * dpr]);
      ctx.strokeStyle = 'rgba(34,211,238,.9)';
      ctx.lineWidth = 1 * dpr;
      const [x, y, w, h] = face.box;
      ctx.strokeRect(x * s, y * s, w * s, h * s);
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(34,211,238,.95)';
      for (const yy of [face.crownY, face.eyeY, face.chinY]) {
        ctx.beginPath();
        ctx.arc(face.cx * s, yy * s, 3 * dpr, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }, [imgs, crop, face, box.w, box.h, dpr, W]);
  return (
    <div ref={host} className="pe-canvas-host">
      <div className="pe-paper flat" style={{ width: box.w, height: box.h }}>
        <canvas ref={canvas} className="pe-canvas" role="img" aria-label="Original photo with the crop frame" />
      </div>
      <div className="pe-hint">
        <VscInfo /> {edited ? 'Your edited photo. ' : ''}Violet frame = what prints. Dots mark the detected top of hair, eye line and chin.
      </div>
    </div>
  );
}

// ------------------------------------------------------------- compare
function CompareView({ imgs, crop, edit, spec }) {
  const host = useRef(null);
  const canvas = useRef(null);
  const size = useSize(host);
  const box = fitBox(size.w, size.h, spec.widthMm / spec.heightMm);
  const dpr = useHiDpiCanvas(canvas, box.w, box.h);
  const [split, setSplit] = useState(0.5);
  const dragging = useRef(false);
  useEffect(() => {
    const c = canvas.current;
    if (!c || !box.w) return;
    const ctx = c.getContext('2d');
    renderPhoto(ctx, { work: imgs.work, cutout: imgs.cutout, crop, edit, outW: c.width, outH: c.height });
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, c.width * split, c.height);
    ctx.clip();
    const capH = edit.caption.enabled ? Math.round(c.height * edit.caption.heightRatio) : 0;
    ctx.fillStyle = '#808080';
    ctx.fillRect(0, 0, c.width, c.height - capH);
    ctx.save();
    applyCropTransform(ctx, crop, c.width, c.height - capH);
    ctx.drawImage(imgs.work, 0, 0);
    ctx.restore();
    ctx.restore();
  }, [imgs, crop, edit, split, box.w, box.h, dpr]);
  const move = (e) => {
    if (!dragging.current) return;
    const r = canvas.current.getBoundingClientRect();
    setSplit(clamp((e.clientX - r.left) / r.width, 0, 1));
  };
  return (
    <div ref={host} className="pe-canvas-host">
      <div
        className="pe-paper"
        style={{ width: box.w, height: box.h, cursor: 'ew-resize' }}
        onPointerDown={(e) => {
          dragging.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          move(e);
        }}
        onPointerMove={move}
        onPointerUp={() => (dragging.current = false)}
      >
        <canvas ref={canvas} className="pe-canvas" role="img" aria-label="Before and after comparison" />
        <div className="cmp-line" style={{ left: `${split * 100}%` }}>
          <span className="cmp-knob" role="slider" tabIndex={0} aria-label="Comparison position" aria-valuenow={Math.round(split * 100)} aria-valuemin={0} aria-valuemax={100} onKeyDown={(e) => (e.key === 'ArrowLeft' ? setSplit((s) => clamp(s - 0.05, 0, 1)) : e.key === 'ArrowRight' ? setSplit((s) => clamp(s + 0.05, 0, 1)) : null)} />
        </div>
        <span className="cmp-tag left">Before</span>
        <span className="cmp-tag right">After</span>
      </div>
    </div>
  );
}

// ------------------------------------------------------------- infobar
function InfoBar({ photo, spec, cropRes, view, maskDirty }) {
  // crop warnings first: they reflect the current edit (e.g. straighten on/off), the engine's are from processing
  const warnings = photo.status === 'done' ? [...(cropRes.warnings || []), ...(photo.result?.warnings || [])] : [];
  const seen = new Set();
  const uniq = warnings.filter((w) => {
    const k = w.code;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return (
    <div className="pe-infobar">
      {photo.status === 'done' && cropRes.headRatio != null && (
        <span className="row" style={{ gap: 6 }}>
          <IcHead /> Head {cropRes.headMm.toFixed(1)} mm · {Math.round(cropRes.headRatio * 100)}%
          {spec.headRange && <span className="subtle">(allowed {Math.round(spec.headRange[0] * 100)}–{Math.round(spec.headRange[1] * 100)}%)</span>}
        </span>
      )}
      {photo.status === 'done' && Math.abs(cropRes.crop?.angle || 0) > 0.5 && <span className="subtle">Straightened {cropRes.crop.angle.toFixed(1)}°</span>}
      {photo.edit?.develop && !isIdentityDevelop(photo.edit.develop) && (
        <button type="button" className="link-btn row" style={{ gap: 4 }} onClick={() => A.openImageEditor(photo.id)} title="Open the image editor">
          <IcAdjust /> Edited: {describeDevelop(photo.edit.develop)}
        </button>
      )}
      <span className="grow" />
      {maskDirty && view === 'cutout' && <Badge tone="warn">touch-up not applied</Badge>}
      {uniq.length === 0 && photo.status === 'done' && (
        <Badge tone="success" icon={<VscCheck />}>
          Meets {spec.name} rules
        </Badge>
      )}
      {uniq.slice(0, 2).map((w) => (
        <Badge key={w.code + w.message} tone="warn" icon={<VscWarning />} title={w.message}>
          {w.message.length > 48 ? w.message.slice(0, 46) + '…' : w.message}
        </Badge>
      ))}
      {uniq.length > 2 && <Badge tone="warn">+{uniq.length - 2}</Badge>}
    </div>
  );
}

// ---------------------------------------------------------- properties
function Properties({ photo, edit, spec, specs, update, setCrop, cropRes, face, flush }) {
  const backgrounds = useStore((s) => s.backgrounds);
  const bg = edit.background;
  const specGroups = useMemo(() => {
    const g = {};
    for (const s of specs) (g[s.group || 'Custom'] ||= []).push([s.id, `${s.name} - ${s.widthMm}×${s.heightMm} mm`]);
    return g;
  }, [specs]);
  const isSwatch = (c) => bg.type === 'solid' && bg.color?.toUpperCase() === c.toUpperCase();
  const customSolid = bg.type === 'solid' && !backgrounds.some((b) => isSwatch(b.color));
  const done = photo.status === 'done';
  const [busy, setBusy] = useState(null);
  const run = async (label, fn) => {
    setBusy(label);
    try {
      await flush(); // export what is on screen, not the last autosave
      const r = await fn();
      if (r?.path) A.toast('success', `Saved ${r.path.split(/[\\/]/).pop()}${r.kb ? ` · ${r.kb} KB` : ''}`, { actions: [{ label: 'Show in folder', run: () => invoke('shell.reveal', r.path).catch(() => {}) }] });
    } catch (e) {
      A.toast('error', e.message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <aside className="pe-props" aria-label="Photo properties">
      <Section id="pp-size" title="Photo size">
        <div className="pp-body">
          <Select ariaLabel="Photo size" value={edit.specId} onChange={(v) => update({ specId: v })} groups={specGroups} />
          {spec.hint && <p className="pp-hint">{spec.hint}</p>}
          <Slider label="Head size" value={edit.crop.headScale} min={0.8} max={1.2} step={0.01} defaultValue={1} format={() => (cropRes.headRatio != null ? `${Math.round(cropRes.headRatio * 100)}% · ${cropRes.headMm.toFixed(1)} mm` : `${Math.round(edit.crop.headScale * 100)}%`)} onChange={(v) => setCrop({ headScale: v })} />
          <Slider label="Rotate" value={edit.crop.rotate} min={-10} max={10} step={0.5} defaultValue={0} format={(v) => `${v > 0 ? '+' : ''}${v}°`} onChange={(v) => setCrop({ rotate: v })} />
          <ToggleRow checked={edit.crop.straighten} onChange={(v) => setCrop({ straighten: v })} help={face ? `Detected head tilt ${face.roll.toFixed(1)}°` : undefined}>
            Auto-straighten
          </ToggleRow>
          <div className="row">
            <button type="button" className="btn sm" onClick={() => setCrop({ headScale: 1, offsetX: 0, offsetY: 0, rotate: 0 })}>
              <VscDiscard /> Reset framing
            </button>
            <span className="subtle" style={{ fontSize: 'var(--fs-xs)' }}>Drag the photo to move</span>
          </div>
          <ImageEditsRow photo={photo} />
        </div>
      </Section>

      <Section id="pp-bg" title="Background">
        <div className="pp-body">
          <div className="swatches" role="group" aria-label="Background colour">
            {backgrounds.map((b) => (
              <button key={b.color} type="button" className="swatch" style={{ background: b.color }} aria-pressed={isSwatch(b.color)} aria-label={b.name} title={b.name} onClick={() => update({ background: { type: 'solid', color: b.color } })}>
                {isSwatch(b.color) && <VscCheck style={{ color: luminance(b.color) > 0.6 ? '#111' : '#fff', filter: 'none' }} />}
              </button>
            ))}
            <button type="button" className="swatch transparent" aria-pressed={bg.type === 'transparent'} aria-label="Transparent" title="Transparent (PNG)" onClick={() => update({ background: { type: 'transparent' } })}>
              {bg.type === 'transparent' && <VscCheck />}
            </button>
            <button type="button" className="swatch original" aria-pressed={bg.type === 'original'} aria-label="Keep original background" title="Keep original background" onClick={() => update({ background: { type: 'original' } })}>
              {bg.type === 'original' && <VscCheck />}
            </button>
          </div>
          <Segmented
            full
            label="Background style"
            value={bg.type === 'gradient' ? 'gradient' : 'solid'}
            onChange={(v) => update({ background: v === 'gradient' ? { ...DEFAULT_GRADIENT, ...(bg.type === 'gradient' ? bg : {}) } : { type: 'solid', color: bg.color || bg.from || '#FFFFFF' } })}
            options={[
              { value: 'solid', label: 'Solid colour' },
              { value: 'gradient', label: 'Gradient' },
            ]}
          />
          {bg.type === 'gradient' ? (
            <div className="col" style={{ gap: 6 }}>
              <div className="row">
                <span className="subtle" style={{ width: 52 }}>Top</span>
                <ColorField value={bg.from} onChange={(c) => update({ background: { ...bg, from: c } })} label="Gradient top colour" />
              </div>
              <div className="row">
                <span className="subtle" style={{ width: 52 }}>Bottom</span>
                <ColorField value={bg.to} onChange={(c) => update({ background: { ...bg, to: c } })} label="Gradient bottom colour" />
              </div>
            </div>
          ) : (
            <div className="row">
              <span className="subtle" style={{ width: 52 }}>Custom</span>
              <ColorField value={bg.type === 'solid' ? bg.color : '#FFFFFF'} onChange={(c) => update({ background: { type: 'solid', color: c } })} />
              {customSolid && <Badge tone="accent">custom</Badge>}
            </div>
          )}
          {spec.background && bg.type === 'solid' && bg.color?.toUpperCase() !== spec.background.toUpperCase() && (
            <p className="pp-hint warn">
              <VscWarning /> {spec.name} requires {spec.background.toUpperCase() === '#FFFFFF' ? 'a white' : spec.background} background.
            </p>
          )}
        </div>
      </Section>

      <Section id="pp-adj" title="Adjust subject" defaultOpen={false}>
        <div className="pp-body">
          {[
            ['brightness', 'Brightness'],
            ['contrast', 'Contrast'],
            ['saturation', 'Saturation'],
            ['warmth', 'Warmth'],
          ].map(([k, l]) => (
            <Slider key={k} label={l} value={edit.adjust[k]} min={-50} max={50} defaultValue={0} format={(v) => (v > 0 ? `+${v}` : v)} onChange={(v) => update({ adjust: { ...edit.adjust, [k]: v } })} />
          ))}
          <button type="button" className="btn sm" onClick={() => update({ adjust: { brightness: 0, contrast: 0, saturation: 0, warmth: 0 } })}>
            <VscDiscard /> Reset adjustments
          </button>
        </div>
      </Section>

      <Section id="pp-cap" title="Name & date strip" defaultOpen={edit.caption.enabled}>
        <div className="pp-body">
          <ToggleRow checked={edit.caption.enabled} onChange={(v) => update({ caption: { ...edit.caption, enabled: v } })} help="Required by many exam and admission forms (SSC, UPSC, state boards).">
            Print name and date below photo
          </ToggleRow>
          {edit.caption.enabled && (
            <>
              <div className="field">
                <label htmlFor="cap-name">Name</label>
                <TextInput id="cap-name" value={edit.caption.name} onCommit={(v) => update({ caption: { ...edit.caption, name: v } })} />
              </div>
              <div className="field">
                <label htmlFor="cap-date">Date</label>
                <TextInput id="cap-date" value={edit.caption.date} onCommit={(v) => update({ caption: { ...edit.caption, date: v } })} />
              </div>
              <Slider label="Strip height" value={Math.round(edit.caption.heightRatio * 100)} min={10} max={25} defaultValue={16} format={(v) => `${v}%`} onChange={(v) => update({ caption: { ...edit.caption, heightRatio: v / 100 } })} />
            </>
          )}
        </div>
      </Section>

      <Section id="pp-cust" title="Customer" defaultOpen={false}>
        <div className="pp-body">
          <div className="field">
            <label htmlFor="c-name">Name</label>
            <TextInput id="c-name" value={photo.customer} placeholder="Customer name" onCommit={(v) => invoke('photos.update', photo.id, { customer: v })} />
          </div>
          <div className="field">
            <label htmlFor="c-phone">Phone</label>
            <TextInput id="c-phone" type="tel" value={photo.phone} placeholder="+91" onCommit={(v) => invoke('photos.update', photo.id, { phone: v })} />
          </div>
          <div className="field">
            <label htmlFor="c-notes">Notes</label>
            <TextInput id="c-notes" value={photo.notes} placeholder="e.g. 2 extra copies, collect Monday" onCommit={(v) => invoke('photos.update', photo.id, { notes: v })} />
          </div>
          <ToggleRow checked={photo.cloud} onChange={(v) => A.setPhotosCloud([photo.id], v)}>
            <span className="row" style={{ gap: 6 }}>
              <VscCloud /> Available in cloud
            </span>
          </ToggleRow>
        </div>
      </Section>

      <Section id="pp-out" title="Print & export">
        <div className="pp-body">
          <div className="row">
            <span className="grow">Copies to print</span>
            <Stepper label="copies" value={edit.copies} min={1} max={200} onChange={(v) => update({ copies: v })} />
          </div>
          <button type="button" className="btn primary block" disabled={!done} onClick={() => A.newSheet([photo.id])}>
            <IcSheet /> Arrange on print sheet
          </button>
          <div className="btn-col">
            <button type="button" className="btn block" disabled={!done || !!busy} onClick={() => run('jpg', () => invoke('photos.export', photo.id, 'jpg'))}>
              {busy === 'jpg' ? <VscLoading className="spin" /> : <VscExport />} Save print-ready JPG
            </button>
            {spec.digital && (
              <button type="button" className="btn block" disabled={!done || !!busy} onClick={() => run('digital', () => invoke('photos.exportDigital', photo.id))} title={spec.digital.label}>
                {busy === 'digital' ? <VscLoading className="spin" /> : <VscScreenFull />} Online upload copy
              </button>
            )}
            <button type="button" className="btn block" disabled={!done || !!busy} onClick={() => run('png', () => invoke('photos.exportCutout', photo.id))}>
              {busy === 'png' ? <VscLoading className="spin" /> : <VscZoomIn />} Transparent PNG
            </button>
          </div>
          {spec.digital && <p className="pp-hint">{spec.digital.label}</p>}
        </div>
      </Section>
    </aside>
  );
}

/** Image-editor edits on the original (crop, adjustments, retouch): summary, edit, revert. */
function ImageEditsRow({ photo }) {
  const dev = photo.edit?.develop;
  const has = dev && !isIdentityDevelop(dev);
  const revert = async () => {
    if (!(await A.confirmDialog({ title: 'Remove image edits?', message: 'Crop, adjustments and retouching are removed and the background is removed again from the original photo.', confirm: 'Remove edits', danger: true }))) return;
    try {
      const r = await invoke('photos.applyDevelop', photo.id, null);
      A.toast('success', r?.reprocessing ? 'Back to the original photo. Removing the background again…' : 'Back to the original photo');
    } catch (e) {
      A.toast('error', e.message);
    }
  };
  return (
    <div className="pp-edits">
      <div className="row" style={{ gap: 6 }}>
        <IcAdjust />
        <span className="grow ellipsis">{has ? `Edited: ${describeDevelop(dev)}` : 'Original photo, not edited'}</span>
      </div>
      <div className="row" style={{ gap: 6 }}>
        <button type="button" className="btn sm" onClick={() => A.openImageEditor(photo.id)} title="Crop, perspective, adjustments, remove fingers and blemishes (Ctrl+I)">
          <IcAdjust /> Edit image…
        </button>
        {has && (
          <button type="button" className="btn sm ghost" onClick={revert}>
            <VscDiscard /> Revert
          </button>
        )}
      </div>
    </div>
  );
}

function luminance(hex) {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

