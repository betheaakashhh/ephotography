// VS Code-style Settings editor generated from shared/settings-schema.js.
import { useMemo, useRef, useState } from 'react';
import { SETTINGS_CATEGORIES, SETTINGS_SCHEMA } from '../../../shared/settings-schema.js';
import * as A from '../actions.js';
import { invoke } from '../api.js';
import { Badge, Checkbox, ColorField, IconButton, Select, TextInput, ToggleRow } from '../components/controls.jsx';
import { VscAdd, VscDiscard, VscFolderOpened, VscKey, VscSearch, VscTrash } from '../icons.jsx';
import { setState, useStore } from '../store.js';

const DEFAULTS = Object.fromEntries(SETTINGS_SCHEMA.map((s) => [s.key, s.default]));

export function SettingsEditor() {
  const settings = useStore((s) => s.settings);
  const query = useStore((s) => s.settingsQuery || '');
  const models = useStore((s) => s.models);
  const specs = useStore((s) => s.specs);
  const papers = useStore((s) => s.papers);
  const printers = useStore((s) => s.printers);
  const libraryRoot = useStore((s) => s.libraryRoot);
  const [cat, setCat] = useState(null);
  const listRef = useRef(null);
  const setQuery = (v) => setState({ settingsQuery: v });

  const optionsFor = (s) => {
    if (s.options) return s.options;
    if (s.optionsFrom === 'models') return [...models.map((m) => [m.id, `${m.name}${m.installed ? '' : ' (not downloaded)'}`]), ['classic', 'Classic (no AI model)']];
    if (s.optionsFrom === 'specs') return specs.map((x) => [x.id, `${x.name} - ${x.widthMm}×${x.heightMm} mm`]);
    if (s.optionsFrom === 'papers') return papers.map((p) => [p.id, p.name]);
    if (s.optionsFrom === 'printers') return [['', 'System default'], ...printers.map((p) => [p.name, p.displayName || p.name])];
    return [];
  };

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const modified = q === '@modified';
    return SETTINGS_SCHEMA.filter((s) => {
      if (s.hidden) return false;
      if (s.when && !Object.entries(s.when).every(([k, v]) => settings[k] === v)) return false;
      if (modified) return JSON.stringify(settings[s.key]) !== JSON.stringify(DEFAULTS[s.key]);
      if (!q) return true;
      return (s.key + ' ' + s.title + ' ' + (s.description || '') + ' ' + s.category).toLowerCase().includes(q);
    });
  }, [query, settings]);

  const counts = useMemo(() => Object.fromEntries(SETTINGS_CATEGORIES.map((c) => [c, visible.filter((s) => s.category === c).length])), [visible]);
  const shownCats = SETTINGS_CATEGORIES.filter((c) => counts[c] > 0);

  const jump = (c) => {
    setCat(c);
    listRef.current?.querySelector(`[data-cat="${c}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };

  return (
    <div className="settings-editor">
      <div className="settings-search">
        <div className="input-icon">
          <VscSearch />
          <input className="input lg" autoFocus placeholder="Search settings" aria-label="Search settings" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <span className="subtle settings-count">{visible.length} setting{visible.length === 1 ? '' : 's'}</span>
        <button type="button" className="btn sm ghost" onClick={() => setQuery(query === '@modified' ? '' : '@modified')} aria-pressed={query === '@modified'}>
          Modified only
        </button>
      </div>
      <div className="settings-body">
        <nav className="settings-toc" aria-label="Setting categories">
          {shownCats.map((c) => (
            <button key={c} type="button" className={cat === c ? 'on' : ''} onClick={() => jump(c)}>
              {c}
              <span className="subtle">{counts[c]}</span>
            </button>
          ))}
          {!query && (
            <button type="button" className={cat === 'Photo sizes' ? 'on' : ''} onClick={() => jump('Photo sizes')}>
              Photo sizes
            </button>
          )}
        </nav>
        <div className="settings-list" ref={listRef}>
          {shownCats.map((c) => (
            <section key={c} data-cat={c} aria-labelledby={`cat-${c}`}>
              <h2 id={`cat-${c}`} className="settings-cat">{c}</h2>
              {visible
                .filter((s) => s.category === c)
                .map((s) => (
                  <SettingRow key={s.key} s={s} value={settings[s.key]} options={optionsFor(s)} libraryRoot={libraryRoot} />
                ))}
            </section>
          ))}
          {!query && <SpecManager />}
          {!visible.length && <div className="empty-state" style={{ height: 'auto' }}><p>No settings found for “{query}”.</p></div>}
        </div>
      </div>
    </div>
  );
}

function SettingRow({ s, value, options, libraryRoot }) {
  const modified = JSON.stringify(value) !== JSON.stringify(DEFAULTS[s.key]);
  const id = `set-${s.key}`;
  const set = (v) => A.setSetting(s.key, v);
  const [prefix, ...rest] = s.key.split('.');
  let control;
  switch (s.type) {
    case 'boolean':
      control = (
        <label className="set-bool" htmlFor={id}>
          <Checkbox checked={!!value} onChange={set} label={s.title} />
          <span>{s.description || s.title}</span>
        </label>
      );
      break;
    case 'enum':
      control = (
        <div style={{ maxWidth: 420 }}>
          <Select id={id} value={value} onChange={(v) => set(typeof DEFAULTS[s.key] === 'number' ? Number(v) : v)} options={options} />
        </div>
      );
      break;
    case 'number':
      control = <TextInput id={id} type="number" className="num" value={String(value ?? '')} min={s.min} max={s.max} step={s.step} onCommit={(v) => set(Math.min(s.max ?? Infinity, Math.max(s.min ?? -Infinity, Number(v))))} style={{ width: 120 }} />;
      break;
    case 'color':
      control = <ColorField value={value} onChange={set} label={s.title} />;
      break;
    case 'path':
      control = (
        <div className="row" style={{ maxWidth: 560 }}>
          <TextInput id={id} value={value} placeholder={s.key === 'library.location' ? libraryRoot : 'Not set'} onCommit={set} />
          <button
            type="button"
            className="btn"
            onClick={async () => {
              const p = await invoke('dialog.pickFolder', s.title);
              if (p) set(p);
            }}
          >
            <VscFolderOpened /> Browse…
          </button>
        </div>
      );
      break;
    case 'secret':
      control = <SecretInput id={id} value={value} onSave={set} />;
      break;
    case 'text':
      control = <textarea id={id} className="textarea" style={{ maxWidth: 560 }} defaultValue={value} onBlur={(e) => e.target.value !== value && set(e.target.value)} />;
      break;
    default:
      control = (
        <div style={{ maxWidth: 560 }}>
          <TextInput id={id} value={value} placeholder={s.placeholder} onCommit={set} />
        </div>
      );
  }
  return (
    <div className={`set-row${modified ? ' modified' : ''}`}>
      <div className="set-title">
        <label htmlFor={s.type === 'boolean' ? undefined : id}>
          <span className="subtle">{cap(prefix)}{rest.length > 1 ? ' › ' + rest.slice(0, -1).map(cap).join(' › ') : ''}: </span>
          <b>{s.title}</b>
        </label>
        {modified && (
          <button type="button" className="set-reset" onClick={() => invoke('settings.reset', s.key).then((v) => A.setSetting(s.key, v ?? DEFAULTS[s.key]))} title="Reset to default">
            <VscDiscard /> Reset
          </button>
        )}
      </div>
      {s.type !== 'boolean' && s.description && <div className="set-desc">{s.description}</div>}
      <div className="set-control">{control}</div>
    </div>
  );
}

function SecretInput({ id, value, onSave }) {
  const [v, setV] = useState('');
  const has = !!value;
  return (
    <div className="row" style={{ maxWidth: 560 }}>
      <div className="input-icon grow">
        <VscKey />
        <input id={id} className="input" type="password" autoComplete="off" placeholder={has ? 'Saved securely - type to replace' : 'Paste secret key'} value={v} onChange={(e) => setV(e.target.value)} />
      </div>
      <button type="button" className="btn" disabled={!v} onClick={() => (onSave(v), setV(''))}>
        Save
      </button>
    </div>
  );
}

function SpecManager() {
  const specs = useStore((s) => s.specs);
  const [form, setForm] = useState(null);
  const custom = specs.filter((s) => s.builtin === false || s.group === 'Custom');
  const save = async () => {
    const w = Number(form.widthMm);
    const h = Number(form.heightMm);
    if (!form.name?.trim() || !(w > 5 && w < 300) || !(h > 5 && h < 300)) return A.toast('error', 'Enter a name and a size between 5 and 300 mm');
    await invoke('specs.save', { id: form.id, name: form.name.trim(), widthMm: w, heightMm: h, headRatio: Number(form.headRatio) / 100, topRatio: Number(form.topRatio) / 100, background: form.background || '#FFFFFF', straighten: true, purpose: form.purpose === 'photo' ? 'photo' : 'id' });
    setForm(null);
    A.toast('success', 'Photo size saved');
  };
  return (
    <section data-cat="Photo sizes" aria-labelledby="cat-sizes">
      <h2 id="cat-sizes" className="settings-cat">Photo sizes</h2>
      <div className="set-row">
        <div className="set-desc">Built-in sizes follow official Indian and international rules. Add your own for school ID cards, office badges or other forms.</div>
        <table className="data-table" style={{ maxWidth: 720, marginTop: 8 }}>
          <thead>
            <tr>
              <th>Name</th>
              <th>Size</th>
              <th>Head</th>
              <th>Background</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {specs.map((s) => (
              <tr key={s.id}>
                <td>
                  {s.name} <span className="subtle">{s.group}</span> {s.purpose === 'photo' && <Badge tone="cyan" title="A regular photo: the print colour settings can apply">Regular photo</Badge>}
                </td>
                <td className="mono">
                  {s.widthMm}×{s.heightMm} mm
                </td>
                <td className="mono">{Math.round(s.headRatio * 100)}%</td>
                <td>
                  <span className="row" style={{ gap: 6 }}>
                    <i className="dot-swatch" style={{ background: s.background || '#fff' }} />
                    <span className="mono subtle">{s.background || '#FFFFFF'}</span>
                  </span>
                </td>
                <td style={{ textAlign: 'right' }}>
                  {custom.includes(s) && (
                    <>
                      <IconButton icon={<VscDiscard />} label={`Edit ${s.name}`} onClick={() => setForm({ ...s, headRatio: Math.round(s.headRatio * 100), topRatio: Math.round((s.topRatio ?? 0.08) * 100) })} />
                      <IconButton icon={<VscTrash />} label={`Delete ${s.name}`} onClick={() => invoke('specs.delete', s.id)} />
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {form ? (
          <div className="spec-form">
            <div className="field">
              <label htmlFor="sf-n">Name</label>
              <input id="sf-n" className="input" value={form.name || ''} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. School ID card" />
            </div>
            {[
              ['widthMm', 'Width (mm)'],
              ['heightMm', 'Height (mm)'],
              ['headRatio', 'Head % of height'],
              ['topRatio', 'Space above head %'],
            ].map(([k, l]) => (
              <div key={k} className="field">
                <label htmlFor={`sf-${k}`}>{l}</label>
                <input id={`sf-${k}`} className="input num" type="number" value={form[k] ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
              </div>
            ))}
            <div className="field">
              <label>Background</label>
              <ColorField value={form.background || '#FFFFFF'} onChange={(c) => setForm({ ...form, background: c })} />
            </div>
            <div style={{ gridColumn: '1 / -1' }}>
              <ToggleRow checked={form.purpose === 'photo'} onChange={(v) => setForm({ ...form, purpose: v ? 'photo' : 'id' })} help="Turn on for a regular photo (a wallet print, a gift photo). Only regular photos can use Print colour. Leave it off for ID, passport and visa photos: those are never colour-adjusted.">
                Regular photo (not an ID or passport photo)
              </ToggleRow>
            </div>
            <div className="row" style={{ alignSelf: 'end' }}>
              <button type="button" className="btn" onClick={() => setForm(null)}>
                Cancel
              </button>
              <button type="button" className="btn primary" onClick={save}>
                Save size
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className="btn" style={{ marginTop: 10 }} onClick={() => setForm({ name: '', widthMm: 30, heightMm: 40, headRatio: 70, topRatio: 8, background: '#FFFFFF' })}>
            <VscAdd /> Add custom size
          </button>
        )}
      </div>
    </section>
  );
}

const cap = (s) => (s === 'ai' ? 'AI' : s === 'ui' ? 'Appearance' : s === 's3' ? 'S3' : s.charAt(0).toUpperCase() + s.slice(1));
