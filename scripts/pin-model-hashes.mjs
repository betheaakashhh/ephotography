#!/usr/bin/env node
// Downloads every model in shared/models.json once, computes its SHA-256 and writes it back,
// so the app can verify each download. Run before publishing a release:
//
//   node scripts/pin-model-hashes.mjs            all models without a hash
//   node scripts/pin-model-hashes.mjs --all      re-pin every model
//   node scripts/pin-model-hashes.mjs modnet     just one id
//
// Nothing is saved to disk except the updated JSON (the file is streamed through the hash).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'shared', 'models.json');
const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const all = args.includes('--all');
const only = args.filter((a) => !a.startsWith('--'));

// the optional add-ons (registry.matting and registry.upscale) are pinned the same way as the background-removal models
const everyModel = [...registry.models, ...(registry.matting || []), ...(registry.upscale || [])];
const targets = everyModel.filter((m) => (only.length ? only.includes(m.id) : all || !m.sha256));
if (!targets.length) {
  console.log('Every model already has a sha256. Use --all to re-pin.');
  process.exit(0);
}

for (const m of targets) {
  process.stdout.write(`${m.id}: downloading ${m.url}\n`);
  const res = await fetch(m.url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    console.error(`  failed: HTTP ${res.status}`);
    continue;
  }
  const total = Number(res.headers.get('content-length')) || 0;
  const hash = crypto.createHash('sha256');
  let got = 0;
  let last = 0;
  for await (const chunk of res.body) {
    hash.update(chunk);
    got += chunk.length;
    if (Date.now() - last > 500) {
      last = Date.now();
      process.stdout.write(`\r  ${(got / 1048576).toFixed(0)} MB${total ? ` / ${(total / 1048576).toFixed(0)} MB` : ''}   `);
    }
  }
  m.sha256 = hash.digest('hex');
  m.sizeMB = Math.round(got / 1048576);
  process.stdout.write(`\r  ${m.sizeMB} MB  sha256 ${m.sha256}\n`);
  fs.writeFileSync(file, JSON.stringify(registry, null, 2) + '\n');
}
console.log(`Updated ${path.relative(root, file)}`);
