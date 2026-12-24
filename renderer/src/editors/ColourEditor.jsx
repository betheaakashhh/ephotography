// Print colour (2.6.0): printer profile import, tone trim, soft-proof, the A/B test sheet and the paper-white check.
//
// What it does and does not do is said on the page itself, because it is easy to get wrong:
//   * PDF / JPG exports of a sheet follow these settings. The Print button never does: Windows prints the plain sRGB
//     sheet and the printer driver does its own colour.
//   * ID photos (passport, visa, ...) are never colour-adjusted.
import { useEffect, useMemo, useRef, useState } from 'react';
import { INTENT_HELP, INTENTS, PRESETS, TRIM_LIMITS } from '../../../shared/print-colour.js';
import * as A from '../actions.js';
import { invoke } from '../api.js';
import { Badge, IconButton, Segmented, Select, Slider, TextInput, ToggleRow } from '../components/controls.jsx';
import { VscAdd, VscCheck, VscFolderOpened, VscInfo, VscLoading, VscLock, VscSymbolColor, VscTrash, VscWarning } from '../icons.jsx';
import { bytes, stripExt } from '../lib/format.js';
import { useStore } from '../store.js';

const K = {
  mode: 'print.colourMode',
  preset: 'print.colourPreset',
  profile: 'print.colourProfile',
  intent: 'print.colourIntent',
  bpc: 'print.colourBpc',
  brightness: 'print.colourBrightness',
  contrast: 'print.colourContrast',
  saturation: 'print.colourSaturation',
};

const VERDICTS = {
  ok: { tone: 'success', label: 'Paper white' },
  tint: { tone: 'warn', label: 'Faint tint' },
  grey: { tone: 'danger', label: 'Grey' },
  coloured: { tone: '', label: 'Coloured wall' },
  unprocessed: { tone: '', label: 'Not processed' },
};

/** Run the paper-white check for photos and return the result (errors become a toast). */
export async function checkPhotos(ids) {
  try {
    return await invoke('colour.check', ids);
  } catch (e) {
    A.toast('error', e.message);
    return null;
  }
}

export function CheckResults({ result, compact = false }) {
  if (!result) return null;
  const rows = result.photos || [];
  return (
    <div className="check-results" role="region" aria-label="Paper-white check results">
      <div className="row" style={{ gap: 8, marginBottom: 6 }}>
        {result.problems ? <Badge tone="warn" icon={<VscWarning />}>{result.problems} to look at</Badge> : <Badge tone="success" icon={<VscCheck />}>All backgrounds print as paper</Badge>}
      </div>
      <table className="data-table">
        <thead>
          <tr>
            <th>Photo</th>
            {!compact && <th>Wall</th>}
            {!compact && <th>Prints as</th>}
            <th>Result</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => {
            const v = VERDICTS[p.verdict] || { tone: '', label: p.verdict };
            return (
              <tr key={p.id}>
                <td>
                  {p.name} {p.regular ? <span className="subtle">regular photo</span> : <span className="subtle">ID photo</span>}
                  <div className="subtle" style={{ fontSize: 'var(--fs-xs)' }}>{p.message}</div>
                </td>
                {!compact && <td className="mono nowrap">{p.background ? p.background.join(', ') : '-'}</td>}
                {!compact && <td className="mono nowrap">{p.printedBackground ? p.printedBackground.join(', ') : p.background ? 'as it is' : '-'}</td>}
                <td className="nowrap">
                  <Badge tone={v.tone}>{v.label}</Badge>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows[0]?.whiteSendsAs && (
        <p className="subtle" style={{ marginTop: 6, fontSize: 'var(--fs-xs)' }}>
          With the current settings pure white is sent to the printer as {rows[0].whiteSendsAs.join(', ')}. Anything below about 250 uses a little ink and shows as a faint tone on white paper.
        </p>
      )}
    </div>
  );
}

export function ColourEditor() {
  const settings = useStore((s) => s.settings);
  const mode = settings[K.mode] || 'off';
  const presetId = settings[K.preset] || 'off';
  const preset = PRESETS.find((p) => p.id === presetId);
  const engine = useStore((s) => s.engine);
  const noLcms = engine.info?.colour && engine.info.colour.lcms === false; // an engine build without LittleCMS cannot convert

  const choose = async (p) => {
    try {
      await invoke('colour.applyPreset', p.id);
    } catch (e) {
      A.toast('error', e.message);
    }
  };

  return (
    <div className="editor-scroll">
      <div className="doc-page">
        <header className="doc-head">
          <VscSymbolColor className="doc-icon" />
          <div>
            <h1>Print colour</h1>
            <p className="muted">Make exported sheets match your printer and paper. Pick how a sheet is converted, look at it on screen with the soft-proof, and print the test sheet to see what your printer really does with it.</p>
          </div>
        </header>

        {noLcms && (
          <div className="callout" role="alert" style={{ marginBottom: 14, background: 'var(--warning-soft)' }}>
            <VscWarning style={{ color: 'var(--warning)' }} />
            <span>
              <b>This copy of the processing engine has no colour engine (LittleCMS).</b> Printer profiles, the soft-proof and the colour test sheet will not work. Reinstalling the app usually fixes this.
            </span>
          </div>
        )}
        <div className="how-strip" aria-label="How it works">
          <div>
            <b>1 · Export</b>
            <small>In a print sheet use PDF or JPG. The file is converted with the option you choose here.</small>
          </div>
          <div>
            <b>2 · Print that file</b>
            <small>Open it and print with the printer driver&apos;s colour management turned OFF, or send it to a print lab.</small>
          </div>
          <div>
            <b>3 · The Print button</b>
            <small>Unchanged: it prints the plain sRGB sheet and the printer driver does its own colour.</small>
          </div>
        </div>

        <div className="callout" role="note">
          <VscLock />
          <span>
            <b>ID photos are never colour-adjusted.</b> Passport and visa rules ask for a plain white background and natural skin tones. These settings apply to sheets made only of <i>regular photo</i> sizes (Settings → Photo sizes → Add custom size → &quot;Regular photo&quot;). A sheet with even one ID photo on it is exported as it is.
          </span>
        </div>

        <h2 className="doc-h2">How should exports be coloured?</h2>
        <div className="preset-grid" role="radiogroup" aria-label="Colour option">
          {PRESETS.map((p) => (
            <button key={p.id} type="button" role="radio" aria-checked={presetId === p.id} className={`preset-card${presetId === p.id ? ' active' : ''}`} onClick={() => choose(p)}>
              <span className="row" style={{ gap: 6 }}>
                <b className="grow">{p.name}</b>
                {presetId === p.id && <VscCheck />}
              </span>
              <small>{p.note}</small>
            </button>
          ))}
        </div>
        {mode !== 'off' && preset && preset.mode !== 'off' && preset.mode !== 'srgb' && (
          <p className="subtle" style={{ marginTop: 8 }}>
            <VscInfo style={{ verticalAlign: '-2px' }} /> These numbers are starting points: nobody can know what your printer does with your paper without printing. Use the test sheet below and adjust.
          </p>
        )}

        {mode === 'profile' && <ProfilePanel settings={settings} />}
        {(mode === 'trim' || mode === 'profile') && <TrimPanel settings={settings} preset={preset} />}

        {mode !== 'off' && <SoftProof settings={settings} />}
        <TestSheet settings={settings} />
        <PaperWhite />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ profiles
function ProfilePanel({ settings }) {
  const profiles = useStore((s) => s.profiles);
  const chosen = settings[K.profile] || '';
  const [busy, setBusy] = useState(false);

  const pick = (id) => A.setSetting(K.profile, id);
  const doImport = async () => {
    setBusy(true);
    try {
      const e = await invoke('colour.importProfile');
      if (e) {
        await A.setSetting(K.profile, e.id);
        A.toast(e.existing ? 'info' : 'success', e.existing ? `${e.name} was already imported - chosen` : `Imported ${e.name}`);
        if (e.warning) A.toast('warn', e.warning);
      }
    } catch (e) {
      A.toast('error', e.message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (p) => {
    const ok = await A.confirmDialog({ title: `Remove "${p.name}"?`, message: 'The copy kept by the app is deleted. Your original file is not touched.', confirm: 'Remove', danger: true });
    if (ok) await invoke('colour.removeProfile', p.id);
  };

  return (
    <section aria-labelledby="cp-h" className="colour-block">
      <h2 id="cp-h" className="doc-h2">Printer profile</h2>
      {profiles.length === 0 ? (
        <p className="muted">No profile imported yet. A profile (.icc or .icm) describes how one printer prints on one paper. Only RGB printer profiles are supported; CMYK profiles are refused.</p>
      ) : (
        <div className="profile-list" role="radiogroup" aria-label="Printer profiles">
          {profiles.map((p) => (
            <div key={p.id} className={`profile-row${chosen === p.id ? ' active' : ''}`}>
              <button type="button" role="radio" aria-checked={chosen === p.id} className="profile-radio" onClick={() => !p.missing && pick(p.id)} disabled={p.missing} aria-label={`Use ${p.name}`}>
                {chosen === p.id && <VscCheck />}
              </button>
              <div className="grow" style={{ minWidth: 0 }}>
                <TextInput value={p.name} aria-label={`Name of ${p.name}`} onCommit={(v) => invoke('colour.renameProfile', p.id, v).catch((e) => A.toast('error', e.message))} />
                <div className="subtle ellipsis" style={{ fontSize: 'var(--fs-xs)', marginTop: 2 }}>
                  {p.fileName} · {bytes(p.sizeBytes)} · ICC {p.version}
                  {p.paperWhite ? ` · paper white L* ${p.paperWhite.L}` : ''}
                </div>
              </div>
              {p.missing && <Badge tone="danger" icon={<VscWarning />}>File missing</Badge>}
              {p.warning && !p.missing && <Badge tone="warn" icon={<VscWarning />} title={p.warning}>Not a printer profile</Badge>}
              <IconButton icon={<VscTrash />} label={`Remove ${p.name}`} onClick={() => remove(p)} />
            </div>
          ))}
        </div>
      )}
      {!chosen && profiles.length > 0 && <p className="warn-text">Choose a profile above - without one, exports of colour sheets stop with a message.</p>}
      <div className="row" style={{ gap: 8, marginTop: 10 }}>
        <button type="button" className="btn" onClick={doImport} disabled={busy}>
          {busy ? <VscLoading className="spin" /> : <VscAdd />} Import profile…
        </button>
      </div>
      <details className="colour-details">
        <summary>Where do I get a profile?</summary>
        <p>
          Paper makers (Epson, Canon, Ilford, Hahnemühle, Kodak and others) publish ICC profiles for their papers on their websites, and many print labs give you theirs. The best one is made for your exact printer, ink and paper. A profile for another printer is only a rough guide. If you cannot find one, the tone-trim options above and the test sheet below still help.
        </p>
      </details>

      <div className="two-col">
        <div className="field">
          <label htmlFor="cp-intent">Rendering intent</label>
          <Select id="cp-intent" value={settings[K.intent] || 'relative'} onChange={(v) => A.setSetting(K.intent, v)} options={INTENTS} />
          <div className="help">{INTENT_HELP[settings[K.intent] || 'relative']}</div>
        </div>
        <ToggleRow checked={settings[K.bpc] !== false} onChange={(v) => A.setSetting(K.bpc, v)} help="Maps the darkest colour in the photo to the darkest the printer can make, so shadows keep their detail.">
          Black point compensation
        </ToggleRow>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------- trim
function TrimPanel({ settings, preset }) {
  const [draft, setDraft] = useState({});
  const val = (k) => draft[k] ?? (Number(settings[K[k]]) || 0);
  const set = (k, v) => setDraft((d) => ({ ...d, [k]: v }));
  const commit = async (k, v) => {
    await A.setSetting(K[k], v);
    setDraft((d) => {
      const { [k]: _gone, ...rest } = d;
      return rest;
    });
  };
  const adjusted = preset && ['brightness', 'contrast', 'saturation'].some((k) => (Number(settings[K[k]]) || 0) !== (preset[k] || 0));
  const any = ['brightness', 'contrast', 'saturation'].some((k) => val(k) !== 0);
  return (
    <section aria-labelledby="ct-h" className="colour-block">
      <h2 id="ct-h" className="doc-h2">
        Tone trim {adjusted && <Badge tone="accent">adjusted</Badge>}
      </h2>
      <p className="muted">A gentle correction for what your printer and paper do. Black and white never move, so the paper stays paper-white. Double-click a slider to reset it.</p>
      <div className="trim-grid">
        {Object.entries(TRIM_LIMITS).map(([k, l]) => (
          <Slider key={k} label={l.label} value={val(k)} min={l.min} max={l.max} step={l.step} defaultValue={0} format={(v) => (v > 0 ? `+${v}` : String(v))} onChange={(v) => set(k, v)} onCommit={(v) => commit(k, v)} />
        ))}
      </div>
      {any && (
        <button type="button" className="btn sm ghost" onClick={() => ['brightness', 'contrast', 'saturation'].forEach((k) => commit(k, 0))}>
          Reset trim
        </button>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- soft-proof
function SoftProof({ settings }) {
  const photos = useStore((s) => s.photos);
  const photoIds = useStore((s) => s.photoIds);
  const specs = useStore((s) => s.specs);
  const [source, setSource] = useState('chart');
  const [simulate, setSimulate] = useState(false);
  const [state, setState] = useState({ loading: false, error: null, shot: null });
  const seq = useRef(0);

  const ready = useMemo(() => photoIds.filter((id) => photos[id]?.status === 'done' && photos[id]?.urls.final).slice(0, 60), [photoIds, photos]);
  const sig = [settings[K.mode], settings[K.profile], settings[K.intent], settings[K.bpc], settings[K.brightness], settings[K.contrast], settings[K.saturation]].join('|');
  useEffect(() => {
    const mine = ++seq.current;
    const t = setTimeout(async () => {
      setState((s) => ({ ...s, loading: true, error: null }));
      try {
        const o = source === 'chart' ? { chart: true } : { photoId: source };
        const [proofed, raw] = await Promise.all([invoke('colour.softproof', { ...o, simulatePaper: simulate }), invoke('colour.softproof', { ...o, raw: true })]);
        if (seq.current === mine) setState({ loading: false, error: null, shot: { proofed, raw } });
      } catch (e) {
        if (seq.current === mine) setState({ loading: false, error: e.message, shot: null });
      }
    }, 350);
    return () => clearTimeout(t);
  }, [sig, source, simulate]);

  const photo = source !== 'chart' ? photos[source] : null;
  const isId = photo && (specs.find((s) => s.id === photo.edit.specId)?.purpose || 'id') !== 'photo';
  const { shot, loading, error } = state;
  return (
    <section aria-labelledby="sp-h" className="colour-block">
      <h2 id="sp-h" className="doc-h2">Soft-proof</h2>
      <p className="muted">How the print is expected to look, drawn for your screen. It is a guide: your screen and the real paper will still differ a little.</p>
      <div className="row wrap" style={{ gap: 12, alignItems: 'flex-end' }}>
        <div className="field" style={{ minWidth: 240 }}>
          <label htmlFor="sp-src">Picture</label>
          <Select id="sp-src" value={source} onChange={setSource} options={[['chart', 'Test chart'], ...ready.map((id) => [id, photos[id].customer || stripExt(photos[id].name)])]} />
        </div>
        <ToggleRow checked={simulate} onChange={setSimulate}>
          Show the paper colour
        </ToggleRow>
        {loading && <VscLoading className="spin" aria-label="Working" />}
      </div>
      {isId && <p className="subtle">This is an ID photo, so it is never converted when exported. The proof shows what a regular photo would look like with these settings.</p>}
      {error && <p className="warn-text">{error}</p>}
      {shot && (
        <div className="proof-grid">
          <figure>
            <img src={shot.raw.url} alt="The picture as it is on screen" />
            <figcaption>As it is</figcaption>
          </figure>
          <figure>
            <img src={shot.proofed.url} alt="The picture as the print is expected to look" />
            <figcaption>Expected print{shot.proofed.simulatePaper ? ' (with paper colour)' : ''}</figcaption>
          </figure>
        </div>
      )}
      {shot?.proofed.note && <p className="subtle">{shot.proofed.note}</p>}
    </section>
  );
}

// ---------------------------------------------------------------- test sheet
function TestSheet({ settings }) {
  const papers = useStore((s) => s.papers);
  const [paper, setPaper] = useState(settings['print.paper'] || papers[0]?.id);
  const [format, setFormat] = useState('pdf');
  const [busy, setBusy] = useState(false);
  const mode = settings[K.mode] || 'off';
  const save = async () => {
    setBusy(true);
    try {
      const r = await invoke('colour.testSheet', { paperId: paper, format });
      if (r?.path) A.toast('success', `Saved ${r.path.split(/[\\/]/).pop()}`, { actions: [{ label: 'Show in folder', run: () => invoke('shell.reveal', r.path).catch(() => {}) }] });
    } catch (e) {
      A.toast('error', e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-labelledby="ts-h" className="colour-block">
      <h2 id="ts-h" className="doc-h2">Colour test sheet</h2>
      <p className="muted">One page with two copies of the same chart: <b>A</b> is plain sRGB, <b>B</b> has the settings above. Both go to the printer in one pass on one sheet, so any difference is the effect of the settings. It holds a grey ramp, the last steps before paper white and black, colours, skin tones and gradients.</p>
      <ol className="steps">
        <li>Save the test sheet and print it on the paper you really use, at 100% (actual size).{mode === 'profile' ? ' Turn the printer driver\'s colour management OFF.' : ''}</li>
        <li>Look at the printout in daylight, next to the screen. In the near-white row, find the first box you can see against the paper; in the near-black row, the first box that is lighter than black.</li>
        <li>If B is too dark, raise Brightness a little; if it looks flat, raise Contrast. Save a new test sheet and compare again.</li>
      </ol>
      <div className="row wrap" style={{ gap: 12, alignItems: 'flex-end' }}>
        <div className="field" style={{ minWidth: 200 }}>
          <label htmlFor="ts-paper">Paper</label>
          <Select id="ts-paper" value={paper} onChange={setPaper} options={papers.map((p) => [p.id, p.name])} />
        </div>
        <Segmented label="File type" value={format} onChange={setFormat} options={[{ value: 'pdf', label: 'PDF' }, { value: 'png', label: 'PNG' }]} />
        <button type="button" className="btn primary" onClick={save} disabled={busy}>
          {busy ? <VscLoading className="spin" /> : <VscFolderOpened />} Save test sheet…
        </button>
      </div>
      {mode === 'off' && <p className="subtle" style={{ marginTop: 6 }}>Colour is off, so A and B are the same. Choose an option above first to compare something.</p>}
    </section>
  );
}

// ------------------------------------------------------------- paper white
function PaperWhite() {
  const sheets = useStore((s) => s.sheets);
  const selection = useStore((s) => s.ui.selection);
  const [src, setSrc] = useState(selection.length ? 'selection' : sheets[0]?.id || '');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const options = [['selection', `Photos selected in the library (${selection.length})`], ...sheets.map((s) => [s.id, `Sheet: ${s.name}`])];

  const run = async () => {
    const ids = src === 'selection' ? selection : (sheets.find((s) => s.id === src)?.items || []).map((i) => i.photoId);
    if (!ids.length) return A.toast('info', src === 'selection' ? 'Select some photos in the library first' : 'That sheet has no photos');
    setBusy(true);
    setResult(await checkPhotos(ids));
    setBusy(false);
  };
  return (
    <section aria-labelledby="pw-h" className="colour-block">
      <h2 id="pw-h" className="doc-h2">Paper-white check</h2>
      <p className="muted">A white wall should print as plain paper. This looks at the background of finished photos and tells you when it would print as a faint grey or tinted tone. It only reads: nothing is changed, and it works for ID photos too.</p>
      <div className="row wrap" style={{ gap: 12, alignItems: 'flex-end' }}>
        <div className="field" style={{ minWidth: 280 }}>
          <label htmlFor="pw-src">Check</label>
          <Select id="pw-src" value={src} onChange={setSrc} options={options} />
        </div>
        <button type="button" className="btn" onClick={run} disabled={busy}>
          {busy ? <VscLoading className="spin" /> : <VscCheck />} Check backgrounds
        </button>
      </div>
      <CheckResults result={result} />
    </section>
  );
}
