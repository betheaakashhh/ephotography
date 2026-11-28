// Bridge to the Electron main process. When the UI is opened in a plain browser
// (vite dev without Electron, screenshots, design work) a demo backend is used.
import { createMockApi } from './mock/mockApi.js';

const bridge = typeof window !== 'undefined' && window.ephoto ? window.ephoto : createMockApi();

export const isDemo = !window.ephoto;
export const platform = bridge.platform || 'win32';

export function invoke(method, ...args) {
  return bridge.invoke(method, ...args);
}

export function on(event, fn) {
  return bridge.on(event, fn);
}

export function pathForFile(file) {
  try {
    return bridge.pathForFile ? bridge.pathForFile(file) : file.name;
  } catch {
    return null;
  }
}
