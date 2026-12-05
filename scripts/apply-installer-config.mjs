// Adds the installer settings to package.json without touching anything else in it
// (version, publish target, dependencies stay as they are).
//
//   node scripts/apply-installer-config.mjs            edits ./package.json
//   node scripts/apply-installer-config.mjs path\to\package.json
//
// Safe to run twice. Prints what it changed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const NSIS = {
  oneClick: false,
  perMachine: false,
  allowToChangeInstallationDirectory: false, // the folder is chosen on our own Options page
  createDesktopShortcut: true,
  createStartMenuShortcut: true,
  shortcutName: 'ePhotography Studio',
  artifactName: 'ePhotography-Studio-Setup-${version}.${ext}',
  include: 'build/installer.nsh',
  installerSidebar: 'installerSidebar.bmp',
  uninstallerSidebar: 'uninstallerSidebar.bmp',
  installerHeader: 'installerHeader.bmp',
  runAfterFinish: true,
  warningsAsErrors: false, // set true once a build prints no warnings
};
export const SCRIPTS = { 'installer:art': 'node scripts/build-installer-art.mjs' };

/** Returns { pkg, changes } for a parsed package.json object. */
export function applyInstallerConfig(pkg) {
  const changes = [];
  pkg.scripts = pkg.scripts || {};
  for (const [k, v] of Object.entries(SCRIPTS)) {
    if (pkg.scripts[k] !== v) changes.push(`scripts.${k}`), (pkg.scripts[k] = v);
  }
  pkg.build = pkg.build || {};
  const before = pkg.build.nsis || {};
  const after = { ...before, ...NSIS };
  for (const k of Object.keys(NSIS)) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) changes.push(`build.nsis.${k}`);
  }
  pkg.build.nsis = after;
  return { pkg, changes };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const file = path.resolve(process.argv[2] || 'package.json');
  const raw = fs.readFileSync(file, 'utf8');
  const crlf = raw.includes('\r\n');
  const { pkg, changes } = applyInstallerConfig(JSON.parse(raw));
  if (!changes.length) {
    console.log(`${file}: already up to date`);
  } else {
    let out = JSON.stringify(pkg, null, 2) + '\n';
    if (crlf) out = out.replace(/\n/g, '\r\n');
    fs.writeFileSync(file, out);
    console.log(`${file}: updated\n  ` + changes.join('\n  '));
  }
}
