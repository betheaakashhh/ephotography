// Title bar, activity bar and status bar - the VS Code frame around the editors.
import { useRef, useState } from 'react';
import * as A from '../actions.js';
import { invoke } from '../api.js';
import { runCommand } from '../commands.js';
import { Kbd } from '../components/controls.jsx';
import {
  IcBatch, IcPrint, Logo, VscAccount, VscBell, VscChromeClose, VscChromeMaximize, VscChromeMinimize, VscChromeRestore, VscCloud,
  VscCloudUpload, VscError, VscFiles, VscLayoutPanel, VscLayoutPanelOff, VscLayoutSidebarLeft, VscLayoutSidebarLeftOff, VscLoading,
  VscPerson, VscSearch, VscSettingsGear, VscSparkle, VscSync, VscVm, VscWarning, VscCheck, VscDebugPause, VscCloudDownload,
  VscDebugRestart,
} from '../icons.jsx';
import { ago, initials } from '../lib/format.js';
import { getState, setUi, useStore } from '../store.js';

// ------------------------------------------------------------- title bar
const MENUS = {
  File: () => [
    { label: 'Import Photos…', command: 'photos.import' },
    { label: 'Import Folder…', command: 'photos.importFolder' },
    'sep',
    { label: 'New Folder…', command: 'folder.new' },
    { label: 'New Print Sheet', command: 'sheet.new' },
    'sep',
    { label: 'Open Library Folder', command: 'library.reveal' },
    'sep',
    { label: 'Settings', command: 'settings.open' },
    { label: 'Studio Profile', command: 'profile.open' },
    'sep',
    { label: 'Close Editor', command: 'view.closeTab' },
    { label: 'Exit', run: () => invoke('win.close') },
  ],
  Edit: () => [
    { label: 'Select All Photos', command: 'photos.selectAll' },
    { label: 'Delete Selected', command: 'photos.delete' },
    'sep',
    { label: 'Edit Image…', command: 'photo.editImage' },
    { label: 'Enhance to 2K…', command: 'enhance.open' },
    { label: 'Remove Background', command: 'photos.process' },
    { label: 'Process All Unprocessed', command: 'photos.processAll' },
    'sep',
    { label: 'Make Available in Cloud', command: 'photos.cloudOn' },
  ],
  View: () => {
    const ui = getState().ui;
    return [
      { label: 'Command Palette…', command: 'palette.commands' },
      'sep',
      { label: 'Library', command: 'view.explorer' },
      { label: 'Processing Queue', command: 'view.batch' },
      { label: 'Print Sheets', command: 'view.print' },
      { label: 'Cloud Sync', command: 'view.cloud' },
      { label: 'AI Models', command: 'view.models' },
      'sep',
      { label: 'Side Bar', command: 'view.toggleSidebar', checked: ui.sidebar },
      { label: 'Panel', command: 'view.togglePanel', checked: ui.panel },
      { label: 'Status Bar', run: () => A.setSetting('ui.statusBar', !getState().settings['ui.statusBar']), checked: getState().settings['ui.statusBar'] !== false },
      'sep',
      { label: 'Zoom In', command: 'view.zoomIn' },
      { label: 'Zoom Out', command: 'view.zoomOut' },
      { label: 'Reset Zoom', command: 'view.zoomReset' },
    ];
  },
  Go: () => [
    { label: 'Go to Photo or Sheet…', command: 'palette.quickOpen' },
    { label: 'Gallery', command: 'view.gallery' },
    'sep',
    { label: 'Next Editor', command: 'view.nextTab' },
    { label: 'Previous Editor', command: 'view.prevTab' },
  ],
  Print: () => [
    { label: 'Print…', command: 'sheet.print' },
    { label: 'New Print Sheet from Selection', command: 'sheet.new' },
    'sep',
    { label: 'Print Calibration Page', command: 'print.calibrate' },
    { label: 'Printer Colour…', command: 'colour.open' },
    { label: 'Printer & Paper Settings', run: () => A.openSettings('print.') },
  ],
  Help: () => [
    { label: 'Welcome', command: 'welcome.open' },
    { label: 'Keyboard Shortcuts', command: 'shortcuts.open' },
    { label: 'Cloud Setup Guide', command: 'cloud.setup' },
    { label: 'Show Release Notes', command: 'help.releaseNotes' },
    'sep',
    { label: 'Show Output Log', command: 'view.output' },
    { label: 'Open Log Folder', command: 'logs.open' },
    { label: 'Toggle Developer Tools', command: 'dev.tools' },
    'sep',
    updateMenuItem(getState().update),
    'sep',
    { label: 'About', run: showAbout },
  ],
};

/** The one menu entry that follows the updater: check → downloading → restart, like VS Code. */
function updateMenuItem(u) {
  switch (u?.status) {
    case 'ready':
      return { label: `Restart to Update (${u.version})`, run: A.installUpdate };
    case 'downloading':
      return { label: `Downloading Update… ${Math.round(u.percent || 0)}%`, disabled: true };
    case 'available':
      return u.canInstall ? { label: `Download Update (${u.version})`, run: A.downloadUpdate } : { label: `Update Available (${u.version})…`, run: () => A.openReleaseNotes(u.version) };
    case 'checking':
      return { label: 'Checking for Updates…', disabled: true };
    default:
      return { label: 'Check for Updates…', run: () => A.checkForUpdates(true) };
  }
}
const updatePending = (u) => u?.status === 'ready' || u?.status === 'available';

function showAbout() {
  const s = getState();
  const sys = s.engine.info?.system;
  A.confirmDialog({
    title: `ePhotography Studio ${s.version}`,
    message: `Offline passport-photo studio. Engine ${s.engine.info?.version || '-'} · ONNX Runtime ${sys?.onnxruntime || '-'} · ${sys?.gpu ? 'GPU: ' + sys.providers.filter((p) => p !== 'CPUExecutionProvider').join(', ') : 'CPU'} · Database: ${s.dbDriver}.`,
    confirm: 'OK',
  });
}

export function TitleBar() {
  const ui = useStore((s) => s.ui);
  const platform = useStore((s) => s.platform);
  const [openName, setOpenName] = useState(null);
  const refs = useRef({});
  const isMac = platform === 'darwin';
  const names = Object.keys(MENUS);

  const open = (name) => {
    setOpenName(name);
    A.openMenu(refs.current[name], MENUS[name](), {
      label: name,
      minWidth: 240,
      returnFocus: refs.current[name],
      onNav: (dir) => open(names[(names.indexOf(name) + dir + names.length) % names.length]),
    });
  };
  const menu = useStore((s) => s.overlay.menu);
  const menuOpen = menu && names.includes(menu.label);

  return (
    <header className={`titlebar${isMac ? ' mac' : ''}`}>
      {!isMac && (
        <div className="tb-logo" aria-hidden="true">
          <Logo />
        </div>
      )}
      {!isMac && (
        <nav className="tb-menu" aria-label="Application menu">
          {names.map((n) => (
            <button
              key={n}
              type="button"
              ref={(el) => (refs.current[n] = el)}
              className={menuOpen && openName === n ? 'open' : ''}
              aria-haspopup="menu"
              aria-expanded={menuOpen && openName === n}
              onClick={() => (menuOpen && openName === n ? A.closeMenu() : open(n))}
              onMouseEnter={() => menuOpen && openName !== n && open(n)}
            >
              {n}
            </button>
          ))}
        </nav>
      )}
      <div className="tb-center">
        <button type="button" className="command-center" onClick={() => A.openPalette('')} aria-label="Search photos, customers, sheets and commands">
          <VscSearch />
          <span>Search photos, customers, sheets</span>
          <Kbd keys="Mod+E" />
        </button>
      </div>
      <div className="tb-right">
        <button type="button" className={`tb-icon${ui.sidebar ? ' on' : ''}`} aria-label="Toggle side bar" title="Toggle Side Bar (Ctrl+B)" onClick={() => runCommand('view.toggleSidebar')}>
          {ui.sidebar ? <VscLayoutSidebarLeft /> : <VscLayoutSidebarLeftOff />}
        </button>
        <button type="button" className={`tb-icon${ui.panel ? ' on' : ''}`} aria-label="Toggle panel" title="Toggle Panel (Ctrl+J)" onClick={() => runCommand('view.togglePanel')}>
          {ui.panel ? <VscLayoutPanel /> : <VscLayoutPanelOff />}
        </button>
        {!isMac && (
          <div className="win-controls">
            <button type="button" aria-label="Minimize" onClick={() => invoke('win.minimize')}>
              <VscChromeMinimize />
            </button>
            <button type="button" aria-label={ui.maximized ? 'Restore' : 'Maximize'} onClick={async () => setUi({ maximized: await invoke('win.maximize') })}>
              {ui.maximized ? <VscChromeRestore /> : <VscChromeMaximize />}
            </button>
            <button type="button" className="close" aria-label="Close" onClick={() => invoke('win.close')}>
              <VscChromeClose />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}

// ---------------------------------------------------------- activity bar
const VIEWS = [
  { id: 'explorer', label: 'Library', keys: 'Mod+Shift+E', icon: <VscFiles /> },
  { id: 'batch', label: 'Processing Queue', keys: 'Mod+Shift+Q', icon: <IcBatch /> },
  { id: 'print', label: 'Print Sheets', keys: 'Mod+Shift+L', icon: <IcPrint /> },
  { id: 'cloud', label: 'Cloud Sync', icon: <VscCloud /> },
  { id: 'models', label: 'AI Models', icon: <VscSparkle /> },
];

export function ActivityBar() {
  const ui = useStore((s) => s.ui);
  const batch = useStore((s) => s.batch);
  const sync = useStore((s) => s.sync);
  const models = useStore((s) => s.models);
  const settings = useStore((s) => s.settings);
  const update = useStore((s) => s.update);
  const menu = useStore((s) => s.overlay.menu);
  const accountRef = useRef(null);
  const manageRef = useRef(null);

  const badge = (id) => {
    if (id === 'batch' && batch.queued + batch.running > 0) return <span className="ab-badge cyan">{batch.queued + batch.running}</span>;
    if (id === 'batch' && batch.failed > 0) return <span className="ab-badge warn">{batch.failed}</span>;
    if (id === 'cloud' && sync.error) return <span className="ab-badge warn dot" />;
    if (id === 'cloud' && sync.pending > 0) return <span className="ab-badge dot" />;
    if (id === 'models' && !models.some((m) => m.installed)) return <span className="ab-badge warn">1</span>;
    return null;
  };

  const openAccount = () => {
    const s = getState();
    const name = settings['profile.studioName'] || 'Your studio';
    A.openMenu(
      accountRef.current,
      [
        {
          header: (
            <>
              <div className="avatar">{initials(name)}</div>
              <div style={{ minWidth: 0 }}>
                <div className="ellipsis" style={{ fontWeight: 600 }}>{name}</div>
                <div className="subtle ellipsis" style={{ fontSize: 'var(--fs-xs)' }}>{settings['profile.ownerName'] || 'Local profile · this PC'}</div>
              </div>
            </>
          ),
        },
        'sep',
        { label: 'Studio Profile & Pricing', icon: <VscPerson />, command: 'profile.open' },
        { label: `Today: ${s.stats.todayPhotos || 0} photos, ${s.stats.todaySheets || 0} sheets`, icon: <VscCheck />, disabled: true },
        'sep',
        s.sync.configured
          ? { label: s.sync.syncing ? 'Syncing…' : `Cloud: synced ${ago(s.sync.lastSync)}`, icon: <VscCloud />, run: A.syncNow }
          : { label: 'Turn on Cloud Backup…', icon: <VscCloudUpload />, command: 'cloud.setup' },
        { label: 'Data is stored locally on this PC', icon: <VscVm />, disabled: true },
      ],
      { placement: 'right-end', label: 'account', minWidth: 280, returnFocus: accountRef.current },
    );
  };

  const openManage = () => {
    const st = getState().settings;
    A.openMenu(
      manageRef.current,
      [
        { label: 'Command Palette…', command: 'palette.commands' },
        'sep',
        { label: 'Settings', command: 'settings.open' },
        { label: 'Keyboard Shortcuts', command: 'shortcuts.open' },
        { label: 'AI Models', command: 'models.open' },
        'sep',
        { label: 'Accent Colour…', command: 'theme.accent' },
        { label: 'Comfortable Density', checked: st['ui.density'] === 'comfortable', run: () => A.setSetting('ui.density', st['ui.density'] === 'comfortable' ? 'compact' : 'comfortable') },
        { label: 'Reduce Motion', checked: !!st['ui.reduceMotion'], run: () => A.setSetting('ui.reduceMotion', !st['ui.reduceMotion']) },
        { label: 'Side Bar on the Right', checked: !!st['ui.sidebarRight'], run: () => A.setSetting('ui.sidebarRight', !st['ui.sidebarRight']) },
        'sep',
        { label: 'Print Calibration Page', command: 'print.calibrate' },
        { label: 'Restart Processing Engine', command: 'engine.restart' },
        'sep',
        updateMenuItem(getState().update),
        { label: 'Show Release Notes', command: 'help.releaseNotes' },
        { label: 'About', run: showAbout },
      ],
      { placement: 'right-end', label: 'manage', minWidth: 260, returnFocus: manageRef.current },
    );
  };

  return (
    <nav className="activitybar" aria-label="Views">
      <div className="ab-group" role="tablist" aria-orientation="vertical">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            role="tab"
            aria-selected={ui.sidebar && ui.view === v.id}
            className={`ab-item${ui.sidebar && ui.view === v.id ? ' active' : ''}`}
            aria-label={v.label}
            title={v.keys ? `${v.label} (${v.keys.replace('Mod', 'Ctrl')})` : v.label}
            onClick={() => A.setView(v.id)}
          >
            {v.icon}
            {badge(v.id)}
          </button>
        ))}
      </div>
      <div className="ab-group">
        <button ref={accountRef} type="button" className={`ab-item${menu?.label === 'account' ? ' open' : ''}`} aria-label="Account and studio profile" aria-haspopup="menu" title="Studio profile" onClick={openAccount}>
          <VscAccount />
        </button>
        <button
          ref={manageRef}
          type="button"
          className={`ab-item${menu?.label === 'manage' ? ' open' : ''}`}
          aria-label={updatePending(update) ? `Manage - update ${update.version} ${update.status === 'ready' ? 'ready to install' : 'available'}` : 'Manage'}
          aria-haspopup="menu"
          title={updatePending(update) ? `Manage · update ${update.version} ${update.status === 'ready' ? 'ready' : 'available'}` : 'Manage'}
          onClick={openManage}
        >
          <VscSettingsGear />
          {updatePending(update) && <span className="ab-badge cyan">1</span>}
        </button>
      </div>
    </nav>
  );
}

// ------------------------------------------------------------ status bar
export function StatusBar() {
  const engine = useStore((s) => s.engine);
  const batch = useStore((s) => s.batch);
  const sync = useStore((s) => s.sync);
  const jobs = useStore((s) => s.jobs);
  const settings = useStore((s) => s.settings);
  const printers = useStore((s) => s.printers);
  const stats = useStore((s) => s.stats);
  const importing = useStore((s) => s.importing);
  const active = useStore((s) => s.ui.tabs.find((t) => t.id === s.ui.active));
  const photo = useStore((s) => (active?.type === 'photo' ? s.photos[active.ref] : null));
  const sheet = useStore((s) => (active?.type === 'sheet' ? s.sheets.find((x) => x.id === active.ref) : null));
  const specs = useStore((s) => s.specs);
  const models = useStore((s) => s.models);
  const update = useStore((s) => s.update);

  const sys = engine.info?.system;
  const model = models.find((m) => m.id === settings['ai.model']);
  // a model that ran out of GPU memory on this PC runs on CPU (see models.gpuBlocked)
  const gpu = sys?.gpu && settings['ai.device'] !== 'cpu' && !(model?.installed && model.gpuBlocked);
  const provider = gpu ? (sys.providers.find((p) => p !== 'CPUExecutionProvider') || '').replace('ExecutionProvider', '').replace('Dml', 'DirectML') : 'CPU';
  const busy = batch.running > 0 || batch.queued > 0;
  const runningJob = jobs.find((j) => j.status === 'running');
  const failed = batch.failed + jobs.filter((j) => j.status === 'done').reduce((a, j) => a + (j.failed || 0), 0);
  const printer = settings['print.printer'] || printers.find((p) => p.isDefault)?.name || 'No printer';

  const engineMenu = (e) =>
    A.openMenu(e.currentTarget, [
      { header: <div className="subtle" style={{ fontSize: 'var(--fs-xs)' }}>Engine {engine.info?.version || ''} · {sys?.cores || '?'} cores · {sys?.providers?.join(', ') || ''}</div> },
      { label: 'Manage AI Models', command: 'models.open' },
      { label: 'Compute: Auto', checked: settings['ai.device'] === 'auto', run: () => A.setSetting('ai.device', 'auto') },
      { label: 'Compute: GPU', checked: settings['ai.device'] === 'gpu', run: () => A.setSetting('ai.device', 'gpu') },
      { label: 'Compute: CPU only', checked: settings['ai.device'] === 'cpu', run: () => A.setSetting('ai.device', 'cpu') },
      ...(model?.gpuBlocked && sys?.gpu
        ? ['sep', { label: `Retry GPU for ${model.name}`, run: () => A.retryGpu(model) }]
        : []),
      'sep',
      { label: 'Restart Engine', command: 'engine.restart' },
    ], { placement: 'up', label: 'engine' });

  const pickPrinter = async () => {
    const p = await A.quickPick({ title: 'Default printer', placeholder: 'Select the printer for one-click printing', items: printers.map((x) => ({ id: x.name, label: x.displayName || x.name, description: x.isDefault ? 'system default' : '' })) });
    if (p) A.setSetting('print.printer', p.id);
  };

  const engineLabel =
    engine.state === 'ready' ? (
      <>
        <IcChipMini />
        {provider} · {model?.installed ? model.name : 'Classic'}
      </>
    ) : engine.state === 'crashed' || engine.state === 'failed' ? (
      <>
        <VscError /> Engine stopped
      </>
    ) : (
      <>
        <VscLoading className="spin" /> Starting engine…
      </>
    );

  return (
    <footer className={`statusbar${busy ? ' busy' : ''}`} aria-label="Status bar">
      <button type="button" className={`sb-item remote${engine.state === 'ready' ? '' : engine.state === 'crashed' ? ' err' : ' off'}`} onClick={engineMenu} aria-label="Processing engine status">
        {engineLabel}
      </button>
      {sync.provider !== 'none' && (
        <button type="button" className="sb-item" onClick={() => A.setView('cloud')} title="Cloud sync" aria-label="Cloud sync status">
          {sync.syncing ? <VscSync className="spin" /> : sync.error ? <VscWarning /> : <VscCloud />}
          {sync.syncing ? 'Syncing…' : sync.error ? 'Sync error' : sync.pending ? `${sync.pending} to sync` : `Synced ${ago(sync.lastSync)}`}
        </button>
      )}
      <button type="button" className="sb-item" onClick={() => setUi({ panel: true, panelTab: 'problems' })} aria-label={`${failed} problems`} title="Problems">
        <VscError /> {failed}
        <VscWarning style={{ marginLeft: 4 }} /> {countWarnings()}
      </button>
      {importing && (
        <span className="sb-item">
          <VscLoading className="spin" /> Importing {importing.done}/{importing.total}
        </span>
      )}
      {busy && (
        <button type="button" className="sb-item" onClick={() => setUi({ view: 'batch', sidebar: true })} aria-label="Processing queue progress">
          {batch.paused ? <VscDebugPause /> : <VscLoading className="spin" />}
          {batch.paused ? 'Queue paused' : `Removing background · ${batch.current || ''}`}
          {runningJob && <span className="subtle" style={{ color: 'inherit', opacity: 0.8 }}>{runningJob.done + 1}/{runningJob.total}</span>}
          <span className="sb-progress" aria-hidden="true">
            <i style={{ width: `${batch.progress || 0}%` }} />
          </span>
        </button>
      )}
      <span className="sb-spacer" />
      {photo && (
        <>
          <span className="sb-item">{specs.find((s) => s.id === photo.edit.specId)?.name}</span>
          <span className="sb-item">{photo.width}×{photo.height}</span>
        </>
      )}
      {sheet && (
        <span className="sb-item">
          {sheet.paperId} · {sheet.layout?.pages?.length || 0} page{sheet.layout?.pages?.length === 1 ? '' : 's'}
        </span>
      )}
      <button type="button" className="sb-item" onClick={() => A.openSettings('print.dpi')} title="Print resolution">
        {settings['print.dpi']} DPI
      </button>
      <button type="button" className="sb-item" onClick={pickPrinter} title="Default printer" aria-label={`Printer: ${printer}`}>
        <IcPrint /> {printer}
      </button>
      <span className="sb-item" title="Photos in library">{stats.photos || 0} photos</span>
      {update?.status === 'downloading' && (
        <span className="sb-item" title={`Downloading ePhotography Studio ${update.version}`}>
          <VscCloudDownload /> Update {Math.round(update.percent || 0)}%
        </span>
      )}
      {update?.status === 'ready' && (
        <button type="button" className="sb-item sb-update" onClick={A.installUpdate} title={`Restart to install ePhotography Studio ${update.version}`}>
          <VscDebugRestart /> Restart to update
        </button>
      )}
      <button type="button" className="sb-item" aria-label="Notifications" title="Notifications" onClick={() => setUi({ panel: true, panelTab: 'output' })}>
        <VscBell />
      </button>
    </footer>
  );
}

function countWarnings() {
  const { photos, photoIds } = getState();
  let n = 0;
  for (const id of photoIds) n += photos[id].result?.warnings?.length ? 1 : 0;
  return n;
}

function IcChipMini() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <rect x="3.5" y="3.5" width="9" height="9" rx="1" />
      <rect x="6" y="6" width="4" height="4" fill="currentColor" stroke="none" opacity=".6" />
      <path d="M6 1.5v2M10 1.5v2M6 12.5v2M10 12.5v2M1.5 6h2M1.5 10h2M12.5 6h2M12.5 10h2" />
    </svg>
  );
}
