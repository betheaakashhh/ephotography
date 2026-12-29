#!/usr/bin/env node
// Checks shared/models.json. Run it before a release:
//
//   node scripts/check-models.mjs            problems with the file are errors, a missing sha256 is a warning
//   node scripts/check-models.mjs --strict   a missing sha256 is an error too (the release gate)
//
// A pinned sha256 makes the app verify every model download. `npm run pin-models` fills the missing ones.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Licences we know to be permissive. Anything else is a warning to look at, not an error. */
export const KNOWN_LICENSES = ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'Unlicense', 'CC0-1.0'];

/** The keys of a top-level dict in a Python file (the block that starts at `name ... = {` and ends at a lone `}`). */
function pythonDictKeys(file, name) {
  try {
    const src = fs.readFileSync(file, 'utf8');
    const block = src.match(new RegExp(`${name}[^=]*=\\s*\\{([\\s\\S]*?)\\n\\}`));
    const kinds = [...block[1].matchAll(/^\s{4}"(\w+)":\s*\{/gm)].map((m) => m[1]);
    return kinds.length ? kinds : null;
  } catch {
    return null;
  }
}

/** Model kinds the engine can run: the keys of KIND_DEFAULTS in engine/ephoto_engine/segment.py. */
export function engineKinds(file = path.join(root, 'engine', 'ephoto_engine', 'segment.py')) {
  return pythonDictKeys(file, 'KIND_DEFAULTS');
}

/** Matting (fine-hair) model kinds the engine can run: the keys of MATTE_KINDS in engine/ephoto_engine/matte.py. */
export function engineMatteKinds(file = path.join(root, 'engine', 'ephoto_engine', 'matte.py')) {
  return pythonDictKeys(file, 'MATTE_KINDS');
}

/** Upscaling (Enhance to 2K) model kinds the engine can run: the keys of UPSCALE_KINDS in engine/ephoto_engine/enhance.py. */
export function engineUpscaleKinds(file = path.join(root, 'engine', 'ephoto_engine', 'enhance.py')) {
  return pythonDictKeys(file, 'UPSCALE_KINDS');
}

/** Returns { errors, warnings, rows }. Pure: takes the parsed registry. */
export function checkRegistry(reg, { kinds = null, matteKinds = null, upscaleKinds = null, strict = false } = {}) {
  const errors = [];
  const warnings = [];
  const rows = [];
  const models = Array.isArray(reg?.models) ? reg.models : [];
  const matting = Array.isArray(reg?.matting) ? reg.matting : [];
  const upscale = Array.isArray(reg?.upscale) ? reg.upscale : [];
  if (!models.length) errors.push('models.json has no models.');
  const seen = new Set();
  // every entry is checked the same way; an add-on must use a kind its own stage can run
  const entries = [...models.map((m) => [m, kinds]), ...matting.map((m) => [m, matteKinds]), ...upscale.map((m) => [m, upscaleKinds])];
  for (const [i, [m, kindList]] of entries.entries()) {
    const id = m?.id || `#${i + 1}`;
    const err = (t) => errors.push(`${id}: ${t}`);
    const warn = (t) => warnings.push(`${id}: ${t}`);
    if (!m?.id || !/^[a-z0-9][a-z0-9-]*$/.test(m.id)) err('id must be lower-case letters, digits and dashes');
    if (seen.has(m?.id)) err('duplicate id');
    seen.add(m?.id);
    if (!m?.name) err('missing name');
    if (kindList && !kindList.includes(m?.kind)) err(`kind "${m?.kind}" is not one the engine can run (${kindList.join(', ')})`);
    if (!kindList && !m?.kind) err('missing kind');
    if (!/^https:\/\//.test(m?.url || '')) err('url must start with https://');
    else if (/\/resolve\/main\//.test(m.url)) warn('the url points at a branch ("resolve/main"), so the file can change under a pinned hash; use a commit in the url');
    if (!(Number(m?.sizeMB) > 0)) err('sizeMB must be a positive number');
    if (!m?.license) err('missing license');
    else if (!KNOWN_LICENSES.includes(m.license)) warn(`licence "${m.license}" is not on the permissive list; read its terms before shipping`);
    const sha = m?.sha256;
    if (sha != null && !/^[0-9a-f]{64}$/.test(sha)) err('sha256 must be 64 lower-case hex characters, or null');
    if (upscale.includes(m) && !['small', 'large'].includes(m?.variant)) err('an upscaling model needs variant "small" or "large"');
    if (sha == null) (strict ? errors : warnings).push(`${id}: no sha256 pinned (run: npm run pin-models)`);
    rows.push({ id, license: m?.license || '?', sizeMB: m?.sizeMB, pinned: sha != null && /^[0-9a-f]{64}$/.test(sha), addOn: matting.includes(m) || upscale.includes(m) });
  }
  if (!models.some((m) => m?.id === reg?.default)) errors.push(`default "${reg?.default}" is not a model id`);
  return { errors, warnings, rows };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const strict = process.argv.includes('--strict');
  const reg = JSON.parse(fs.readFileSync(path.join(root, 'shared', 'models.json'), 'utf8'));
  const { errors, warnings, rows } = checkRegistry(reg, { kinds: engineKinds(), matteKinds: engineMatteKinds(), upscaleKinds: engineUpscaleKinds(), strict });
  for (const r of rows) console.log(`${r.id.padEnd(20)} ${String(r.license).padEnd(12)} ${String(r.sizeMB).padStart(5)} MB  ${r.pinned ? 'sha256 pinned' : 'NO sha256'}${r.addOn ? '  (add-on)' : ''}`);
  for (const w of warnings) console.warn(`warning: ${w}`);
  for (const e of errors) console.error(`error: ${e}`);
  if (errors.length) {
    console.error(`\nmodels.json: ${errors.length} problem(s)${strict ? ' (strict: every model needs a pinned sha256)' : ''}.`);
    process.exit(1);
  }
  console.log(`\nmodels.json ok${warnings.length ? ` (${warnings.length} warning(s))` : ''}.`);
}
