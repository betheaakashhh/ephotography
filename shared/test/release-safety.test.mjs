// Guards for release safety: one version everywhere, a licence that agrees with the LICENSE file, the checks
// that GitHub runs before a release, and the helper scripts themselves.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { engineVersion, withVersion } from '../../scripts/sync-version.mjs';
import { applyPackageConfig, SCRIPTS, LICENSE } from '../../scripts/apply-package-config.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const pkg = JSON.parse(read('package.json'));

test('the engine reports the same version as the app', () => {
  const v = engineVersion(read('engine', 'ephoto_engine', '__init__.py'));
  assert.equal(v, pkg.version, `engine ${v} but package.json ${pkg.version}: run  node scripts/sync-version.mjs`);
});

test('engineVersion and withVersion read and rewrite only the version line', () => {
  const src = '"""Engine."""\n\n__version__ = "2.0.0"\nOTHER = 1\n';
  assert.equal(engineVersion(src), '2.0.0');
  assert.equal(withVersion(src, '2.3.1'), '"""Engine."""\n\n__version__ = "2.3.1"\nOTHER = 1\n');
  assert.equal(engineVersion('no version here'), null);
  assert.throws(() => withVersion('no version here', '1.0.0'), /__version__/);
});

test('the licence in package.json agrees with the LICENSE file', () => {
  const file = path.join(root, 'LICENSE');
  if (pkg.license === 'MIT') {
    assert.ok(fs.existsSync(file), 'package.json says MIT but there is no LICENSE file in the project root');
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /^\s*MIT License/i, 'LICENSE does not start with "MIT License"');
    assert.match(text, /Permission is hereby granted, free of charge/);
    assert.match(text, /THE SOFTWARE IS PROVIDED "AS IS"/);
  } else {
    assert.ok(!fs.existsSync(file), `package.json says ${pkg.license} but a LICENSE file exists: make them agree`);
  }
});

test('the README covers the licence and the minimum Windows version', () => {
  const readme = read('README.md');
  assert.match(readme, /^## Licence/m);
  assert.match(readme, /Windows 10/);
  assert.ok(!/ePhotography-Studio-Setup-\d+\.\d+\.\d+\.exe/.test(readme), 'the README names a fixed version; use <version>');
});

test('package.json has the release-safety settings', () => {
  assert.equal(pkg.license, LICENSE);
  for (const [k, v] of Object.entries(SCRIPTS)) assert.equal(pkg.scripts[k], v, `scripts.${k}`);
});

test('the GitHub release workflow checks hashes and runs all tests before it builds', () => {
  const wf = read('.github', 'workflows', 'release.yml');
  const at = (s) => wf.indexOf(s);
  assert.ok(at('check-models.mjs --strict') > 0, 'hash gate missing');
  assert.ok(at('npm run test:all') > 0, 'tests missing');
  assert.ok(at('check-models.mjs --strict') < at('npm run release:win'), 'the hash gate must run before the build');
  assert.ok(at('npm run test:all') < at('npm run release:win'), 'the tests must run before the build');
  assert.ok(at('npm run setup:engine') < at('npm run test:all'), 'the engine environment must exist before the tests');
  const ci = read('.github', 'workflows', 'ci.yml');
  assert.match(ci, /pull_request/);
  assert.match(ci, /npm run test:all/);
});

test('the workflows do not point the app at the system Python while the tests run', () => {
  // EPHOTO_PYTHON wins over engine/.venv inside the app. Set to the system Python it has no onnxruntime, the engine
  // never starts and the tests fail (seen on the first GitHub run). It is only for creating the venv.
  for (const file of ['release.yml', 'ci.yml']) {
    const wf = read('.github', 'workflows', file);
    const step = wf.split(/^ {6}- /m).find((b) => /name: Run all tests/.test(b));
    assert.ok(step, `${file}: no "Run all tests" step`);
    assert.ok(!/EPHOTO_PYTHON/.test(step), `${file}: "Run all tests" must not set EPHOTO_PYTHON`);
  }
});

test('apply-package-config only touches the licence and the new scripts, and is safe to run twice', () => {
  const mine = { name: 'x', version: '9.9.9', license: 'UNLICENSED', scripts: { dev: 'a', test: 'b' }, build: { publish: [{ repo: 'keep-me' }] } };
  const { pkg: out, changes } = applyPackageConfig(structuredClone(mine));
  assert.ok(changes.length > 5);
  assert.equal(out.license, 'MIT');
  assert.equal(out.version, '9.9.9');
  assert.equal(out.scripts.dev, 'a');
  assert.equal(out.scripts.test, 'b');
  assert.deepEqual(out.build, mine.build);
  assert.equal(applyPackageConfig(out).changes.length, 0);
});

test('the command line tool keeps CRLF line endings and prints "already up to date" the second time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-pkg-'));
  try {
    const file = path.join(dir, 'package.json');
    fs.writeFileSync(file, JSON.stringify({ name: 'x', version: '1.0.0', scripts: {} }, null, 2).replace(/\n/g, '\r\n'));
    const run = () => execFileSync(process.execPath, [path.join(root, 'scripts', 'apply-package-config.mjs'), file]).toString();
    assert.match(run(), /updated/);
    assert.ok(fs.readFileSync(file, 'utf8').includes('\r\n'));
    assert.match(run(), /already up to date/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('"npm version" runs the sync by itself (so the engine version cannot be forgotten)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-ver-'));
  try {
    fs.mkdirSync(path.join(dir, 'engine', 'ephoto_engine'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(path.join(root, 'scripts', 'sync-version.mjs'), path.join(dir, 'scripts', 'sync-version.mjs'));
    fs.writeFileSync(path.join(dir, 'engine', 'ephoto_engine', '__init__.py'), '__version__ = "1.0.0"\n');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { version: SCRIPTS.version } }));
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    execFileSync(npm, ['version', '1.2.3', '--no-git-tag-version'], { cwd: dir, stdio: 'pipe', shell: process.platform === 'win32' });
    assert.match(fs.readFileSync(path.join(dir, 'engine', 'ephoto_engine', '__init__.py'), 'utf8'), /__version__ = "1.2.3"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only a version tag can publish a release', () => {
  const step = read('.github', 'workflows', 'release.yml').split(/^ {6}- /m).find((b) => b.includes('npm run release:win'));
  assert.match(step, /if: startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  // electron-builder publishes by itself on CI unless told not to
  assert.match(read('.github', 'workflows', 'release.yml'), /npm run dist:win -- --publish never/);
});
