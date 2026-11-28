import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { closeMenu, dismissToast, openTab } from '../actions.js';
import { COMMANDS, runCommand } from '../commands.js';
import { Kbd } from '../components/controls.jsx';
import { IcSheet, VscCheck, VscClose, VscError, VscFileMedia, VscFolder, VscInfo, VscPassFilled, VscWarning } from '../icons.jsx';
import { fuzzy, highlight } from '../lib/format.js';
import { getState, setOverlay, setUi, useStore } from '../store.js';

// ------------------------------------------------------------------- menu
export function ContextMenu() {
  const menu = useStore((s) => s.overlay.menu);
  if (!menu) return null;
  return <MenuPopup key={`${menu.x},${menu.y}`} menu={menu} />;
}

function MenuPopup({ menu }) {
  const ref = useRef(null);
  const [pos, setPos] = useState({ left: menu.x, top: menu.y, visibility: 'hidden' });
  const [active, setActive] = useState(-1);
  const items = menu.items.filter(Boolean);
  const actionable = items.map((it, i) => (it !== 'sep' && !it.header && !it.disabled ? i : -1)).filter((i) => i >= 0);

  useLayoutEffect(() => {
    const el = ref.current;
    const r = el.getBoundingClientRect();
    let left = menu.x;
    let top = menu.placement === 'right-end' || menu.placement === 'up' ? menu.y - r.height : menu.y;
    left = Math.max(4, Math.min(left, window.innerWidth - r.width - 4));
    top = Math.max(4, Math.min(top, window.innerHeight - r.height - 4));
    setPos({ left, top });
    el.focus();
  }, [menu]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeMenu();
        menu.returnFocus?.focus?.();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [menu]);

  const fire = (it) => {
    if (!it || it === 'sep' || it.disabled || it.header) return;
    closeMenu();
    if (it.command) runCommand(it.command);
    else it.run?.();
  };

  const onKeyDown = (e) => {
    const cur = actionable.indexOf(active);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(actionable[(cur + 1) % actionable.length]);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(actionable[(cur - 1 + actionable.length) % actionable.length]);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fire(items[active]);
    } else if (menu.onNav && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      menu.onNav(e.key === 'ArrowLeft' ? -1 : 1);
    }
  };

  return (
    <>
      <div className="overlay-backdrop" onMouseDown={closeMenu} onContextMenu={(e) => (e.preventDefault(), closeMenu())} />
      <div ref={ref} className="menu" role="menu" tabIndex={-1} style={{ ...pos, minWidth: menu.minWidth }} onKeyDown={onKeyDown} aria-label={menu.label}>
        {items.map((it, i) => {
          if (it === 'sep') return <div key={i} className="menu-sep" role="separator" />;
          if (it.header) return <div key={i} className="menu-head">{it.header}</div>;
          return (
            <button
              key={i}
              type="button"
              role={it.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
              aria-checked={it.checked}
              className={`menu-item${i === active ? ' active' : ''}${it.danger ? ' danger' : ''}`}
              disabled={it.disabled}
              onMouseEnter={() => setActive(i)}
              onClick={() => fire(it)}
              tabIndex={-1}
            >
              <span className="mi-icon">{it.checked ? <VscCheck /> : it.icon}</span>
              <span className="mi-label">{it.label}</span>
              {(it.keys || (it.command && COMMANDS.find((c) => c.id === it.command)?.keys)) && <span className="mi-keys"><Kbd keys={it.keys || COMMANDS.find((c) => c.id === it.command)?.keys} /></span>}
            </button>
          );
        })}
      </div>
    </>
  );
}

// ----------------------------------------------------------------- dialog
export function Dialog() {
  const d = useStore((s) => s.overlay.dialog);
  const btn = useRef(null);
  useEffect(() => {
    if (d) setTimeout(() => btn.current?.focus(), 0);
  }, [d]);
  if (!d) return null;
  const done = (v) => {
    setOverlay({ dialog: null });
    d.resolve(v);
  };
  return (
    <>
      <div className="overlay-backdrop dim" onMouseDown={() => done(false)} />
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dlg-t" aria-describedby="dlg-m" onKeyDown={(e) => e.key === 'Escape' && done(false)}>
        <h2 id="dlg-t">{d.title}</h2>
        <p id="dlg-m">{d.message}</p>
        <div className="actions">
          <button type="button" className="btn" onClick={() => done(false)}>
            Cancel
          </button>
          <button type="button" ref={btn} className={`btn ${d.danger ? 'danger' : 'primary'}`} onClick={() => done(true)} style={d.danger ? { borderColor: 'rgba(248,113,113,.45)' } : undefined}>
            {d.confirm}
          </button>
        </div>
      </div>
    </>
  );
}

// ----------------------------------------------------------------- toasts
const TOAST_ICON = { info: <VscInfo />, warn: <VscWarning />, error: <VscError />, success: <VscPassFilled /> };
export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" role="region" aria-live="polite" aria-label="Notifications">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.level}`} role={t.level === 'error' ? 'alert' : 'status'}>
          <span className="t-icon">{TOAST_ICON[t.level] || TOAST_ICON.info}</span>
          <div className="t-body">
            {t.message}
            {t.actions && (
              <div className="t-actions">
                {t.actions.map((a) => (
                  <button key={a.label} type="button" className="btn sm" onClick={() => (dismissToast(t.id), a.run())}>
                    {a.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button type="button" className="icon-btn" aria-label="Dismiss notification" onClick={() => dismissToast(t.id)}>
            <VscClose />
          </button>
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------- palette & quick input
const recent = [];
function rememberCommand(id) {
  const i = recent.indexOf(id);
  if (i >= 0) recent.splice(i, 1);
  recent.unshift(id);
  recent.length = Math.min(recent.length, 8);
}

export function CommandPalette() {
  const pal = useStore((s) => s.overlay.palette);
  const quick = useStore((s) => s.overlay.quick);
  if (quick) return <QuickInput key="q" quick={quick} />;
  if (!pal) return null;
  return <Palette key="p" initial={pal.mode} />;
}

function Palette({ initial }) {
  const [text, setText] = useState(initial);
  const [active, setActive] = useState(0);
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const photos = useStore((s) => s.photos);
  const photoIds = useStore((s) => s.photoIds);
  const sheets = useStore((s) => s.sheets);
  const folders = useStore((s) => s.folders);
  const isCmd = text.startsWith('>');
  const q = (isCmd ? text.slice(1) : text).trim();

  const results = useMemo(() => {
    if (isCmd) {
      const list = COMMANDS.map((c) => {
        const label = `${c.category}: ${c.title}`;
        const m = fuzzy(q, label);
        return m && { kind: 'cmd', c, label, m, score: m.score + (q ? 0 : 100 - Math.max(0, recent.indexOf(c.id)) * (recent.includes(c.id) ? 1 : 0)) };
      }).filter(Boolean);
      if (!q) {
        const rec = recent.map((id) => list.find((r) => r.c.id === id)).filter(Boolean);
        const rest = list.filter((r) => !recent.includes(r.c.id)).sort((a, b) => a.label.localeCompare(b.label));
        return [...rec.map((r) => ({ ...r, group: 'recently used' })), ...rest];
      }
      return list.sort((a, b) => b.score - a.score).slice(0, 60);
    }
    const out = [];
    for (const id of photoIds) {
      const p = photos[id];
      const label = p.customer ? `${p.customer} - ${p.name}` : p.name;
      const m = fuzzy(q, label);
      if (m) out.push({ kind: 'photo', p, label, m, score: m.score });
    }
    for (const s of sheets) {
      const m = fuzzy(q, s.name);
      if (m) out.push({ kind: 'sheet', s, label: s.name, m, score: m.score });
    }
    for (const f of folders) {
      const m = fuzzy(q, f.name);
      if (m) out.push({ kind: 'folder', f, label: f.name, m, score: m.score - 5 });
    }
    return (q ? out.sort((a, b) => b.score - a.score) : out).slice(0, 80);
  }, [isCmd, q, photos, photoIds, sheets, folders]);

  useEffect(() => setActive(0), [text]);
  useEffect(() => {
    listRef.current?.querySelector('.palette-item.active')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const close = () => setOverlay({ palette: null });
  const pick = (r) => {
    if (!r) return;
    close();
    if (r.kind === 'cmd') {
      rememberCommand(r.c.id);
      runCommand(r.c.id);
    } else if (r.kind === 'photo') openTab({ type: 'photo', ref: r.p.id }, { pinned: true });
    else if (r.kind === 'sheet') openTab({ type: 'sheet', ref: r.s.id }, { pinned: true });
    else if (r.kind === 'folder') setUi({ view: 'explorer', sidebar: true, folderId: r.f.id });
  };

  return (
    <>
      <div className="overlay-backdrop" onMouseDown={close} />
      <div className="palette" role="dialog" aria-label="Command palette">
        <div className="palette-input">
          <input
            ref={inputRef}
            autoFocus
            className="input"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={`pi-${active}`}
            placeholder={isCmd ? 'Type a command' : 'Search photos, customers, sheets and folders - type > for commands'}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') close();
              else if (e.key === 'ArrowDown') (e.preventDefault(), setActive((a) => Math.min(results.length - 1, a + 1)));
              else if (e.key === 'ArrowUp') (e.preventDefault(), setActive((a) => Math.max(0, a - 1)));
              else if (e.key === 'Enter') pick(results[active]);
            }}
          />
        </div>
        <div className="palette-list" id="palette-list" role="listbox" ref={listRef}>
          {results.length === 0 && <div className="palette-hint">{isCmd ? 'No matching commands' : 'No matching photos or sheets'}</div>}
          {results.map((r, i) => {
            const prevGroup = results[i - 1]?.group;
            return (
              <div key={(r.c?.id || r.p?.id || r.s?.id || r.f?.id) + r.kind}>
                {r.group && r.group !== prevGroup && <div className="palette-group">{r.group}</div>}
                {!r.group && prevGroup && <div className="palette-group">other commands</div>}
                <div id={`pi-${i}`} role="option" aria-selected={i === active} className={`palette-item${i === active ? ' active' : ''}`} onMouseMove={() => setActive(i)} onMouseDown={(e) => (e.preventDefault(), pick(r))}>
                  {r.kind === 'photo' && (r.p.urls.thumb ? <img className="pi-thumb" src={r.p.urls.thumb} alt="" /> : <VscFileMedia className="pi-icon" />)}
                  {r.kind === 'sheet' && <IcSheet className="pi-icon" />}
                  {r.kind === 'folder' && <VscFolder className="pi-icon" />}
                  <span className="ellipsis">
                    {highlight(r.label, r.m.hits).map((part, j) => (typeof part === 'string' ? part : <mark key={j}>{part.m}</mark>))}
                  </span>
                  {r.kind === 'photo' && <span className="pi-desc">{r.p.status === 'done' ? r.p.edit.specId : r.p.status}</span>}
                  {r.kind === 'sheet' && <span className="pi-desc">{r.s.paperId} · {r.s.items.reduce((a, it) => a + it.copies, 0)} photos</span>}
                  {r.kind === 'cmd' && r.c.keys && <Kbd keys={r.c.keys} />}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}

function QuickInput({ quick }) {
  const [text, setText] = useState(quick.value || '');
  const [active, setActive] = useState(0);
  const error = quick.kind === 'input' && quick.validate ? quick.validate(text) : null;
  const items = quick.kind === 'pick' ? quick.items.filter((it) => fuzzy(text, it.label + ' ' + (it.description || ''))) : [];
  const done = (v) => {
    setOverlay({ quick: null });
    quick.resolve(v);
  };
  return (
    <>
      <div className="overlay-backdrop" onMouseDown={() => done(null)} />
      <div className="palette" role="dialog" aria-label={quick.title}>
        {quick.title && <div className="palette-group" style={{ paddingTop: 8 }}>{quick.title}</div>}
        <div className="palette-input">
          <input
            autoFocus
            className="input"
            placeholder={quick.placeholder}
            value={text}
            aria-invalid={!!error}
            onFocus={(e) => e.target.select()}
            onChange={(e) => (setText(e.target.value), setActive(0))}
            onKeyDown={(e) => {
              if (e.key === 'Escape') done(null);
              else if (quick.kind === 'pick' && e.key === 'ArrowDown') (e.preventDefault(), setActive((a) => Math.min(items.length - 1, a + 1)));
              else if (quick.kind === 'pick' && e.key === 'ArrowUp') (e.preventDefault(), setActive((a) => Math.max(0, a - 1)));
              else if (e.key === 'Enter') {
                if (quick.kind === 'input' && !error) done(text);
                if (quick.kind === 'pick' && items[active]) done(items[active]);
              }
            }}
          />
        </div>
        {quick.kind === 'input' && <div className="palette-hint" style={error ? { color: 'var(--danger)' } : undefined}>{error || "Press 'Enter' to confirm or 'Escape' to cancel"}</div>}
        {quick.kind === 'pick' && (
          <div className="palette-list" role="listbox">
            {items.map((it, i) => (
              <div key={it.id} role="option" aria-selected={i === active} className={`palette-item${i === active ? ' active' : ''}`} onMouseMove={() => setActive(i)} onMouseDown={(e) => (e.preventDefault(), done(it))}>
                {it.icon && <span className="pi-icon">{it.icon}</span>}
                <span className="ellipsis">{it.label}</span>
                {it.description && <span className="pi-desc">{it.description}</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

export function DropOverlay({ visible }) {
  if (!visible) return null;
  const folderId = getState().ui.folderId;
  const folder = getState().folders.find((f) => f.id === folderId);
  return (
    <div className="drop-overlay" aria-hidden="true">
      <div className="drop-box">
        <VscFileMedia />
        <h2>Drop photos to import</h2>
        <div className="muted">{folder ? `Into "${folder.name}"` : 'Into the library'} - backgrounds are removed automatically</div>
      </div>
    </div>
  );
}
