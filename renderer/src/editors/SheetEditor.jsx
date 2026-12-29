// Print sheet editor: true-to-scale paper preview with live layout (shared/layout.js),
// paper / DPI / margins / cut guides, copies per person, Print / PDF / JPG / share.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { computeCrop } from '../../../shared/crop.js';
import { layoutSheet, quickCounts, suggestPapers } from '../../../shared/layout.js';
import * as A from '../actions.js';
import { invoke } from '../api.js';
import { Badge, IconButton, Section, Segmented, Select, Slider, Stepper, TextInput, ToggleRow } from '../components/controls.jsx';
import { IcPrint, IcSheet, VscAdd, VscCheck, VscCloud, VscExport, VscFilePdf, VscLink, VscLoading, VscLock, VscSymbolColor, VscTrash, VscWarning } from '../icons.jsx';
import { createAutosave, flushOnClose } from '../lib/autosave.js';
import { loadImage, renderPhoto } from '../lib/composite.js';
import { CheckResults, checkPhotos } from './ColourEditor.jsx';
import { rupees, stripExt } from '../lib/format.js';
import { getState, useStore } from '../store.js';

export function SheetEditor({ id }) {
  const sheet = useStore((s) => s.sheets.find((x) => x.id === id));
  if (!sheet) return <div className="empty-state"><h3>Sheet not found</h3></div>;
  return <SheetEditorInner sheet={sheet} />;
}

// render each photo's final look into a small data URL for the paper preview
const previewCache = new Map();
function usePreviews(items, photos, specs) {
  const [map, setMap] = useState({});
  useEffect(() => {
    let alive = true;
    (async () => {
      const out = {};
      for (const it of items) {
        const p = photos[it.photoId];
        if (!p || p.status !== 'done') continue;
        const spec = specs.find((s) => s.id === p.edit.specId) || specs[0];
        const key = `${p.id}|${p.urls.cutout}|${JSON.stringify(p.edit)}`;
        if (previewCache.has(key)) {
          out[p.id] = previewCache.get(key);
          continue;
        }
        const [work, cutout] = await Promise.all([loadImage(p.urls.work).catch(() => null), loadImage(p.urls.cutout).catch(() => null)]);
        if (!cutout) continue;
        const H = 360;
        const W = Math.round((H * spec.widthMm) / spec.heightMm);
        const c = document.createElement('canvas');
        c.width = W;
        c.height = H;
        const { crop } = computeCrop(p.result?.face || null, p.result?.work || { width: p.width, height: p.height }, spec, { ...p.edit.crop, captionRatio: p.edit.caption.enabled ? p.edit.caption.heightRatio : 0 });
        renderPhoto(c.getContext('2d'), { work, cutout, crop, edit: p.edit, outW: W, outH: H, checker: false });
        let url;
        try {
          url = c.toDataURL('image/jpeg', 0.85);
        } catch {
          url = p.urls.thumb;
        }
        previewCache.set(key, url);
        if (previewCache.size > 200) previewCache.delete(previewCache.keys().next().value);
        out[p.id] = url;
      }
      if (alive) setMap(out);
    })();
    return () => {
      alive = false;
    };
  }, [items, photos, specs]);
  return map;
}

function SheetEditorInner({ sheet }) {
  const photos = useStore((s) => s.photos);
  const photoIds = useStore((s) => s.photoIds);
  const specs = useStore((s) => s.specs);
  const papers = useStore((s) => s.papers);
  const dpiOptions = useStore((s) => s.dpiOptions);
  const settings = useStore((s) => s.settings);
  const printers = useStore((s) => s.printers);
  const sync = useStore((s) => s.sync);
  const progress = useStore((s) => s.sheetProgress[sheet.id]);
  const [draft, setDraft] = useState(sheet);
  const [busy, setBusy] = useState(null);
  const [printer, setPrinter] = useState(settings['print.printer'] || '');
  const [copies, setCopies] = useState(1);
  const dirty = useRef(false);
  const [autosave] = useState(() => {
    const saver = createAutosave(async (next) => {
      try {
        await invoke('sheets.save', { id: next.id, name: next.name, customer: next.customer, paperId: next.paperId, dpi: next.dpi, options: next.options, items: next.items, folderId: next.folderId });
      } catch (e) {
        A.toast('error', e.message);
        throw e;
      } finally {
        if (!saver.waiting()) dirty.current = false;
      }
    }, 300);
    return saver;
  });
  const [colour, setColour] = useState(null); // what the colour settings do for this sheet's exports
  const [whiteCheck, setWhiteCheck] = useState(null);

  useEffect(() => {
    if (!dirty.current) setDraft(sheet);
  }, [sheet]);

  // the colour status follows the saved sheet (its photos decide the ID-photo lock) and the colour settings
  const colourSig = ['print.colourMode', 'print.colourProfile', 'print.colourIntent'].map((k) => settings[k]).join('|');
  useEffect(() => {
    let alive = true;
    invoke('sheets.colourInfo', sheet.id)
      .then((c) => alive && setColour(c))
      .catch(() => alive && setColour(null));
    return () => {
      alive = false;
    };
  }, [sheet.id, sheet.updatedAt, colourSig]);

  const save = useCallback((next) => {
    dirty.current = true;
    setDraft(next);
    autosave.schedule(next);
  }, [autosave]);
  // closing the tab or the window saves the last change instead of dropping it
  useEffect(() => flushOnClose(autosave, window), [autosave]);
  // before printing, exporting or sharing: save what is on screen, after any save already on its way
  const saveNow = () => {
    autosave.schedule(draft);
    return autosave.flush();
  };
  const patch = (p) => save({ ...draft, ...p });
  const setOpt = (p) => save({ ...draft, options: { ...draft.options, ...p } });

  const paper = papers.find((p) => p.id === draft.paperId) || papers[0];
  const layItems = useMemo(
    () =>
      draft.items.map((it) => {
        const p = photos[it.photoId];
        const spec = specs.find((s) => s.id === p?.edit.specId) || specs[0];
        return { w: spec.widthMm, h: spec.heightMm, copies: it.copies, photoId: it.photoId };
      }),
    [draft.items, photos, specs],
  );
  const layout = useMemo(() => layoutSheet({ paper, items: layItems, margin: draft.options.margin, gap: draft.options.gap, orientation: draft.options.orientation, align: draft.options.align }), [paper, layItems, draft.options]);
  const previews = usePreviews(draft.items, photos, specs);
  const total = draft.items.reduce((a, it) => a + it.copies, 0);
  const single = draft.items.length === 1 ? layItems[0] : null;
  const suggestions = useMemo(() => (single ? suggestPapers(papers, single, single.copies, draft.options.margin, draft.options.gap).slice(0, 3) : []), [single, papers, draft.options.margin, draft.options.gap]);
  const notReady = draft.items.filter((it) => photos[it.photoId]?.status !== 'done');
  const price = settings['profile.pricePerSheet'];

  const doPrint = useCallback(async () => {
    if (!draft.items.length) return A.toast('info', 'Add at least one photo');
    if (notReady.length) return A.toast('warn', `${notReady.length} photo${notReady.length > 1 ? 's are' : ' is'} still being processed`);
    setBusy('print');
    try {
      await saveNow();
      const r = await invoke('sheets.print', draft.id, { printer: printer || undefined, copies, silent: settings['print.silent'] });
      if (r?.printed !== false) A.toast('success', `Sent to ${r?.printer || printer || 'printer'} at 100% scale`);
    } catch (e) {
      A.toast('error', `Print failed: ${e.message}`);
    } finally {
      setBusy(null);
    }
  }, [draft, printer, copies, settings, notReady.length]);

  useEffect(() => {
    const h = (e) => e.detail === sheet.id && doPrint();
    window.addEventListener('ephoto:print', h);
    return () => window.removeEventListener('ephoto:print', h);
  }, [doPrint, sheet.id]);

  const exportAs = async (kind) => {
    setBusy(kind);
    try {
      await saveNow();
      const r = await invoke(kind === 'pdf' ? 'sheets.exportPdf' : 'sheets.exportJpg', draft.id);
      if (r?.path) {
        const note = r.colour?.applied ? ` · ${r.colour.label}` : r.colour?.locked ? ' · plain sRGB (ID photos are never colour-adjusted)' : '';
        A.toast('success', `Saved ${r.path.split(/[\\/]/).pop()}${note}`, { actions: [{ label: 'Show in folder', run: () => invoke('shell.reveal', r.path).catch(() => {}) }] });
      }
    } catch (e) {
      A.toast('error', e.message);
    } finally {
      setBusy(null);
    }
  };

  const checkWhite = async () => {
    setBusy('check');
    setWhiteCheck(await checkPhotos(draft.items.map((it) => it.photoId)));
    setBusy(null);
  };

  const share = async () => {
    if (!sync.configured) return A.toast('info', 'Set up cloud first to share sheets with customers.', { actions: [{ label: 'Set up cloud', run: () => A.openSettings('cloud.') }] });
    setBusy('share');
    try {
      await autosave.flush();
      const r = await invoke('sync.share', 'sheets', draft.id);
      if (r.url) {
        await invoke('clipboard.writeText', r.url);
        A.toast('success', `Share link copied - valid for ${r.expiresInHours || r.expiresHours || 72} hours`);
      } else A.toast('info', 'Sheet saved to your synced folder - share it from Google Drive / OneDrive.');
    } catch (e) {
      A.toast('error', e.message);
    } finally {
      setBusy(null);
    }
  };

  const addPhotos = async () => {
    const st = getState();
    const ready = st.photoIds.filter((pid) => st.photos[pid].status === 'done' && !draft.items.some((it) => it.photoId === pid));
    const pick = await A.quickPick({
      title: 'Add photo to sheet',
      placeholder: 'Search processed photos',
      items: ready.map((pid) => {
        const p = st.photos[pid];
        return { id: pid, label: p.customer || stripExt(p.name), description: `${p.name} · ${specs.find((s) => s.id === p.edit.specId)?.name || ''}`, icon: <img src={p.urls.thumb} alt="" className="pi-thumb" /> };
      }),
    });
    if (pick) patch({ items: [...draft.items, { photoId: pick.id, copies: st.photos[pick.id].edit.copies || 4 }] });
  };

  return (
    <div className="sheet-editor">
      <div className="pe-stage-col">
        <div className="pe-toolbar" role="toolbar" aria-label="Sheet actions">
          <IcSheet style={{ color: 'var(--success)', flex: '0 0 auto' }} />
          <input className="title-input" aria-label="Sheet name" value={draft.name} onChange={(e) => patch({ name: e.target.value })} />
          <span className="tb-sep" />
          <Select ariaLabel="Paper size" value={draft.paperId} onChange={(v) => patch({ paperId: v })} options={papers.map((p) => [p.id, p.name])} />
          <div style={{ width: 96, flex: '0 0 auto' }}>
            <Select ariaLabel="Print resolution" value={draft.dpi} onChange={(v) => patch({ dpi: Number(v) })} options={dpiOptions.map((d) => [d, `${d} DPI`])} />
          </div>
          <span className="grow" />
          <button type="button" className="btn sm ghost" onClick={share} disabled={!!busy} title="Copy a download link for the customer">
            {busy === 'share' ? <VscLoading className="spin" /> : <VscLink />} Share
          </button>
          <button type="button" className="btn sm" onClick={() => exportAs('jpg')} disabled={!!busy || !total}>
            {busy === 'jpg' ? <VscLoading className="spin" /> : <VscExport />} JPG
          </button>
          <button type="button" className="btn sm" onClick={() => exportAs('pdf')} disabled={!!busy || !total}>
            {busy === 'pdf' ? <VscLoading className="spin" /> : <VscFilePdf />} PDF
          </button>
          <button type="button" className="btn sm primary" onClick={doPrint} disabled={!!busy || !total} title="Print (Ctrl+P)">
            {busy === 'print' ? <VscLoading className="spin" /> : <IcPrint />} Print
          </button>
        </div>
        {busy && progress != null && progress < 100 && (
          <div className="progress cyan" style={{ borderRadius: 0 }}>
            <i style={{ width: `${progress}%` }} />
          </div>
        )}
        <PaperPreview layout={layout} items={draft.items} previews={previews} options={draft.options} photos={photos} studio={settings['profile.studioName']} />
        <div className="pe-infobar">
          <span>
            {total} photo{total === 1 ? '' : 's'} · {layout.pages.length} page{layout.pages.length === 1 ? '' : 's'} of {paper.name}
          </span>
          {layout.capacity ? <span className="subtle">· {layout.capacity} per page · {layout.orientation}</span> : null}
          <span className="subtle">· {draft.dpi} DPI</span>
          <span className="grow" />
          {draft.printedCount > 0 && (
            <Badge tone="success" icon={<VscCheck />}>
              printed {draft.printedCount}×
            </Badge>
          )}
          {layout.warnings.map((w) => (
            <Badge key={w.code} tone={w.code === 'too-big' ? 'danger' : 'warn'} icon={<VscWarning />}>
              {w.message}
            </Badge>
          ))}
          {price ? <b>{rupees(price * Math.max(1, layout.pages.length))}</b> : null}
        </div>
      </div>

      <aside className="pe-props" aria-label="Sheet settings">
        <Section id="sp-print" title="Print">
          <div className="pp-body">
            <div className="field">
              <label htmlFor="sp-printer">Printer</label>
              <Select id="sp-printer" value={printer} onChange={setPrinter} options={[['', 'System default'], ...printers.map((p) => [p.name, (p.displayName || p.name) + (p.isDefault ? ' (default)' : '')])]} />
            </div>
            <div className="row">
              <span className="grow">Sheet copies</span>
              <Stepper label="sheet copies" value={copies} min={1} max={50} onChange={setCopies} />
            </div>
            <button type="button" className="btn primary block lg" onClick={doPrint} disabled={!!busy || !total}>
              {busy === 'print' ? <VscLoading className="spin" /> : <IcPrint />} Print {layout.pages.length * copies > 1 ? `${layout.pages.length * copies} pages` : ''}
            </button>
            <p className="pp-hint">Always prints at 100% (actual size). In the printer dialog choose photo paper and best quality; borderless off unless margins are 0.</p>
          </div>
        </Section>

        <Section key={colour && colour.mode !== 'off' ? 'colour-on' : 'colour-off'} id="sp-colour" title="Colour" defaultOpen={!!colour && colour.mode !== 'off'}>
          <div className="pp-body">
            <div className="row" style={{ gap: 6, alignItems: 'flex-start' }}>
              {colour?.locked ? <VscLock style={{ marginTop: 2 }} /> : <VscSymbolColor style={{ marginTop: 2 }} />}
              <div className="grow">
                <div>PDF and JPG exports: <b>{colour ? colour.label : 'Plain sRGB'}</b></div>
                {colour?.locked && <div className="subtle" style={{ fontSize: 'var(--fs-xs)', marginTop: 2 }}>{colour.reason}</div>}
                {colour?.error && <div className="warn-text" style={{ marginTop: 2 }}>{colour.error}</div>}
              </div>
            </div>
            <p className="pp-hint">The Print button always prints the plain sRGB sheet and the printer driver does the colour. To use a printer profile, export the PDF or JPG and print that file with the driver&apos;s colour management turned off.</p>
            <div className="row wrap" style={{ gap: 6 }}>
              <button type="button" className="btn sm" onClick={() => A.openColour()}>
                <VscSymbolColor /> Print colour…
              </button>
              <button type="button" className="btn sm" onClick={checkWhite} disabled={!!busy || !draft.items.length} title="Reads the finished photos and says whether the white background prints as paper white">
                {busy === 'check' ? <VscLoading className="spin" /> : <VscCheck />} Check paper white
              </button>
            </div>
            <CheckResults result={whiteCheck} compact />
          </div>
        </Section>

        <Section id="sp-items" title="Photos on this sheet" count={draft.items.length} actions={<IconButton icon={<VscAdd />} label="Add photo" onClick={addPhotos} />}>
          <div className="pp-body" style={{ gap: 6 }}>
            {draft.items.map((it, i) => {
              const p = photos[it.photoId];
              const spec = specs.find((s) => s.id === p?.edit.specId);
              return (
                <div key={it.photoId} className="sheet-item">
                  {p?.urls.thumb ? <img src={previews[it.photoId] || p.urls.thumb} alt="" /> : <span className="ph" />}
                  <div className="grow" style={{ minWidth: 0 }}>
                    <div className="ellipsis">{p ? p.customer || stripExt(p.name) : 'Missing photo'}</div>
                    <div className="subtle ellipsis" style={{ fontSize: 'var(--fs-xs)' }}>
                      {spec ? `${spec.widthMm}×${spec.heightMm} mm` : ''} {p && p.status !== 'done' ? `· ${p.status}` : ''}
                    </div>
                  </div>
                  <Stepper label={`copies of ${p?.name || 'photo'}`} value={it.copies} min={1} max={500} onChange={(v) => patch({ items: draft.items.map((x, j) => (j === i ? { ...x, copies: v } : x)) })} />
                  <IconButton icon={<VscTrash />} label="Remove from sheet" onClick={() => patch({ items: draft.items.filter((_, j) => j !== i) })} />
                </div>
              );
            })}
            {!draft.items.length && <div className="subtle">No photos yet.</div>}
            <button type="button" className="btn sm" onClick={addPhotos}>
              <VscAdd /> Add photo
            </button>
            {single && layout.capacity > 0 && (
              <>
                <div className="field-label" style={{ marginTop: 6 }}>Quick copies</div>
                <div className="row wrap" style={{ gap: 6 }}>
                  {quickCounts(layout.capacity).map((n) => (
                    <button key={n} type="button" className="chip" aria-pressed={single.copies === n} onClick={() => patch({ items: [{ ...draft.items[0], copies: n }] })}>
                      {n}
                      {n === layout.capacity ? ' (full)' : ''}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </Section>

        <Section id="sp-layout" title="Layout">
          <div className="pp-body">
            <div className="field">
              <span className="field-label">Cut guides</span>
              <Segmented
                full
                label="Cut guides"
                value={draft.options.cutGuides}
                onChange={(v) => setOpt({ cutGuides: v })}
                options={[
                  { value: 'lines', label: 'Lines' },
                  { value: 'marks', label: 'Crop marks' },
                  { value: 'none', label: 'None' },
                ]}
              />
            </div>
            <div className="field">
              <span className="field-label">Orientation</span>
              <Segmented
                full
                label="Orientation"
                value={draft.options.orientation || 'auto'}
                onChange={(v) => setOpt({ orientation: v })}
                options={[
                  { value: 'auto', label: 'Best fit' },
                  { value: 'portrait', label: 'Portrait' },
                  { value: 'landscape', label: 'Landscape' },
                ]}
              />
            </div>
            <Slider label="Margin" value={draft.options.margin} min={0} max={15} step={0.5} defaultValue={3} format={(v) => `${v} mm`} onChange={(v) => setOpt({ margin: v })} help={draft.options.margin === 0 ? 'Borderless - enable borderless printing in the printer dialog.' : undefined} />
            <Slider label="Gap between photos" value={draft.options.gap} min={0} max={8} step={0.5} defaultValue={2} format={(v) => `${v} mm`} onChange={(v) => setOpt({ gap: v })} />
            <ToggleRow checked={draft.options.align === 'top'} onChange={(v) => setOpt({ align: v ? 'top' : 'center' })} help="Keeps leftover paper in one piece for the next customer.">
              Align to top of paper
            </ToggleRow>
            <ToggleRow checked={!!draft.options.footer} onChange={(v) => setOpt({ footer: v })}>
              Studio name on sheet
            </ToggleRow>
          </div>
        </Section>

        {suggestions.length > 1 && (
          <Section id="sp-sugg" title="Paper suggestions" defaultOpen={false}>
            <div className="pp-body" style={{ gap: 4 }}>
              {suggestions.map((s) => (
                <button key={s.paper.id} type="button" className={`sugg${s.paper.id === draft.paperId ? ' on' : ''}`} onClick={() => patch({ paperId: s.paper.id })}>
                  <b>{s.paper.name}</b>
                  <span className="subtle">
                    {s.sheets} sheet{s.sheets > 1 ? 's' : ''} · {s.capacity}/sheet · {Math.round(s.waste * 100)}% unused
                  </span>
                </button>
              ))}
            </div>
          </Section>
        )}

        <Section id="sp-cust" title="Customer" defaultOpen={false}>
          <div className="pp-body">
            <div className="field">
              <label htmlFor="sp-c">Customer name</label>
              <TextInput id="sp-c" value={draft.customer} onCommit={(v) => patch({ customer: v })} />
            </div>
            <ToggleRow checked={draft.cloud} onChange={(v) => invoke('sheets.setCloud', draft.id, v)}>
              <span className="row" style={{ gap: 6 }}>
                <VscCloud /> Available in cloud
              </span>
            </ToggleRow>
            <button type="button" className="btn sm danger" onClick={() => A.deleteSheet(draft)}>
              <VscTrash /> Delete sheet
            </button>
          </div>
        </Section>
      </aside>
    </div>
  );
}

function PaperPreview({ layout, items, previews, options, photos, studio }) {
  const host = useRef(null);
  const [size, setSize] = useState({ w: 800, h: 600 });
  useLayoutEffect(() => {
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(host.current);
    return () => ro.disconnect();
  }, []);
  const pages = layout.pages.length ? layout.pages : [{ placements: [] }];
  const W = layout.paperW;
  const H = layout.paperH;
  const n = pages.length;
  const cols = n === 1 ? 1 : Math.min(n, size.w / size.h > 1.2 ? 2 : 1);
  const rows = Math.ceil(n / cols);
  const pad = 56;
  const scale = Math.max(0.5, Math.min((size.w - pad * 2 - (cols - 1) * 32) / (cols * W), (size.h - pad * 2 - (rows - 1) * 40) / (rows * H), 6));
  const guide = options.cutGuides;

  return (
    <div ref={host} className="paper-host">
      <div className="paper-grid" style={{ gridTemplateColumns: `repeat(${cols}, auto)` }}>
        {pages.map((pg, pi) => (
          <figure key={pi} className="paper-fig">
            <div className="paper" style={{ width: W * scale, height: H * scale }} aria-label={`Page ${pi + 1}: ${W} by ${H} millimetres`} role="img">
              {options.margin > 0 && <div className="paper-margin" style={{ inset: options.margin * scale }} aria-hidden="true" />}
              {pg.placements.map((pl, i) => {
                const it = items[pl.item];
                const src = it && previews[it.photoId];
                return (
                  <div key={i} className="ph-slot" style={{ left: pl.x * scale, top: pl.y * scale, width: pl.w * scale, height: pl.h * scale }}>
                    {src ? <img src={src} alt="" draggable={false} /> : <span className="ph-wait">{photos[it?.photoId]?.status === 'done' ? '' : <VscLoading className="spin" />}</span>}
                  </div>
                );
              })}
              {guide !== 'none' && (
                <svg className="paper-guides" width={W * scale} height={H * scale} aria-hidden="true">
                  {pg.placements.map((pl, i) => {
                    const x = pl.x * scale;
                    const y = pl.y * scale;
                    const w = pl.w * scale;
                    const h = pl.h * scale;
                    if (guide === 'lines') return <rect key={i} x={x} y={y} width={w} height={h} />;
                    const m = Math.min(4 * scale, w / 4);
                    const o = 1 * scale;
                    return (
                      <g key={i}>
                        <path d={`M${x - o - m},${y} h${m} M${x},${y - o - m} v${m} M${x + w + o},${y} h${m} M${x + w},${y - o - m} v${m} M${x - o - m},${y + h} h${m} M${x},${y + h + o} v${m} M${x + w + o},${y + h} h${m} M${x + w},${y + h + o} v${m}`} />
                      </g>
                    );
                  })}
                </svg>
              )}
              {options.footer && studio && <div className="paper-footer" style={{ fontSize: Math.max(7, 2.4 * scale) }}>{studio}</div>}
              {!pg.placements.length && <div className="paper-empty">Add photos from the panel on the right</div>}
            </div>
            <figcaption>
              {n > 1 ? `Page ${pi + 1} of ${n} · ` : ''}
              {pg.used ?? pg.placements.length} photo{(pg.used ?? pg.placements.length) === 1 ? '' : 's'}
              {pg.free ? ` · ${pg.free} empty` : ''} · {W}×{H} mm
            </figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}
