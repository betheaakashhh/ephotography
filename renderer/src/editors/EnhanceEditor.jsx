// Enhance to 2K (2.7.0): enlarge library photos or any picture file with an AI upscaling model that runs on this PC.
//
// What it does and does not do is said on the page itself, because it is easy to misjudge:
//   * the model draws detail that was not in the photo: look at faces and hair closely before using the result;
//   * the original is never changed: the result is a new file, saved where the person chooses;
//   * ID photos (passport, visa, ...) are locked, for library photos; the engine and the app enforce it, not just this page.
import { useEffect, useMemo, useRef, useState } from 'react';
import { FORMATS, MODEL_CHOICES, targetShort, TARGETS } from '../../../shared/enhance.js';
import * as A from '../actions.js';
import { invoke, on } from '../api.js';
import { Badge, IconButton, Progress, Segmented, Select } from '../components/controls.jsx';
import { VscCheck, VscClose, VscDebugStop, VscFileMedia, VscFolderOpened, VscLibrary, VscLoading, VscLock, VscSparkle, VscWarning, VscZoomIn } from '../icons.jsx';
import { stripExt } from '../lib/format.js';
import { useStore } from '../store.js';

const PARTS = [
  ['face', 'Face (upper middle)', 0.5, 0.35],
  ['hair', 'Hair and forehead (top)', 0.5, 0.15],
  ['centre', 'Centre', 0.5, 0.5],
  ['bottom', 'Clothes (bottom)', 0.5, 0.8],
];

const OUTCOME = {
  done: { tone: 'success', label: 'Done' },
  failed: { tone: 'danger', label: 'Failed' },
  skipped: { tone: '', label: 'Skipped' },
  locked: { tone: 'warn', label: 'ID photo' },
  cancelled: { tone: '', label: 'Cancelled' },
};

const keyOf = (it) => (it.photoId ? `p:${it.photoId}` : `f:${it.path}`);
// a plan is only good while the photo is the same: finishing it, or choosing another size for it, asks again
const planKeyOf = (it, photos, target) => {
  const p = it.photoId ? photos[it.photoId] : null;
  return `${keyOf(it)}|${target}${p ? `|${p.status}|${p.edit?.specId || ''}` : ''}`;
};
const ofResult = (r) => ({ photoId: r.photoId, path: r.path });

export function EnhanceEditor() {
  const settings = useStore((s) => s.settings);
  const photos = useStore((s) => s.photos);
  const selection = useStore((s) => s.ui.selection);
  const upscale = useStore((s) => s.upscale);
  const engine = useStore((s) => s.engine);
  const target = settings['enhance.target'] || '2k';
  const format = settings['enhance.format'] || 'jpg';

  const [status, setStatus] = useState(null);
  const [items, setItems] = useState([]);
  const [plans, setPlans] = useState({}); // `${key}|${target}` -> plan
  const [run, setRun] = useState(null); // {index, count, name, phase, pct} while running
  const [outcome, setOutcome] = useState({}); // key -> result of the last run
  const [part, setPart] = useState('face');
  const [pv, setPv] = useState({ busy: false, data: null, error: null, name: '' });
  const planned = useRef(new Set());
  const [again, setAgain] = useState(0); // bumped to ask for every size again (memory that was short may be free now)
  const resetPlans = () => {
    planned.current = new Set();
    setPlans({});
    setAgain((n) => n + 1);
  };

  // what the page needs to know about models and this PC; refreshed when a download finishes or the setting changes
  const installedIds = upscale.filter((m) => m.installed).map((m) => m.id).join(',');
  useEffect(() => {
    let live = true;
    invoke('enhance.status').then((s) => live && setStatus(s)).catch(() => {});
    return () => {
      live = false;
    };
  }, [installedIds, settings['enhance.model'], engine.state, engine.info?.hardware?.tier]);

  useEffect(() => on('enhance:progress', (p) => setRun((r) => (r ? { ...r, ...p } : r))), []);

  // a run started before this tab was opened (or before it was reloaded) is still going: show it, with Stop
  useEffect(() => {
    let live = true;
    invoke('enhance.status')
      .then((s) => live && s?.busy && setRun((r) => r || { index: 0, count: 1, name: '', phase: 'enhancing', pct: 0, background: true }))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const background = !!run?.background;
  useEffect(() => {
    if (!background) return undefined;
    const t = setInterval(() => {
      invoke('enhance.status')
        .then((s) => {
          if (!s?.busy) {
            setRun(null);
            resetPlans();
          }
        })
        .catch(() => {});
    }, 1500);
    return () => clearInterval(t);
  }, [background]);

  // sizes for every item: asked once per item, size and state of the photo
  useEffect(() => {
    for (const it of items) {
      const k = planKeyOf(it, photos, target);
      if (planned.current.has(k)) continue;
      planned.current.add(k);
      invoke('enhance.plan', { photoId: it.photoId, path: it.path }, target)
        .then((p) => setPlans((all) => ({ ...all, [k]: p })))
        .catch((e) => setPlans((all) => ({ ...all, [k]: { ok: false, error: e.message } })));
    }
  }, [items, target, photos, again]);

  const view = useMemo(
    () =>
      items.map((it) => {
        const p = it.photoId ? photos[it.photoId] : null;
        const plan = plans[planKeyOf(it, photos, target)];
        const runnable = !!plan && plan.ok && !plan.noop && !plan.blocked && plan.fits !== false;
        return { ...it, key: keyOf(it), label: it.photoId ? p?.customer || stripExt(p?.name || 'Photo') : it.name, thumb: p?.urls?.thumb || null, plan, runnable };
      }),
    [items, plans, photos, target],
  );
  const runnable = view.filter((v) => v.runnable);
  const running = !!run;
  const canRun = !!status?.model && runnable.length > 0 && !running;

  const addSelected = () => {
    const have = new Set(items.map(keyOf));
    const add = selection.filter((id) => photos[id] && !have.has(`p:${id}`)).map((id) => ({ photoId: id }));
    if (!selection.length) return A.toast('info', 'Select some photos in the library first');
    if (!add.length) return A.toast('info', 'Those photos are already in the list');
    setItems((l) => [...l, ...add]);
    setOutcome({});
  };
  const addFiles = async () => {
    try {
      const files = await invoke('enhance.pickFiles');
      const have = new Set(items.map(keyOf));
      const add = (files || []).filter((f) => !have.has(`f:${f.path}`)).map((f) => ({ path: f.path, name: stripExt(f.name) }));
      if (add.length) {
        setItems((l) => [...l, ...add]);
        setOutcome({});
      }
    } catch (e) {
      A.toast('error', e.message);
    }
  };
  const remove = (key) => setItems((l) => l.filter((it) => keyOf(it) !== key));

  const preview = async () => {
    const first = runnable[0];
    if (!first) return;
    const [, , x, y] = PARTS.find((p) => p[0] === part);
    setPv({ busy: true, data: null, error: null, name: first.label });
    try {
      const r = await invoke('enhance.preview', { photoId: first.photoId, path: first.path }, { target, x, y });
      setPv({ busy: false, data: r, error: null, name: first.label });
    } catch (e) {
      setPv({ busy: false, data: null, error: e.message, name: first.label });
    }
  };

  const start = async () => {
    const todo = runnable.map((v) => ({ photoId: v.photoId, path: v.path, key: v.key }));
    setRun({ index: 0, count: todo.length, name: todo.length === 1 ? runnable[0].label : '', phase: 'choosing', pct: 0 });
    setOutcome({});
    try {
      const r = await invoke('enhance.run', { items: todo.map(ofResult), target, format });
      if (!r) return; // the save dialog was cancelled
      const map = {};
      r.results.forEach((res) => {
        map[todo[res.index].key] = res;
      });
      setOutcome(map);
      const parts = [`${r.done} enlarged`];
      if (r.skipped) parts.push(`${r.skipped} skipped`);
      if (r.failed) parts.push(`${r.failed} failed`);
      A.toast(r.failed ? 'warn' : r.done ? 'success' : 'info', r.cancelled ? `Stopped: ${parts.join(', ')}` : parts.join(', '));
    } catch (e) {
      A.toast('error', e.message);
    } finally {
      setRun(null);
      resetPlans(); // free memory and the state of the photos have changed
    }
  };

  const overall = run ? ((Math.max(0, (run.index || 0)) + (run.phase === 'done' ? 1 : (run.pct || 0) / 100)) / Math.max(1, run.count)) * 100 : 0;
  const lockedCount = view.filter((v) => v.plan?.locked).length;

  return (
    <div className="editor-scroll">
      <div className="doc-page">
        <header className="doc-head">
          <VscZoomIn className="doc-icon" />
          <div>
            <h1>Enhance to 2K</h1>
            <p className="muted">Make a photo bigger and sharper with an AI model that runs on this PC. Good for a small or soft photo that has to be printed large or shown on a big screen. Your original is never changed: the result is a new file.</p>
          </div>
        </header>

        {status && !status.model && (
          <div className="callout" role="alert" style={{ marginBottom: 14, background: 'var(--warning-soft)' }}>
            <VscWarning style={{ color: 'var(--warning)' }} />
            <span className="grow">
              <b>Enhance needs a model first.</b> {status.why}
            </span>
            <button type="button" className="btn sm" onClick={() => A.openTab({ type: 'models' }, { pinned: true })}>
              <VscSparkle /> Open AI Models
            </button>
          </div>
        )}
        {status?.model && (
          <p className="subtle" style={{ margin: '0 0 12px' }}>
            Model in use: <b>{status.model.name}</b>
            {status.note ? ` · ${status.note}` : ''}
          </p>
        )}

        <div className="how-strip" aria-label="How it works">
          <div>
            <b>It adds detail that was not there</b>
            <small>The model draws believable hair, skin and fabric. It usually looks better than a plain resize, but it is a guess: look at the face before you use the result.</small>
          </div>
          <div>
            <b>Not for ID photos</b>
            <small>Passport, visa and other ID sizes are locked: ID rules ask for the photo as taken. Regular-photo sizes and files from disk are fine.</small>
          </div>
          <div>
            <b>Slower than a resize</b>
            <small>A few seconds to a few minutes per picture, depending on the size, this PC and the model. You can stop at any time.</small>
          </div>
        </div>

        <section aria-labelledby="en-items" className="colour-block">
          <h2 id="en-items" className="doc-h2">Pictures</h2>
          <div className="row wrap" style={{ gap: 8, marginBottom: 10 }}>
            <button type="button" className="btn" onClick={addSelected} disabled={running}>
              <VscLibrary /> Add selected library photos ({selection.length})
            </button>
            <button type="button" className="btn" onClick={addFiles} disabled={running}>
              <VscFolderOpened /> Add files…
            </button>
            <span className="grow" />
            <button type="button" className="btn ghost" onClick={resetPlans} disabled={running || !items.length} title="Ask again for every size and for the memory that is free now">
              Check again
            </button>
            <button type="button" className="btn ghost" onClick={() => (setItems([]), setOutcome({}), resetPlans(), setPv({ busy: false, data: null, error: null, name: '' }))} disabled={running || !items.length}>
              Clear list
            </button>
          </div>
          {!items.length ? (
            <p className="subtle">Nothing here yet. Select photos in the library (they need to be finished: background removed), or add picture files from your computer.</p>
          ) : (
            <ul className="enh-list" aria-label="Pictures to enlarge">
              {view.map((v) => (
                <ItemRow key={v.key} v={v} result={outcome[v.key]} running={running} onRemove={() => remove(v.key)} target={target} />
              ))}
            </ul>
          )}
          {lockedCount > 0 && <p className="subtle" style={{ marginTop: 10 }}>{lockedCount === 1 ? 'One photo is' : `${lockedCount} photos are`} an ID size and will not be enhanced. Choose a regular-photo size for it in the image editor if it is not an ID photo.</p>}
        </section>

        <section aria-labelledby="en-opts" className="colour-block">
          <h2 id="en-opts" className="doc-h2">Size and file</h2>
          <div className="row wrap" style={{ gap: 22, alignItems: 'flex-end' }}>
            <div className="field">
              <span className="field-label">Make it</span>
              <Segmented label="Size" value={target} onChange={(v) => A.setSetting('enhance.target', v)} options={TARGETS.map((t) => ({ value: t.id, label: t.short, title: t.label }))} />
            </div>
            <div className="field">
              <span className="field-label">Save as</span>
              <Segmented label="File type" value={format} onChange={(v) => A.setSetting('enhance.format', v)} options={FORMATS.map(([value, title]) => ({ value, label: value === 'png' ? 'PNG' : 'JPEG', title }))} />
            </div>
            <div className="field" style={{ minWidth: 300 }}>
              <label className="field-label" htmlFor="en-model">Model</label>
              <Select id="en-model" value={settings['enhance.model'] || 'auto'} onChange={(v) => A.setSetting('enhance.model', v)} options={MODEL_CHOICES} />
            </div>
          </div>
          <p className="subtle" style={{ maxWidth: 760, marginTop: 12 }}>
            2K is 2048 px on the long side, 4K is 4096 px, 2× doubles both sides. A picture that is already that big is left alone. EXIF details (camera, date) are not copied to the new file; the colour profile and the print resolution are.
          </p>
        </section>

        <section aria-labelledby="en-try" className="colour-block">
          <h2 id="en-try" className="doc-h2">Try it on a small part first</h2>
          <p className="muted">Shows one small part of the first picture in the list, enlarged the ordinary way next to the model's version, so you can judge the result in a few seconds instead of after the whole run.</p>
          <div className="row wrap" style={{ gap: 12, alignItems: 'flex-end' }}>
            <div className="field" style={{ minWidth: 240 }}>
              <label className="field-label" htmlFor="en-part">Which part</label>
              <Select id="en-part" value={part} onChange={setPart} options={PARTS.map(([v, l]) => [v, l])} />
            </div>
            <button type="button" className="btn" onClick={preview} disabled={!status?.model || !runnable.length || pv.busy || running}>
              {pv.busy ? <VscLoading className="spin" /> : <VscZoomIn />} Preview
            </button>
          </div>
          {pv.error && <p className="warn-text">{pv.error}</p>}
          {pv.data?.noop && <p className="subtle">{pv.data.reason}</p>}
          {pv.data && !pv.data.noop && (
            <>
              <div className="proof-grid">
                <figure>
                  <img src={pv.data.before} alt="The part, enlarged the ordinary way" style={{ imageRendering: 'auto' }} />
                  <figcaption>Ordinary enlarging</figcaption>
                </figure>
                <figure>
                  <img src={pv.data.after} alt="The same part, enlarged by the model" />
                  <figcaption>{pv.data.model}</figcaption>
                </figure>
              </div>
              <p className="subtle">
                A {pv.data.width} × {pv.data.height} px part of {pv.name}, at the scale of the real result (about {Number(pv.data.scale).toFixed(1)}×), took {(pv.data.ms / 1000).toFixed(1)} s{pv.data.gpuFallback ? ` (${pv.data.gpuFallback}, so the processor did it)` : ''}. The whole picture takes longer in proportion to its size.
              </p>
            </>
          )}
        </section>

        <section aria-labelledby="en-go" className="colour-block">
          <h2 id="en-go" className="doc-h2">Enhance</h2>
          {running ? (
            <div className="col" style={{ gap: 8, maxWidth: 620 }} aria-live="polite">
              <Progress value={overall} label="Enhancing" cyan />
              <div className="row">
                <span className="subtle grow">
                  {run.phase === 'choosing' ? (
                    'Choose where to save the result…'
                  ) : (
                    <>
                      {run.count > 1 ? `Picture ${Math.min(run.count, (run.index || 0) + 1)} of ${run.count}` : 'Working'}
                      {run.name ? ` · ${run.name}` : ''} · {PHASE[run.phase] || 'Working'}
                      {run.phase === 'enhancing' ? ` ${Math.round(run.pct || 0)}%` : ''}
                    </>
                  )}
                </span>
                {run.phase !== 'choosing' && (
                  <button type="button" className="btn sm" onClick={() => invoke('enhance.cancel')}>
                    <VscDebugStop /> Stop
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="row wrap" style={{ gap: 12 }}>
              <button type="button" className="btn primary" onClick={start} disabled={!canRun}>
                <VscSparkle /> Enhance {runnable.length || ''} {runnable.length === 1 ? 'picture' : 'pictures'} to {targetShort(target)}…
              </button>
              <span className="subtle">{runnable.length > 1 ? 'You will choose a folder for the results.' : 'You will choose where to save the result.'}</span>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

const PHASE = { preparing: 'preparing the picture', enhancing: 'enlarging', saving: 'saving', done: 'finished' };

function ItemRow({ v, result, running, onRemove, target }) {
  const { plan } = v;
  let detail = <span className="subtle">Checking…</span>;
  let badge = null;
  if (plan) {
    if (plan.locked) {
      badge = <Badge tone="warn" icon={<VscLock />} title={plan.error}>ID photo</Badge>;
      detail = <span className="subtle">{plan.error}</span>;
    } else if (!plan.ok) {
      detail = <span className="warn-text">{plan.error}</span>;
    } else if (plan.noop) {
      detail = <span className="subtle">{plan.reason}</span>;
    } else if (plan.blocked) {
      detail = <span className="warn-text">{plan.blocked}</span>;
    } else if (plan.fits === false) {
      detail = <span className="warn-text">Needs about {plan.needGiB} GB of free memory and {plan.availableGiB} GB are free. Close other programs or choose a smaller size.</span>;
    } else {
      detail = (
        <span>
          {plan.srcW} × {plan.srcH} → <b>{plan.outW} × {plan.outH}</b> px
        </span>
      );
    }
  }
  const o = result && OUTCOME[result.status];
  return (
    <li className="enh-row">
      <div className="enh-thumb" aria-hidden="true">
        {v.thumb ? <img src={v.thumb} alt="" /> : <VscFileMedia />}
      </div>
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="row" style={{ gap: 8 }}>
          <b className="enh-name">{v.label}</b>
          <Badge>{v.photoId ? 'Library' : 'File'}</Badge>
          {badge}
          {o && (
            <Badge tone={o.tone} icon={result.status === 'done' ? <VscCheck /> : undefined}>
              {o.label}
            </Badge>
          )}
        </div>
        <div className="enh-detail">{result?.message && result.status !== 'locked' ? result.message : detail}</div>
        {result?.status === 'done' && result.output && (
          <button type="button" className="link-btn" onClick={() => invoke('shell.reveal', result.output).catch(() => {})}>
            Show in folder
          </button>
        )}
      </div>
      <IconButton icon={<VscClose />} label={`Remove ${v.label} from the list`} onClick={onRemove} disabled={running} />
    </li>
  );
}

