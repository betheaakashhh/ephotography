// Electron main process - wires the local services together.
//
//   renderer (React UI)  <--ipc 'rpc' / 'event'-->  main (this file)
//                                                    ├─ SQLite library + batch queue
//                                                    ├─ model downloads, printing, cloud sync
//                                                    └─ Python engine (stdio JSON-RPC child process)
import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, safeStorage, session, shell } from 'electron';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildApi } from './ipc.js';
import { BatchQueue } from './services/batch.js';
import { ColourService } from './services/colour.js';
import { openDatabase } from './services/db.js';
import { EnhanceService } from './services/enhance.js';
import { createEngine } from './services/engine.js';
import { isAppUrl } from './services/fsutil.js';
import { Library } from './services/library.js';
import { Logger } from './services/logger.js';
import { ModelManager } from './services/models.js';
import { LibraryPaths } from './services/paths.js';
import { PrintService } from './services/print.js';
import { ProfileStore } from './services/profiles.js';
import { Settings } from './services/settings.js';
import { SyncManager } from './services/sync/index.js';
import { consumeVersionChange, resolveUpdateRepo, UpdateService } from './services/updater.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(appRoot, rel), 'utf8'));

protocol.registerSchemesAsPrivileged([
  { scheme: 'ephoto', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const bus = new EventEmitter();
bus.setMaxListeners(50);
let mainWindow = null;
let ctx = null;

function send(event, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('event', event, payload);
}

function filesFromArgv(argv) {
  return argv.slice(1).filter((a) => !a.startsWith('-') && /\.(jpe?g|png|webp|heic|heif|bmp|tiff?)$/i.test(a) && fs.existsSync(a));
}

async function bootstrapServices() {
  const userData = app.getPath('userData');
  const log = new Logger(path.join(userData, 'logs'), bus);
  const settings = new Settings(path.join(userData, 'settings.json'), safeStorage);
  const libRoot = settings.get('library.location') || path.join(userData, 'library');
  const paths = new LibraryPaths(libRoot);
  const db = await openDatabase(path.join(paths.root, 'ephotography.db'));
  log.info(`Library at ${paths.root} (${db.driver})`);

  const specsFile = readJson('shared/specs.json');
  const papers = readJson('shared/papers.json');
  const registry = readJson('shared/models.json');

  const engine = createEngine({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appRoot }, log);
  engine.on('state', (state) => {
    send('engine:state', { state, info: ctx?.engineInfo || null });
    if (state === 'crashed') log.error('Engine stopped unexpectedly - restarting');
  });
  engine.on('$/log', (p) => log[p.level === 'warn' ? 'warn' : 'info'](p.message, 'engine'));

  const models = new ModelManager({ dir: path.join(userData, 'models'), registry, engine, bus, settings, fetchImpl: (url, init) => net.fetch(url, init), log });

  // Models that ran out of GPU memory on this PC run on CPU (remembered across restarts).
  const configureEngine = () =>
    engine
      .call('engine.configure', { gpuBlocked: models.gpuBlockedPaths(), gpuAdapter: settings.get('ai.gpuAdapter') })
      .catch((e) => log.warn(`Engine configure failed: ${e.message}`));
  engine.on('state', (state) => state === 'ready' && configureEngine());
  // Another graphics card can hold a model the first one could not: forget the "ran out of memory" notes and try again.
  settings.on('change', (key) => {
    if (key !== 'ai.gpuAdapter') return;
    models.clearGpuBlock();
    configureEngine().then(() => log.info('Graphics card changed - every model will try the graphics card again on the next photo'));
  });
  engine.on('$/gpuFallback', ({ path: modelPath, reason }) => {
    const m = models.blockGpu(modelPath, reason);
    const name = m?.name || path.basename(modelPath);
    const cores = ctx?.engineInfo?.system?.cores || 0;
    const lighter = m?.id === 'birefnet-portrait' && models.registry.models.some((x) => x.id === 'birefnet-lite');
    log.warn(`${name}: ${reason} - switched to CPU for this model (quality is the same, it is just slower).`);
    send('notify', {
      level: 'warn',
      message:
        `${name} ran out of memory on the graphics card it was given, so it now runs on the CPU - same quality, slower.` +
        ' On a PC with two graphics chips, try Settings > Graphics card.' +
        (lighter && cores && cores <= 4 ? ' For faster results on this PC, try BiRefNet Lite in AI Models.' : ''),
    });
  });
  // Printer colour profiles (ICC) imported by the user live next to the settings, not in the library folder.
  const profiles = new ProfileStore({ dir: path.join(userData, 'profiles'), engine, bus, log });
  const library = new Library({ db, paths, engine, settings, models, profiles, specs: specsFile.specs, papers: papers.papers, bus, log });
  const colour = new ColourService({ engine, settings, profiles, library, paths, papers: papers.papers, log });
  const enhance = new EnhanceService({ engine, settings, models, library, paths, bus, log, getHardware: () => ctx?.engineInfo?.hardware || null });
  enhance.sweep({ all: true }); // nothing can be running yet: also drops the preview crops of the last session
  const batch = new BatchQueue({ db, library, settings, bus, log });
  const sync = new SyncManager({ db, paths, settings, bus, log, fetchImpl: (url, init) => net.fetch(url, init) });
  const printer = new PrintService({ paths, settings, library, log, getWindow: () => mainWindow });

  // GitHub Releases updater. The repo is looked up in resources/app-update.yml, then package.json
  // "build.publish", then package.json "repository" (see resolveUpdateRepo for why).
  const pkg = readJson('package.json');
  const found = resolveUpdateRepo({ pkg, resourcesPath: app.isPackaged ? process.resourcesPath : null });
  if (found.repo) log.info(`updates: ${found.repo.owner}/${found.repo.repo} (from ${found.source})`);
  else log.warn(`updates: no GitHub repository found - ${found.checked.join('; ')}`);
  const updater = new UpdateService({
    currentVersion: app.getVersion(),
    repo: found.repo,
    isPackaged: app.isPackaged,
    settings,
    log,
    bus,
    cacheDir: userData,
    fetchImpl: (url, init) => net.fetch(url, init),
  });

  ctx = { app, bus, log, settings, paths, db, engine, models, library, batch, sync, printer, updater, profiles, colour, enhance, specsFile, papers, engineInfo: null, getWindow: () => mainWindow };
  ctx.configureEngine = configureEngine;
  ctx.restartEngine = async () => {
    await engine.stop();
    await startEngine();
    return true;
  };

  settings.on('change', (key, value) => send('settings:changed', { key, value }));
  settings.on('insecure-secret', () =>
    bus.emit('notify', { level: 'warn', message: 'This system has no secure key storage, so your cloud secret key is saved UNENCRYPTED in the settings file.' }),
  );
  for (const ev of ['library:changed', 'photo:updated', 'sheets:changed', 'batch:update', 'models:update', 'sync:update', 'log', 'notify', 'import:progress', 'sheet:progress', 'specs:changed', 'profiles:changed', 'update:state', 'enhance:progress']) {
    bus.on(ev, (payload) => send(ev, payload));
  }
  return ctx;
}

function configureEngineNow() {
  return ctx.configureEngine ? ctx.configureEngine() : Promise.resolve();
}

async function startEngine() {
  const { engine, log, settings, models } = ctx;
  try {
    const t = Date.now();
    await engine.start();
    await configureEngineNow();
    ctx.engineInfo = await engine.call('engine.info');
    const sys = ctx.engineInfo.system;
    log.info(`Engine ${ctx.engineInfo.version} ready in ${Date.now() - t} ms · ${sys.cores} cores · ${sys.gpu ? 'GPU: ' + sys.providers.filter((p) => p !== 'CPUExecutionProvider').join(', ') : 'CPU only'}`);
    if (ctx.engineInfo.hardware?.summary) log.info(ctx.engineInfo.hardware.summary);
    send('engine:state', { state: engine.state, info: ctx.engineInfo });
    if (settings.get('ai.preload')) {
      const m = models.resolve(settings.get('ai.model'));
      if (m) {
        engine
          .call('engine.warmup', { path: m.path, kind: m.kind, device: settings.get('ai.device') })
          .then((r) => r.ok && log.info(`Model ${m.id} preloaded (${r.providers?.[0] || 'CPU'}, ${r.warmupMs} ms)`))
          .catch((e) => log.warn(`Model preload failed: ${e.message}`));
      }
    }
    ctx.batch.kick();
  } catch (e) {
    log.error(`Engine failed to start: ${e.message}`);
    send('notify', { level: 'error', message: `Processing engine failed to start: ${e.message}` });
  }
}

function createWindow() {
  const isMac = process.platform === 'darwin';
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 620,
    show: false,
    backgroundColor: '#121216',
    title: 'ePhotography Studio',
    frame: isMac,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    trafficLightPosition: { x: 12, y: 10 },
    icon: path.join(appRoot, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('maximize', () => send('win:maximized', true));
  mainWindow.on('unmaximize', () => send('win:maximized', false));
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url); // links in release notes / guides
    return { action: 'deny' };
  });
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  const indexFile = path.join(appRoot, 'renderer', 'dist', 'index.html');
  // the page has the preload API, so it must never be replaced by anything but the app itself
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!isAppUrl(url, { indexFile, devUrl })) e.preventDefault();
  });
  if (devUrl) mainWindow.loadURL(devUrl);
  else mainWindow.loadFile(indexFile);
}

app.on('second-instance', (_e, argv) => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    const files = filesFromArgv(argv);
    if (files.length) send('app:openFiles', files);
  }
});

app.whenReady().then(async () => {
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
  } else {
    Menu.setApplicationMenu(null);
  }

  try {
    await bootstrapServices();
  } catch (e) {
    // without this the process stays running with no window, holding the single-instance lock
    dialog.showErrorBox('ePhotography Studio could not start', `${e.message}\n\nSettings and logs are in:\n${app.getPath('userData')}`);
    app.exit(1);
    return;
  }

  // ephoto://lib/<relative path> -> file inside the library (nothing outside it is reachable)
  // CORS header so the editor canvas can read pixels (brush touch-up, live preview) without tainting.
  protocol.handle('ephoto', async (req) => {
    const u = new URL(req.url);
    const rel = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
    const file = path.join(ctx.paths.root, rel);
    if (u.host !== 'lib' || !ctx.paths.isInside(file) || !fs.existsSync(file)) return new Response('Not found', { status: 404 });
    const res = await net.fetch(pathToFileURL(file).href);
    const headers = new Headers(res.headers);
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Cache-Control', 'no-cache');
    const ext = path.extname(file).toLowerCase();
    headers.set('Content-Type', { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.pdf': 'application/pdf' }[ext] || headers.get('Content-Type') || 'application/octet-stream');
    return new Response(res.body, { status: res.status, headers });
  });

  // strict CSP for the UI (images only from our protocol / data / blob)
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    cb({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          "default-src 'self'; img-src 'self' ephoto: data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self' ephoto: ws://localhost:*; script-src 'self'" + (process.env.VITE_DEV_SERVER_URL ? " 'unsafe-inline'" : ''),
        ],
      },
    });
  });

  const api = buildApi(ctx);
  ipcMain.handle('rpc', async (_e, method, ...args) => {
    const fn = api[method];
    if (!fn) throw new Error(`Unknown method ${method}`);
    try {
      return await fn(...args);
    } catch (err) {
      ctx.log.warn(`${method} failed: ${err.message}`);
      throw err;
    }
  });

  createWindow();
  startEngine();

  // Things the UI should do once it is up. The renderer pulls them with app.startupActions after
  // it has subscribed to events, so nothing is lost if the page loads faster than React boots.
  const initialFiles = filesFromArgv(process.argv);
  // first start after an update -> open the "What's new" tab (notes come from the GitHub release)
  const versionChange = consumeVersionChange(ctx.db, app.getVersion());
  if (versionChange) ctx.log.info(`Updated ${versionChange.from} → ${versionChange.to}`);
  ctx.startup = {
    openFiles: initialFiles,
    whatsNew: versionChange && ctx.settings.get('update.showReleaseNotes') !== false ? versionChange : null,
  };
  mainWindow.webContents.once('did-finish-load', () => {
    const problem = ctx.settings.loadProblem;
    if (problem) {
      dialog.showMessageBox(mainWindow, {
        type: 'warning',
        message: 'Your settings file was damaged',
        detail: `${problem.restored ? 'The last good copy was restored.' : 'Settings were reset. Check the library location and cloud settings.'}\n\nThe damaged file was kept at:\n${problem.copy}`,
      });
    }
    ctx.updater.init().catch((e) => ctx.log.warn(`Updater: ${e.message}`));
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

let quitting = false;
app.on('before-quit', async (e) => {
  if (quitting || !ctx) return;
  e.preventDefault();
  quitting = true;
  try {
    ctx.batch.shutdown();
    ctx.sync.dispose();
    ctx.updater?.dispose();
    await Promise.race([ctx.engine.dispose(), new Promise((r) => setTimeout(r, 3000))]);
    ctx.db.close();
  } finally {
    app.quit();
  }
});