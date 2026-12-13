#!/usr/bin/env node
// Runs every automatic test in one go and prints one line per part:
//   1. JavaScript tests (shared, electron, renderer)
//   2. shared/models.json check (a missing sha256 is only a warning here; the release gate is --strict)
//   3. engine unit tests (Python)
//
//   npm run test:all
//   node scripts/test-all.mjs --skip-engine      when there is no Python environment yet
//
// Both the engine tests and the JavaScript tests that start the engine use engine/.venv when it exists
// (npm run setup:engine). Without it: EPHOTO_PYTHON, else python3 / python.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const skipEngine = process.argv.includes('--skip-engine');

const testFiles = ['shared/test', 'electron/test', 'renderer/test'].flatMap((dir) => {
  const abs = path.join(root, dir);
  return fs.existsSync(abs) ? fs.readdirSync(abs).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.join(dir, f)) : [];
});

const venv = path.join(root, 'engine', '.venv', isWin ? 'Scripts/python.exe' : 'bin/python');

// The app picks EPHOTO_PYTHON before engine/.venv. A plain system Python has no onnxruntime, so the engine would
// not start and the engine tests in the JavaScript suite would time out. When the venv exists, use it.
const jsEnv = { ...process.env };
if (fs.existsSync(venv)) delete jsEnv.EPHOTO_PYTHON;

function findPython() {
  const candidates = [fs.existsSync(venv) ? [venv, []] : null, process.env.EPHOTO_PYTHON ? [process.env.EPHOTO_PYTHON, []] : null,
    ...(isWin ? [['py', ['-3']], ['python', []]] : [['python3', []], ['python', []]])].filter(Boolean);
  for (const [cmd, pre] of candidates) {
    const r = spawnSync(cmd, [...pre, '-c', 'import numpy, cv2'], { encoding: 'utf8' });
    if (r.status === 0) return { cmd, pre };
  }
  return null;
}

const parts = [];
function part(name, cmd, args, cwd = root, env = process.env) {
  console.log(`\n=== ${name} ===`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd, env });
  parts.push({ name, ok: r.status === 0 });
}

part('JavaScript tests', process.execPath, ['--test', ...testFiles], root, jsEnv);
part('Model registry', process.execPath, [path.join('scripts', 'check-models.mjs')]);
if (skipEngine) {
  parts.push({ name: 'Engine tests', ok: true, skipped: true });
} else {
  const py = findPython();
  if (!py) {
    console.error('\nNo Python environment with numpy and opencv was found. Run: npm run setup:engine');
    parts.push({ name: 'Engine tests', ok: false });
  } else {
    part('Engine tests', py.cmd, [...py.pre, '-m', 'unittest', 'discover', '-s', 'tests'], path.join(root, 'engine'));
  }
}

console.log('\n=== Summary ===');
for (const p of parts) console.log(`${p.ok ? (p.skipped ? 'SKIP' : 'PASS') : 'FAIL'}  ${p.name}`);
process.exit(parts.every((p) => p.ok) ? 0 : 1);
