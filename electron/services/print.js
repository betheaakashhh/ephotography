// Direct printing at true physical size (Electron / Chromium print pipeline).
//
// How we guarantee "35 x 45 mm on paper":
//   * the sheet is rendered at the printer DPI with exact pixel dimensions
//   * a hidden page sizes each sheet in CSS millimetres with @page size = paper
//   * we print with margins:none, scale 100 %, pageSize = paper in microns
//   * landscape sheets are rotated onto a portrait page (photo printers feed
//     4x6 / A4 paper portrait-first, which avoids driver auto-rotate surprises)
//   * per-printer calibration (offset mm + scale %) fixes the small shifts every
//     printer has - measured once with the calibration page.
import { BrowserWindow } from 'electron';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export class PrintService {
  constructor({ paths, settings, library, log, getWindow }) {
    Object.assign(this, { paths, settings, library, log, getWindow });
  }

  async printers() {
    const win = this.getWindow();
    if (!win) return [];
    const list = await win.webContents.getPrintersAsync();
    return list.map((p) => ({ name: p.name, displayName: p.displayName || p.name, isDefault: !!p.isDefault, status: p.status, description: p.description }));
  }

  calibration() {
    return {
      offsetX: Number(this.settings.get('print.offsetX')) || 0,
      offsetY: Number(this.settings.get('print.offsetY')) || 0,
      scale: (Number(this.settings.get('print.scale')) || 100) / 100,
    };
  }

  _html(pages, paperW, paperH, landscape, cal) {
    const W = Math.min(paperW, paperH);
    const H = Math.max(paperW, paperH);
    const imgs = pages
      .map((file) => {
        const src = pathToFileURL(file).href;
        const img = landscape
          ? `<img src="${src}" style="position:absolute;left:0;top:0;width:${H}mm;height:${W}mm;transform-origin:0 0;transform:translateX(${W}mm) rotate(90deg)">`
          : `<img src="${src}" style="position:absolute;left:0;top:0;width:${W}mm;height:${H}mm">`;
        return `<section class="page"><div class="cal">${img}</div></section>`;
      })
      .join('');
    return `<!doctype html><html><head><meta charset="utf-8"><style>
      @page { size: ${W}mm ${H}mm; margin: 0 }
      html, body { margin: 0; padding: 0; background: #fff }
      .page { position: relative; width: ${W}mm; height: ${H}mm; overflow: hidden; page-break-after: always; break-after: page }
      .page:last-child { page-break-after: auto; break-after: auto }
      .cal { position: absolute; inset: 0; transform-origin: 0 0; transform: translate(${cal.offsetX}mm, ${cal.offsetY}mm) scale(${cal.scale}) }
      img { image-rendering: auto; display: block }
    </style></head><body>${imgs}</body></html>`;
  }

  async _print(html, paperW, paperH, { printer, silent, copies = 1 }) {
    const W = Math.min(paperW, paperH);
    const H = Math.max(paperW, paperH);
    const file = this.paths.tmp(`print-${Date.now()}.html`);
    fs.writeFileSync(file, html);
    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, javascript: true } });
    try {
      await win.loadFile(file);
      await win.webContents.executeJavaScript('Promise.all([...document.images].map((i) => i.decode().catch(() => null))).then(() => true)');
      const deviceName = printer || this.settings.get('print.printer') || undefined;
      const result = await new Promise((resolve) => {
        win.webContents.print(
          {
            silent: silent ?? this.settings.get('print.silent'),
            deviceName,
            printBackground: true,
            color: true,
            landscape: false,
            copies: Math.max(1, Math.min(99, copies)),
            margins: { marginType: 'none' },
            pageSize: { width: Math.round(W * 1000), height: Math.round(H * 1000) },
            scaleFactor: 100,
          },
          (success, failureReason) => resolve({ success, failureReason }),
        );
      });
      if (!result.success && result.failureReason !== 'cancelled') throw new Error(`Print failed: ${result.failureReason}`);
      return { printed: result.success, cancelled: result.failureReason === 'cancelled', printer: deviceName || 'system default' };
    } finally {
      win.destroy();
      fs.rmSync(file, { force: true });
    }
  }

  async printSheet(sheetId, opts = {}) {
    let sheet = this.library.sheet(sheetId);
    if (!sheet.files?.pages?.length) sheet = await this.library.renderSheet(sheetId);
    const pages = sheet.files.pages.map((p) => this.paths.abs(p));
    const html = this._html(pages, sheet.files.paperW, sheet.files.paperH, sheet.files.orientation === 'landscape', this.calibration());
    const r = await this._print(html, sheet.files.paperW, sheet.files.paperH, opts);
    if (r.printed) this.library.markPrinted(sheetId, opts.copies || 1);
    this.log?.info?.(`Printed "${sheet.name}" (${pages.length} page${pages.length > 1 ? 's' : ''}) on ${r.printer}`);
    return r;
  }

  /** A page with rulers + corner marks to measure printer offset/scale. */
  async printCalibration({ paper, printer, applyCalibration = false } = {}) {
    const W = Math.min(paper.w, paper.h);
    const H = Math.max(paper.w, paper.h);
    const cal = applyCalibration ? this.calibration() : { offsetX: 0, offsetY: 0, scale: 1 };
    const ticks = Array.from({ length: 101 }, (_, i) => `<i style="left:${i}mm;height:${i % 10 === 0 ? 4 : i % 5 === 0 ? 2.5 : 1.5}mm"></i>`).join('');
    const vticks = Array.from({ length: 51 }, (_, i) => `<i style="top:${i}mm;width:${i % 10 === 0 ? 4 : i % 5 === 0 ? 2.5 : 1.5}mm"></i>`).join('');
    const corner = (pos) => `<b class="c" style="${pos}"></b>`;
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      @page { size: ${W}mm ${H}mm; margin: 0 } html,body{margin:0}
      .page{position:relative;width:${W}mm;height:${H}mm;overflow:hidden;font:3mm/1.3 Arial,sans-serif;color:#000}
      .cal{position:absolute;inset:0;transform-origin:0 0;transform:translate(${cal.offsetX}mm,${cal.offsetY}mm) scale(${cal.scale})}
      .h{position:absolute;left:${(W - 100) / 2}mm;top:30mm;width:100mm;height:5mm;border-top:0.2mm solid #000}
      .h i{position:absolute;top:0;width:0.15mm;background:#000}
      .v{position:absolute;left:12mm;top:45mm;height:50mm;width:5mm;border-left:0.2mm solid #000}
      .v i{position:absolute;left:0;height:0.15mm;background:#000}
      .c{position:absolute;width:6mm;height:6mm;border:0 solid #000}
      .t{position:absolute;left:22mm;right:12mm;top:45mm}
      .box{position:absolute;left:${(W - 35) / 2}mm;top:${Math.min(H - 60, 105)}mm;width:35mm;height:45mm;border:0.2mm solid #000;display:flex;align-items:center;justify-content:center}
    </style></head><body><section class="page"><div class="cal">
      ${corner('left:10mm;top:10mm;border-left-width:.25mm;border-top-width:.25mm')}
      ${corner(`left:${W - 16}mm;top:10mm;border-right-width:.25mm;border-top-width:.25mm`)}
      ${corner(`left:10mm;top:${H - 16}mm;border-left-width:.25mm;border-bottom-width:.25mm`)}
      ${corner(`left:${W - 16}mm;top:${H - 16}mm;border-right-width:.25mm;border-bottom-width:.25mm`)}
      <div class="h">${ticks}</div><div class="v">${vticks}</div>
      <div class="t"><b>ePhotography calibration</b><br>1. The long ruler must measure exactly 100 mm. If it is 98.6 mm set Scale = 100 × 100 / 98.6 = 101.4 %.<br>
      2. Each corner mark should be 10 mm from the paper edge. If the left mark is 11.2 mm away set Horizontal offset = -1.2 mm; top mark 9.5 mm → Vertical offset = +0.5 mm.<br>
      3. The box below must be exactly 35 × 45 mm (passport size).</div>
      <div class="box">35 × 45 mm</div>
    </div></section></body></html>`;
    return this._print(html, W, H, { printer, silent: false });
  }
}
