// Release-safety settings for package.json, applied without touching anything else in it
// (version, publish target, dependencies and the installer settings stay as they are).
//
//   node scripts/apply-package-config.mjs            edits ./package.json
//   node scripts/apply-package-config.mjs path\to\package.json
//
// Safe to run twice. Prints what it changed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LICENSE = 'MIT';
const strict = 'node scripts/check-models.mjs --strict';
export const SCRIPTS = {
  'test:all': 'node scripts/test-all.mjs',
  'check-models': 'node scripts/check-models.mjs',
  'check-models:strict': strict,
  // npm runs a "pre<name>" script by itself before <name>: a release cannot start with unpinned models
  prerelease: strict,
  'prerelease:win': strict,
  'prerelease:mac': strict,
  'prerelease:linux': strict,
  // runs by itself on `npm version`, so the engine reports the same version as the app
  version: 'node scripts/sync-version.mjs',
};

/** Returns { pkg, changes } for a parsed package.json object. */
export function applyPackageConfig(pkg) {
  const changes = [];
  if (pkg.license !== LICENSE) changes.push(`license ${pkg.license ?? '(none)'} -> ${LICENSE}`), (pkg.license = LICENSE);
  pkg.scripts = pkg.scripts || {};
  for (const [k, v] of Object.entries(SCRIPTS)) {
    if (pkg.scripts[k] !== v) changes.push(`scripts.${k}`), (pkg.scripts[k] = v);
  }
  return { pkg, changes };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const file = path.resolve(process.argv[2] || 'package.json');
  const raw = fs.readFileSync(file, 'utf8');
  const crlf = raw.includes('\r\n');
  const { pkg, changes } = applyPackageConfig(JSON.parse(raw));
  if (!changes.length) {
    console.log(`${file}: already up to date`);
  } else {
    let out = JSON.stringify(pkg, null, 2) + '\n';
    if (crlf) out = out.replace(/\n/g, '\r\n');
    fs.writeFileSync(file, out);
    console.log(`${file}: updated\n  ` + changes.join('\n  '));
  }
}
