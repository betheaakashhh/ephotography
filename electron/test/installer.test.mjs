// The Windows installer skin (build/installer.nsh) cannot be compiled on Linux/macOS, so these checks
// catch the mistakes that are cheap to catch: a lost UTF-8 marker, unbalanced blocks, a page that
// points at a function that does not exist, missing artwork, wrong package.json settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyInstallerConfig, NSIS } from '../../scripts/apply-installer-config.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const nshBytes = fs.readFileSync(path.join(root, 'build', 'installer.nsh'));
const nsh = nshBytes.toString('utf8').replace(/^﻿/, '');
const code = nsh.split(/\r?\n/).filter((l) => !/^\s*;/.test(l)).join('\n');
const count = (re) => (code.match(re) || []).length;

test('installer.nsh starts with the UTF-8 marker (NSIS reads it as ANSI otherwise and the symbols turn to garbage)', () => {
  assert.deepEqual([...nshBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.ok(/[✓●○]/.test(nsh), 'the file is expected to contain the step symbols');
  assert.ok(!nsh.includes('�'), 'replacement character found: the file was saved in the wrong encoding');
});

test('installer.nsh blocks are balanced', () => {
  const pairs = [
    [/^\s*!macro\s/gim, /^\s*!macroend\b/gim, 'macro'],
    [/^\s*Function\s/gim, /^\s*FunctionEnd\b/gim, 'Function'],
    [/\$\{(If|IfNot|Unless)\}/g, /\$\{EndIf\}/g, '${If}'],
    [/\$\{Do\}/g, /\$\{Loop\}/g, '${Do}'],
    [/^\s*!if(n?def|macron?def)?\b/gim, /^\s*!endif\b/gim, '!if'],
  ];
  for (const [open, close, name] of pairs) assert.equal(count(open), count(close), `${name} blocks are not balanced`);
});

test('every custom page and page callback points at a function that exists', () => {
  const defined = new Set([...code.matchAll(/^\s*Function\s+(\S+)/gim)].map((m) => m[1].replace(/^\$\{P\}/, '').replace(/^un\./, '')));
  const used = [];
  for (const m of code.matchAll(/^\s*Page\s+custom\s+(\S+)\s+(\S+)/gim)) used.push(m[1], m[2]);
  for (const m of code.matchAll(/!define\s+MUI_(?:PAGE_CUSTOMFUNCTION_SHOW|CUSTOMFUNCTION_U?N?GUIINIT|FINISHPAGE_RUN_FUNCTION)\s+(\S+)/gi)) used.push(m[1]);
  assert.ok(used.length >= 6, 'expected the page callbacks to be found');
  for (const fn of used) assert.ok(defined.has(fn.replace(/^un\./, '')), `function ${fn} is used but not defined`);
});

test('pages are inserted from hooks electron-builder always calls', () => {
  // customPageAfterChangeDir is only called when the stock folder page is on, so nothing may depend on it
  assert.ok(!/!macro\s+customPageAfterChangeDir/i.test(code));
  for (const hook of ['customWelcomePage', 'customUnWelcomePage', 'customInit', 'customInstall', 'customInstallMode']) {
    assert.ok(new RegExp(`^\\s*!macro\\s+${hook}\\b`, 'im').test(code), `missing hook ${hook}`);
  }
  const order = ['MUI_PAGE_WELCOME', 'epLicenseCreate', 'epOptionsCreate'].map((k) => code.indexOf(k, code.indexOf('!macro customWelcomePage')));
  assert.ok(order.every((i) => i > 0) && order[0] < order[1] && order[1] < order[2], 'pages must go Welcome, License, Options');
});

test('the launch button does not depend on a shortcut or on electron-builder internals', () => {
  assert.ok(!/\$appExe|\$launchLink/.test(code));
});

function bmpInfo(file) {
  const b = fs.readFileSync(file);
  assert.equal(b.toString('latin1', 0, 2), 'BM', `${file} is not a BMP`);
  return { w: b.readInt32LE(18), h: Math.abs(b.readInt32LE(22)), bpp: b.readUInt16LE(28), compression: b.readUInt32LE(30) };
}

test('installer artwork exists with the sizes NSIS expects (24-bit, uncompressed)', () => {
  const want = { 'installerSidebar.bmp': [164, 314], 'uninstallerSidebar.bmp': [164, 314], 'installerHeader.bmp': [150, 57] };
  for (const [name, [w, h]] of Object.entries(want)) {
    const i = bmpInfo(path.join(root, 'build', name));
    assert.deepEqual([i.w, i.h, i.bpp, i.compression], [w, h, 24, 0], name);
  }
});

test('package.json has the installer settings and they point at files that exist', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const n = pkg.build.nsis;
  for (const [k, v] of Object.entries(NSIS)) assert.deepEqual(n[k], v, `build.nsis.${k}`);
  assert.ok(fs.existsSync(path.join(root, n.include)));
  for (const k of ['installerSidebar', 'uninstallerSidebar', 'installerHeader']) assert.ok(fs.existsSync(path.join(root, 'build', n[k])), k);
  assert.ok(fs.existsSync(path.join(root, pkg.scripts['installer:art'].split(' ')[1])));
  assert.equal(n.allowToChangeInstallationDirectory, false, 'the folder is chosen on our own Options page');
});

test('apply-installer-config only adds installer settings and is safe to run twice', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-inst-'));
  const file = path.join(dir, 'package.json');
  const mine = { name: 'x', version: '9.9.9', scripts: { dev: 'a' }, build: { publish: [{ repo: 'keep-me' }], nsis: { oneClick: false, shortcutName: 'Mine' } } };
  fs.writeFileSync(file, JSON.stringify(mine, null, 2).replace(/\n/g, '\r\n'));
  const run = () => import('node:child_process').then(({ execFileSync }) => execFileSync(process.execPath, [path.join(root, 'scripts', 'apply-installer-config.mjs'), file]).toString());
  return run().then(async (out1) => {
    assert.match(out1, /updated/);
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(after.version, '9.9.9');
    assert.deepEqual(after.build.publish, [{ repo: 'keep-me' }]);
    assert.equal(after.scripts.dev, 'a');
    assert.equal(after.build.nsis.include, 'build/installer.nsh');
    assert.ok(fs.readFileSync(file, 'utf8').includes('\r\n'), 'line endings are kept');
    assert.match(await run(), /already up to date/);
    assert.deepEqual(applyInstallerConfig({}).pkg.build.nsis, NSIS);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
