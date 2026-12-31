// Command registry + keybindings (VS Code style). Every menu item, palette entry
// and shortcut goes through here, so they always agree.
import * as A from './actions.js';
import { invoke } from './api.js';
import { getState, setOverlay, setUi } from './store.js';

let zoom = 1;
const activeTab = () => {
  const { ui } = getState();
  return ui.tabs.find((t) => t.id === ui.active) || null;
};
const activeSheetId = () => (activeTab()?.type === 'sheet' ? activeTab().ref : null);

export const COMMANDS = [
  // ------------------------------------------------------------- general
  { id: 'palette.commands', title: 'Show All Commands', category: 'View', keys: 'Mod+Shift+P', alt: 'F1', global: true, run: () => A.openPalette('>') },
  { id: 'palette.quickOpen', title: 'Go to Photo or Sheet…', category: 'Go', keys: 'Mod+E', global: true, run: () => A.openPalette('') },
  { id: 'settings.open', title: 'Open Settings', category: 'Preferences', keys: 'Mod+,', global: true, run: () => A.openSettings() },
  { id: 'shortcuts.open', title: 'Keyboard Shortcuts', category: 'Preferences', keys: 'Mod+/', run: () => A.openTab({ type: 'shortcuts' }, { pinned: true }) },
  { id: 'profile.open', title: 'Studio Profile', category: 'Preferences', run: () => A.openTab({ type: 'profile' }, { pinned: true }) },
  { id: 'welcome.open', title: 'Welcome', category: 'Help', run: () => A.openTab({ type: 'welcome' }, { pinned: true }) },
  { id: 'help.releaseNotes', title: 'Show Release Notes', category: 'Help', run: () => A.openReleaseNotes() },
  { id: 'update.check', title: 'Check for Updates…', category: 'Help', run: () => A.checkForUpdates(true) },
  { id: 'update.download', title: 'Download Update', category: 'Help', run: () => A.downloadUpdate() },
  { id: 'update.install', title: 'Restart to Update', category: 'Help', run: () => A.installUpdate() },

  // ----------------------------------------------------------------- view
  { id: 'view.explorer', title: 'Show Library', category: 'View', keys: 'Mod+Shift+E', run: () => setUi({ view: 'explorer', sidebar: true }) },
  { id: 'view.batch', title: 'Show Processing Queue', category: 'View', keys: 'Mod+Shift+Q', run: () => setUi({ view: 'batch', sidebar: true }) },
  { id: 'view.print', title: 'Show Print Sheets', category: 'View', keys: 'Mod+Shift+L', run: () => setUi({ view: 'print', sidebar: true }) },
  { id: 'view.cloud', title: 'Show Cloud Sync', category: 'View', run: () => setUi({ view: 'cloud', sidebar: true }) },
  { id: 'view.models', title: 'Show AI Models', category: 'View', run: () => setUi({ view: 'models', sidebar: true }) },
  { id: 'view.toggleSidebar', title: 'Toggle Side Bar', category: 'View', keys: 'Mod+B', run: () => setUi((ui) => ({ sidebar: !ui.sidebar })) },
  { id: 'view.togglePanel', title: 'Toggle Panel', category: 'View', keys: 'Mod+J', run: () => setUi((ui) => ({ panel: !ui.panel })) },
  { id: 'view.output', title: 'Show Output Log', category: 'View', run: () => setUi({ panel: true, panelTab: 'output' }) },
  { id: 'view.problems', title: 'Show Problems', category: 'View', run: () => setUi({ panel: true, panelTab: 'problems' }) },
  { id: 'view.gallery', title: 'Open Gallery', category: 'View', keys: 'Mod+G', run: () => A.openTab({ type: 'gallery', ref: 'all' }, { pinned: true }) },
  { id: 'view.zoomIn', title: 'Zoom In', category: 'View', keys: 'Mod+=', global: true, run: () => invoke('win.zoom', (zoom = Math.min(2, zoom + 0.1))) },
  { id: 'view.zoomOut', title: 'Zoom Out', category: 'View', keys: 'Mod+-', global: true, run: () => invoke('win.zoom', (zoom = Math.max(0.6, zoom - 0.1))) },
  { id: 'view.zoomReset', title: 'Reset Zoom', category: 'View', keys: 'Mod+0', global: true, run: () => invoke('win.zoom', (zoom = 1)) },
  { id: 'view.closeTab', title: 'Close Editor', category: 'View', keys: 'Mod+W', global: true, run: () => getState().ui.active && A.closeTab(getState().ui.active) },
  { id: 'view.closeAll', title: 'Close All Editors', category: 'View', run: () => A.closeAllTabs() },
  {
    id: 'view.nextTab',
    title: 'Next Editor',
    category: 'View',
    keys: 'Mod+PageDown',
    alt: 'Mod+Tab',
    global: true,
    run: () => {
      const { tabs, active } = getState().ui;
      const i = tabs.findIndex((t) => t.id === active);
      if (tabs.length) setUi({ active: tabs[(i + 1) % tabs.length].id });
    },
  },
  {
    id: 'view.prevTab',
    title: 'Previous Editor',
    category: 'View',
    keys: 'Mod+PageUp',
    alt: 'Mod+Shift+Tab',
    global: true,
    run: () => {
      const { tabs, active } = getState().ui;
      const i = tabs.findIndex((t) => t.id === active);
      if (tabs.length) setUi({ active: tabs[(i - 1 + tabs.length) % tabs.length].id });
    },
  },

  // -------------------------------------------------------------- library
  { id: 'photos.import', title: 'Import Photos…', category: 'Library', keys: 'Mod+O', global: true, run: () => A.pickAndImport(false) },
  { id: 'photos.importFolder', title: 'Import Folder…', category: 'Library', keys: 'Mod+Shift+O', global: true, run: () => A.pickAndImport(true) },
  { id: 'folder.new', title: 'New Folder…', category: 'Library', keys: 'Mod+Shift+N', run: () => A.newFolder() },
  { id: 'photos.process', title: 'Remove Background (selected)', category: 'Photo', keys: 'Mod+Enter', run: () => A.processPhotos(A.selectedIds()) },
  {
    id: 'photos.processAll',
    title: 'Remove Background of All Unprocessed Photos',
    category: 'Batch',
    run: () => {
      const st = getState();
      const ids = st.photoIds.filter((id) => ['new', 'error'].includes(st.photos[id].status));
      if (!ids.length) A.toast('info', 'Every photo is already processed');
      else A.processPhotos(ids, { name: `All unprocessed (${ids.length})` });
    },
  },
  {
    id: 'photos.selectAll',
    title: 'Select All Photos in Folder',
    category: 'Library',
    keys: 'Mod+A',
    run: () => {
      const { photoIds, photos, ui } = getState();
      setUi({ selection: photoIds.filter((id) => ui.folderId === undefined || photos[id].folderId === ui.folderId) });
    },
  },
  { id: 'photo.editImage', title: 'Edit Image… (crop, adjust, retouch)', category: 'Photo', keys: 'Mod+I', run: () => A.openImageEditor() },
  { id: 'enhance.open', title: 'Enhance to 2K… (enlarge with AI)', category: 'Photo', run: () => A.openEnhance() },
  { id: 'photos.delete', title: 'Delete Selected Photos', category: 'Library', keys: 'Delete', run: () => A.deletePhotos(A.selectedIds()) },
  { id: 'photos.cloudOn', title: 'Make Selected Photos Available in Cloud', category: 'Cloud', run: () => A.setPhotosCloud(A.selectedIds(), true) },
  { id: 'library.reveal', title: 'Open Library Folder', category: 'Library', run: () => invoke('shell.openLibrary') },

  // ---------------------------------------------------------------- print
  { id: 'sheet.new', title: 'New Print Sheet from Selection', category: 'Print', keys: 'Mod+N', global: true, run: () => A.newSheet() },
  {
    id: 'sheet.print',
    title: 'Print…',
    category: 'Print',
    keys: 'Mod+P',
    global: true,
    run: async () => {
      const sid = activeSheetId();
      if (sid) window.dispatchEvent(new CustomEvent('ephoto:print', { detail: sid }));
      else if (A.selectedIds().length) {
        const s = await A.newSheet();
        setTimeout(() => window.dispatchEvent(new CustomEvent('ephoto:print', { detail: s.id })), 50);
      } else A.toast('info', 'Select photos or open a print sheet first');
    },
  },
  { id: 'print.calibrate', title: 'Print Calibration Page', category: 'Print', run: () => invoke('print.calibration', getState().settings['print.paper'], getState().settings['print.printer'], false) },

  // ----------------------------------------------------------------- batch
  { id: 'batch.pauseAll', title: 'Pause Processing Queue', category: 'Batch', run: () => invoke('batch.pause') },
  { id: 'batch.resumeAll', title: 'Resume Processing Queue', category: 'Batch', run: () => invoke('batch.resume') },
  { id: 'batch.clear', title: 'Clear Finished Jobs', category: 'Batch', run: () => invoke('batch.clear') },

  // ----------------------------------------------------------------- cloud
  { id: 'cloud.sync', title: 'Sync Now', category: 'Cloud', run: () => A.syncNow() },
  { id: 'cloud.settings', title: 'Configure Cloud…', category: 'Cloud', run: () => A.openSettings('cloud.') },
  { id: 'cloud.setup', title: 'Cloud Setup Guide…', category: 'Cloud', run: () => A.openCloudSetup() },

  // ---------------------------------------------------------------- engine
  // ----------------------------------------------------------------- print colour
  { id: 'colour.open', title: 'Printer Colour…', category: 'Print', run: () => A.openColour() },

  { id: 'models.open', title: 'Manage AI Models', category: 'AI', run: () => A.openTab({ type: 'models' }, { pinned: true }) },
  { id: 'engine.restart', title: 'Restart Processing Engine', category: 'AI', run: () => A.restartEngine() },
  { id: 'logs.open', title: 'Open Log Folder', category: 'Help', run: () => invoke('shell.openLogs') },
  { id: 'dev.tools', title: 'Toggle Developer Tools', category: 'Help', keys: 'Mod+Shift+I', global: true, run: () => invoke('win.toggleDevTools') },
  { id: 'dev.reload', title: 'Reload Window', category: 'Help', run: () => invoke('win.reload') },
  {
    id: 'theme.accent',
    title: 'Change Accent Colour…',
    category: 'Preferences',
    run: async () => {
      const opts = ['violet', 'cyan', 'blue', 'emerald', 'amber', 'rose'];
      const cur = getState().settings['ui.accent'];
      const pick = await A.quickPick({ title: 'Accent colour', placeholder: 'Select accent colour (dark theme)', items: opts.map((o) => ({ id: o, label: o[0].toUpperCase() + o.slice(1), description: o === cur ? 'current' : '' })) });
      if (pick) A.setSetting('ui.accent', pick.id);
    },
  },
];

export const commandById = Object.fromEntries(COMMANDS.map((c) => [c.id, c]));

export function runCommand(id, ...args) {
  const c = commandById[id];
  if (!c) return;
  setOverlay({ palette: null, menu: null });
  try {
    const r = c.run(...args);
    if (r?.catch) r.catch((e) => A.toast('error', e.message));
  } catch (e) {
    A.toast('error', e.message);
  }
}

export function eventToKeys(e) {
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push('Mod');
  if (e.shiftKey) parts.push('Shift');
  if (e.altKey) parts.push('Alt');
  let k = e.key;
  if (k === ' ') k = 'Space';
  else if (k === '+') k = '=';
  else if (k === '_') k = '-';
  else if (k.length === 1) k = k.toUpperCase();
  if (['Control', 'Meta', 'Shift', 'Alt'].includes(k)) return null;
  if (e.shiftKey && k === '?') k = '/';
  parts.push(k);
  return parts.join('+');
}

const keyMap = new Map();
for (const c of COMMANDS) {
  if (c.keys) keyMap.set(c.keys.replace(/\+([a-z])$/, (_, l) => '+' + l.toUpperCase()), c);
  if (c.alt) keyMap.set(c.alt, c);
}

export function handleGlobalKey(e) {
  if (e.defaultPrevented) return false; // a control already used this key (Delete on a tab closes the tab, not the photo)
  const combo = eventToKeys(e);
  if (!combo) return false;
  const c = keyMap.get(combo);
  if (!c) return false;
  const t = e.target;
  const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
  if (typing && !c.global) return false;
  if (getState().overlay.palette && c.id !== 'palette.commands') return false;
  e.preventDefault();
  runCommand(c.id);
  return true;
}
