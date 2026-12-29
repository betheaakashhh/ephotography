// App actions: everything that talks to the main process lives here, so
// components stay presentational.
import { splitModels } from '../../shared/model-roles.js';
import { invoke, on } from './api.js';
import { getState, setOverlay, setState, setUi } from './store.js';

/** The main process sends every model in one list; the app keeps the background-removal models and the add-ons apart. */
function modelState(list) {
  const { segment, matting, upscale } = splitModels(list);
  return { models: segment, matting, upscale };
}

let toastSeq = 0;

// ------------------------------------------------------------------ boot
export async function boot() {
  try {
    const b = await invoke('app.bootstrap');
    const [photos, sheets] = await Promise.all([invoke('photos.list', {}), invoke('sheets.list')]);
    setState({
      ready: true,
      version: b.version,
      platform: b.platform,
      libraryRoot: b.libraryRoot,
      dbDriver: b.dbDriver,
      settings: b.settings,
      specs: b.specs,
      backgrounds: b.backgrounds,
      papers: b.papers,
      dpiOptions: b.dpiOptions,
      folders: b.folders,
      stats: b.stats,
      batch: b.batch,
      sync: b.sync,
      engine: b.engine,
      ...modelState(b.models),
      profiles: b.profiles || [],
      update: b.update || null,
      logs: b.logs || [],
      ...photoState(photos),
      sheets,
    });
    applyAppearance(b.settings);
    if (!getState().ui.tabs.length) openTab({ type: 'welcome' }, { pinned: true });
    wireEvents();
    runStartupActions();
    refreshJobs();
    invoke('print.printers').then((printers) => setState({ printers })).catch(() => {});
  } catch (e) {
    setState({ bootError: e.message || String(e) });
  }
}

function photoState(list) {
  const photos = {};
  for (const p of list) photos[p.id] = p;
  return { photos, photoIds: list.map((p) => p.id) };
}

export function applyAppearance(s) {
  const el = document.documentElement;
  el.dataset.accent = s['ui.accent'] || 'violet';
  el.dataset.density = s['ui.density'] || 'compact';
  el.dataset.reduceMotion = String(!!s['ui.reduceMotion']);
  const fs = Number(s['ui.fontSize']) || 13;
  el.style.setProperty('--fs', `${fs}px`);
  el.style.setProperty('--fs-sm', `${fs - 1}px`);
  el.style.setProperty('--fs-xs', `${fs - 2}px`);
  el.style.setProperty('--fs-lg', `${fs + 2}px`);
}

// throttle helper: run at most every `wait` ms, always run the trailing call
function throttle(fn, wait) {
  let last = 0;
  let timer = null;
  return (...args) => {
    const left = wait - (Date.now() - last);
    clearTimeout(timer);
    if (left <= 0) {
      last = Date.now();
      fn(...args);
    } else {
      timer = setTimeout(() => {
        last = Date.now();
        fn(...args);
      }, left);
    }
  };
}

const refreshLibrary = throttle(async () => {
  const [folders, photos, stats] = await Promise.all([invoke('folders.list'), invoke('photos.list', {}), invoke('app.stats')]);
  setState({ folders, stats, ...photoState(photos) });
  pruneSelection();
}, 200);

export const refreshJobs = throttle(async () => {
  setState({ jobs: await invoke('batch.jobs') });
}, 350);

const pendingPhotos = new Set();
const flushPhotos = throttle(async () => {
  const ids = [...pendingPhotos];
  pendingPhotos.clear();
  const got = await Promise.all(ids.map((id) => invoke('photos.get', id).catch(() => null)));
  const photos = { ...getState().photos };
  let ids2 = getState().photoIds;
  got.forEach((p, i) => {
    if (p && !p.deleted) {
      if (!photos[p.id]) ids2 = [p.id, ...ids2];
      photos[p.id] = p;
    } else delete photos[ids[i]];
  });
  setState({ photos, photoIds: ids2.filter((id) => photos[id]) });
}, 120);

export function refreshPhoto(id) {
  pendingPhotos.add(id);
  flushPhotos();
}

export async function refreshSheets() {
  setState({ sheets: await invoke('sheets.list') });
}

let wired = false;
function wireEvents() {
  if (wired) return;
  wired = true;
  on('library:changed', refreshLibrary);
  on('photo:updated', refreshPhoto);
  on('sheets:changed', refreshSheets);
  on('batch:update', (batch) => {
    setState({ batch });
    refreshJobs();
  });
  on('models:update', (list) => setState(modelState(list)));
  on('sync:update', (sync) => setState({ sync }));
  on('engine:state', (engine) => setState({ engine: { ...getState().engine, ...engine, info: engine.info || getState().engine.info } }));
  on('log', (entry) => setState({ logs: [...getState().logs.slice(-999), entry] }));
  on('notify', (n) => toast(n.level === 'warn' ? 'warn' : n.level || 'info', n.message));
  on('import:progress', (p) => setState({ importing: p.done >= p.total ? null : p }));
  on('sheet:progress', (p) => setState({ sheetProgress: { ...getState().sheetProgress, [p.id]: p.pct } }));
  on('specs:changed', async () => setState({ specs: await invoke('specs.list') }));
  on('profiles:changed', async () => setState({ profiles: await invoke('colour.profiles') }));
  on('settings:changed', ({ key, value }) => {
    const settings = { ...getState().settings, [key]: value };
    setState({ settings });
    if (key.startsWith('ui.')) applyAppearance(settings);
  });
  on('win:maximized', (maximized) => setUi({ maximized }));
  on('app:openFiles', (files) => importPaths(files));
  on('update:state', onUpdateState);
}

/** Pulled once after events are wired: files from the command line, "What's new" after an update. */
async function runStartupActions() {
  try {
    const s = await invoke('app.startupActions');
    if (s?.whatsNew) openReleaseNotes(s.whatsNew.to, s.whatsNew.from);
    if (s?.openFiles?.length) importPaths(s.openFiles);
  } catch {
    /* older main process */
  }
}

// --------------------------------------------------------------- overlays
export function toast(level, message, { actions, timeout } = {}) {
  const id = ++toastSeq;
  setState({ toasts: [...getState().toasts.slice(-3), { id, level, message, actions }] });
  const t = timeout ?? (level === 'error' ? 9000 : actions ? 8000 : 4500);
  if (t) setTimeout(() => dismissToast(id), t);
  return id;
}
export function dismissToast(id) {
  setState({ toasts: getState().toasts.filter((t) => t.id !== id) });
}

export function confirmDialog({ title, message, confirm = 'OK', danger = false }) {
  return new Promise((resolve) => setOverlay({ dialog: { title, message, confirm, danger, resolve } }));
}

/** VS Code-style quick input at the top of the window. Resolves to string or null. */
export function quickInput({ title, placeholder, value = '', validate }) {
  return new Promise((resolve) => setOverlay({ quick: { kind: 'input', title, placeholder, value, validate, resolve } }));
}

/** Quick pick: items [{id,label,description,detail,icon}] -> item or null */
export function quickPick({ title, placeholder, items }) {
  return new Promise((resolve) => setOverlay({ quick: { kind: 'pick', title, placeholder, items, resolve } }));
}

export function openMenu(anchor, items, opts = {}) {
  // anchor: MouseEvent (context menu) or DOMRect-like {x,y} or element rect
  let x;
  let y;
  if (anchor?.clientX !== undefined) {
    anchor.preventDefault?.();
    x = anchor.clientX;
    y = anchor.clientY;
  } else if (anchor?.getBoundingClientRect) {
    const r = anchor.getBoundingClientRect();
    if (opts.placement === 'right-end') {
      x = r.right + 4;
      y = r.bottom;
    } else {
      x = r.left;
      y = r.bottom + 2;
    }
  } else {
    x = anchor?.x ?? 100;
    y = anchor?.y ?? 100;
  }
  setOverlay({ menu: { x, y, items, ...opts } });
}
export const closeMenu = () => setOverlay({ menu: null });

export function openPalette(mode = '>') {
  setOverlay({ palette: { mode } });
}

// ------------------------------------------------------------------- tabs
export function tabId(t) {
  return t.ref ? `${t.type}:${t.ref}` : t.type;
}

/**
 * Open an editor tab. Single-click opens a "preview" tab (italic) that is replaced by
 * the next preview, like VS Code; editing or double-click pins it.
 */
export function openTab(t, { pinned = false } = {}) {
  const id = tabId(t);
  const { tabs } = getState().ui;
  const existing = tabs.find((x) => x.id === id);
  if (existing) {
    setUi({ active: id, tabs: pinned && existing.preview ? tabs.map((x) => (x.id === id ? { ...x, preview: false } : x)) : tabs });
    return;
  }
  const tab = { id, type: t.type, ref: t.ref ?? null, preview: !pinned };
  const activeIdx = tabs.findIndex((x) => x.id === getState().ui.active);
  let next = tabs;
  const previewIdx = tabs.findIndex((x) => x.preview);
  if (!pinned && previewIdx >= 0) next = tabs.map((x, i) => (i === previewIdx ? tab : x));
  else next = [...tabs.slice(0, activeIdx + 1), tab, ...tabs.slice(activeIdx + 1)];
  setUi({ tabs: next, active: id });
}

/** Open the image editor (crop, adjust, retouch) for a photo in its own tab. */
export function openImageEditor(id = activePhotoId()) {
  if (!id) return toast('info', 'Open or select a photo first');
  openTab({ type: 'imageEditor', ref: id }, { pinned: true });
}

/** The photo the user is looking at: the active photo tab, else the first selected photo. */
export function activePhotoId() {
  const { ui } = getState();
  const tab = ui.tabs.find((t) => t.id === ui.active);
  if (tab && (tab.type === 'photo' || tab.type === 'imageEditor')) return tab.ref;
  return selectedIds()[0] || null;
}

export function pinTab(id) {
  setUi((ui) => ({ tabs: ui.tabs.map((x) => (x.id === id ? { ...x, preview: false } : x)) }));
}

export function closeTab(id) {
  const { tabs, active } = getState().ui;
  const idx = tabs.findIndex((x) => x.id === id);
  if (idx < 0) return;
  const next = tabs.filter((x) => x.id !== id);
  setUi({ tabs: next, active: active === id ? next[Math.min(idx, next.length - 1)]?.id || null : active });
}
export function closeOtherTabs(id) {
  setUi((ui) => ({ tabs: ui.tabs.filter((x) => x.id === id), active: id }));
}
export function closeAllTabs() {
  setUi({ tabs: [], active: null });
}

export function setView(view) {
  const { ui } = getState();
  if (ui.view === view && ui.sidebar) setUi({ sidebar: false });
  else setUi({ view, sidebar: true });
}

// -------------------------------------------------------------- selection
export function select(id, e) {
  const { ui, photoIds, photos } = getState();
  const visible = photoIds.filter((pid) => ui.folderId === undefined || photos[pid].folderId === ui.folderId);
  if (e?.shiftKey && ui.anchor) {
    const a = visible.indexOf(ui.anchor);
    const b = visible.indexOf(id);
    if (a >= 0 && b >= 0) {
      const [lo, hi] = a < b ? [a, b] : [b, a];
      setUi({ selection: visible.slice(lo, hi + 1) });
      return;
    }
  }
  if (e?.ctrlKey || e?.metaKey) {
    const has = ui.selection.includes(id);
    setUi({ selection: has ? ui.selection.filter((x) => x !== id) : [...ui.selection, id], anchor: id });
    return;
  }
  setUi({ selection: [id], anchor: id });
}
function pruneSelection() {
  const { ui, photos } = getState();
  const sel = ui.selection.filter((id) => photos[id]);
  if (sel.length !== ui.selection.length) setUi({ selection: sel });
}
export function selectedIds() {
  const { ui } = getState();
  if (ui.selection.length) return ui.selection;
  const t = ui.tabs.find((x) => x.id === ui.active);
  return t?.type === 'photo' ? [t.ref] : [];
}

// ---------------------------------------------------------------- library
export async function importPaths(paths, folderId = getState().ui.folderId ?? null) {
  if (!paths?.length) return;
  setState({ importing: { done: 0, total: paths.length } });
  try {
    const r = await invoke('photos.import', paths, folderId);
    setState({ importing: null });
    refreshLibrary();
    const auto = getState().settings['ai.autoProcess'];
    const parts = [`Imported ${r.ids.length} photo${r.ids.length === 1 ? '' : 's'}`];
    if (r.duplicates) parts.push(`${r.duplicates} already in library`);
    if (r.errors?.length) parts.push(`${r.errors.length} could not be read`);
    toast(r.errors?.length ? 'warn' : 'success', parts.join(' · ') + (auto && r.ids.length ? ' - removing backgrounds…' : ''));
    if (r.ids.length === 1) openTab({ type: 'photo', ref: r.ids[0] }, { pinned: true });
    else if (r.ids.length > 1) setUi({ selection: r.ids });
    return r;
  } catch (e) {
    setState({ importing: null });
    toast('error', `Import failed: ${e.message}`);
  }
}

export async function pickAndImport(folders = false) {
  const paths = await invoke('dialog.importImages', folders);
  return importPaths(paths);
}

export async function setSetting(key, value) {
  const settings = { ...getState().settings, [key]: value };
  setState({ settings });
  if (key.startsWith('ui.')) applyAppearance(settings);
  try {
    await invoke('settings.set', key, value);
  } catch (e) {
    toast('error', e.message);
  }
}

export async function processPhotos(ids, opts = {}) {
  if (!ids.length) return;
  await invoke('photos.process', ids, { name: ids.length === 1 ? getState().photos[ids[0]]?.name : `Batch of ${ids.length}`, ...opts });
  refreshJobs();
  if (ids.length > 1) toast('info', `${ids.length} photos added to the queue`, { actions: [{ label: 'Show queue', run: () => setView('batch') }] });
}

export async function deletePhotos(ids) {
  if (!ids.length) return;
  const st = getState();
  if (st.settings['library.confirmDelete'] !== false) {
    const name = ids.length === 1 ? `"${st.photos[ids[0]]?.name}"` : `${ids.length} photos`;
    const ok = await confirmDialog({ title: `Delete ${name}?`, message: 'The original, cut-out and print files are removed from the library. This cannot be undone.', confirm: 'Delete', danger: true });
    if (!ok) return;
  }
  await invoke('photos.delete', ids);
  for (const id of ids) (closeTab(`photo:${id}`), closeTab(`imageEditor:${id}`));
  setUi({ selection: [] });
  refreshLibrary();
}

export async function movePhotos(ids, folderId) {
  await invoke('photos.move', ids, folderId);
  refreshLibrary();
}

export async function setPhotosCloud(ids, on) {
  await invoke('photos.setCloud', ids, on);
  ids.forEach(refreshPhoto);
  toast('info', on ? `${ids.length} photo${ids.length > 1 ? 's' : ''} will sync to the cloud` : 'Removed from cloud');
}

export async function newFolder(parentId = null) {
  const name = await quickInput({ title: 'New folder', placeholder: 'Folder name, e.g. "Sharma family" or "DPS school ID - Class 8"', validate: (v) => (!v.trim() ? 'Enter a name' : null) });
  if (!name) return;
  const f = await invoke('folders.create', name.trim(), parentId);
  refreshLibrary();
  setUi({ folderId: f.id });
  return f;
}

export async function renameFolder(f) {
  const name = await quickInput({ title: 'Rename folder', value: f.name, validate: (v) => (!v.trim() ? 'Enter a name' : null) });
  if (!name || name === f.name) return;
  await invoke('folders.rename', f.id, name.trim());
  refreshLibrary();
}

export async function deleteFolder(f) {
  const ok = await confirmDialog({ title: `Delete folder "${f.name}"?`, message: 'Photos inside are kept and moved to "All photos".', confirm: 'Delete folder', danger: true });
  if (!ok) return;
  await invoke('folders.delete', f.id);
  if (getState().ui.folderId === f.id) setUi({ folderId: undefined });
  refreshLibrary();
}

export async function setFolderCloud(f, on) {
  await invoke('folders.setCloud', f.id, on);
  refreshLibrary();
  toast('info', on ? `"${f.name}" will be available in the cloud` : `"${f.name}" is local only`);
}

export async function newSheet(photoIds = selectedIds()) {
  const st = getState();
  const items = photoIds.filter((id) => st.photos[id]).map((id) => ({ photoId: id, copies: st.photos[id].edit?.copies || st.settings['batch.copies'] || 8 }));
  const first = st.photos[photoIds[0]];
  const s = await invoke('sheets.save', {
    name: first ? (first.customer || first.name.replace(/\.[^.]+$/, '')) + (photoIds.length > 1 ? ` +${photoIds.length - 1}` : '') : undefined,
    customer: first?.customer || '',
    paperId: st.settings['print.paper'],
    dpi: st.settings['print.dpi'],
    items,
  });
  await refreshSheets();
  openTab({ type: 'sheet', ref: s.id }, { pinned: true });
  return s;
}

export async function deleteSheet(s) {
  const ok = await confirmDialog({ title: `Delete sheet "${s.name}"?`, message: 'The photos themselves are not affected.', confirm: 'Delete', danger: true });
  if (!ok) return;
  await invoke('sheets.delete', s.id);
  closeTab(`sheet:${s.id}`);
  refreshSheets();
}

export async function syncNow() {
  const st = getState();
  if (!st.sync.configured) {
    toast('info', 'Cloud is off. Choose a provider to make folders available online.', { actions: [{ label: 'Set up cloud', run: () => openSettings('cloud.') }] });
    return;
  }
  try {
    const r = await invoke('sync.now');
    if (r?.error) toast('error', `Sync failed: ${r.error}`);
    else toast('success', `Synced · ${r?.stats?.pushed ?? 0} up, ${r?.stats?.pulled ?? 0} down`);
  } catch (e) {
    toast('error', `Sync failed: ${e.message}`);
  }
}

export function openSettings(query = '') {
  openTab({ type: 'settings' }, { pinned: true });
  setState({ settingsQuery: query });
}

/** The Enhance to 2K tab (enlarge library photos or picture files with an AI model). */
export function openEnhance() {
  openTab({ type: 'enhance' }, { pinned: true });
}

/** The Print colour tab (printer profile, tone trim, soft-proof, test sheet, paper-white check). */
export function openColour() {
  openTab({ type: 'colour' }, { pinned: true });
}

export async function retryGpu(model) {
  await invoke('models.retryGpu', model?.id);
  toast('info', `${model?.name || 'Models'} will try the GPU again on the next photo.`);
}

/** Open the cloud setup guide (one tab). Without a provider, pick the cloud app found on this PC. */
export async function openCloudSetup(provider) {
  let p = provider;
  if (!p) {
    try {
      const d = await invoke('sync.detect');
      p = d.syncedBy?.provider || d.roots?.[0]?.provider || ['google', 'onedrive', 'dropbox'].find((k) => d.installed?.[k]) || 'google';
    } catch {
      p = 'google';
    }
  }
  const { tabs } = getState().ui;
  for (const t of tabs) if (t.type === 'cloudSetup' && t.ref !== p) closeTab(t.id);
  openTab({ type: 'cloudSetup', ref: p }, { pinned: true });
}

export async function restartEngine() {
  toast('info', 'Restarting processing engine…');
  await invoke('engine.restart');
}

// ---------------------------------------------------------------- updates
let readyToastId = null;
let progressToastId = null;

function readyToast(u) {
  if (readyToastId) dismissToast(readyToastId);
  if (progressToastId) dismissToast(progressToastId); // "Downloading…" is out of date now
  readyToastId = toast('success', `Version ${u.version} is downloaded. Restart ePhotography Studio to finish updating.`, {
    timeout: 0,
    actions: [
      { label: 'Restart now', run: installUpdate },
      { label: "What's new", run: () => openReleaseNotes(u.version) },
    ],
  });
}

function onUpdateState(u) {
  const prev = getState().update;
  setState({ update: u });
  if (prev?.status === u.status && prev?.version === u.version) return;
  if (u.status === 'ready') readyToast(u);
  else if (u.status === 'available' && !(u.canInstall && u.mode === 'auto')) {
    // ask-first mode (or running from source): say what's out and let the user decide
    const actions = u.canInstall
      ? [{ label: 'Download', run: downloadUpdate }, { label: "What's new", run: () => openReleaseNotes(u.version) }]
      : [{ label: "What's new", run: () => openReleaseNotes(u.version) }, ...(u.releaseUrl ? [{ label: 'Download page', run: () => invoke('app.openExternal', u.releaseUrl) }] : [])];
    toast('info', `ePhotography Studio ${u.version} is available.`, { actions, timeout: 15000 });
  }
  // background errors stay quiet (shown in the menu); manual checks report them in checkForUpdates
}

export async function checkForUpdates(manual = true) {
  try {
    const u = await invoke('update.check', { manual });
    if (!manual) return u;
    if (u.status === 'none') toast('success', `You're on the latest version (${getState().version}).`);
    else if (u.status === 'error') toast('error', `Couldn't check for updates: ${u.error}`, { actions: [{ label: 'Try again', run: () => checkForUpdates(true) }] });
    else if (u.status === 'disabled')
      toast('info', u.error || 'Automatic updates are turned off.', { actions: u.mode === 'off' ? [{ label: 'Update settings', run: () => openSettings('update.') }] : undefined });
    else if (u.status === 'ready') readyToast(u);
    else if (u.status === 'downloading') progressToastId = toast('info', `Downloading version ${u.version}. You'll be asked to restart when it's ready.`);
    return u;
  } catch (e) {
    if (manual) toast('error', `Couldn't check for updates: ${e.message}`);
    return null;
  }
}

export async function downloadUpdate() {
  try {
    await invoke('update.download');
  } catch (e) {
    toast('error', e.message);
  }
}

export async function installUpdate() {
  const ok = await invoke('update.install').catch(() => false);
  if (!ok) toast('warn', 'The update is not ready to install yet.');
}

/** One release-notes tab at a time, like VS Code. `from` = the version the user updated from. */
export function openReleaseNotes(to = getState().version, from = null) {
  const ref = from ? `${from}..${to}` : to;
  for (const t of getState().ui.tabs) if (t.type === 'releaseNotes' && t.ref !== ref) closeTab(t.id);
  openTab({ type: 'releaseNotes', ref }, { pinned: true });
}
