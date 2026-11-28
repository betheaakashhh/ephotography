// Bottom panel: Output log, Queue and Problems (VS Code's terminal area).
import { useEffect, useMemo, useRef, useState } from 'react';
import { openTab } from '../actions.js';
import { IconButton, Progress } from '../components/controls.jsx';
import { VscChevronDown, VscChromeClose, VscClearAll, VscError, VscFilter, VscWarning } from '../icons.jsx';
import { clock, ms } from '../lib/format.js';
import { setUi, useStore } from '../store.js';

export function Panel({ height }) {
  const tab = useStore((s) => s.ui.panelTab);
  const logs = useStore((s) => s.logs);
  const jobs = useStore((s) => s.jobs);
  const photos = useStore((s) => s.photos);
  const photoIds = useStore((s) => s.photoIds);
  const [filter, setFilter] = useState('');
  const [cleared, setCleared] = useState(0);

  const problems = useMemo(() => {
    const out = [];
    for (const j of jobs) for (const it of j.items || []) if (it.status === 'error') out.push({ level: 'error', photoId: it.photoId, name: it.name, message: it.error || 'Processing failed' });
    for (const id of photoIds) {
      const p = photos[id];
      if (p.status === 'error') out.push({ level: 'error', photoId: id, name: p.name, message: p.error || 'Processing failed' });
      for (const w of p.result?.warnings || []) out.push({ level: 'warn', photoId: id, name: p.name, message: w.message || w.code });
    }
    const seen = new Set();
    return out.filter((p) => {
      const k = p.photoId + p.message;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }, [jobs, photos, photoIds]);
  const active = jobs.filter((j) => ['queued', 'running', 'paused'].includes(j.status));

  const tabs = [
    { id: 'output', label: 'Output' },
    { id: 'queue', label: 'Queue', count: active.reduce((a, j) => a + j.total - j.done - j.failed, 0) || null },
    { id: 'problems', label: 'Problems', count: problems.length || null },
  ];

  return (
    <section className="panel" style={{ height }} aria-label="Panel">
      <div className="panel-head" role="tablist">
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={`panel-tab${tab === t.id ? ' active' : ''}`} onClick={() => setUi({ panelTab: t.id })}>
            {t.label}
            {t.count != null && <span className="count-badge">{t.count}</span>}
          </button>
        ))}
        <span className="grow" />
        {tab === 'output' && (
          <>
            <div className="input-icon" style={{ width: 200, marginRight: 6 }}>
              <VscFilter />
              <input className="input" style={{ height: 22 }} placeholder="Filter" aria-label="Filter output" value={filter} onChange={(e) => setFilter(e.target.value)} />
            </div>
            <IconButton icon={<VscClearAll />} label="Clear output" onClick={() => setCleared(logs.length)} />
          </>
        )}
        <IconButton icon={<VscChevronDown />} label="Hide panel" onClick={() => setUi({ panel: false })} />
        <IconButton icon={<VscChromeClose />} label="Close panel" onClick={() => setUi({ panel: false })} />
      </div>
      <div className="panel-body" role="tabpanel">
        {tab === 'output' && <OutputLog logs={logs.slice(cleared)} filter={filter} />}
        {tab === 'queue' && <QueueTable jobs={jobs} />}
        {tab === 'problems' && <Problems items={problems} />}
      </div>
    </section>
  );
}

function OutputLog({ logs, filter }) {
  const ref = useRef(null);
  const stick = useRef(true);
  const shown = filter ? logs.filter((l) => (l.message + l.source).toLowerCase().includes(filter.toLowerCase())) : logs;
  useEffect(() => {
    const el = ref.current?.parentElement;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown.length]);
  return (
    <div
      ref={ref}
      style={{ padding: '4px 0' }}
      onWheel={(e) => {
        const el = e.currentTarget.parentElement;
        stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
      }}
    >
      {shown.map((l, i) => (
        <div key={i} className={`log-line ${l.level}`}>
          <span className="t">{clock(l.t)}</span>
          <span className="src">[{l.source}]</span>
          <span className="msg">{l.message}</span>
        </div>
      ))}
      {!shown.length && <div className="sb-empty">No output yet.</div>}
    </div>
  );
}

function QueueTable({ jobs }) {
  const items = jobs.flatMap((j) => (j.items || []).map((it) => ({ ...it, job: j })));
  if (!items.length) return <div className="sb-empty">The queue is empty. Imported photos are processed here one after another.</div>;
  return (
    <table className="data-table">
      <thead>
        <tr>
          <th style={{ width: 28 }} aria-label="Status" />
          <th>Photo</th>
          <th>Job</th>
          <th style={{ width: 160 }}>Progress</th>
          <th style={{ width: 80, textAlign: 'right' }}>Time</th>
        </tr>
      </thead>
      <tbody>
        {items.slice(0, 400).map((it) => (
          <tr key={it.id} onDoubleClick={() => openTab({ type: 'photo', ref: it.photoId }, { pinned: true })}>
            <td>
              <span className={`status-dot ${it.status === 'running' ? 'processing' : it.status}`} />
            </td>
            <td className="ellipsis">{it.name}</td>
            <td className="ellipsis subtle">{it.job.name}</td>
            <td>{it.status === 'running' ? <Progress value={it.progress} cyan label={`Processing ${it.name}`} /> : <span className="subtle">{it.status === 'error' ? it.error : it.status}</span>}</td>
            <td className="subtle" style={{ textAlign: 'right' }}>{ms(it.ms)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Problems({ items }) {
  if (!items.length) return <div className="sb-empty">No problems have been detected in the library.</div>;
  return (
    <div style={{ padding: '4px 0' }}>
      {items.map((p, i) => (
        <div key={i} className="tree-row" style={{ paddingLeft: 16 }} role="button" tabIndex={0} onClick={() => openTab({ type: 'photo', ref: p.photoId }, { pinned: true })} onKeyDown={(e) => e.key === 'Enter' && openTab({ type: 'photo', ref: p.photoId }, { pinned: true })}>
          {p.level === 'error' ? <VscError style={{ color: 'var(--danger)', flex: '0 0 auto' }} /> : <VscWarning style={{ color: 'var(--warning)', flex: '0 0 auto' }} />}
          <span className="label">{p.message}</span>
          <span className="subtle" style={{ fontSize: 'var(--fs-xs)', flex: '0 0 auto' }}>{p.name}</span>
        </div>
      ))}
    </div>
  );
}

