import { useEffect, useId, useRef, useState } from 'react';
import { VscAdd, VscCheck, VscChevronDown, VscRemove } from '../icons.jsx';
import { keyLabel } from '../lib/format.js';

export function Toggle({ checked, onChange, label, disabled, id }) {
  return (
    <button type="button" id={id} role="switch" className="toggle" aria-checked={!!checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)} />
  );
}

export function ToggleRow({ checked, onChange, children, help }) {
  const id = useId();
  return (
    <div className="col" style={{ gap: 2 }}>
      <label className="toggle-row" htmlFor={id}>
        <span>{children}</span>
        <Toggle id={id} checked={checked} onChange={onChange} />
      </label>
      {help && <div className="help subtle" style={{ fontSize: 'var(--fs-xs)' }}>{help}</div>}
    </div>
  );
}

export function Checkbox({ checked, onChange, label }) {
  return (
    <button type="button" role="checkbox" className="checkbox" aria-checked={!!checked} aria-label={label} onClick={(e) => { e.stopPropagation(); onChange(!checked, e); }}>
      {checked && <VscCheck />}
    </button>
  );
}

/** Range slider with live value; commits on release (onCommit) and streams onChange. */
export function Slider({ label, value, min = 0, max = 100, step = 1, onChange, onCommit, format = (v) => v, defaultValue, help }) {
  const id = useId();
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div className="field">
      <label className="field-label" htmlFor={id} onDoubleClick={() => defaultValue !== undefined && (onChange(defaultValue), onCommit?.(defaultValue))} title={defaultValue !== undefined ? 'Double-click to reset' : undefined}>
        {label}
        <span className="val">{format(value)}</span>
      </label>
      <input
        id={id}
        className="slider"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        style={{ '--pct': `${pct}%` }}
        onChange={(e) => onChange(Number(e.target.value))}
        onPointerUp={(e) => onCommit?.(Number(e.target.value))}
        onKeyUp={(e) => onCommit?.(Number(e.target.value))}
      />
      {help && <div className="help">{help}</div>}
    </div>
  );
}

export function Segmented({ options, value, onChange, full, label }) {
  return (
    <div className={`segmented${full ? ' full' : ''}`} role="group" aria-label={label}>
      {options.map((o) => (
        <button key={String(o.value)} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)} title={o.title || (typeof o.label === 'string' ? undefined : o.title)} aria-label={o.ariaLabel}>
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Stepper({ value, onChange, min = 1, max = 999, label }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = (v) => {
    const n = Math.min(max, Math.max(min, Math.round(Number(v) || min)));
    setText(String(n));
    if (n !== value) onChange(n);
  };
  return (
    <div className="stepper">
      <button type="button" aria-label={`Fewer ${label || ''}`} onClick={() => commit(value - 1)} disabled={value <= min}>
        <VscRemove />
      </button>
      <input aria-label={label} value={text} inputMode="numeric" onChange={(e) => setText(e.target.value.replace(/\D/g, ''))} onBlur={() => commit(text)} onKeyDown={(e) => e.key === 'Enter' && commit(text)} />
      <button type="button" aria-label={`More ${label || ''}`} onClick={() => commit(value + 1)} disabled={value >= max}>
        <VscAdd />
      </button>
    </div>
  );
}

export function Field({ label, help, children, htmlFor }) {
  return (
    <div className="field">
      {label && <label htmlFor={htmlFor}>{label}</label>}
      {children}
      {help && <div className="help">{help}</div>}
    </div>
  );
}

/** Text input that commits on blur / Enter (keeps typing snappy, avoids a write per key). */
export function TextInput({ value, onCommit, placeholder, id, type = 'text', icon, autoFocus, className = '', ...rest }) {
  const [v, setV] = useState(value ?? '');
  useEffect(() => setV(value ?? ''), [value]);
  const input = (
    <input
      id={id}
      type={type}
      className={`input ${className}`}
      value={v}
      placeholder={placeholder}
      autoFocus={autoFocus}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => v !== (value ?? '') && onCommit(v)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') {
          setV(value ?? '');
          e.currentTarget.blur();
        }
      }}
      {...rest}
    />
  );
  if (!icon) return input;
  return (
    <div className="input-icon">
      {icon}
      {input}
    </div>
  );
}

export function Select({ value, onChange, options, id, groups, ariaLabel }) {
  return (
    <select id={id} className="select" value={value ?? ''} aria-label={ariaLabel} onChange={(e) => onChange(e.target.value)}>
      {groups
        ? Object.entries(groups).map(([g, opts]) => (
            <optgroup key={g} label={g}>
              {opts.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </optgroup>
          ))
        : options.map(([v, l]) => (
            <option key={String(v)} value={v}>
              {l}
            </option>
          ))}
    </select>
  );
}

export function Kbd({ keys }) {
  const parts = keyLabel(keys);
  if (!parts.length) return null;
  return (
    <span className="kbd" aria-label={parts.join(' ')}>
      {parts.map((k, i) => (
        <kbd key={i}>{k}</kbd>
      ))}
    </span>
  );
}

export function Progress({ value, cyan, indeterminate, label }) {
  return (
    <div className={`progress${cyan ? ' cyan' : ''}${indeterminate ? ' indeterminate' : ''}`} role="progressbar" aria-label={label} aria-valuenow={indeterminate ? undefined : Math.round(value)} aria-valuemin={0} aria-valuemax={100}>
      <i style={{ width: `${Math.max(0, Math.min(100, value || 0))}%` }} />
    </div>
  );
}

/** Collapsible section header used in side bars and the properties panel. */
export function Section({ id, title, children, actions, defaultOpen = true, collapsed, onToggle, count }) {
  const [openLocal, setOpenLocal] = useState(defaultOpen);
  const open = collapsed === undefined ? openLocal : !collapsed;
  const toggle = () => (onToggle ? onToggle(!open) : setOpenLocal(!open));
  return (
    <section className="sb-section" aria-labelledby={id}>
      <div className={`sb-section-head${open ? '' : ' collapsed'}`} role="button" tabIndex={0} id={id} aria-expanded={open} onClick={toggle} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle())}>
        <VscChevronDown className="chev" />
        <span className="ellipsis">{title}</span>
        {count != null && <span className="count-badge" style={{ marginLeft: 6 }}>{count}</span>}
        {actions && (
          <span className="actions" onClick={(e) => e.stopPropagation()}>
            {actions}
          </span>
        )}
      </div>
      {open && children}
    </section>
  );
}

export function IconButton({ icon, label, onClick, active, disabled, className = '', keys, ...rest }) {
  return (
    <button type="button" className={`icon-btn ${active ? 'on' : ''} ${className}`} aria-label={label} title={keys ? `${label} (${keyLabel(keys).join('+')})` : label} aria-pressed={active === undefined ? undefined : !!active} onClick={onClick} disabled={disabled} {...rest}>
      {icon}
    </button>
  );
}

export function Badge({ tone = '', children, icon, title }) {
  return (
    <span className={`badge ${tone}`} title={title}>
      {icon}
      {children}
    </span>
  );
}

export function ColorField({ value, onChange, label = 'Custom colour' }) {
  const [hex, setHex] = useState(value || '#ffffff');
  const ref = useRef(null);
  useEffect(() => setHex(value || '#ffffff'), [value]);
  const valid = /^#[0-9a-f]{6}$/i.test(hex);
  return (
    <div className="color-row">
      <input ref={ref} type="color" className="color-input" aria-label={label} value={valid ? hex : '#ffffff'} onChange={(e) => { setHex(e.target.value); onChange(e.target.value.toUpperCase()); }} />
      <input
        className="input mono"
        aria-label={`${label} hex value`}
        value={hex}
        maxLength={7}
        onChange={(e) => setHex(e.target.value.startsWith('#') ? e.target.value : '#' + e.target.value)}
        onBlur={() => (valid ? onChange(hex.toUpperCase()) : setHex(value))}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        style={{ width: 90 }}
      />
    </div>
  );
}

export function DropdownButton({ label, icon, onClick, className = 'btn' }) {
  return (
    <button type="button" className={className} onClick={onClick} aria-haspopup="menu">
      {icon}
      {label}
      <VscChevronDown />
    </button>
  );
}
