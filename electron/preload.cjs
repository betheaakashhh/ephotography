// Preload (sandboxed, CommonJS). Exposes a minimal, audited bridge as window.ephoto.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const listeners = new Map(); // event -> Set<fn>

ipcRenderer.on('event', (_e, name, payload) => {
  const set = listeners.get(name);
  if (set) for (const fn of set) fn(payload);
  const all = listeners.get('*');
  if (all) for (const fn of all) fn(name, payload);
});

contextBridge.exposeInMainWorld('ephoto', {
  platform: process.platform,
  invoke: (method, ...args) => ipcRenderer.invoke('rpc', method, ...args),
  on: (event, fn) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event)?.delete(fn);
  },
  // drag & drop: File objects -> absolute paths (Electron 32+ removed File.path)
  pathForFile: (file) => webUtils.getPathForFile(file),
});
