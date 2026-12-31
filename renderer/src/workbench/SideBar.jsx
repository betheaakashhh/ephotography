// Primary side bar views: Library, Queue, Print sheets, Cloud, Models.
import { useEffect, useMemo, useState } from 'react';
import * as A from '../actions.js';
import { invoke } from '../api.js';
import { runCommand } from '../commands.js';
import { Badge, IconButton, Progress, Section, Select, ToggleRow } from '../components/controls.jsx';
import {
  IcAdjust, IcBatch, IcGrid, IcPrint, IcSheet, VscAdd, VscCheck, VscChevronRight, VscClearAll, VscCloud, VscCloudUpload, VscCollapseAll,
  VscDebugPause, VscDebugRestart, VscDebugStart, VscDebugStop, VscDesktopDownload, VscEdit, VscError, VscFileMedia, VscFilter,
  VscFolder, VscFolderLibrary, VscFolderOpened, VscLinkExternal, VscLoading, VscNewFolder, VscRefresh, VscSearch, VscSparkle, VscSync,
  VscQuestion, VscTrash, VscWand, VscWarning,
} from '../icons.jsx';
import { ago, bytes, ms, rupees, stripExt } from '../lib/format.js';
import { getState, setUi, useStore } from '../store.js';

export function SideBar({ width }) {
  const view = useStore((s) => s.ui.view);
  return (
    <aside className="sidebar" style={{ width }} aria-label="Side bar">
      {view === 'explorer' && <ExplorerView />}
      {view === 'batch' && <BatchView />}
      {view === 'print' && <PrintView />}
      {view === 'cloud' && <CloudView />}
      {view === 'models' && <ModelsView />}
    </aside>
  );
}

function Header({ title, children }) {
  return (
    <div className="sb-header">
      <h2 style={{ font: 'inherit', margin: 0 }}>{title}</h2>
      <div className="actions">{children}</div>
    </div>
  );
}

function useCollapsed(key) {
  const collapsed = useStore((s) => !!s.ui.collapsed[key]);
  return [collapsed, (open) => setUi((ui) => ({ collapsed: { ...ui.collapsed, [key]: !open } }))];
}

// ================================================================ Library
const STATUS_LABEL = { new: 'Not processed', queued: 'Queued', processing: 'Removing background…', done: 'Ready', error: 'Failed' };

function ExplorerView() {
  const folders = useStore((s) => s.folders);
  const photos = useStore((s) => s.photos);
  const photoIds = useStore((s) => s.photoIds);
  const folderId = useStore((s) => s.ui.folderId);
  const selection = useStore((s) => s.ui.selection);
  const activeTab = useStore((s) => s.ui.active);
  const specs = useStore((s) => s.specs);
  const [filter, setFilter] = useState('');
  const [dropTarget, setDropTarget] = useState(null);
  const [fCollapsed, setFOpen] = useCollapsed('folders');
  const [pCollapsed, setPOpen] = useCollapsed('photos');

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return photoIds.filter((id) => {
      const p = photos[id];
      if (folderId !== undefined && p.folderId !== folderId) return false;
      return !q || (p.name + ' ' + p.customer + ' ' + p.phone).toLowerCase().includes(q);
    });
  }, [photoIds, photos, folderId, filter]);

  const folder = folders.find((f) => f.id === folderId);
  const unfiled = photoIds.filter((id) => !photos[id].folderId).length;
  const specShort = (id) => {
    const s = specs.find((x) => x.id === id);
    return s ? `${s.widthMm}×${s.heightMm}` : '';
  };

  const onDrop = (e, targetId) => {
    e.preventDefault();
    setDropTarget(null);
    const ids = JSON.parse(e.dataTransfer.getData('application/x-ephoto-photos') || '[]');
    if (ids.length) A.movePhotos(ids, targetId);
  };
  const dropProps = (targetId) => ({
    onDragOver: (e) => {
      if (e.dataTransfer.types.includes('application/x-ephoto-photos')) {
        e.preventDefault();
        setDropTarget(targetId ?? 'root');
      }
    },
    onDragLeave: () => setDropTarget(null),
    onDrop: (e) => onDrop(e, targetId),
  });

  const folderMenu = (e, f) =>
    A.openMenu(e, [
      { label: 'Open in Gallery', icon: <IcGrid />, run: () => A.openTab({ type: 'gallery', ref: f.id }, { pinned: true }) },
      { label: 'Import Photos Here…', icon: <VscAdd />, run: async () => (setUi({ folderId: f.id }), A.importPaths(await invoke('dialog.importImages', false), f.id)) },
      { label: 'Remove Background of All', icon: <VscWand />, run: () => A.processPhotos(getState().photoIds.filter((id) => getState().photos[id].folderId === f.id && getState().photos[id].status !== 'done'), { name: f.name }) },
      { label: 'New Print Sheet with All', icon: <IcSheet />, run: () => A.newSheet(getState().photoIds.filter((id) => getState().photos[id].folderId === f.id && getState().photos[id].status === 'done')) },
      'sep',
      { label: 'Available in Cloud', icon: <VscCloud />, checked: f.cloud, run: () => A.setFolderCloud(f, !f.cloud) },
      'sep',
      { label: 'Rename…', icon: <VscEdit />, keys: 'F2', run: () => A.renameFolder(f) },
      { label: 'Delete Folder', icon: <VscTrash />, danger: true, run: () => A.deleteFolder(f) },
    ]);

  const photoMenu = (e, p) => {
    if (!selection.includes(p.id)) A.select(p.id);
    const ids = selection.includes(p.id) ? selection : [p.id];
    const many = ids.length > 1;
    A.openMenu(e, [
      { label: many ? `${ids.length} photos selected` : 'Open', icon: <VscFileMedia />, disabled: many, run: () => A.openTab({ type: 'photo', ref: p.id }, { pinned: true }) },
      'sep',
      { label: 'Edit Image…', icon: <IcAdjust />, keys: 'Mod+I', disabled: many, run: () => A.openImageEditor(p.id) },
      { label: p.status === 'done' && !many ? 'Re-process (remove background again)' : 'Remove Background', icon: <VscWand />, keys: 'Mod+Enter', run: () => A.processPhotos(ids) },
      { label: `New Print Sheet${many ? ` (${ids.length})` : ''}`, icon: <IcSheet />, keys: 'Mod+N', run: () => A.newSheet(ids) },
      {
        label: 'Move to Folder…',
        icon: <VscFolder />,
        run: async () => {
          const pick = await A.quickPick({ title: 'Move to folder', placeholder: 'Select destination folder', items: [{ id: '__none', label: 'No folder (All photos)' }, ...getState().folders.map((f) => ({ id: f.id, label: f.name, icon: <VscFolder /> })), { id: '__new', label: 'New folder…', icon: <VscNewFolder /> }] });
          if (!pick) return;
          if (pick.id === '__new') {
            const f = await A.newFolder();
            if (f) A.movePhotos(ids, f.id);
          } else A.movePhotos(ids, pick.id === '__none' ? null : pick.id);
        },
      },
      { label: 'Available in Cloud', icon: <VscCloud />, checked: !many ? p.cloud : undefined, run: () => A.setPhotosCloud(ids, many ? true : !p.cloud) },
      'sep',
      { label: 'Delete', icon: <VscTrash />, keys: 'Delete', danger: true, run: () => A.deletePhotos(ids) },
    ]);
  };

  return (
    <>
      <Header title="Library">
        <IconButton icon={<VscAdd />} label="Import photos" keys="Mod+O" onClick={() => runCommand('photos.import')} />
        <IconButton icon={<VscNewFolder />} label="New folder" keys="Mod+Shift+N" onClick={() => A.newFolder()} />
        <IconButton icon={<IcGrid />} label="Open gallery" onClick={() => A.openTab({ type: 'gallery', ref: folderId ?? 'all' }, { pinned: true })} />
        <IconButton icon={<VscCollapseAll />} label="Collapse sections" onClick={() => setUi((ui) => ({ collapsed: { ...ui.collapsed, folders: true } }))} />
      </Header>
      <div className="sb-body">
        <Section id="sec-folders" title="Folders" collapsed={fCollapsed} onToggle={setFOpen} actions={<IconButton icon={<VscNewFolder />} label="New folder" onClick={() => A.newFolder()} />}>
          <div className="tree" role="tree" aria-label="Folders">
            <div
              role="treeitem"
              aria-selected={folderId === undefined}
              tabIndex={0}
              className={`tree-row${folderId === undefined ? ' selected' : ''}${dropTarget === 'root' ? ' drop-target' : ''}`}
              style={{ paddingLeft: 12 }}
              onClick={() => setUi({ folderId: undefined, selection: [] })}
              onKeyDown={(e) => e.key === 'Enter' && setUi({ folderId: undefined })}
              {...dropProps(null)}
            >
              <VscFolderLibrary className="ticon" style={{ color: 'var(--accent-text)' }} />
              <span className="label">All photos</span>
              <span className="meta">{photoIds.length}</span>
            </div>
            {folders.map((f) => (
              <div
                key={f.id}
                role="treeitem"
                aria-selected={folderId === f.id}
                tabIndex={0}
                className={`tree-row${folderId === f.id ? ' selected' : ''}${dropTarget === f.id ? ' drop-target' : ''}`}
                style={{ paddingLeft: 12 }}
                onClick={() => setUi({ folderId: f.id, selection: [] })}
                onDoubleClick={() => A.openTab({ type: 'gallery', ref: f.id }, { pinned: true })}
                onContextMenu={(e) => folderMenu(e, f)}
                onKeyDown={(e) => (e.key === 'F2' ? A.renameFolder(f) : e.key === 'Enter' ? setUi({ folderId: f.id }) : null)}
                {...dropProps(f.id)}
              >
                {folderId === f.id ? <VscFolderOpened className="ticon folder" /> : <VscFolder className="ticon folder" />}
                <span className="label">{f.name}</span>
                {f.cloud && <VscCloud className="cloud-mark" aria-label="Available in cloud" />}
                <span className="meta">{f.photoCount}</span>
              </div>
            ))}
            {unfiled > 0 && folders.length > 0 && <div className="subtle" style={{ padding: '2px 0 0 34px', fontSize: 'var(--fs-xs)' }}>{unfiled} not in a folder</div>}
          </div>
        </Section>

        <Section id="sec-photos" title={folder ? folder.name : 'All photos'} count={visible.length} collapsed={pCollapsed} onToggle={setPOpen} actions={<IconButton icon={<VscWand />} label="Remove background of all unprocessed" onClick={() => runCommand('photos.processAll')} />}>
          <div className="sb-filter">
            <div className="input-icon">
              <VscFilter />
              <input className="input" placeholder="Filter by name, customer, phone" aria-label="Filter photos" value={filter} onChange={(e) => setFilter(e.target.value)} />
            </div>
          </div>
          {!visible.length ? (
            <div className="sb-empty">
              {filter ? 'No photos match the filter.' : folder ? 'This folder is empty. Drag photos here or import into it.' : 'No photos yet. Import photos or drop them anywhere on the window.'}
              {!filter && (
                <button type="button" className="btn primary" onClick={() => runCommand('photos.import')}>
                  <VscAdd /> Import photos
                </button>
              )}
            </div>
          ) : (
            <div className="tree" role="listbox" aria-multiselectable="true" aria-label="Photos">
              {visible.map((id) => {
                const p = photos[id];
                const sel = selection.includes(id);
                const isActive = activeTab === `photo:${id}`;
                return (
                  <div
                    key={id}
                    role="option"
                    aria-selected={sel}
                    tabIndex={0}
                    draggable
                    title={`${p.name}${p.customer ? ' - ' + p.customer : ''}\n${STATUS_LABEL[p.status] || p.status}`}
                    className={`tree-row${sel ? ' selected' : ''}${isActive ? ' focused' : ''}`}
                    style={{ paddingLeft: 14 }}
                    onDragStart={(e) => {
                      const ids = sel ? selection : [id];
                      e.dataTransfer.setData('application/x-ephoto-photos', JSON.stringify(ids));
                      e.dataTransfer.effectAllowed = 'move';
                    }}
                    onClick={(e) => {
                      A.select(id, e);
                      if (!e.shiftKey && !e.ctrlKey && !e.metaKey) A.openTab({ type: 'photo', ref: id });
                    }}
                    onDoubleClick={() => A.openTab({ type: 'photo', ref: id }, { pinned: true })}
                    onContextMenu={(e) => photoMenu(e, p)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') A.openTab({ type: 'photo', ref: id }, { pinned: true });
                      if (e.key === 'Delete') {
                        e.preventDefault();
                        e.stopPropagation(); // not a second time through the global shortcut
                        A.deletePhotos(sel ? selection : [id]);
                      }
                    }}
                  >
                    {p.urls.thumb ? <img className="thumb" src={p.urls.thumb} alt="" loading="lazy" /> : <VscFileMedia className="ticon" />}
                    <span className="label">
                      {p.customer || stripExt(p.name)}
                      {p.customer && <span className="subtle" style={{ marginLeft: 6, fontSize: 'var(--fs-xs)' }}>{stripExt(p.name)}</span>}
                    </span>
                    {p.cloud && <VscCloud className="cloud-mark" aria-label="Available in cloud" />}
                    <span className="meta">{p.status === 'done' ? specShort(p.edit.specId) : ''}</span>
                    <span className={`status-dot ${p.status}`} aria-label={STATUS_LABEL[p.status]} />
                  </div>
                );
              })}
            </div>
          )}
        </Section>
      </div>
      {selection.length > 1 && (
        <div className="sb-footer">
          <span className="grow">{selection.length} selected</span>
          <IconButton icon={<VscWand />} label="Remove background" onClick={() => A.processPhotos(selection)} />
          <IconButton icon={<IcSheet />} label="New print sheet" onClick={() => A.newSheet(selection)} />
          <IconButton icon={<VscCloudUpload />} label="Make available in cloud" onClick={() => A.setPhotosCloud(selection, true)} />
          <IconButton icon={<VscTrash />} label="Delete selected" onClick={() => A.deletePhotos(selection)} />
        </div>
      )}
    </>
  );
}

// ================================================================== Batch
function BatchView() {
  const batch = useStore((s) => s.batch);
  const jobs = useStore((s) => s.jobs);
  const settings = useStore((s) => s.settings);
  const stats = useStore((s) => s.stats);
  const photos = useStore((s) => s.photos);
  const photoIds = useStore((s) => s.photoIds);
  const [optsCollapsed, setOptsOpen] = useCollapsed('batchOpts');
  const unprocessed = photoIds.filter((id) => ['new', 'error'].includes(photos[id].status)).length;
  const active = jobs.filter((j) => ['queued', 'running', 'paused'].includes(j.status));
  const finished = jobs.filter((j) => !['queued', 'running', 'paused'].includes(j.status));
  const failedTotal = jobs.reduce((a, j) => a + (j.failed || 0), 0);

  return (
    <>
      <Header title="Processing queue">
        {batch.paused ? <IconButton icon={<VscDebugStart />} label="Resume queue" onClick={() => invoke('batch.resume')} /> : <IconButton icon={<VscDebugPause />} label="Pause queue" onClick={() => invoke('batch.pause')} />}
        <IconButton icon={<VscDebugRestart />} label="Retry failed photos" disabled={!failedTotal} onClick={() => jobs.filter((j) => j.failed).forEach((j) => invoke('batch.retry', j.id))} />
        <IconButton icon={<VscClearAll />} label="Clear finished jobs" disabled={!finished.length} onClick={() => invoke('batch.clear')} />
      </Header>
      <div className="sb-body">
        <div className="queue-summary">
          <div className="stat">
            <b>{batch.queued + batch.running}</b>
            <span>in queue</span>
          </div>
          <div className="stat">
            <b>{stats.processed ?? 0}</b>
            <span>ready</span>
          </div>
          <div className="stat">
            <b className={failedTotal ? 'danger' : ''}>{failedTotal}</b>
            <span>failed</span>
          </div>
        </div>
        {batch.running > 0 && (
          <div className="now-card" aria-live="polite">
            <div className="row">
              <VscLoading className="spin" style={{ color: 'var(--cyan)' }} />
              <span className="grow ellipsis">{batch.current}</span>
              <span className="subtle mono">{Math.round(batch.progress)}%</span>
            </div>
            <Progress value={batch.progress} cyan label="Current photo" />
          </div>
        )}
        {batch.paused && (
          <div className="now-card warn">
            <div className="row">
              <VscDebugPause />
              <span className="grow">Queue paused</span>
              <button type="button" className="btn sm" onClick={() => invoke('batch.resume')}>
                Resume
              </button>
            </div>
          </div>
        )}
        <div style={{ padding: '4px 12px 12px' }}>
          <button type="button" className="btn primary block" disabled={!unprocessed} onClick={() => runCommand('photos.processAll')}>
            <VscWand /> {unprocessed ? `Process ${unprocessed} unprocessed photo${unprocessed > 1 ? 's' : ''}` : 'All photos processed'}
          </button>
        </div>

        <Section id="sec-active" title="Active jobs" count={active.length}>
          {!active.length && <div className="sb-empty">Nothing running. Imported photos are queued here automatically and processed one at a time on this PC.</div>}
          {active.map((j) => (
            <JobRow key={j.id} job={j} />
          ))}
        </Section>
        {finished.length > 0 && (
          <Section id="sec-finished" title="Finished" count={finished.length}>
            {finished.slice(0, 30).map((j) => (
              <JobRow key={j.id} job={j} />
            ))}
          </Section>
        )}
        <Section id="sec-bopts" title="Batch options" collapsed={optsCollapsed} onToggle={setOptsOpen}>
          <div className="col" style={{ padding: '8px 16px 14px', gap: 10 }}>
            <ToggleRow checked={settings['ai.autoProcess']} onChange={(v) => A.setSetting('ai.autoProcess', v)}>
              Remove background on import
            </ToggleRow>
            <ToggleRow checked={settings['batch.autoCompose']} onChange={(v) => A.setSetting('batch.autoCompose', v)}>
              Create print-ready photo after
            </ToggleRow>
            <div className="field">
              <label htmlFor="b-q">Working resolution</label>
              <Select id="b-q" value={settings['ai.quality']} onChange={(v) => A.setSetting('ai.quality', v)} options={[['fast', 'Fast (300 DPI prints)'], ['balanced', 'Balanced (600 DPI)'], ['max', 'Maximum']]} />
            </div>
          </div>
        </Section>
      </div>
    </>
  );
}

function JobRow({ job }) {
  const [open, setOpen] = useState(job.status === 'running');
  const live = (job.items || []).find((it) => it.status === 'running')?.progress || 0;
  const pct = job.total ? ((job.done + job.failed + live / 100) / job.total) * 100 : 0;
  const running = job.status === 'running';
  const tone = { running: 'cyan', queued: '', paused: 'warn', done: job.failed ? 'warn' : 'success', cancelled: '' }[job.status];
  return (
    <div className="job">
      <div className="job-head" role="button" tabIndex={0} aria-expanded={open} onClick={() => setOpen(!open)} onKeyDown={(e) => e.key === 'Enter' && setOpen(!open)}>
        <VscChevronRight className="chev" style={{ transform: open ? 'rotate(90deg)' : 'none' }} />
        <IcBatch style={{ flex: '0 0 auto', color: 'var(--fg-muted)' }} />
        <span className="grow ellipsis">{job.name}</span>
        <Badge tone={tone}>{job.status === 'done' ? `${job.done}/${job.total}` : job.status}</Badge>
        <span className="job-actions" onClick={(e) => e.stopPropagation()}>
          {(running || job.status === 'queued') && <IconButton icon={<VscDebugPause />} label="Pause job" onClick={() => invoke('batch.pause', job.id)} />}
          {job.status === 'paused' && <IconButton icon={<VscDebugStart />} label="Resume job" onClick={() => invoke('batch.resume', job.id)} />}
          {['running', 'queued', 'paused'].includes(job.status) && <IconButton icon={<VscDebugStop />} label="Cancel job" onClick={() => invoke('batch.cancel', job.id)} />}
          {job.failed > 0 && <IconButton icon={<VscRefresh />} label="Retry failed" onClick={() => invoke('batch.retry', job.id)} />}
        </span>
      </div>
      {['running', 'queued', 'paused'].includes(job.status) && (
        <div style={{ padding: '0 14px 6px 46px' }}>
          <Progress value={pct} cyan={running} label={`${job.name} progress`} />
          <div className="subtle" style={{ fontSize: 'var(--fs-xs)', marginTop: 3 }}>
            {job.done} of {job.total} done{job.failed ? ` · ${job.failed} failed` : ''}
          </div>
        </div>
      )}
      {open &&
        (job.items || []).slice(0, 100).map((it) => (
          <div key={it.id} className="tree-row" style={{ paddingLeft: 46 }} role="button" tabIndex={0} onClick={() => A.openTab({ type: 'photo', ref: it.photoId })} title={it.error || it.status}>
            <span className={`status-dot ${it.status === 'running' ? 'processing' : it.status}`} />
            <span className="label">{it.name}</span>
            {it.status === 'running' ? <span className="meta mono">{it.progress}%</span> : it.status === 'error' ? <VscError style={{ color: 'var(--danger)' }} /> : <span className="meta">{ms(it.ms)}</span>}
          </div>
        ))}
    </div>
  );
}

// ================================================================== Print
function PrintView() {
  const sheets = useStore((s) => s.sheets);
  const selection = useStore((s) => s.ui.selection);
  const photos = useStore((s) => s.photos);
  const settings = useStore((s) => s.settings);
  const papers = useStore((s) => s.papers);
  const printers = useStore((s) => s.printers);
  const activeTab = useStore((s) => s.ui.active);
  const dpiOptions = useStore((s) => s.dpiOptions);
  const ready = selection.filter((id) => photos[id]?.status === 'done');
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const groups = [
    ['Today', sheets.filter((s) => s.updatedAt >= today.getTime())],
    ['Earlier', sheets.filter((s) => s.updatedAt < today.getTime())],
  ].filter(([, l]) => l.length);

  return (
    <>
      <Header title="Print sheets">
        <IconButton icon={<VscAdd />} label="New print sheet" keys="Mod+N" onClick={() => A.newSheet()} />
        <IconButton icon={<IcPrint />} label="Print calibration page" onClick={() => runCommand('print.calibrate')} />
      </Header>
      <div className="sb-body">
        <div style={{ padding: '4px 12px 12px' }}>
          <button type="button" className="btn primary block" onClick={() => A.newSheet()} disabled={!ready.length}>
            <IcSheet /> {ready.length ? `New sheet with ${ready.length} selected photo${ready.length > 1 ? 's' : ''}` : 'Select ready photos to make a sheet'}
          </button>
        </div>
        {groups.map(([g, list]) => (
          <Section key={g} id={`sec-sh-${g}`} title={g} count={list.length}>
            <div className="tree">
              {list.map((s) => {
                const n = s.items.reduce((a, it) => a + it.copies, 0);
                return (
                  <div
                    key={s.id}
                    className={`tree-row two-line${activeTab === `sheet:${s.id}` ? ' selected' : ''}`}
                    style={{ paddingLeft: 14 }}
                    role="button"
                    tabIndex={0}
                    onClick={() => A.openTab({ type: 'sheet', ref: s.id })}
                    onDoubleClick={() => A.openTab({ type: 'sheet', ref: s.id }, { pinned: true })}
                    onKeyDown={(e) => e.key === 'Enter' && A.openTab({ type: 'sheet', ref: s.id }, { pinned: true })}
                    onContextMenu={(e) =>
                      A.openMenu(e, [
                        { label: 'Open', run: () => A.openTab({ type: 'sheet', ref: s.id }, { pinned: true }) },
                        { label: 'Available in Cloud', checked: s.cloud, run: () => invoke('sheets.setCloud', s.id, !s.cloud) },
                        'sep',
                        { label: 'Delete Sheet', danger: true, run: () => A.deleteSheet(s) },
                      ])
                    }
                  >
                    <IcSheet className="ticon" style={{ color: 'var(--success)' }} />
                    <span className="label">
                      <span className="ellipsis" style={{ display: 'block' }}>{s.name}</span>
                      <span className="subtle" style={{ fontSize: 'var(--fs-xs)' }}>
                        {s.paperId} · {n} photo{n === 1 ? '' : 's'} · {s.layout?.pages?.length || 0} page{s.layout?.pages?.length === 1 ? '' : 's'} · {ago(s.updatedAt)}
                      </span>
                    </span>
                    {s.printedCount > 0 ? <Badge tone="success" icon={<VscCheck />}>printed</Badge> : s.amount ? <span className="meta">{rupees(s.amount)}</span> : null}
                  </div>
                );
              })}
            </div>
          </Section>
        ))}
        {!sheets.length && <div className="sb-empty">No sheets yet. Select processed photos in the Library and press Ctrl+N - they are arranged on paper automatically.</div>}
        <Section id="sec-printer" title="Printer">
          <div className="col" style={{ padding: '8px 16px 14px', gap: 10 }}>
            <div className="field">
              <label htmlFor="pv-printer">Default printer</label>
              <Select id="pv-printer" value={settings['print.printer']} onChange={(v) => A.setSetting('print.printer', v)} options={[['', 'System default'], ...printers.map((p) => [p.name, p.displayName || p.name])]} />
            </div>
            <div className="row" style={{ gap: 8 }}>
              <div className="field grow">
                <label htmlFor="pv-paper">Paper</label>
                <Select id="pv-paper" value={settings['print.paper']} onChange={(v) => A.setSetting('print.paper', v)} options={papers.map((p) => [p.id, p.name])} />
              </div>
              <div className="field" style={{ width: 92 }}>
                <label htmlFor="pv-dpi">DPI</label>
                <Select id="pv-dpi" value={settings['print.dpi']} onChange={(v) => A.setSetting('print.dpi', Number(v))} options={dpiOptions.map((d) => [d, String(d)])} />
              </div>
            </div>
            <ToggleRow checked={settings['print.silent']} onChange={(v) => A.setSetting('print.silent', v)} help="Prints at exactly 100% scale. Turn off to pick paper type in the printer dialog.">
              One-click print (no dialog)
            </ToggleRow>
            <button type="button" className="btn" onClick={() => runCommand('print.calibrate')}>
              <IcPrint /> Print calibration page
            </button>
          </div>
        </Section>
      </div>
    </>
  );
}

// ================================================================== Cloud
/** Google Drive / OneDrive / Dropbox folders found on this PC (re-checked when the folder changes). */
function useSyncDetect(folderPath) {
  const [det, setDet] = useState(null);
  useEffect(() => {
    let alive = true;
    invoke('sync.detect')
      .then((d) => alive && setDet(d))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [folderPath]);
  return det;
}

const SYNC_CHOICES = [
  { id: 'google', title: 'Google Drive', text: 'Uses Google Drive for desktop and the Google account signed in to it.' },
  { id: 'onedrive', title: 'OneDrive', text: 'Uses OneDrive (built into Windows) and your Microsoft / Outlook account.' },
  { id: 'dropbox', title: 'Dropbox or another folder', text: 'Dropbox, iCloud, Synology, a NAS or a backup disk.' },
];

function CloudView() {
  const sync = useStore((s) => s.sync);
  const settings = useStore((s) => s.settings);
  const folders = useStore((s) => s.folders);
  const stats = useStore((s) => s.stats);
  const provider = settings['cloud.provider'];
  const det = useSyncDetect(settings['cloud.folderPath']);

  if (provider === 'none' || !sync.configured) {
    return (
      <>
        <Header title="Cloud sync" />
        <div className="sb-body">
          <div className="cloud-hero">
            <VscCloud className="big" />
            <h3>Your library is on this PC</h3>
            <p>Nothing leaves your computer. Optionally make chosen folders available online - for backup, a second counter PC, or sending sheets to customers.</p>
          </div>
          <div className="col" style={{ padding: '0 12px 16px', gap: 8 }}>
            <div className="sb-label">Use the cloud app you already have</div>
            {SYNC_CHOICES.map((c) => {
              const found = c.id === 'dropbox' ? det?.installed?.dropbox : det?.installed?.[c.id];
              return (
                <button key={c.id} type="button" className="choice" onClick={() => A.openCloudSetup(c.id === 'dropbox' && !det?.installed?.dropbox ? 'other' : c.id)}>
                  {c.id === 'dropbox' ? <VscFolderOpened /> : <VscCloud />}
                  <span>
                    <b>
                      {c.title}
                      {found && <span className="found-tag">FOUND ON THIS PC</span>}
                    </b>
                    <small>{c.text} Free · guided setup.</small>
                  </span>
                </button>
              );
            })}
            <div className="sb-label" style={{ marginTop: 6 }}>Advanced</div>
            <button type="button" className="choice" onClick={() => (A.setSetting('cloud.provider', 's3'), A.openSettings('cloud.'))}>
              <VscCloudUpload />
              <span>
                <b>S3-compatible storage</b>
                <small>Cloudflare R2, Backblaze B2, AWS S3 or MinIO. Needs access keys; enables share links.</small>
              </span>
            </button>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <Header title="Cloud sync">
        <IconButton icon={<VscSync className={sync.syncing ? 'spin' : ''} />} label="Sync now" onClick={A.syncNow} />
        {provider === 'folder' && <IconButton icon={<VscQuestion />} label="Cloud setup guide" onClick={() => A.openCloudSetup()} />}
        <IconButton icon={<VscEdit />} label="Cloud settings" onClick={() => A.openSettings('cloud.')} />
      </Header>
      <div className="sb-body">
        <div className="now-card">
          <div className="row">
            <VscCloud style={{ color: sync.error ? 'var(--warning)' : 'var(--info)' }} />
            <span className="grow ellipsis">
              <b style={{ fontWeight: 600 }}>{provider === 'folder' ? 'Synced folder' : 'S3 storage'}</b>
              <span className="subtle" style={{ display: 'block', fontSize: 'var(--fs-xs)' }}>{provider === 'folder' ? settings['cloud.folderPath'] : settings['cloud.s3.bucket']}/{settings['cloud.prefix']}</span>
            </span>
          </div>
          {provider === 'folder' && det && (det.syncedBy ? (
            <div className="cloud-sync-note ok">
              <VscCheck />
              <span>
                Uploaded by <b>{det.syncedBy.label}</b>
                {det.syncedBy.account ? ` · ${det.syncedBy.account}` : ' · the account signed in to that app'}
              </span>
            </div>
          ) : (
            <div className="cloud-sync-note warn">
              <VscWarning />
              <span>
                This folder isn't inside Google Drive, OneDrive or Dropbox, so files stay on this PC.{' '}
                <button type="button" className="link-btn" onClick={() => A.openCloudSetup()}>
                  Fix in setup guide
                </button>
              </span>
            </div>
          ))}
          <div className="kv">
            <span>Last sync</span>
            <b>{sync.syncing ? 'syncing…' : ago(sync.lastSync)}</b>
            <span>Waiting</span>
            <b>{sync.pending} item{sync.pending === 1 ? '' : 's'}</b>
            <span>Photos online</span>
            <b>{stats.cloud ?? 0}</b>
          </div>
          {sync.error && <div className="inline-error">{sync.error}</div>}
          <button type="button" className="btn primary block" onClick={A.syncNow} disabled={sync.syncing}>
            <VscSync className={sync.syncing ? 'spin' : ''} /> {sync.syncing ? 'Syncing…' : 'Sync now'}
          </button>
        </div>
        <Section id="sec-cfolders" title="Available in cloud">
          <div className="tree">
            {folders.map((f) => (
              <div key={f.id} className="tree-row" style={{ paddingLeft: 14 }}>
                <VscFolder className="ticon folder" />
                <span className="label">{f.name}</span>
                <span className="meta" style={{ display: 'inline' }}>{f.photoCount}</span>
                <button type="button" role="switch" aria-checked={f.cloud} aria-label={`${f.name} available in cloud`} className="toggle" onClick={() => A.setFolderCloud(f, !f.cloud)} />
              </div>
            ))}
            {!folders.length && <div className="sb-empty">Create folders in the Library, then switch them on here.</div>}
          </div>
          <div className="subtle" style={{ padding: '6px 16px 12px', fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>Single photos and sheets can also be shared from their right-click menu. Other PCs with the same cloud settings see these folders after syncing.</div>
        </Section>
        <Section id="sec-copts" title="Options">
          <div className="col" style={{ padding: '8px 16px 14px', gap: 10 }}>
            <ToggleRow checked={settings['cloud.autoSync']} onChange={(v) => A.setSetting('cloud.autoSync', v)}>
              Sync automatically
            </ToggleRow>
            <ToggleRow checked={settings['cloud.syncOriginals']} onChange={(v) => A.setSetting('cloud.syncOriginals', v)} help="Off = only cut-outs and print files (saves space).">
              Upload original photos
            </ToggleRow>
          </div>
        </Section>
      </div>
    </>
  );
}

// ================================================================= Models
function ModelsView() {
  const models = useStore((s) => s.models);
  const settings = useStore((s) => s.settings);
  const engine = useStore((s) => s.engine);
  const sys = engine.info?.system;
  return (
    <>
      <Header title="AI models">
        <IconButton icon={<VscLinkExternal />} label="Open model manager" onClick={() => A.openTab({ type: 'models' }, { pinned: true })} />
      </Header>
      <div className="sb-body">
        <div className="now-card">
          <div className="row">
            <VscSparkle style={{ color: 'var(--accent-text)' }} />
            <span className="grow">
              <b style={{ fontWeight: 600 }}>Runs offline on this PC</b>
              <span className="subtle" style={{ display: 'block', fontSize: 'var(--fs-xs)' }}>
                {sys ? `${sys.cores} CPU cores · ${sys.gpu ? sys.providers.filter((p) => p !== 'CPUExecutionProvider').map((p) => p.replace('ExecutionProvider', '').replace('Dml', 'DirectML')).join(', ') + ' GPU' : 'no GPU acceleration'}` : 'Engine starting…'}
              </span>
            </span>
          </div>
        </div>
        <Section id="sec-models" title="Background removal">
          <div className="tree">
            {models.map((m) => {
              const selected = settings['ai.model'] === m.id;
              return (
                <div key={m.id} className={`tree-row two-line${selected ? ' selected' : ''}`} style={{ paddingLeft: 14 }} role="button" tabIndex={0} onClick={() => (m.installed ? A.setSetting('ai.model', m.id) : A.openTab({ type: 'models' }, { pinned: true }))}>
                  <span className={`radio${selected ? ' on' : ''}`} aria-hidden="true" />
                  <span className="label">
                    <span style={{ display: 'block' }}>
                      {m.name} <span className="subtle" style={{ fontSize: 'var(--fs-xs)' }}>{m.tier}</span>
                    </span>
                    {m.downloading ? <Progress value={(m.received / m.total) * 100} label={`Downloading ${m.name}`} /> : <span className="subtle" style={{ fontSize: 'var(--fs-xs)' }}>{m.installed ? `Installed · ${bytes(m.bytes)}${m.gpuBlocked ? ' · on CPU' : ''}` : `${m.sizeMB} MB download`}</span>}
                  </span>
                  {!m.installed && !m.downloading && <IconButton icon={<VscDesktopDownload />} label={`Download ${m.name}`} onClick={(e) => (e.stopPropagation(), invoke('models.download', m.id))} />}
                  {m.installed && selected && <Badge tone="accent">active</Badge>}
                </div>
              );
            })}
          </div>
        </Section>
        <Section id="sec-mopts" title="Performance">
          <div className="col" style={{ padding: '8px 16px 14px', gap: 10 }}>
            <div className="field">
              <label htmlFor="m-dev">Compute device</label>
              <Select id="m-dev" value={settings['ai.device']} onChange={(v) => A.setSetting('ai.device', v)} options={[['auto', 'Auto (GPU if available)'], ['gpu', 'GPU'], ['cpu', 'CPU only']]} />
            </div>
            <ToggleRow checked={settings['ai.preload']} onChange={(v) => A.setSetting('ai.preload', v)}>
              Preload model at startup
            </ToggleRow>
          </div>
        </Section>
      </div>
    </>
  );
}

