// Settings schema - single source of truth for defaults (main process) and the
// VS Code-style Settings editor (renderer). Keys are dotted like VS Code.
//
// type: boolean | number | string | enum | color | path | secret | text
// hidden: true = kept like any setting but not listed in the Settings editor (it has a screen of its own).
// Values marked `secret` are encrypted with the OS keychain (Electron safeStorage)
// and never sent back to the renderer in clear text.

import { MODEL_CHOICES } from './enhance.js';

export const SETTINGS_SCHEMA = [
  // --------------------------------------------------------------- Processing
  { key: 'ai.model', category: 'Processing', title: 'AI model', type: 'enum', default: 'birefnet-portrait', optionsFrom: 'models', description: 'Background-removal model. "BiRefNet Portrait" gives the cleanest hair edges; "Lite" is ~3x faster on older PCs. "Classic" needs no download but only works on plain walls.' },
  { key: 'ai.device', category: 'Processing', title: 'Compute device', type: 'enum', default: 'auto', options: [['auto', 'Auto (GPU if available)'], ['gpu', 'GPU'], ['cpu', 'CPU only']], description: 'GPU acceleration uses DirectML on Windows (NVIDIA, AMD and Intel graphics), CUDA on NVIDIA, CoreML on Mac.' },
  { key: 'ai.gpuAdapter', category: 'Processing', title: 'Graphics card', type: 'enum', default: 'auto', options: [['auto', 'Automatic - the strongest graphics card'], ['0', 'Card 0'], ['1', 'Card 1'], ['2', 'Card 2'], ['3', 'Card 3']], description: 'Only matters on a PC with two graphics chips (most gaming and creator laptops: an Intel or AMD chip plus an NVIDIA or AMD card). Automatic asks Windows for the strongest one. If a model still says the graphics card ran out of memory, try the other card numbers; they follow Task Manager > Performance (GPU 0, GPU 1, ...). Changing this lets every model try the graphics card again.' },
  { key: 'ai.quality', category: 'Processing', title: 'Working resolution', type: 'enum', default: 'balanced', options: [['fast', 'Fast - passport and 4x6 prints'], ['balanced', 'Balanced - sharp edges up to 600 DPI'], ['max', 'Maximum - large prints, extra hair detail (slowest)']], description: 'Only the head-and-shoulders region is processed. The AI itself always looks at a 1024 px picture; this sets how finely the edge is cleaned afterwards. Maximum also runs the extra hair pass and a mirrored second look.' },
  { key: 'ai.framing', category: 'Processing', title: 'Subject framing', type: 'enum', default: 'portrait', options: [['portrait', 'Portrait (head & shoulders) - fastest'], ['full', 'Full image (any photo, products)']] },
  { key: 'ai.hairPass', category: 'Processing', title: 'Extra hair pass (slower)', type: 'boolean', default: false, description: 'Looks at the head a second time, closer up, to recover fine hair. Always on in Maximum quality. Roughly doubles the AI time.' },
  { key: 'ai.matting', category: 'Processing', title: 'Fine-hair matting (Maximum quality)', type: 'boolean', default: true, description: 'Uses the optional ViTMatte add-on (AI Models > Add-ons) to work out the opacity of fine hair around the head. It is used only in Maximum quality, only when the add-on is downloaded and only on a PC with enough memory. Adds a few seconds per photo. Turn off to cut out with the main model only.' },
  { key: 'enhance.model', category: 'Processing', title: 'Enhance to 2K: model', type: 'enum', default: 'auto', options: MODEL_CHOICES, description: 'Which upscaling model Edit > Enhance to 2K uses. Automatic takes the large one on a strong PC (class A or B) when it is downloaded, otherwise the small one. Both are optional downloads (AI Models > Add-ons).' },
  { key: 'enhance.target', category: 'Processing', title: 'Enhance to 2K: size', type: 'enum', default: '2k', hidden: true, options: [['2x', '2×'], ['2k', '2K'], ['4k', '4K']] },
  { key: 'enhance.format', category: 'Processing', title: 'Enhance to 2K: file type', type: 'enum', default: 'jpg', hidden: true, options: [['jpg', 'JPEG'], ['png', 'PNG']] },
  { key: 'ai.autoTune', category: 'Processing', title: 'Adapt to this PC', type: 'boolean', default: true, description: 'Keeps the choices above within what this PC can handle. A PC with little memory may use a lower working resolution and skip the extra hair pass, a photo that runs out of memory is retried one step lighter (and with a lighter downloaded model if needed) instead of failing, and a photo that takes very long makes the next ones lighter. Help > Show Output Log lists every change. Turn off to run exactly what you chose.' },
  { key: 'ai.threads', category: 'Processing', title: 'CPU threads', type: 'number', default: 0, min: 0, max: 64, description: '0 = use all physical cores.' },
  { key: 'ai.preload', category: 'Processing', title: 'Preload model at startup', type: 'boolean', default: true, description: 'Loads the AI model in the background when the app opens so the first photo is instant.' },
  { key: 'ai.autoProcess', category: 'Processing', title: 'Remove background on import', type: 'boolean', default: true },
  { key: 'refine.hardness', category: 'Processing', title: 'Edge hardness', type: 'number', default: 0.45, min: 0, max: 1, step: 0.05, description: 'Lower keeps wispy hair, higher gives a crisp outline (good for plain studio walls).' },
  { key: 'refine.keepHair', category: 'Processing', title: 'Keep fine hair', type: 'boolean', default: true, description: 'Keeps thin loose hairs instead of cleaning them away as haze. Turn off if a light grey fringe shows around the hair on a white background.' },
  { key: 'refine.fillHoles', category: 'Processing', title: 'Fill small holes', type: 'boolean', default: true },
  { key: 'refine.removeIslands', category: 'Processing', title: 'Remove detached objects', type: 'boolean', default: true },

  // -------------------------------------------------------------------- Photo
  { key: 'photo.defaultSpec', category: 'Photo', title: 'Default photo size', type: 'enum', default: 'in-passport', optionsFrom: 'specs' },
  { key: 'photo.defaultBackground', category: 'Photo', title: 'Default background', type: 'color', default: '#FFFFFF' },
  { key: 'photo.autoStraighten', category: 'Photo', title: 'Auto-straighten tilted heads', type: 'boolean', default: true },
  { key: 'photo.sharpen', category: 'Photo', title: 'Print sharpening', type: 'number', default: 0.35, min: 0, max: 1.5, step: 0.05 },
  { key: 'photo.dateFormat', category: 'Photo', title: 'Caption date format', type: 'enum', default: 'DD/MM/YYYY', options: [['DD/MM/YYYY', 'DD/MM/YYYY'], ['DD-MM-YYYY', 'DD-MM-YYYY'], ['DD.MM.YYYY', 'DD.MM.YYYY'], ['YYYY-MM-DD', 'YYYY-MM-DD']] },

  // -------------------------------------------------------------------- Print
  { key: 'print.paper', category: 'Print', title: 'Default paper', type: 'enum', default: '4x6', optionsFrom: 'papers' },
  { key: 'print.dpi', category: 'Print', title: 'Print resolution (DPI)', type: 'enum', default: 300, options: [[300, '300 DPI (Canon / HP)'], [360, '360 DPI (Epson native)'], [600, '600 DPI (sharpest)'], [720, '720 DPI (Epson fine)']] },
  { key: 'print.margin', category: 'Print', title: 'Sheet margin (mm)', type: 'number', default: 3, min: 0, max: 20, step: 0.5, description: 'Set 0 for borderless printing.' },
  { key: 'print.gap', category: 'Print', title: 'Gap between photos (mm)', type: 'number', default: 2, min: 0, max: 10, step: 0.5 },
  { key: 'print.cutGuides', category: 'Print', title: 'Cutting guides', type: 'enum', default: 'lines', options: [['lines', 'Thin cut lines'], ['marks', 'Corner crop marks'], ['none', 'None']] },
  { key: 'print.align', category: 'Print', title: 'Sheet alignment', type: 'enum', default: 'center', options: [['center', 'Centre on paper'], ['top', 'Top (keep unused paper in one piece)']] },
  { key: 'print.printer', category: 'Print', title: 'Default printer', type: 'enum', default: '', optionsFrom: 'printers' },
  { key: 'print.silent', category: 'Print', title: 'Print without dialog', type: 'boolean', default: false, description: 'One-click printing to the default printer at 100% scale. Turn off to choose paper type/quality in the printer dialog.' },
  { key: 'print.offsetX', category: 'Print', title: 'Calibration: horizontal offset (mm)', type: 'number', default: 0, min: -10, max: 10, step: 0.1, description: 'Print the calibration page, measure, and correct printer shift here.' },
  { key: 'print.offsetY', category: 'Print', title: 'Calibration: vertical offset (mm)', type: 'number', default: 0, min: -10, max: 10, step: 0.1 },
  { key: 'print.scale', category: 'Print', title: 'Calibration: scale (%)', type: 'number', default: 100, min: 90, max: 110, step: 0.1, description: 'If a 100 mm line prints as 98.6 mm, enter 101.4.' },
  { key: 'print.footer', category: 'Print', title: 'Studio name on sheet', type: 'boolean', default: false },

  // Printer-aware colour (2.6.0). Managed in the "Print colour" tab (Print > Printer colour...), so they are hidden from the list here.
  { key: 'print.colourPreset', category: 'Print', title: 'Print colour: preset', type: 'string', default: 'off', hidden: true },
  { key: 'print.colourMode', category: 'Print', title: 'Print colour: option', type: 'enum', default: 'off', hidden: true, options: [['off', 'Off'], ['srgb', 'Print lab (sRGB)'], ['trim', 'Tone trim only'], ['profile', 'Printer profile']] },
  { key: 'print.colourProfile', category: 'Print', title: 'Print colour: printer profile', type: 'string', default: '', hidden: true },
  { key: 'print.colourIntent', category: 'Print', title: 'Print colour: rendering intent', type: 'enum', default: 'relative', hidden: true, options: [['relative', 'Relative'], ['perceptual', 'Perceptual'], ['saturation', 'Saturation'], ['absolute', 'Absolute']] },
  { key: 'print.colourBpc', category: 'Print', title: 'Print colour: black point compensation', type: 'boolean', default: true, hidden: true },
  { key: 'print.colourBrightness', category: 'Print', title: 'Print colour: brightness', type: 'number', default: 0, min: -40, max: 40, step: 1, hidden: true },
  { key: 'print.colourContrast', category: 'Print', title: 'Print colour: contrast', type: 'number', default: 0, min: -50, max: 50, step: 1, hidden: true },
  { key: 'print.colourSaturation', category: 'Print', title: 'Print colour: colour strength', type: 'number', default: 0, min: -60, max: 60, step: 1, hidden: true },

  // ------------------------------------------------------------------ Library
  { key: 'library.location', category: 'Library', title: 'Library folder', type: 'path', default: '', description: 'Where photos, cut-outs and sheets are stored. Empty = app data folder. Changing this moves nothing - copy the folder yourself first.' },
  { key: 'library.confirmDelete', category: 'Library', title: 'Confirm before deleting', type: 'boolean', default: true },

  // -------------------------------------------------------------------- Batch
  { key: 'batch.autoCompose', category: 'Batch', title: 'Create print-ready photo after processing', type: 'boolean', default: true },
  { key: 'batch.copies', category: 'Batch', title: 'Default copies per person', type: 'number', default: 8, min: 1, max: 100 },
  { key: 'batch.retries', category: 'Batch', title: 'Retries for failed photos', type: 'number', default: 1, min: 0, max: 5 },

  // -------------------------------------------------------------------- Cloud
  { key: 'cloud.provider', category: 'Cloud', title: 'Cloud provider', type: 'enum', default: 'none', options: [['none', 'Off (local only)'], ['folder', 'Synced folder (Google Drive / OneDrive / Dropbox desktop)'], ['s3', 'S3-compatible (Cloudflare R2, Backblaze B2, AWS S3, MinIO)']], description: 'Everything stays on this PC unless you mark a folder or photo "Available in cloud".' },
  { key: 'cloud.folderPath', category: 'Cloud', title: 'Synced folder path', type: 'path', default: '', when: { 'cloud.provider': 'folder' } },
  { key: 'cloud.s3.endpoint', category: 'Cloud', title: 'S3 endpoint', type: 'string', default: '', placeholder: 'https://<account>.r2.cloudflarestorage.com', when: { 'cloud.provider': 's3' } },
  { key: 'cloud.s3.region', category: 'Cloud', title: 'S3 region', type: 'string', default: 'auto', when: { 'cloud.provider': 's3' } },
  { key: 'cloud.s3.bucket', category: 'Cloud', title: 'Bucket', type: 'string', default: '', when: { 'cloud.provider': 's3' } },
  { key: 'cloud.s3.accessKeyId', category: 'Cloud', title: 'Access key ID', type: 'string', default: '', when: { 'cloud.provider': 's3' } },
  { key: 'cloud.s3.secretAccessKey', category: 'Cloud', title: 'Secret access key', type: 'secret', default: '', when: { 'cloud.provider': 's3' } },
  { key: 'cloud.s3.pathStyle', category: 'Cloud', title: 'Path-style URLs', type: 'boolean', default: true, when: { 'cloud.provider': 's3' }, description: 'Required for R2 / MinIO / B2.' },
  { key: 'cloud.prefix', category: 'Cloud', title: 'Remote folder name', type: 'string', default: 'ephotography' },
  { key: 'cloud.autoSync', category: 'Cloud', title: 'Sync automatically', type: 'boolean', default: true },
  { key: 'cloud.syncOriginals', category: 'Cloud', title: 'Upload original photos', type: 'boolean', default: true, description: 'Turn off to upload only cut-outs and print files (saves space).' },
  { key: 'cloud.linkHours', category: 'Cloud', title: 'Share-link validity (hours)', type: 'number', default: 72, min: 1, max: 168 },
  { key: 'update.mode', category: 'Updates', title: 'App updates', type: 'enum', default: 'auto', options: [['auto', 'Download automatically, install on restart'], ['notify', 'Ask before downloading'], ['off', 'Off (check manually from Help → Check for Updates)']], description: 'New versions come from the studio\'s GitHub releases. Nothing installs while you are working - the update is applied the next time the app starts.' },
  { key: 'update.showReleaseNotes', category: 'Updates', title: 'Show release notes after an update', type: 'boolean', default: true, description: 'Opens a "What\'s new" tab on the first start after an update.' },
  { key: 'update.prerelease', category: 'Updates', title: 'Get beta versions', type: 'boolean', default: false, description: 'Also install releases marked as pre-release on GitHub.' },

  // --------------------------------------------------------------- Appearance
  { key: 'ui.accent', category: 'Appearance', title: 'Accent colour', type: 'enum', default: 'violet', options: [['violet', 'Violet'], ['cyan', 'Cyan'], ['blue', 'Blue'], ['emerald', 'Emerald'], ['amber', 'Amber'], ['rose', 'Rose']] },
  { key: 'ui.fontSize', category: 'Appearance', title: 'Font size', type: 'number', default: 13, min: 11, max: 18 },
  { key: 'ui.density', category: 'Appearance', title: 'Density', type: 'enum', default: 'compact', options: [['compact', 'Compact'], ['comfortable', 'Comfortable']] },
  { key: 'ui.reduceMotion', category: 'Appearance', title: 'Reduce motion', type: 'boolean', default: false },
  { key: 'ui.statusBar', category: 'Appearance', title: 'Show status bar', type: 'boolean', default: true },
  { key: 'ui.sidebarRight', category: 'Appearance', title: 'Side bar on the right', type: 'boolean', default: false },
  { key: 'ui.checkerboard', category: 'Appearance', title: 'Checkerboard behind transparent areas', type: 'boolean', default: true },

  // ------------------------------------------------------------------ Profile
  { key: 'profile.studioName', category: 'Profile', title: 'Studio name', type: 'string', default: '' },
  { key: 'profile.ownerName', category: 'Profile', title: 'Your name', type: 'string', default: '' },
  { key: 'profile.phone', category: 'Profile', title: 'Phone', type: 'string', default: '' },
  { key: 'profile.email', category: 'Profile', title: 'Email', type: 'string', default: '' },
  { key: 'profile.address', category: 'Profile', title: 'Address', type: 'text', default: '' },
  { key: 'profile.gstin', category: 'Profile', title: 'GSTIN (optional)', type: 'string', default: '' },
  { key: 'profile.pricePerSheet', category: 'Profile', title: 'Price per sheet (₹)', type: 'number', default: 60, min: 0, max: 100000 },
];

export const SETTINGS_CATEGORIES = ['Processing', 'Photo', 'Print', 'Batch', 'Library', 'Cloud', 'Updates', 'Appearance', 'Profile'];

export function defaultSettings() {
  const out = {};
  for (const s of SETTINGS_SCHEMA) out[s.key] = s.default;
  return out;
}

export function coerceSetting(key, value) {
  const s = SETTINGS_SCHEMA.find((x) => x.key === key);
  if (!s) throw new Error(`Unknown setting ${key}`);
  switch (s.type) {
    case 'boolean':
      return Boolean(value);
    case 'number': {
      let n = Number(value);
      if (!Number.isFinite(n)) n = s.default;
      if (s.min !== undefined) n = Math.max(s.min, n);
      if (s.max !== undefined) n = Math.min(s.max, n);
      return n;
    }
    case 'color':
      return /^#[0-9a-fA-F]{6}$/.test(String(value)) ? String(value).toUpperCase() : s.default;
    case 'enum':
      if (s.options && !s.options.some(([v]) => v === value)) {
        const numeric = s.options.find(([v]) => String(v) === String(value));
        return numeric ? numeric[0] : s.default;
      }
      return value;
    default:
      return value == null ? '' : String(value);
  }
}
