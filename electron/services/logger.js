// Small logger: file in userData/logs + in-memory ring buffer for the Output panel.
import fs from 'node:fs';
import path from 'node:path';

export class Logger {
  constructor(dir, bus) {
    this.bus = bus;
    this.lines = [];
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'main.log');
    try {
      if (fs.statSync(this.file).size > 5 * 1024 * 1024) fs.renameSync(this.file, `${this.file}.1`);
    } catch {
      /* none yet */
    }
  }

  _write(level, msg, source = 'app') {
    const entry = { t: Date.now(), level, source, message: String(msg) };
    this.lines.push(entry);
    if (this.lines.length > 1000) this.lines.splice(0, this.lines.length - 1000);
    fs.appendFile(this.file, `${new Date(entry.t).toISOString()} [${level}] [${source}] ${entry.message}\n`, () => {});
    this.bus?.emit('log', entry);
    if (process.env.EPHOTO_DEBUG) console.log(`[${level}] ${entry.message}`);
  }

  info(m, s) {
    this._write('info', m, s);
  }

  warn(m, s) {
    this._write('warn', m, s);
  }

  error(m, s) {
    this._write('error', m, s);
  }

  engine(m) {
    this._write(/error|traceback|exception/i.test(m) ? 'error' : 'debug', m, 'engine');
  }

  recent() {
    return this.lines.slice(-500);
  }
}
