// In-browser demo backend. Used only when the UI runs outside Electron (vite dev
// in a browser, design reviews, screenshots). Mirrors the shapes returned by
// electron/ipc.js closely enough to exercise every screen.
//
// Real sample photos can be injected with window.__EPHOTO_DEMO__ = { samples: [...] };
// otherwise synthetic illustrated portraits are generated.
import { normalizeDevelop } from '../../../shared/develop.js';
import { layoutSheet } from '../../../shared/layout.js';
import { PRESETS, colourLock, describeColour, presetSettings, specPurpose } from '../../../shared/print-colour.js';
import modelsFile from '../../../shared/models.json';
import { chooseModel, describeResult, enhanceLock, suggestedName, TARGETS } from '../../../shared/enhance.js';
import { allModels } from '../../../shared/model-roles.js';
import papersFile from '../../../shared/papers.json';
import { defaultSettings } from '../../../shared/settings-schema.js';
import specsFile from '../../../shared/specs.json';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
let seq = 1;
const newId = () => `demo${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

// ---------------------------------------------------------- synthetic people
function person({ bg, skin, hair, shirt, tilt = 0, mask = false, transparent = false, long = false }) {
  const W = 800;
  const H = 1000;
  const f = (c) => (mask ? '#fff' : c);
  const back = mask ? '<rect width="800" height="1000" fill="#000"/>' : transparent ? '' : `<defs><linearGradient id="w" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${bg[0]}"/><stop offset="1" stop-color="${bg[1]}"/></linearGradient></defs><rect width="800" height="1000" fill="url(#w)"/><rect x="560" y="40" width="160" height="220" rx="6" fill="rgba(0,0,0,.06)"/>`;
  const face = mask
    ? ''
    : `<ellipse cx="345" cy="385" rx="17" ry="10" fill="#fff"/><ellipse cx="455" cy="385" rx="17" ry="10" fill="#fff"/>
       <circle cx="345" cy="386" r="8" fill="#2a1a12"/><circle cx="455" cy="386" r="8" fill="#2a1a12"/>
       <path d="M318 350q27-14 54 0M428 350q27-14 54 0" stroke="${hair}" stroke-width="9" fill="none" stroke-linecap="round"/>
       <path d="M400 395l-14 62q14 9 28 0" stroke="rgba(0,0,0,.18)" stroke-width="5" fill="none" stroke-linecap="round"/>
       <path d="M360 508q40 18 80 0" stroke="#8a3b3b" stroke-width="8" fill="none" stroke-linecap="round"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${back}
    <g transform="rotate(${tilt} 400 420)">
      ${long ? `<path d="M235 360q-10 330 40 470h250q50-140 40-470z" fill="${f(hair)}"/>` : ''}
      <path d="M80 1000q20-240 270-300h100q250 60 270 300z" fill="${f(shirt)}"/>
      <rect x="345" y="560" width="110" height="170" rx="40" fill="${f(skin)}"/>
      <path d="M350 700l50 70 50-70" fill="${mask ? '#fff' : 'rgba(0,0,0,.12)'}"/>
      <ellipse cx="250" cy="410" rx="22" ry="44" fill="${f(skin)}"/><ellipse cx="550" cy="410" rx="22" ry="44" fill="${f(skin)}"/>
      <ellipse cx="400" cy="345" rx="168" ry="185" fill="${f(hair)}"/>
      <ellipse cx="400" cy="410" rx="150" ry="188" fill="${f(skin)}"/>
      <path d="M248 330q20-150 152-160q132 10 152 160q-60-70-152-70t-152 70z" fill="${f(hair)}"/>
      ${face}
    </g></svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

const PEOPLE = [
  { name: 'IMG_2041.jpg', customer: 'Priya Sharma', bg: ['#c9b79c', '#a99878'], skin: '#d9a47e', hair: '#1d1410', shirt: '#7b2d43', tilt: -4, long: true },
  { name: 'IMG_2042.jpg', customer: 'Rahul Verma', bg: ['#8fa3a8', '#6c8086'], skin: '#b77b55', hair: '#16100c', shirt: '#2f4d7a', tilt: 2 },
  { name: 'DSC_0193.jpg', customer: 'Ananya Iyer', bg: ['#d6d3cc', '#b9b4aa'], skin: '#c58c63', hair: '#20150f', shirt: '#1f7a6b', tilt: 0, long: true },
  { name: 'DSC_0194.jpg', customer: 'Mohammed Arif', bg: ['#a7a08f', '#857e6d'], skin: '#a86f4a', hair: '#0f0b09', shirt: '#e8e2d4', tilt: 3 },
  { name: 'WA0007.jpg', customer: 'Kavya Nair', bg: ['#9db2c7', '#7890a8'], skin: '#d29a72', hair: '#2a1b12', shirt: '#b8572e', tilt: -2, long: true },
  { name: 'WA0008.jpg', customer: 'Arjun Singh', bg: ['#bfae94', '#9d8c72'], skin: '#c08259', hair: '#1a120d', shirt: '#3c3c46', tilt: 1 },
];

function syntheticSample(p, i) {
  const t = p.tilt;
  const r = (t * Math.PI) / 180;
  // rotate eye midpoint (400,385) about (400,420)
  const ex = 400 - Math.sin(r) * -35;
  const ey = 420 + Math.cos(r) * -35;
  return {
    name: p.name,
    customer: p.customer,
    width: 800,
    height: 1000,
    original: person(p),
    work: person(p),
    cutout: person({ ...p, transparent: true }),
    mask: person({ ...p, mask: true }),
    thumb: person({ ...p, transparent: true }),
    face: { box: [250, 222, 300, 376], eyeY: ey, cx: ex, mouthY: 508, chinY: 598 + Math.abs(t) * 0.5, crownY: 160, crownSource: 'mask', roll: t, score: 0.97 - i * 0.01 },
    work_size: { width: 800, height: 1000 },
  };
}

// ------------------------------------------------------------------- state
export function createMockApi() {
  const listeners = new Map();
  const emit = (ev, payload) => {
    listeners.get(ev)?.forEach((fn) => fn(payload));
  };
  const injected = (typeof window !== 'undefined' && window.__EPHOTO_DEMO__) || {};
  const samples = injected.samples?.length ? injected.samples : PEOPLE.map(syntheticSample);

  const settings = { ...defaultSettings(), 'profile.studioName': 'Demo Photo Studio', 'profile.ownerName': 'Studio Owner', 'profile.phone': '+91 98765 43210', ...(injected.settings || {}) };
  const specs = specsFile.specs.map((s) => ({ ...s, builtin: true }));
  // demo only: a regular-photo size (not an ID size), so the Enhance page can show an enhanceable library photo next to a locked one
  if (injected.regularSize) specs.push({ id: 'custom-portrait-3x4', name: 'Portrait 3 × 4 in', group: 'Custom', builtin: false, purpose: 'photo', widthMm: 76, heightMm: 102, headRatio: 0.6, headRange: [0.5, 0.7], topRatio: 0.1, background: '#FFFFFF' });
  const spec = (id) => specs.find((s) => s.id === id) || specs[0];
  const t0 = now() - 1000 * 60 * 60 * 3;
  const folders = [
    { id: 'f1', name: 'Walk-in customers', parentId: null, cloud: false, createdAt: t0, updatedAt: t0 },
    { id: 'f2', name: 'DPS School ID - Class 8', parentId: null, cloud: true, createdAt: t0, updatedAt: t0 },
    { id: 'f3', name: 'Sharma family', parentId: null, cloud: false, createdAt: t0, updatedAt: t0 },
  ];
  const photos = new Map();
  const sheets = new Map();
  const profiles = []; // imported printer profiles (demo)
  const jobs = [];
  const logs = [];
  let paused = false;
  let pumping = false;
  const models = allModels(modelsFile).map((m) => ({ ...m, installed: m.id === 'birefnet-portrait' || m.id === 'birefnet-lite' || (injected.upscaleInstalled || []).includes(m.id), bytes: m.sizeMB * 1048576, downloading: false, received: 0, total: m.sizeMB * 1048576, speed: 0, gpuBlocked: injected.gpuBlocked && m.id === 'birefnet-portrait' ? 'the graphics card ran out of memory' : null }));
  const sync = { provider: 'folder', configured: true, syncing: false, lastSync: now() - 1000 * 60 * 12, error: null, pending: 2, remote: 'Google Drive/ephotography' };
  settings['cloud.provider'] = 'folder';
  settings['cloud.folderPath'] = 'G:\\My Drive';
  if (injected.cloudNone) {
    Object.assign(sync, { provider: 'none', configured: false, lastSync: null, pending: 0, remote: null });
    settings['cloud.provider'] = 'none';
    settings['cloud.folderPath'] = '';
  }
  // what "Google Drive / OneDrive / Dropbox on this PC" detection returns in the demo
  const DEMO_ROOTS = {
    all: [
      { provider: 'google', name: 'Google Drive', account: null, kind: 'stream', root: 'G:\\My Drive', label: 'Google Drive (G:)' },
      { provider: 'onedrive', name: 'OneDrive', account: 'studio.demo@outlook.com', kind: 'personal', root: 'C:\\Users\\Studio\\OneDrive', label: 'OneDrive - Personal' },
    ],
    'google-installed': [],
    none: [],
  };
  // ------------------------------------------------------------ updates (demo GitHub releases)
  const appVersion = injected.whatsNew ? '2.1.0' : '2.0.0';
  const REL = 'https://github.com/betheaakashhh/ephotography-studio';
  const DEMO_RELEASES = [
    {
      version: '2.2.0', name: 'v2.2.0', publishedAt: '2026-12-08T10:00:00Z', prerelease: false, url: `${REL}/releases/tag/v2.2.0`,
      body: '## New\n- **Aadhaar / PAN size presets** with the latest UIDAI and NSDL dimensions\n- Print queue remembers the last tray per paper size\n\n## Fixed\n- Sheet preview flickered when changing copies quickly\n\n**Full Changelog**: ' + `${REL}/compare/v2.1.0...v2.2.0`,
    },
    {
      version: '2.1.0', name: 'Cloud setup guide & updates', publishedAt: '2026-11-29T09:30:00Z', prerelease: false, url: `${REL}/releases/tag/v2.1.0`,
      body: [
        '<!-- Release notes generated using configuration in .github/release.yml -->',
        '## Highlights',
        '- **Guided cloud setup.** Pick Google Drive, OneDrive or Dropbox and a new tab walks you through installing the app, signing in and choosing the folder. ePhotography Studio now finds these folders on your PC by itself.',
        '- **Automatic updates.** New versions download in the background; restart when it suits you. After an update, this page opens with what changed.',
        '',
        '## Improved',
        '- The Cloud view warns when the chosen folder is *not* being uploaded by any cloud app',
        '- Status bar shows `CPU` when a model had to leave the GPU',
        '',
        '## Fixed',
        `* GPU "Not enough memory" (DirectML 8007000E) now falls back to CPU instead of classic segmentation by @betheaakashhh in ${REL}/pull/12`,
        `* 2×2 in US visa size printed at 50.8 mm exactly by @betheaakashhh in ${REL}/pull/14`,
        '',
        '| Paper | Passport photos per sheet |',
        '|:--|--:|',
        '| 4×6 in | 8 |',
        '| A4 | 30 |',
        '',
        '> **Note** If your antivirus asks, allow *ePhotography Studio Updater* once.',
        '',
        `**Full Changelog**: ${REL}/compare/v2.0.1...v2.1.0`,
      ].join('\n'),
    },
    {
      version: '2.0.1', name: 'v2.0.1', publishedAt: '2026-11-20T08:00:00Z', prerelease: false, url: `${REL}/releases/tag/v2.0.1`,
      body: '## Fixed\n- Batch queue could stall after 500+ photos\n- Printer list refreshes when a USB printer is plugged in',
    },
    { version: '2.0.0', name: 'ePhotography Studio 2.0', publishedAt: '2026-11-10T08:00:00Z', prerelease: false, url: `${REL}/releases/tag/v2.0.0`, body: 'The desktop app: offline background removal, batches, print sheets.' },
  ];
  const semverGt = (a, b) => {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i];
    return false;
  };
  const latest = injected.update ? DEMO_RELEASES[0] : null;
  const updateBase = { currentVersion: appVersion, version: null, percent: 0, bytesPerSecond: 0, error: null, checkedAt: null, canInstall: true, releaseUrl: null, mode: 'auto', repo: 'betheaakashhh/ephotography-studio' };
  let update = { ...updateBase, status: 'idle' };
  if (injected.update === 'ready') update = { ...update, status: 'ready', version: latest.version, percent: 100, releaseUrl: latest.url };
  if (injected.update === 'available') update = { ...update, status: 'available', version: latest.version, releaseUrl: latest.url, mode: 'notify' };
  if (injected.update === 'downloading') update = { ...update, status: 'downloading', version: latest.version, percent: 42, releaseUrl: latest.url };
  const setUpdate = (patch) => {
    update = { ...update, ...patch };
    emit('update:state', { ...update });
  };
  const detectMode = injected.detect || 'all';
  const demoInstalled = detectMode === 'none' ? { google: false, onedrive: false, dropbox: false } : { google: true, onedrive: detectMode === 'all', dropbox: false };
  const demoClassify = (folder) => (DEMO_ROOTS[detectMode] || []).filter((r) => folder && folder.toLowerCase().startsWith(r.root.toLowerCase())).sort((a, b) => b.root.length - a.root.length)[0] || null;

  const log = (message, level = 'info', source = 'app') => {
    const e = { t: now(), level, source, message };
    logs.push(e);
    emit('log', e);
  };
  [
    ['Library at C:\\Users\\Studio\\AppData\\Roaming\\ePhotography Studio\\library (better-sqlite3)'],
    ['Engine 2.0.0 ready in 1840 ms · 6 cores · GPU: DmlExecutionProvider'],
    ['Model birefnet-portrait preloaded (DmlExecutionProvider, 912 ms)'],
    ['YuNet face detector loaded', 'info', 'engine'],
    ['Synced 14 items to Google Drive/ephotography', 'info', 'sync'],
  ].forEach(([m, l, s]) => log(m, l, s));

  function editFor(p) {
    const st = p.edit || {};
    const sp = spec(st.specId || settings['photo.defaultSpec']);
    return {
      specId: sp.id,
      background: st.background || { type: 'solid', color: settings['photo.defaultBackground'] || '#FFFFFF' },
      crop: { headScale: 1, offsetX: 0, offsetY: 0, rotate: 0, straighten: settings['photo.autoStraighten'], ...(st.crop || {}) },
      adjust: { brightness: 0, contrast: 0, saturation: 0, warmth: 0, ...(st.adjust || {}) },
      caption: { enabled: !!sp.captionDefault, name: p.customer || p.name.replace(/\.[^.]+$/, ''), date: new Date(p.createdAt).toLocaleDateString('en-GB'), heightRatio: 0.16, ...(st.caption || {}) },
      copies: st.copies || settings['batch.copies'] || 8,
      develop: normalizeDevelop(st.develop),
    };
  }
  function dto(p) {
    const done = p.status === 'done';
    return {
      id: p.id,
      folderId: p.folderId,
      name: p.name,
      customer: p.customer || '',
      phone: p.phone || '',
      notes: p.notes || '',
      status: p.status,
      error: p.error || null,
      width: p.sample.width,
      height: p.sample.height,
      model: done ? p.model : null,
      hash: p.id,
      result: done
        ? {
            face: p.sample.face,
            work: p.sample.work_size || { width: p.sample.width, height: p.sample.height },
            warnings: p.sample.warnings || [],
            model: { id: p.model },
            providers: ['DmlExecutionProvider'],
            timings: p.timings,
          }
        : null,
      edit: editFor(p),
      cloud: !!p.cloud,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      urls: {
        original: p.sample.original,
        thumb: done ? p.sample.thumb : p.sample.original,
        work: done ? p.sample.work : null,
        cutout: done ? p.sample.cutout : null,
        mask: done ? p.sample.mask : null,
        edited: null,
        final: null,
      },
    };
  }

  function addPhoto(sample, folderId, status = 'done', when = now()) {
    const id = newId();
    photos.set(id, {
      id,
      folderId,
      name: sample.name,
      customer: sample.customer || '',
      phone: '',
      notes: '',
      sample,
      status,
      model: 'birefnet-portrait',
      timings: { total: 940 + Math.round(Math.random() * 600), face: 18, segment: 610, refine: 120, decontaminate: 140 },
      cloud: folderId === 'f2',
      createdAt: when,
      updatedAt: when,
      edit: null,
    });
    return id;
  }

  // seed library
  const folderFor = ['f1', 'f2', 'f3', 'f3', 'f2', 'f1'];
  samples.forEach((s, i) => addPhoto(s, injected.samples?.length ? folderFor[i % 3] : folderFor[i], 'done', t0 + i * 60000 * 7));
  if (injected.regularSize) [...photos.values()].slice(1, 3).forEach((p) => { p.edit = { specId: 'custom-portrait-3x4' }; });
  if (!injected.noQueue) {
    // two more in flight to show the queue
    const a = addPhoto({ ...samples[1 % samples.length], name: 'IMG_3101.jpg' }, 'f2', 'processing', now() - 4000);
    const b = addPhoto({ ...samples[4 % samples.length], name: 'IMG_3102.jpg' }, 'f2', 'queued', now() - 3000);
    jobs.push({ id: 'j0', name: 'DPS School ID - Class 8', status: 'done', total: 24, done: 23, failed: 1, createdAt: t0, updatedAt: t0 + 60000, items: [] });
    startJob([a, b], 'Import of 2', true);
  }
  {
    const ids = [...photos.keys()];
    const sid = 's1';
    const items = [{ photoId: ids[0], copies: 8 }];
    sheets.set(sid, makeSheet({ id: sid, name: 'Priya Sharma', customer: 'Priya Sharma', paperId: '4x6', dpi: 300, items }, t0 + 120000));
    sheets.get(sid).printedCount = 1;
    const items2 = [{ photoId: ids[1 % ids.length], copies: 4 }, { photoId: ids[2 % ids.length], copies: 4 }];
    sheets.set('s2', makeSheet({ id: 's2', name: 'Iyer + Arif (visa)', paperId: '4x6', dpi: 300, items: items2 }, t0 + 300000));
  }

  function computeLayout(paperId, options, items) {
    const paper = papersFile.papers.find((p) => p.id === paperId) || papersFile.papers[0];
    const lay = items.map((it) => {
      const p = photos.get(it.photoId);
      const sp = spec(p ? editFor(p).specId : settings['photo.defaultSpec']);
      return { w: sp.widthMm, h: sp.heightMm, copies: it.copies, photoId: it.photoId };
    });
    return layoutSheet({ paper, items: lay, margin: options.margin, gap: options.gap, orientation: options.orientation, align: options.align });
  }
  function sheetDefaults() {
    return { margin: settings['print.margin'], gap: settings['print.gap'], cutGuides: settings['print.cutGuides'], align: settings['print.align'], orientation: 'auto', footer: settings['print.footer'] };
  }
  // ---- Enhance to 2K demo helpers
  let enhanceCancelled = false;
  const DEMO_FILES = [
    { path: 'C:\\Users\\Studio\\Pictures\\wedding-01.jpg', name: 'wedding-01', w: 1200, h: 800 },
    { path: 'C:\\Users\\Studio\\Pictures\\old-scan.png', name: 'old-scan', w: 640, h: 480 },
    { path: 'C:\\Users\\Studio\\Pictures\\banner.jpg', name: 'banner', w: 3000, h: 2000 },
  ];
  function demoPlan(w, h, target) {
    const long = Math.max(w, h);
    const want = target === '4k' ? 4096 : 2048;
    const out = { srcW: w, srcH: h, target, noop: false, reason: null, blocked: null };
    if (target !== '2x' && long >= want * 0.95) return { ...out, outW: w, outH: h, scale: 1, noop: true, reason: `This picture is already ${long} px on its long side, about ${target.toUpperCase()} or more. Nothing to enlarge.` };
    const sc = target === '2x' ? 2 : want / long;
    return { ...out, outW: Math.round(w * sc), outH: Math.round(h * sc), scale: sc };
  }
  function enhanceStatus() {
    const up = models.filter((m) => m.role === 'upscale');
    const pick = (variant) => {
      const m = up.find((x) => (x.variant === 'large') === (variant === 'large') && x.installed);
      return m ? { id: m.id, name: m.name, kind: m.kind, variant: m.variant } : null;
    };
    const c = chooseModel({ pref: settings['enhance.model'] || 'auto', small: pick('small'), big: pick('large'), bigAllowed: !injected.basicPc });
    return {
      targets: TARGETS,
      models: up.map((m) => ({ id: m.id, name: m.name, variant: m.variant, sizeMB: m.sizeMB, installed: m.installed })),
      model: c.model ? { id: c.model.id, name: c.model.name, variant: c.model.variant } : null,
      why: c.why,
      note: c.note,
      bigAllowed: !injected.basicPc,
      tier: injected.basicPc ? 'C' : 'A',
      busy: false,
      target: settings['enhance.target'] || '2k',
      format: settings['enhance.format'] || 'jpg',
    };
  }
  /** What the colour settings do for a sheet's exports (mirrors Library.sheetColour in the real app). */
  function colourInfo(sheet) {
    const mode = settings['print.colourMode'] || 'off';
    const out = { mode, applied: false, locked: false, reason: null, error: null, label: describeColour('off'), profileName: null };
    if (mode === 'off' || !sheet) return out;
    const lock = colourLock((sheet.items || []).map((it) => { const p = photos.get(it.photoId); return spec(p ? editFor(p).specId : settings['photo.defaultSpec']); }));
    if (lock.locked) return { ...out, locked: true, reason: lock.reason, label: 'Plain sRGB (ID photos are never colour-adjusted)' };
    if (mode === 'profile') {
      const entry = profiles.find((p) => p.id === settings['print.colourProfile']);
      if (!entry) return { ...out, error: 'No printer profile is chosen. Import one in Print colour, or pick another option.' };
      return { ...out, applied: true, profileName: entry.name, label: describeColour(mode, entry.name) };
    }
    return { ...out, applied: true, label: describeColour(mode) };
  }

  function makeSheet(data, t = now()) {
    const options = { ...sheetDefaults(), ...(data.options || {}) };
    const items = (data.items || []).filter((it) => it.photoId && it.copies > 0);
    const layout = computeLayout(data.paperId || settings['print.paper'], options, items);
    return {
      id: data.id,
      folderId: data.folderId || null,
      name: data.name || `Sheet ${new Date(t).toLocaleDateString('en-IN')}`,
      customer: data.customer || '',
      paperId: data.paperId || settings['print.paper'],
      dpi: Number(data.dpi || settings['print.dpi']),
      options,
      items,
      layout,
      files: null,
      amount: settings['profile.pricePerSheet'] ? settings['profile.pricePerSheet'] * Math.max(1, layout.pages.length) : null,
      printedCount: 0,
      cloud: false,
      createdAt: data.createdAt || t,
      updatedAt: t,
    };
  }

  // ------------------------------------------------------------- batch sim
  function summary() {
    const active = jobs.filter((j) => ['queued', 'running', 'paused'].includes(j.status));
    const items = active.flatMap((j) => j.items);
    const cur = items.find((i) => i.status === 'running');
    return { queued: items.filter((i) => i.status === 'queued').length, running: cur ? 1 : 0, failed: items.filter((i) => i.status === 'error').length, paused, current: cur?.name || null, progress: cur?.progress || 0 };
  }
  function startJob(ids, name, slow = false) {
    const job = {
      id: newId(),
      name,
      status: 'queued',
      total: ids.length,
      done: 0,
      failed: 0,
      createdAt: now(),
      updatedAt: now(),
      items: ids.map((id) => ({ id: newId(), photoId: id, name: photos.get(id).name, status: 'queued', error: null, attempts: 0, ms: null, progress: 0 })),
      slow,
    };
    for (const id of ids) {
      const p = photos.get(id);
      p.status = 'queued';
      emit('photo:updated', id);
    }
    jobs.unshift(job);
    emit('batch:update', summary());
    pump();
    return job;
  }
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      for (;;) {
        if (paused) break;
        const job = jobs.find((j) => (j.status === 'queued' || j.status === 'running') && j.items.some((i) => i.status === 'queued'));
        if (!job) break;
        job.status = 'running';
        const item = job.items.find((i) => i.status === 'queued');
        const p = photos.get(item.photoId);
        item.status = 'running';
        p.status = 'processing';
        emit('photo:updated', p.id);
        const steps = job.slow ? 60 : 14;
        const t = now();
        for (let s = 1; s <= steps; s++) {
          await wait(job.slow ? 250 : 70);
          item.progress = Math.round((s / steps) * 100);
          emit('batch:update', summary());
          if (job.status === 'cancelled') break;
        }
        if (job.status === 'cancelled') continue;
        item.status = 'done';
        item.ms = now() - t;
        job.done++;
        p.status = 'done';
        p.updatedAt = now();
        emit('photo:updated', p.id);
        log(`Processed ${p.name} in ${item.ms} ms (birefnet-portrait, DirectML)`, 'info', 'engine');
        if (!job.items.some((i) => i.status === 'queued' || i.status === 'running')) {
          job.status = 'done';
          emit('notify', { level: 'info', message: `${job.name}: ${job.done} done` });
        }
        emit('batch:update', summary());
      }
    } finally {
      pumping = false;
    }
  }

  function changed() {
    emit('library:changed');
  }
  const findPhoto = (id) => {
    const p = photos.get(id);
    if (!p) throw new Error('Photo not found');
    return p;
  };

  // ------------------------------------------------------------- handlers
  const api = {
    'app.bootstrap': () => ({
      version: appVersion,
      update: { ...update },
      platform: 'win32',
      settings: { ...settings, 'cloud.s3.secretAccessKey': settings['cloud.s3.secretAccessKey'] ? '••••••••' : '' },
      specs,
      backgrounds: specsFile.backgrounds,
      papers: papersFile.papers,
      dpiOptions: papersFile.dpiOptions,
      models,
      profiles: profiles.map((p) => ({ ...p })),
      folders: api['folders.list'](),
      stats: api['app.stats'](),
      batch: summary(),
      sync: { ...sync },
      engine: { state: 'ready', info: { version: '2.0.0', system: { platform: 'Windows', cores: 6, logicalCores: 12, gpu: true, providers: ['DmlExecutionProvider', 'CPUExecutionProvider'], onnxruntime: '1.23.2' }, hardware: injected.basicPc ? { ramGiB: 7.6, availableGiB: 3.1, cores: 4, tier: 'C', label: 'basic', summary: 'This PC: 7.6 GB memory, 4 cores, no GPU -> class C (basic)', caps: { enhanceBig: false } } : { ramGiB: 15.8, availableGiB: 9.4, cores: 6, tier: 'A', label: 'strong', summary: 'This PC: 15.8 GB memory, 6 cores, GPU available -> class A (strong)', caps: { enhanceBig: true } }, faceModel: true, heif: true } },
      dbDriver: 'better-sqlite3',
      libraryRoot: 'C:\\Users\\Studio\\AppData\\Roaming\\ePhotography Studio\\library',
      logs: logs.slice(),
    }),
    'app.stats': () => {
      const all = [...photos.values()];
      const day = new Date();
      day.setHours(0, 0, 0, 0);
      return {
        photos: all.length,
        processed: all.filter((p) => p.status === 'done').length,
        sheets: sheets.size,
        todayPhotos: all.filter((p) => p.createdAt >= day.getTime()).length,
        todaySheets: [...sheets.values()].filter((s) => s.createdAt >= day.getTime()).length,
        todayAmount: [...sheets.values()].filter((s) => s.printedCount).reduce((a, s) => a + (s.amount || 0), 0),
        cloud: all.filter((p) => p.cloud).length,
      };
    },
    'settings.set': (k, v) => {
      settings[k] = v;
      emit('settings:changed', { key: k, value: v });
      return v;
    },
    'settings.setMany': (o) => Object.entries(o).forEach(([k, v]) => api['settings.set'](k, v)),
    'settings.reset': (k) => api['settings.set'](k, defaultSettings()[k]),
    'specs.list': () => specs,
    'specs.save': (s) => {
      const id = s.id || `custom-${newId()}`;
      const i = specs.findIndex((x) => x.id === id);
      const v = { ...s, id, group: 'Custom', builtin: false };
      if (i >= 0) specs[i] = v;
      else specs.push(v);
      emit('specs:changed');
      return v;
    },
    'specs.delete': (id) => {
      const i = specs.findIndex((x) => x.id === id && !x.builtin);
      if (i >= 0) specs.splice(i, 1);
      emit('specs:changed');
    },
    'folders.list': () => folders.map((f) => ({ ...f, photoCount: [...photos.values()].filter((p) => p.folderId === f.id).length })),
    'folders.create': (name, parentId = null) => {
      const f = { id: newId(), name, parentId, cloud: false, createdAt: now(), updatedAt: now() };
      folders.push(f);
      changed();
      return f;
    },
    'folders.rename': (id, name) => {
      folders.find((f) => f.id === id).name = name;
      changed();
    },
    'folders.move': (id, parentId) => {
      folders.find((f) => f.id === id).parentId = parentId;
      changed();
    },
    'folders.delete': (id) => {
      folders.splice(
        folders.findIndex((f) => f.id === id),
        1,
      );
      for (const p of photos.values()) if (p.folderId === id) p.folderId = null;
      changed();
    },
    'folders.setCloud': (id, on) => {
      folders.find((f) => f.id === id).cloud = !!on;
      for (const p of photos.values()) if (p.folderId === id) p.cloud = !!on;
      changed();
    },
    'photos.list': ({ folderId, search = '', status = '' } = {}) =>
      [...photos.values()]
        .filter((p) => (folderId === undefined || p.folderId === folderId) && (!status || p.status === status) && (!search || (p.name + p.customer).toLowerCase().includes(search.toLowerCase())))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(dto),
    'photos.get': (id) => (photos.has(id) ? dto(photos.get(id)) : null),
    'photos.import': async (paths, folderId = null) => {
      const ids = [];
      for (const [i, path] of paths.entries()) {
        await wait(60);
        const s = samples[i % samples.length];
        ids.push(addPhoto({ ...s, name: String(path).split(/[\\/]/).pop() }, folderId, 'new', now() + i));
        emit('import:progress', { done: i + 1, total: paths.length });
      }
      changed();
      if (settings['ai.autoProcess'] && ids.length) startJob(ids, `Import of ${ids.length}`);
      return { ids, errors: [], total: paths.length };
    },
    'photos.update': (id, patch) => {
      Object.assign(findPhoto(id), patch, { updatedAt: now() });
      emit('photo:updated', id);
      return dto(photos.get(id));
    },
    'photos.move': (ids, folderId) => {
      ids.forEach((id) => (findPhoto(id).folderId = folderId));
      changed();
    },
    'photos.delete': (ids) => {
      ids.forEach((id) => photos.delete(id));
      changed();
    },
    'photos.setCloud': (ids, on) => ids.forEach((id) => (findPhoto(id).cloud = !!on)),
    'photos.saveEdit': (id, edit) => {
      const p = findPhoto(id);
      p.edit = { ...(p.edit || {}), ...edit };
      p.updatedAt = now();
      return dto(p);
    },
    'photos.process': (ids, opts = {}) => startJob(ids, opts.name || `Batch of ${ids.length}`).id,
    // image editor: the demo has no engine, so the proxy is the sample itself and retouch strokes
    // are accepted but not painted (the desktop app heals them in the engine)
    'photos.developPreview': async (id, retouch = []) => {
      const p = findPhoto(id);
      await wait(retouch.length ? 150 : 30);
      const size = { width: p.sample.width, height: p.sample.height };
      return { raw: { url: p.sample.original, ...size }, retouched: null, full: size, retouch: normalizeDevelop({ retouch }).retouch };
    },
    'photos.applyDevelop': async (id, develop) => {
      const p = findPhoto(id);
      await wait(500);
      p.edit = { ...(p.edit || {}), develop: normalizeDevelop(develop) };
      p.updatedAt = now();
      emit('photo:updated', id);
      log(`Image edits saved for ${p.name}`, 'info', 'engine');
      return { photo: dto(p), reprocessing: false };
    },
    'photos.compose': async (id) => {
      await wait(120);
      return dto(findPhoto(id));
    },
    'photos.saveMask': async (id) => {
      await wait(400);
      log(`Mask touch-up saved for ${findPhoto(id).name}`, 'info', 'engine');
      return dto(findPhoto(id));
    },
    'photos.export': async (id) => {
      await wait(300);
      return { path: `C:\\Users\\Studio\\Documents\\${findPhoto(id).name.replace(/\.\w+$/, '')}_print.jpg` };
    },
    'photos.exportDigital': async (id) => {
      await wait(300);
      return { path: `C:\\Users\\Studio\\Documents\\${findPhoto(id).name.replace(/\.\w+$/, '')}_upload.jpg`, kb: 118, width: 630, height: 810, quality: 92 };
    },
    'photos.exportCutout': async () => ({ path: 'C:\\Users\\Studio\\Documents\\cutout.png' }),
    'sheets.list': () => [...sheets.values()].sort((a, b) => b.updatedAt - a.updatedAt),
    'sheets.get': (id) => sheets.get(id) || null,
    'sheets.save': (data) => {
      const id = data.id || newId();
      const prev = sheets.get(id);
      const s = makeSheet({ ...prev, ...data, id, createdAt: prev?.createdAt });
      s.printedCount = prev?.printedCount || 0;
      sheets.set(id, s);
      emit('sheets:changed', id);
      return s;
    },
    'sheets.render': async (id) => {
      for (let pct = 0; pct <= 100; pct += 20) {
        emit('sheet:progress', { id, stage: 'render', pct });
        await wait(90);
      }
      return sheets.get(id);
    },
    'sheets.delete': (id) => {
      sheets.delete(id);
      emit('sheets:changed', id);
    },
    'sheets.setCloud': (id, on) => {
      sheets.get(id).cloud = !!on;
      emit('sheets:changed', id);
    },
    'sheets.print': async (id, opts = {}) => {
      await api['sheets.render'](id);
      const s = sheets.get(id);
      s.printedCount += opts.copies || 1;
      emit('sheets:changed', id);
      log(`Printed "${s.name}" on ${opts.printer || settings['print.printer'] || 'EPSON L3250 Series'} (${s.layout.pages.length} page, 100% scale)`, 'info', 'print');
      return { ok: true, printer: opts.printer || 'EPSON L3250 Series', pages: s.layout.pages.length };
    },
    'sheets.colourInfo': (id) => colourInfo(sheets.get(id)),
    'sheets.exportPdf': async (id) => ({ path: `C:\\Users\\Studio\\Documents\\${sheets.get(id).name}.pdf`, colour: colourInfo(sheets.get(id)) }),
    'sheets.exportJpg': async (id) => ({ path: `C:\\Users\\Studio\\Documents\\${sheets.get(id).name}.jpg`, pages: 1, colour: colourInfo(sheets.get(id)) }),

    // ------------------------------------------------------- print colour (demo)
    'colour.presets': () => PRESETS,
    'colour.profiles': () => profiles.map((p) => ({ ...p })),
    'colour.importProfile': async () => {
      await wait(250);
      const known = profiles.find((p) => p.id === 'demo0000000000a1');
      if (known) return { ...known, existing: true };
      const e = { id: 'demo0000000000a1', name: 'EPSON L3250 Premium Glossy (demo)', fileName: 'EPL3250_PremiumGlossy.icc', description: 'EPSON L3250 Premium Glossy', colourSpace: 'RGB', deviceClass: 'prtr', version: '2.4', sizeBytes: 548712, sha256: 'demo', intents: { perceptual: true, relative: true, saturation: true, absolute: true }, paperWhite: { L: 95.4, a: 0.3, b: -2.1 }, warning: null, importedAt: now(), missing: false };
      profiles.push(e);
      emit('profiles:changed');
      return { ...e, existing: false };
    },
    'colour.renameProfile': (id, name) => {
      const p = profiles.find((x) => x.id === id);
      if (p) p.name = String(name).trim() || p.name;
      emit('profiles:changed');
      return p;
    },
    'colour.removeProfile': (id) => {
      const i = profiles.findIndex((x) => x.id === id);
      if (i < 0) return false;
      profiles.splice(i, 1);
      if (settings['print.colourProfile'] === id) {
        api['settings.setMany']({ 'print.colourProfile': '', ...(settings['print.colourMode'] === 'profile' ? { 'print.colourMode': 'off', 'print.colourPreset': 'off' } : {}) });
      }
      emit('profiles:changed');
      return true;
    },
    'colour.applyPreset': (id) => {
      const preset = PRESETS.find((p) => p.id === id);
      if (!preset) throw new Error('Unknown preset');
      api['settings.setMany'](presetSettings(preset));
    },
    'colour.softproof': async (o = {}) => {
      await wait(180);
      const mode = settings['print.colourMode'];
      const dark = o.raw ? 0 : mode === 'profile' ? 0.12 : mode === 'trim' ? 0.05 : 0;
      const grey = (i, n) => { const v = Math.round((i / (n - 1)) * 255 * (1 - dark * (1 - i / (n - 1)))); return `rgb(${v},${v},${v})`; };
      const cols = ['#ff0000', '#00ff00', '#0000ff', '#00ffff', '#ff00ff', '#ffff00'].map((c) => (o.raw ? c : `color-mix(in srgb, ${c} ${100 - dark * 60}%, #888)`));
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="#fff"/>${Array.from({ length: 21 }, (_, i) => `<rect x="${20 + i * 40}" y="30" width="40" height="120" fill="${grey(i, 21)}"/>`).join('')}${cols.map((c, i) => `<rect x="${20 + i * 140}" y="190" width="130" height="150" fill="${c}"/>`).join('')}<rect x="20" y="380" width="840" height="80" fill="url(#g)"/><defs><linearGradient id="g"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/></linearGradient></defs></svg>`;
      return { url: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg), width: 900, height: 600, mode: o.raw ? 'off' : mode === 'profile' ? 'profile' : 'tone-only', note: !o.raw && mode !== 'profile' ? 'No printer profile is selected, so only the tone trim is shown.' : null, intent: settings['print.colourIntent'], simulatePaper: !!o.simulatePaper, source: o.chart || !o.photoId ? 'chart' : 'photo' };
    },
    'colour.check': async (ids) => {
      await wait(200);
      const walls = [[255, 255, 255], [243, 243, 243], [226, 226, 226], [160, 200, 240]];
      const photosOut = ids.map((id, i) => {
        const p = photos.get(id);
        const w = walls[i % walls.length];
        const low = Math.min(...w);
        const coloured = Math.max(...w) - low > 24;
        const verdict = coloured ? 'coloured' : low >= 250 ? 'ok' : low >= 235 ? 'tint' : 'grey';
        const message = { ok: 'The background prints as paper white.', tint: `The background is ${low}/255: it prints as a faint grey-ish tone against the paper, not as paper white.`, grey: `The background is ${low}/255: it prints noticeably grey. Check the exposure or the background colour.`, coloured: 'A coloured background: not judged against paper white.' }[verdict];
        return { id, name: p?.customer || p?.name || id, regular: false, verdict, message, background: w, printedBackground: null, colourApplied: false, whiteSendsAs: [255, 255, 255] };
      });
      return { photos: photosOut, problems: photosOut.filter((p) => p.verdict === 'tint' || p.verdict === 'grey').length };
    },
    'colour.testSheet': async (o = {}) => ({ path: `C:\\Users\\Studio\\Documents\\colour-test-sheet.${o.format === 'png' ? 'png' : 'pdf'}`, colour: { mode: settings['print.colourMode'] }, paper: { id: o.paperId } }),
    // ------------------------------------------------------- enhance to 2K (demo)
    'enhance.status': () => enhanceStatus(),
    'enhance.pickFiles': async () => DEMO_FILES.map((f) => ({ path: f.path, name: f.name })),
    'enhance.plan': async (item, target) => {
      let name;
      let w;
      let h;
      if (item.photoId) {
        const p = photos.get(item.photoId);
        const sp = spec(editFor(p).specId);
        const lock = enhanceLock(sp);
        name = p.customer || p.name;
        if (lock.locked) return { ok: false, locked: true, error: lock.reason, name };
        const dpi = Number(settings['print.dpi']) || 300;
        [w, h] = [Math.round((sp.widthMm / 25.4) * dpi), Math.round((sp.heightMm / 25.4) * dpi)];
      } else {
        const f = DEMO_FILES.find((x) => x.path === item.path);
        if (!f) return { ok: false, error: 'The file is not there any more.', name: item.path };
        [name, w, h] = [f.name, f.w, f.h];
      }
      await wait(60);
      return { ok: true, name, ...demoPlan(w, h, target), tier: 'A', tile: 320, needGiB: 1.4, availableGiB: 9.4, fits: true };
    },
    'enhance.preview': async (item, o = {}) => {
      const c = enhanceStatus();
      if (!c.model) throw new Error(c.why);
      await wait(700);
      const p = item.photoId ? photos.get(item.photoId) : null;
      const base = p?.sample || samples[0] || {};
      const src = base.work || base.original || '';
      const part = (sharp) => `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="360" viewBox="0 0 360 360"><defs><filter id="b" x="0" y="0" width="1" height="1"><feGaussianBlur stdDeviation="${sharp ? 0 : 3.2}"/></filter></defs><svg x="0" y="0" width="360" height="360" viewBox="${180 + (o.x - 0.5) * 300} ${150 + (o.y - 0.35) * 800} 300 300" preserveAspectRatio="xMidYMid slice"><image href="${src}" width="800" height="1000" ${sharp ? '' : 'filter="url(#b)"'}/></svg></svg>`;
      const url = (sharp) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(part(sharp));
      return { noop: false, before: url(false), after: url(true), width: 360, height: 360, scale: 2.3, ms: 840, model: c.model.name, gpuFallback: null };
    },
    'enhance.run': async ({ items, target, format = 'jpg' }) => {
      const results = [];
      enhanceCancelled = false;
      for (let i = 0; i < items.length; i++) {
        const plan = await api['enhance.plan'](items[i], target);
        const name = plan.name;
        if (enhanceCancelled) {
          results.push({ index: i, name, status: 'cancelled' });
          continue;
        }
        if (!plan.ok) {
          results.push({ index: i, name, status: plan.locked ? 'locked' : 'failed', message: plan.error });
          continue;
        }
        for (const pct of [0, 20, 45, 70, 95]) {
          emit('enhance:progress', { index: i, count: items.length, name, phase: pct ? 'enhancing' : 'preparing', pct });
          await wait(260);
          if (enhanceCancelled) break;
        }
        if (enhanceCancelled) {
          results.push({ index: i, name, status: 'cancelled' });
          continue;
        }
        const out = `C:\\Users\\Studio\\Pictures\\${suggestedName(name, target, format)}`;
        const r = { noop: false, srcWidth: plan.srcW, srcHeight: plan.srcH, width: plan.outW, height: plan.outH, seconds: 4.2 };
        results.push({ index: i, name, status: 'done', output: out, message: describeResult(r), result: r });
        emit('enhance:progress', { index: i, count: items.length, name, phase: 'done', pct: 100 });
      }
      const n = (st) => results.filter((r) => r.status === st).length;
      return { results, done: n('done'), skipped: n('skipped') + n('locked'), failed: n('failed'), cancelled: enhanceCancelled, dest: items.length === 1 ? { file: 'C:\\Users\\Studio\\Pictures\\result.jpg' } : { dir: 'C:\\Users\\Studio\\Pictures' } };
    },
    'enhance.cancel': () => {
      enhanceCancelled = true;
      return true;
    },
    'batch.jobs': () => jobs.map(({ slow, ...j }) => ({ ...j, items: j.items.map((i) => ({ ...i })) })),
    'batch.summary': summary,
    'batch.pause': (jobId) => {
      if (!jobId) paused = true;
      else jobs.find((j) => j.id === jobId).status = 'paused';
      emit('batch:update', summary());
    },
    'batch.resume': (jobId) => {
      if (!jobId) paused = false;
      else jobs.find((j) => j.id === jobId).status = 'queued';
      emit('batch:update', summary());
      pump();
    },
    'batch.cancel': (jobId) => {
      const j = jobs.find((x) => x.id === jobId);
      j.status = 'cancelled';
      j.items.forEach((i) => {
        if (i.status === 'queued') {
          i.status = 'cancelled';
          const p = photos.get(i.photoId);
          if (p) p.status = 'new';
        }
      });
      changed();
      emit('batch:update', summary());
    },
    'batch.retry': () => emit('batch:update', summary()),
    'batch.clear': () => {
      for (let i = jobs.length - 1; i >= 0; i--) if (['done', 'cancelled'].includes(jobs[i].status)) jobs.splice(i, 1);
      emit('batch:update', summary());
    },
    'models.list': () => models.map((m) => ({ ...m })),
    'models.download': (id) => {
      const m = models.find((x) => x.id === id);
      m.downloading = true;
      m.received = 0;
      const tick = setInterval(() => {
        m.received = Math.min(m.total, m.received + m.total / 40);
        m.speed = 8.4 * 1048576;
        emit('models:update', api['models.list']());
        if (m.received >= m.total || !m.downloading) {
          clearInterval(tick);
          if (m.downloading) {
            m.downloading = false;
            m.installed = true;
            emit('notify', { level: 'info', message: `${m.name} installed` });
            emit('models:update', api['models.list']());
          }
        }
      }, 150);
      return true;
    },
    'models.cancel': (id) => {
      models.find((x) => x.id === id).downloading = false;
      emit('models:update', api['models.list']());
    },
    'models.remove': (id) => {
      models.find((x) => x.id === id).installed = false;
      emit('models:update', api['models.list']());
    },
    'models.verify': async () => ({ ok: true, providers: ['DmlExecutionProvider'], warmupMs: 900 }),
    'models.import': async () => api['models.list'](),
    'models.retryGpu': async (id) => {
      for (const m of models) if (!id || m.id === id) m.gpuBlocked = null;
      emit('models:update', api['models.list']());
      return true;
    },
    'print.printers': () => [
      { name: 'EPSON L3250 Series', displayName: 'EPSON L3250 Series', isDefault: true },
      { name: 'Canon SELPHY CP1500', displayName: 'Canon SELPHY CP1500', isDefault: false },
      { name: 'HP Smart Tank 580', displayName: 'HP Smart Tank 580', isDefault: false },
      { name: 'Microsoft Print to PDF', displayName: 'Microsoft Print to PDF', isDefault: false },
    ],
    'print.calibration': async () => ({ ok: true }),
    'sync.status': () => ({ ...sync }),
    'sync.now': async () => {
      sync.syncing = true;
      emit('sync:update', { ...sync });
      await wait(900);
      sync.syncing = false;
      sync.pending = 0;
      sync.lastSync = now();
      emit('sync:update', { ...sync });
      log('Sync complete · 2 up, 0 down', 'info', 'sync');
      return { ...sync, stats: { pushed: 2, pulled: 0 } };
    },
    'sync.test': async () => ({ ok: true, message: 'Folder is writable' }),
    'sync.detect': async () => ({
      roots: DEMO_ROOTS[detectMode] || [],
      installed: demoInstalled,
      folder: settings['cloud.folderPath'],
      syncedBy: demoClassify(settings['cloud.folderPath']),
      prefix: settings['cloud.prefix'] || 'ephotography',
      platform: 'win32',
    }),
    'sync.inspectFolder': async (folder) => ({ folder, syncedBy: demoClassify(folder), location: `${folder}\\${settings['cloud.prefix'] || 'ephotography'}` }),
    'sync.useFolder': async (folder) => {
      api['settings.setMany']({ 'cloud.provider': 'folder', 'cloud.folderPath': folder });
      Object.assign(sync, { provider: 'folder', configured: true, error: null });
      emit('sync:update', { ...sync });
      return { ok: true, location: `${folder}\\${settings['cloud.prefix'] || 'ephotography'}`, syncedBy: demoClassify(folder) };
    },
    'app.openExternal': async () => true,
    'app.startupActions': () => ({ openFiles: [], whatsNew: injected.whatsNew ? { from: '2.0.0', to: appVersion } : null }),
    'update.status': () => ({ ...update }),
    'update.check': async () => {
      if (['downloading', 'ready'].includes(update.status)) return { ...update };
      setUpdate({ status: 'checking', error: null });
      await wait(700);
      if (latest) setUpdate({ status: update.mode === 'auto' ? 'downloading' : 'available', version: latest.version, releaseUrl: latest.url, checkedAt: now() });
      else setUpdate({ status: 'none', version: null, checkedAt: now() });
      if (update.status === 'downloading') api['update.download']();
      return { ...update };
    },
    'update.download': async () => {
      setUpdate({ status: 'downloading', percent: 0 });
      for (let p = 12; p <= 100; p += 22) {
        await wait(250);
        setUpdate({ percent: Math.min(100, p) });
      }
      setUpdate({ status: 'ready', percent: 100 });
      return { ...update };
    },
    'update.install': async () => {
      if (update.status !== 'ready') return false;
      log(`Demo: would restart and install ${update.version}`, 'info', 'update');
      return true;
    },
    'update.releaseNotes': async (version = appVersion, from = null) => {
      await wait(350);
      const releases = from ? DEMO_RELEASES.filter((r) => semverGt(r.version, from) && !semverGt(r.version, version)) : DEMO_RELEASES.filter((r) => r.version === version);
      return { releases, page: `${REL}/releases`, offline: false };
    },
    'sync.share': async () => ({ url: 'https://example-bucket.r2.cloudflarestorage.com/ephotography/files/sheet.pdf?X-Amz-Expires=259200', expiresHours: 72 }),
    'sync.cleanup': async () => ({ removed: 0 }),
    'engine.info': () => api['app.bootstrap']().engine.info,
    'engine.restart': async () => {
      emit('engine:state', { state: 'starting' });
      await wait(800);
      emit('engine:state', { state: 'ready' });
      return true;
    },
    'dialog.importImages': () => ['C:\\Photos\\IMG_3001.jpg', 'C:\\Photos\\IMG_3002.jpg', 'C:\\Photos\\IMG_3003.jpg'],
    'dialog.pickFolder': () => 'C:\\Users\\Studio\\Pictures',
    'shell.reveal': () => true,
    'shell.openExternal': (url) => window.open(url, '_blank', 'noopener'),
    'shell.openLibrary': () => true,
    'shell.openLogs': () => true,
    'clipboard.writeText': (t) => navigator.clipboard?.writeText(t).catch(() => {}),
    'logs.recent': () => logs.slice(),
    'win.minimize': () => {},
    'win.maximize': () => false,
    'win.close': () => {},
    'win.isMaximized': () => false,
    'win.toggleDevTools': () => {},
    'win.reload': () => location.reload(),
    'win.zoom': () => {},
  };

  return {
    platform: 'win32',
    demo: true,
    async invoke(method, ...args) {
      const fn = api[method];
      if (!fn) throw new Error(`Demo backend: ${method} not implemented`);
      await wait(8);
      return structuredCloneSafe(await fn(...args));
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    pathForFile: (f) => f.name,
  };
}

function structuredCloneSafe(v) {
  if (v === undefined || v === null || typeof v !== 'object') return v;
  return JSON.parse(JSON.stringify(v));
}
