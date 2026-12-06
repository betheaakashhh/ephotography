#!/usr/bin/env node
// Writes the version from package.json into engine/ephoto_engine/__init__.py, so the engine and the app report
// the same number. It runs by itself on `npm version <x.y.z> --no-git-tag-version` (the "version" script).
//
//   node scripts/sync-version.mjs            write it
//   node scripts/sync-version.mjs --check    only check; exit code 1 when they differ
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const initFile = path.join(root, 'engine', 'ephoto_engine', '__init__.py');
const RE = /^__version__\s*=\s*["']([^"']+)["']/m;

export function engineVersion(src) {
  const m = src.match(RE);
  return m ? m[1] : null;
}
export function withVersion(src, version) {
  if (!RE.test(src)) throw new Error('no __version__ line found in engine/ephoto_engine/__init__.py');
  return src.replace(RE, `__version__ = "${version}"`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const src = fs.readFileSync(initFile, 'utf8');
  const current = engineVersion(src);
  if (process.argv.includes('--check')) {
    if (current !== version) {
      console.error(`Version mismatch: package.json ${version}, engine ${current}. Run: node scripts/sync-version.mjs`);
      process.exit(1);
    }
    console.log(`Versions match: ${version}`);
  } else if (current === version) {
    console.log(`engine version already ${version}`);
  } else {
    fs.writeFileSync(initFile, withVersion(src, version));
    console.log(`engine version ${current} -> ${version}`);
  }
}
