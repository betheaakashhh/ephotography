// The complete API the renderer can call (window.ephoto.invoke(method, ...args)).
// One whitelist object = easy to audit; nothing else from Node is exposed.
import { BrowserWindow, clipboard, dialog, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { suggestedName, uniqueName } from '../shared/enhance.js';
import { PRESETS } from '../shared/print-colour.js';

export function buildApi(ctx) {
  const { app, settings, library, batch, models, printer, sync, engine, paths, log, specsFile, papers, profiles, colour, enhance, getWindow, restartEngine } = ctx;
  const win = () => getWindow() || BrowserWindow.getFocusedWindow();
  // files saved for the user in this session: the only ones outside the library that may be shown in the file manager
  const saved = new Set();
  const saveDialog = async (title, defaultName, filters) => {
    const r = await dialog.showSaveDialog(win(), { title, defaultPath: path.join(app.getPath('documents'), defaultName), filters, properties: ['showOverwriteConfirmation', 'createDirectory'] });
    if (r.canceled) return null;
    saved.add(path.resolve(r.filePath));
    return r.filePath;
  };
  const dialogPickFolder = async (title) => {
    const r = await dialog.showOpenDialog(win(), { title, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  };
  // the colour result without the engine dictionary (it holds file paths the renderer has no use for)
  const publicColour = ({ cfg, ...rest } = {}) => rest;
  const safeName = (s) => String(s || 'photo').replace(/\.[^.]+$/, '').replace(/[^\w\- ]+/g, '_').slice(0, 60) || 'photo';

  return {
    // ------------------------------------------------------------------ app
    'app.bootstrap': () => ({
      version: app.getVersion(),
      platform: process.platform,
      settings: settings.publicValues(),
      specs: library.allSpecs(),
      backgrounds: specsFile.backgrounds,
      papers: papers.papers,
      dpiOptions: papers.dpiOptions,
      models: models.list(),
      profiles: profiles.list(),
      folders: library.folders(),
      stats: library.stats(),
      batch: batch.summary(),
      sync: sync.status(),
      engine: { state: engine.state, info: ctx.engineInfo || null },
      update: ctx.updater?.status() || null,
      dbDriver: ctx.db.driver,
      libraryRoot: paths.root,
      logs: log.recent(),
    }),
    'app.stats': () => library.stats(),
    /** One-shot: files passed on the command line and the "What's new" range after an update. */
    'app.startupActions': () => {
      const s = ctx.startup || {};
      ctx.startup = { openFiles: [], whatsNew: null };
      return { openFiles: s.openFiles || [], whatsNew: s.whatsNew || null };
    },

    // ------------------------------------------------------------- settings
    'settings.set': (key, value) => settings.set(key, value),
    'settings.setMany': (obj) => settings.setMany(obj),
    'settings.reset': (key) => settings.reset(key),

    // ---------------------------------------------------------------- specs
    'specs.list': () => library.allSpecs(),
    'specs.save': (spec) => library.saveCustomSpec(spec),
    'specs.delete': (id) => library.deleteCustomSpec(id),

    // -------------------------------------------------------------- folders
    'folders.list': () => library.folders(),
    'folders.create': (name, parentId) => library.createFolder(name, parentId),
    'folders.rename': (id, name) => library.renameFolder(id, name),
    'folders.move': (id, parentId) => library.moveFolder(id, parentId),
    'folders.delete': (id) => library.deleteFolder(id),
    'folders.setCloud': (id, on) => library.setFolderCloud(id, on),

    // --------------------------------------------------------------- photos
    'photos.list': (q) => library.photos(q || {}),
    'photos.get': (id) => library.photo(id),
    'photos.import': async (inputs, folderId = null) => {
      const r = await library.importFiles(inputs, folderId, { onProgress: (p) => ctx.bus.emit('import:progress', p) });
      if (r.ids.length && settings.get('ai.autoProcess')) batch.enqueue(r.ids, { name: `Import of ${r.ids.length}` });
      return r;
    },
    'photos.update': (id, patch) => library.updatePhoto(id, patch),
    'photos.move': (ids, folderId) => library.movePhotos(ids, folderId),
    'photos.delete': (ids) => library.deletePhotos(ids),
    'photos.setCloud': (ids, on) => library.setPhotosCloud(ids, on),
    'photos.saveEdit': (id, edit) => library.saveEdit(id, edit),
    'photos.process': (ids, opts = {}) => batch.enqueue(ids, opts),
    'photos.compose': (id, opts) => library.composePhoto(id, opts),
    'photos.saveMask': (id, bytes) => library.saveMask(id, Buffer.from(bytes)),
    'photos.developPreview': (id, retouch) => library.developPreview(id, retouch),
    'photos.applyDevelop': async (id, develop) => {
      const r = await library.applyDevelop(id, develop);
      if (r.reprocess) batch.enqueue([id], { name: r.photo.name });
      return { photo: library.photo(id), reprocessing: r.reprocess };
    },
    'photos.export': async (id, format = 'jpg') => {
      const p = library.photo(id);
      const dest = await saveDialog('Export print-ready photo', `${safeName(p.name)}_${p.edit.specId}.${format}`, [{ name: format.toUpperCase(), extensions: [format] }]);
      if (!dest) return null;
      const r = await library.exportPhoto(id, dest, { format });
      saved.add(path.resolve(r.path)); // the extension may have been added to what was chosen
      return r;
    },
    'photos.exportDigital': async (id) => {
      const p = library.photo(id);
      const dest = await saveDialog('Save online-upload copy', `${safeName(p.name)}_upload.jpg`, [{ name: 'JPEG', extensions: ['jpg'] }]);
      return dest ? library.exportDigital(id, dest) : null;
    },
    'photos.exportCutout': async (id) => {
      const p = library.photo(id);
      const dest = await saveDialog('Save transparent cut-out', `${safeName(p.name)}_cutout.png`, [{ name: 'PNG', extensions: ['png'] }]);
      return dest ? library.exportCutout(id, dest) : null;
    },

    // --------------------------------------------------------------- sheets
    'sheets.list': () => library.sheets(),
    'sheets.get': (id) => library.sheet(id),
    'sheets.save': (data) => library.saveSheet(data),
    'sheets.render': (id) => library.renderSheet(id, { onProgress: (p) => ctx.bus.emit('sheet:progress', { id, ...p }) }),
    'sheets.delete': (id) => library.deleteSheet(id),
    'sheets.setCloud': (id, on) => library.setSheetCloud(id, on),
    'sheets.print': (id, opts) => printer.printSheet(id, opts),
    // Exports use the colour settings (Print colour) when they apply to the sheet; the Print button never does.
    'sheets.exportPdf': async (id) => {
      let s = library.sheet(id);
      const info = library.sheetColour(s);
      if (info.error) throw new Error(info.error);
      if (!info.cfg) s = await library.ensureSheet(id);
      if (!info.cfg && !s.files.pdf) s = await library.renderSheet(id);
      const dest = await saveDialog('Save print sheet as PDF', `${safeName(s.name)}.pdf`, [{ name: 'PDF', extensions: ['pdf'] }]);
      if (!dest) return null;
      if (info.cfg) {
        const r = await library.renderSheetColour(id, 'pdf', { onProgress: (p) => ctx.bus.emit('sheet:progress', { id, ...p }) });
        try {
          fs.copyFileSync(r.pdf, dest);
        } finally {
          fs.rmSync(r.dir, { recursive: true, force: true });
        }
        return { path: dest, colour: publicColour(r.colour) };
      }
      fs.copyFileSync(paths.abs(s.files.pdf), dest);
      return { path: dest, colour: publicColour(info) };
    },
    'sheets.exportJpg': async (id) => {
      let s = library.sheet(id);
      const info = library.sheetColour(s);
      if (info.error) throw new Error(info.error);
      if (!info.cfg) s = await library.ensureSheet(id);
      const dest = await saveDialog('Save print sheet as JPEG', `${safeName(s.name)}.jpg`, [{ name: 'JPEG', extensions: ['jpg'] }]);
      if (!dest) return null;
      const { dir, name, ext } = path.parse(dest); // any extension (.jpeg too) must give each page its own name
      const put = (files) => files.forEach((f, i) => fs.copyFileSync(f, i === 0 ? dest : path.join(dir, `${name}_p${i + 1}${ext || '.jpg'}`)));
      if (info.cfg) {
        const r = await library.renderSheetColour(id, 'jpg', { onProgress: (p) => ctx.bus.emit('sheet:progress', { id, ...p }) });
        try {
          put(r.files);
        } finally {
          fs.rmSync(r.dir, { recursive: true, force: true });
        }
        return { path: dest, pages: r.files.length, colour: publicColour(r.colour) };
      }
      put(s.files.pages.map((p) => paths.abs(p)));
      return { path: dest, pages: s.files.pages.length, colour: publicColour(info) };
    },
    /** What the colour settings do for this sheet's exports (shown in the sheet editor). */
    'sheets.colourInfo': (id) => publicColour(library.sheetColour(id)),

    // ---------------------------------------------------------------- batch
    'batch.jobs': () => batch.jobs(),
    'batch.summary': () => batch.summary(),
    'batch.pause': (jobId) => batch.pause(jobId),
    'batch.resume': (jobId) => batch.resume(jobId),
    'batch.cancel': (jobId) => batch.cancel(jobId),
    'batch.retry': (jobId) => batch.retryFailed(jobId),
    'batch.clear': () => batch.clearFinished(),

    // --------------------------------------------------------------- models
    'models.list': () => models.list(),
    'models.download': (id) => {
      models.download(id).catch(() => {});
      return true;
    },
    'models.cancel': (id) => models.cancel(id),
    'models.remove': (id) => models.remove(id),
    'models.verify': (id) => models.verify(id),
    // forget that a model failed on the GPU and let the engine try the GPU again
    'models.retryGpu': async (id) => {
      models.clearGpuBlock(id);
      await ctx.configureEngine?.();
      log.info(`GPU re-enabled for ${id || 'all models'} - it will be tried on the next photo`);
      return true;
    },
    'models.import': async (id) => {
      const r = await dialog.showOpenDialog(win(), { title: 'Choose model file (.onnx)', filters: [{ name: 'ONNX model', extensions: ['onnx'] }], properties: ['openFile'] });
      if (r.canceled || !r.filePaths[0]) return null;
      await models.importFile(id, r.filePaths[0]);
      return models.list();
    },

    // ---------------------------------------------------------------- print
    'print.printers': () => printer.printers(),
    'print.calibration': (paperId, printerName, apply) => printer.printCalibration({ paper: papers.papers.find((p) => p.id === paperId) || papers.papers[0], printer: printerName, applyCalibration: apply }),

    // --------------------------------------------------------- print colour
    'colour.presets': () => PRESETS,
    'colour.profiles': () => profiles.list(),
    'colour.importProfile': async () => {
      const r = await dialog.showOpenDialog(win(), { title: 'Choose a printer colour profile (.icc)', filters: [{ name: 'ICC colour profile', extensions: ['icc', 'icm'] }], properties: ['openFile'] });
      if (r.canceled || !r.filePaths[0]) return null;
      return profiles.importFile(r.filePaths[0]);
    },
    'colour.renameProfile': (id, name) => profiles.rename(id, name),
    'colour.removeProfile': (id) => colour.removeProfile(id),
    'colour.applyPreset': (id) => colour.applyPreset(id),
    'colour.softproof': (o) => colour.softproof(o || {}),
    'colour.check': (photoIds) => colour.check(photoIds),
    'colour.testSheet': async (o = {}) => {
      const format = o.format === 'png' ? 'png' : 'pdf';
      const dest = await saveDialog('Save the colour test sheet', `colour-test-sheet.${format}`, [{ name: format.toUpperCase(), extensions: [format] }]);
      if (!dest) return null;
      const r = await colour.testSheet({ ...o, format });
      try {
        fs.copyFileSync(r.file, dest);
      } finally {
        fs.rmSync(r.dir, { recursive: true, force: true });
      }
      return { path: dest, colour: r.colour, paper: r.paper };
    },

    // ------------------------------------------------------- enhance to 2K
    'enhance.status': () => enhance.status(),
    'enhance.pickFiles': async () => {
      const r = await dialog.showOpenDialog(win(), { title: 'Choose pictures to enlarge', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Pictures', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'tif', 'tiff'] }] });
      return r.canceled ? [] : r.filePaths.map((p) => ({ path: p, name: path.basename(p) }));
    },
    'enhance.plan': (item, target) => enhance.plan(item, target),
    'enhance.preview': (item, o) => enhance.preview(item, o || {}),
    'enhance.run': async (o = {}) => {
      const items = Array.isArray(o.items) ? o.items : [];
      const format = o.format === 'png' ? 'png' : 'jpg';
      // say what is wrong before asking where to save: nobody should choose a folder for a run that cannot start
      enhance.ready(items);
      // where first, then the long work: one result -> a file name, several -> a folder
      let dest;
      if (items.length === 1) {
        const name = enhance.describe(items[0]).name;
        const file = await saveDialog('Save the enlarged picture', suggestedName(name, o.target, format), [{ name: format === 'png' ? 'PNG' : 'JPEG', extensions: [format] }]);
        if (!file) return null;
        if (file.toLowerCase().endsWith(`.${format}`)) dest = { file };
        else {
          // the dialog asked about the name without the ending; the name with it may belong to another file: never replace that unasked
          const dir = path.dirname(file);
          dest = { file: path.join(dir, uniqueName(`${path.basename(file)}.${format}`, (n) => fs.existsSync(path.join(dir, n)))) };
        }
      } else {
        const dir = await dialogPickFolder('Choose the folder for the enlarged pictures');
        if (!dir) return null;
        dest = { dir };
      }
      const r = await enhance.run({ items, target: o.target, format, dest });
      // "Show in folder" is limited to the library and to files saved for the user; the enlarged pictures are the latter
      for (const x of r.results || []) if (x.output) saved.add(path.resolve(x.output));
      return { ...r, dest };
    },
    'enhance.cancel': () => enhance.cancel(),

    // ----------------------------------------------------------------- sync
    'sync.status': () => sync.status(),
    'sync.now': () => sync.sync(),
    'sync.test': () => sync.test(),
    'sync.share': async (entity, id) => {
      // share what the sheet or photo looks like now, not an older render
      if (entity === 'sheets') {
        const s = await library.ensureSheet(id);
        if (!s.files.pdf) await library.renderSheet(id);
      } else if (library.photo(id)?.status === 'done') await library.ensureFinal(id, settings.get('print.dpi'));
      return sync.shareLink(entity, id);
    },
    'sync.cleanup': () => sync.cleanup(),
    'sync.detect': (force) => sync.detect(!!force),

    // --------------------------------------------------------------- update
    'update.status': () => ctx.updater.status(),
    'update.check': (o) => ctx.updater.check({ manual: o?.manual !== false }),
    'update.download': () => ctx.updater.download(),
    'update.install': () => ctx.updater.install(),
    'update.releaseNotes': (version, from) => ctx.updater.releaseNotes(version || app.getVersion(), from || null),
    'sync.inspectFolder': (folder) => sync.inspectFolder(folder),
    'sync.useFolder': (folder) => sync.useFolder(folder),

    // --------------------------------------------------------------- engine
    'engine.info': () => engine.call('engine.info'),
    'engine.restart': () => restartEngine(),

    // ----------------------------------------------------- dialogs & shell
    // links in guides / release notes open in the user's browser (https only)
    'app.openExternal': async (url) => {
      const u = new URL(String(url));
      if (u.protocol !== 'https:') throw new Error('Only https links can be opened');
      await shell.openExternal(u.href);
      return true;
    },
    'dialog.importImages': async (folders = false) => {
      const r = await dialog.showOpenDialog(win(), {
        title: folders ? 'Import a folder of photos' : 'Import photos',
        properties: folders ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'],
        filters: folders ? undefined : [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'tif', 'tiff', 'heic', 'heif'] }],
      });
      return r.canceled ? [] : r.filePaths;
    },
    'dialog.pickFolder': async (title = 'Choose folder') => {
      const r = await dialog.showOpenDialog(win(), { title, properties: ['openDirectory', 'createDirectory'] });
      return r.canceled ? null : r.filePaths[0];
    },
    'shell.reveal': (p) => {
      const file = path.resolve(paths.abs(p));
      if (!paths.isInside(file) && !saved.has(file)) throw new Error('Only library files and your own exports can be shown');
      shell.showItemInFolder(file);
    },
    'shell.openExternal': (url) => {
      if (!/^https:\/\//.test(url)) throw new Error('Only https links can be opened');
      return shell.openExternal(url);
    },
    'shell.openLibrary': () => shell.openPath(paths.root),
    'shell.openLogs': () => shell.openPath(path.dirname(log.file)),
    'clipboard.writeText': (t) => clipboard.writeText(String(t)),
    'logs.recent': () => log.recent(),

    // --------------------------------------------------------------- window
    'win.minimize': () => win()?.minimize(),
    'win.maximize': () => {
      const w = win();
      if (!w) return false;
      if (w.isMaximized()) w.unmaximize();
      else w.maximize();
      return w.isMaximized();
    },
    'win.close': () => win()?.close(),
    'win.isMaximized': () => !!win()?.isMaximized(),
    'win.toggleDevTools': () => win()?.webContents.toggleDevTools(),
    'win.reload': () => win()?.webContents.reload(),
    'win.zoom': (factor) => win()?.webContents.setZoomFactor(Math.min(2, Math.max(0.6, Number(factor) || 1))),
  };
}
