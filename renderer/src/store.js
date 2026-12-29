// Tiny external store (no dependency). Components subscribe to slices with
// useStore(selector); slices are replaced immutably so React can bail out.
import { useSyncExternalStore } from 'react';

const LAYOUT_KEY = 'ephoto.layout.v1';

function loadLayout() {
  try {
    return JSON.parse(localStorage.getItem(LAYOUT_KEY)) || {};
  } catch {
    return {};
  }
}

const saved = loadLayout();

let state = {
  ready: false,
  bootError: null,
  version: '',
  platform: 'win32',
  libraryRoot: '',
  dbDriver: '',
  settings: {},
  specs: [],
  backgrounds: [],
  papers: [],
  dpiOptions: [300, 360, 600, 720],
  folders: [],
  photos: {}, // id -> photo dto
  photoIds: [], // newest first
  sheets: [],
  stats: {},
  batch: { queued: 0, running: 0, failed: 0, paused: false, current: null, progress: 0 },
  jobs: [],
  models: [], // background-removal models
  matting: [], // optional add-ons (fine-hair matting), see shared/model-roles.js
  upscale: [], // optional add-ons of Enhance to 2K (small and large upscaling model)
  profiles: [], // imported printer colour profiles (ICC), see electron/services/profiles.js
  sync: { provider: 'none', configured: false, syncing: false, pending: 0 },
  engine: { state: 'starting', info: null },
  update: null, // updater status from the main process (see electron/services/updater.js)
  logs: [],
  importing: null, // {done,total}
  sheetProgress: {}, // sheetId -> pct
  printers: [],
  ui: {
    view: 'explorer',
    sidebar: true,
    sidebarW: 280,
    panel: false,
    panelH: 230,
    panelTab: 'output',
    tabs: [],
    active: null,
    selection: [],
    anchor: null,
    folderId: undefined, // undefined = All photos
    maximized: false,
    collapsed: {},
    ...pick(saved, ['view', 'sidebar', 'sidebarW', 'panel', 'panelH', 'panelTab', 'collapsed']),
  },
  overlay: { palette: null, menu: null, dialog: null, quick: null },
  toasts: [],
};

function pick(o, keys) {
  const r = {};
  for (const k of keys) if (o[k] !== undefined) r[k] = o[k];
  return r;
}

const subs = new Set();
const subscribe = (fn) => {
  subs.add(fn);
  return () => subs.delete(fn);
};

export const getState = () => state;

export function setState(patch) {
  const next = typeof patch === 'function' ? patch(state) : patch;
  if (!next) return;
  state = { ...state, ...next };
  for (const fn of subs) fn();
}

let persistTimer = null;
export function setUi(patch) {
  const next = typeof patch === 'function' ? patch(state.ui) : patch;
  setState({ ui: { ...state.ui, ...next } });
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(pick(state.ui, ['view', 'sidebar', 'sidebarW', 'panel', 'panelH', 'panelTab', 'collapsed'])));
    } catch {
      /* storage unavailable - layout just isn't remembered */
    }
  }, 300);
}

export function setOverlay(patch) {
  setState({ overlay: { ...state.overlay, ...patch } });
}

export function useStore(selector) {
  return useSyncExternalStore(subscribe, () => selector(state));
}

export const useSetting = (key) => useStore((s) => s.settings[key]);
