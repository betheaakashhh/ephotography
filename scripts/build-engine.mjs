#!/usr/bin/env node
// Builds the Python engine into a self-contained folder that ships inside the installer.
//
//   node scripts/build-engine.mjs              venv + deps + PyInstaller build + self-test
//   node scripts/build-engine.mjs --venv-only  just create engine/.venv (for `npm run dev`)
//
// Needs Python 3.10–3.13 on PATH (python / python3 / py -3), or set EPHOTO_PYTHON.
// Build on each target OS (Windows builds the .exe, macOS the mac binary, etc.).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engineDir = path.join(root, 'engine');
const venvDir = path.join(engineDir, '.venv');
const isWin = process.platform === 'win32';
const venvPy = isWin ? path.join(venvDir, 'Scripts', 'python.exe') : path.join(venvDir, 'bin', 'python');
const venvOnly = process.argv.includes('--venv-only');

function run(cmd, args, opts = {}) {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: engineDir, ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${path.basename(cmd)} exited with code ${r.status}`);
}

function findPython() {
  const candidates = process.env.EPHOTO_PYTHON
    ? [[process.env.EPHOTO_PYTHON, []]]
    : isWin
      ? [['py', ['-3']], ['python', []], ['python3', []]]
      : [['python3', []], ['python', []]];
  for (const [cmd, pre] of candidates) {
    const r = spawnSync(cmd, [...pre, '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], { encoding: 'utf8' });
    if (r.status === 0) {
      const [maj, min] = r.stdout.trim().split('.').map(Number);
      if (maj === 3 && min >= 10) return { cmd, pre, version: r.stdout.trim() };
      console.warn(`Skipping ${cmd} (Python ${r.stdout.trim()} - need 3.10+)`);
    }
  }
  throw new Error('Python 3.10+ not found. Install it from python.org (tick "Add to PATH") or set EPHOTO_PYTHON.');
}

try {
  if (!fs.existsSync(venvPy)) {
    const py = findPython();
    console.log(`Using Python ${py.version} (${py.cmd})`);
    run(py.cmd, [...py.pre, '-m', 'venv', venvDir]);
  }
  run(venvPy, ['-m', 'pip', 'install', '--upgrade', 'pip', 'wheel']);
  run(venvPy, ['-m', 'pip', 'install', '-r', 'requirements.txt']);

  if (venvOnly) {
    run(venvPy, ['-m', 'ephoto_engine', '--selftest']);
    console.log('\nEngine venv ready - `npm run dev` will use it.');
    process.exit(0);
  }

  run(venvPy, ['-m', 'pip', 'install', 'pyinstaller>=6.6']);
  fs.rmSync(path.join(engineDir, 'build'), { recursive: true, force: true });
  fs.rmSync(path.join(engineDir, 'dist'), { recursive: true, force: true });
  run(venvPy, ['-m', 'PyInstaller', '--noconfirm', '--clean', 'ephoto-engine.spec']);

  const out = path.join(engineDir, 'dist', 'ephoto-engine');
  const exe = path.join(out, isWin ? 'ephoto-engine.exe' : 'ephoto-engine');
  if (!fs.existsSync(exe)) throw new Error(`Build finished but ${exe} is missing`);
  run(exe, ['--selftest'], { cwd: out });

  const size = dirSize(out);
  console.log(`\nEngine built: ${out} (${(size / 1048576).toFixed(0)} MB). electron-builder will bundle it as resources/engine.`);
} catch (e) {
  console.error(`\nEngine build failed: ${e.message}`);
  process.exit(1);
}

function dirSize(dir) {
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    total += ent.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return total;
}
