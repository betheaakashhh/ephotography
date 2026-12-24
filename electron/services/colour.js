// Printer-aware colour: the parts around the engine that are not a sheet export - the soft-proof picture, the A/B colour
// test sheet and the paper-white check. Pure Node (no Electron imports) so it is unit-testable.
//
// Nothing here changes a photo or a sheet in the library. The soft-proof and the test sheet are made in the library's
// scratch folder; the paper-white check only reads.
import fs from 'node:fs';
import path from 'node:path';
import { colourConfig, PRESETS, presetSettings, specPurpose } from '../../shared/print-colour.js';
import { parseJson } from './db.js';

const TMP_PREFIX = 'colour-';

export class ColourService {
  /** @param {{engine, settings, profiles, library, paths, papers: object[], log?: object}} deps */
  constructor(deps) {
    Object.assign(this, deps);
  }

  /** The current settings as the engine takes them, or `{ok:false, error}`. Ignores the ID lock (that is per sheet). */
  config() {
    const id = this.settings.get('print.colourProfile');
    return colourConfig((k) => this.settings.get(k), this.settings.get('print.colourMode') === 'profile' ? this.profiles.pathOf(id) : null);
  }

  /** Put a preset in place (all its settings; the chosen printer profile is kept). */
  applyPreset(id) {
    const preset = PRESETS.find((p) => p.id === id);
    if (!preset) throw new Error('Unknown preset');
    return this.settings.setMany(presetSettings(preset));
  }

  /** Remove an imported profile. If it was the chosen one, the colour option goes back to off rather than exporting something unexpected. */
  removeProfile(id) {
    const gone = this.profiles.remove(id);
    if (gone && this.settings.get('print.colourProfile') === id) {
      const reset = { 'print.colourProfile': '' };
      if (this.settings.get('print.colourMode') === 'profile') Object.assign(reset, { 'print.colourMode': 'off', 'print.colourPreset': 'off' });
      this.settings.setMany(reset);
    }
    return gone;
  }

  _paper(paperId) {
    return this.papers.find((p) => p.id === paperId) || this.papers.find((p) => p.id === this.settings.get('print.paper')) || this.papers[0];
  }

  _scratch(name) {
    const dir = this.paths.tmp(`${TMP_PREFIX}${name}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Delete scratch files older than a few minutes (the soft-proof picture and test sheets are throw-away). */
  sweep(maxAgeMs = 10 * 60 * 1000) {
    const tmp = this.paths.tmp('');
    let names = [];
    try {
      names = fs.readdirSync(tmp);
    } catch {
      return;
    }
    for (const n of names) {
      if (!n.startsWith(TMP_PREFIX)) continue;
      const f = path.join(tmp, n);
      try {
        if (Date.now() - fs.statSync(f).mtimeMs > maxAgeMs) fs.rmSync(f, { recursive: true, force: true });
      } catch {
        /* already gone */
      }
    }
  }

  /**
   * A picture of how the print will look on screen.
   * @param {{photoId?: string, chart?: boolean, simulatePaper?: boolean, maxSide?: number, raw?: boolean}} o  raw = the same picture without any colour handling (for the "before" side)
   */
  async softproof({ photoId = null, chart = false, simulatePaper = false, maxSide = 1400, raw = false } = {}) {
    this.sweep();
    const cfg = this.config();
    if (!cfg.ok) throw new Error(cfg.error);
    const dir = this._scratch(`proof-${Date.now()}`);
    let src;
    if (chart || !photoId) {
      const r = await this.engine.call('colour.testsheet', { paper: { w: 152.4, h: 101.6 }, dpi: 150, outDir: dir, baseName: 'chart', formats: ['png'], colour: null });
      src = r.files[0];
    } else {
      src = this.paths.photoFile(photoId, 'final.jpg');
      if (!fs.existsSync(src)) throw new Error('Process this photo first - there is no print-ready picture to proof yet.');
    }
    const out = path.join(dir, 'proof.jpg');
    const r = await this.engine.call('colour.softproof', { src, out, colour: raw ? null : cfg.cfg, simulatePaper, maxSide });
    return { url: `ephoto://lib/${this.paths.rel(out)}?v=${Date.now()}`, width: r.width, height: r.height, mode: r.mode, note: r.note || null, intent: r.intent || null, simulatePaper: !!r.simulatePaper, source: chart || !photoId ? 'chart' : 'photo' };
  }

  /**
   * Make the colour test sheet in the scratch folder; the caller copies the files where the user chose.
   * @param {{paperId?: string, dpi?: number, format?: 'pdf'|'png'}} o
   */
  async testSheet({ paperId, dpi, format = 'pdf' } = {}) {
    this.sweep();
    const cfg = this.config();
    if (!cfg.ok) throw new Error(cfg.error);
    const paper = this._paper(paperId);
    const dir = this._scratch(`test-${Date.now()}`);
    const profileId = this.settings.get('print.colourProfile');
    const label = cfg.mode === 'profile' ? this.profiles.get(profileId)?.name || '' : '';
    const r = await this.engine.call('colour.testsheet', {
      paper: { w: Math.min(paper.w, paper.h), h: Math.max(paper.w, paper.h) },
      dpi: Number(dpi || this.settings.get('print.dpi')),
      outDir: dir,
      baseName: 'colour-test',
      formats: [format === 'png' ? 'png' : 'pdf'],
      colour: cfg.cfg,
      label,
    });
    const file = format === 'png' ? r.files[0] : r.pdf;
    return { dir, file, colour: r.colour, paper: { id: paper.id, name: paper.name } };
  }

  /**
   * The paper-white check for finished photos (reads only). ID photos are judged as they are (colour never applies to
   * them); regular photos are judged through the current colour settings.
   */
  async check(photoIds) {
    const ids = [...new Set(photoIds || [])];
    if (!ids.length) throw new Error('Choose at least one photo');
    const cfg = this.config();
    if (!cfg.ok) throw new Error(cfg.error);
    const rows = ids.map((id) => {
      const row = this.library.db.get('SELECT name, customer, edit_json FROM photos WHERE id=@id AND deleted=0', { id });
      if (!row) throw new Error('Photo not found');
      const file = this.paths.photoFile(id, 'final.jpg');
      return { id, name: row.customer || row.name, file: fs.existsSync(file) ? file : null, regular: specPurpose(this.library.spec(parseJson(row.edit_json, {}).specId)) === 'photo' };
    });
    const results = new Map();
    for (const regular of [false, true]) {
      const group = rows.filter((r) => r.regular === regular && r.file);
      if (!group.length) continue;
      const r = await this.engine.call('colour.check', { photos: group.map((g) => g.file), colour: regular ? cfg.cfg : null });
      group.forEach((g, i) => results.set(g.id, { ...r.photos[i], colourApplied: regular && !!cfg.cfg, whiteSendsAs: r.whiteSendsAs }));
    }
    const photos = rows.map((r) => ({ id: r.id, name: r.name, regular: r.regular, ...(results.get(r.id) || { verdict: 'unprocessed', message: 'Not processed yet, nothing to check.' }) }));
    return { photos, problems: photos.filter((p) => p.verdict === 'tint' || p.verdict === 'grey').length };
  }
}
