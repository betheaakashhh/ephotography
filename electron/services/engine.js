// Locates and starts the Python engine.
//   packaged app : <resources>/engine/ephoto-engine(.exe)   (PyInstaller onedir build)
//   development  : python -m ephoto_engine  (engine/.venv if present)
import fs from 'node:fs';
import path from 'node:path';
import { EngineClient } from './engine-client.js';

export function engineCommand({ isPackaged, resourcesPath, appRoot }) {
  const exe = process.platform === 'win32' ? 'ephoto-engine.exe' : 'ephoto-engine';
  if (isPackaged) {
    const dir = path.join(resourcesPath, 'engine');
    return {
      command: path.join(dir, exe),
      args: [],
      cwd: dir,
      env: { EPHOTO_YUNET: path.join(dir, '_internal', 'assets', 'face_yunet.onnx') },
    };
  }
  const engineDir = path.join(appRoot, 'engine');
  const venv = process.platform === 'win32' ? path.join(engineDir, '.venv', 'Scripts', 'python.exe') : path.join(engineDir, '.venv', 'bin', 'python');
  const python = process.env.EPHOTO_PYTHON || (fs.existsSync(venv) ? venv : process.platform === 'win32' ? 'python' : 'python3');
  return { command: python, args: ['-m', 'ephoto_engine'], cwd: engineDir, env: {} };
}

export function createEngine(opts, log) {
  const cmd = engineCommand(opts);
  return new EngineClient({ ...cmd, log: (l) => log.engine(l) });
}
