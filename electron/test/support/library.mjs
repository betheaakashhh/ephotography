// A library on a throwaway folder with one finished photo ('p1') and a fake engine that writes what it was asked
// for, so that tests can change things at exact moments (during a compose, during a render).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';
import { openDatabase } from '../../services/db.js';
import { LibraryPaths } from '../../services/paths.js';
import { Settings } from '../../services/settings.js';
import { Library } from '../../services/library.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const J = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-fake-'));
const dbs = [];
after(() => {
  for (const db of dbs) db.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

export const bg = (color) => ({ background: { type: 'solid', color } });

function fakeEngine() {
  const engine = {
    calls: [],
    during: {}, // method -> function run while the "engine" is busy
    async call(method, p) {
      engine.calls.push(method);
      await engine.during[method]?.(p);
      if (method === 'photo.compose') {
        fs.writeFileSync(p.out, JSON.stringify({ w: p.outW, h: p.outH, bg: p.background.color, sharpen: p.sharpen.amount }));
        return { path: p.out, width: p.outW, height: p.outH };
      }
      if (method === 'sheet.render') {
        fs.mkdirSync(p.outDir, { recursive: true });
        const files = p.pages.map((pg, i) => {
          const f = path.join(p.outDir, p.pages.length > 1 ? `sheet_p${i + 1}.jpg` : 'sheet.jpg');
          fs.writeFileSync(f, pg.placements.map((pl) => fs.readFileSync(pl.src, 'utf8')).join('\n'));
          return f;
        });
        const pdf = path.join(p.outDir, 'sheet.pdf');
        fs.writeFileSync(pdf, 'pdf');
        return { files, pdf, pixelSize: [1800, 1200] };
      }
      if (method === 'develop.render') {
        fs.writeFileSync(p.out, 'edited');
        return {};
      }
      if (method === 'image.inspect') return {};
      if (method === 'photo.process') {
        fs.mkdirSync(p.outDir, { recursive: true }); // the real engine creates it
        for (const f of ['work.jpg', 'cutout.png', 'mask.png', 'thumb.jpg']) fs.writeFileSync(path.join(p.outDir, f), 'new cut-out');
        return { work: { width: 600, height: 800 }, face: null, model: 'classic' };
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  return engine;
}

export async function setup() {
  const dir = fs.mkdtempSync(path.join(tmp, 's-'));
  const settings = new Settings(path.join(dir, 'settings.json'));
  const paths = new LibraryPaths(path.join(dir, 'library'));
  const db = await openDatabase(path.join(paths.root, 'e.db'), { preferNative: false });
  dbs.push(db);
  const engine = fakeEngine();
  const models = { resolve: () => null, resolveMatting: () => null, fallbacks: () => [] };
  const library = new Library({ db, paths, engine, settings, models, specs: J('shared/specs.json').specs, papers: J('shared/papers.json').papers, bus: new EventEmitter() });
  db.run(`INSERT INTO photos (id,name,original_hash,original_ext,width,height,status,result_json,created_at,updated_at)
          VALUES ('p1','asha.jpg','h','.jpg',600,800,'done','{"work":{"width":600,"height":800}}',1,1)`);
  fs.mkdirSync(paths.photoDir('p1'), { recursive: true });
  for (const f of ['work.jpg', 'cutout.png']) fs.writeFileSync(paths.photoFile('p1', f), 'x');
  const final = () => JSON.parse(fs.readFileSync(paths.photoFile('p1', 'final.jpg'), 'utf8'));
  const page = (s) => fs.readFileSync(paths.abs(s.files.pages[0]), 'utf8').split('\n')[0];
  const sheet = () => library.saveSheet({ name: 'order', paperId: '4x6', items: [{ photoId: 'p1', copies: 2 }] });
  const renders = () => engine.calls.filter((c) => c === 'sheet.render').length;
  return { dir, settings, paths, db, engine, library, final, page, sheet, renders };
}
