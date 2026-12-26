// JSON-RPC client for the Python engine (stdio, line-delimited JSON).
// Pure Node (no Electron imports) so it can be used by tests and scripts too.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';

export class EngineError extends Error {
  constructor(message, code, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export class EngineClient extends EventEmitter {
  /**
   * @param {{command:string,args?:string[],cwd?:string,env?:object,restart?:boolean,startupTimeout?:number,log?:(l:string)=>void}} opts
   */
  constructor(opts) {
    super();
    this.opts = { restart: true, ...opts };
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.ready = null;
    this.state = 'stopped'; // stopped | starting | ready | crashed
    this.restarts = 0;
    this.stopping = false;
    this.restartTimer = null;
    this.disposed = false; // set on app quit: nothing may start the engine again
  }

  start() {
    if (this.disposed) {
      const refused = Promise.reject(new EngineError('The engine has been shut down', 'stopped'));
      refused.catch(() => {});
      return refused;
    }
    if (this.ready) return this.ready;
    clearTimeout(this.restartTimer);
    this.stopping = false;
    this.state = 'starting';
    this.emit('state', this.state);
    const { command, args = [], cwd, env } = this.opts;
    this.proc = spawn(command, args, {
      cwd,
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const proc = this.proc;
    // One listener for the whole life of the process. The startup code below removes its own listeners once the
    // engine is ready, and a later 'error' (a failed kill(), for example) with no listener is an uncaught exception
    // in the main process.
    proc.on('error', (err) => this.opts.log?.(`Engine process error: ${err.message}`));
    // Writing to a dying engine fails asynchronously (EPIPE). Without a listener that crashes the main process.
    proc.stdin.on('error', (err) => this.opts.log?.(`Engine pipe error: ${err.message}`));
    this.ready = new Promise((resolve, reject) => {
      const startupTimeout = this.opts.startupTimeout ?? 120000;
      const startedAt = Date.now();
      let settled = false;
      let timer;
      const cleanup = () => {
        clearTimeout(timer);
        this.removeListener('$/ready', onReady);
        proc.removeListener('error', onError);
        proc.removeListener('exit', onExit);
      };
      const finish = (error, params) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) {
          reject(error);
          return;
        }
        this.state = 'ready';
        this.restarts = 0;
        this.emit('state', this.state, params);
        resolve(params);
      };
      const onReady = (params) => finish(null, params);
      const onError = (err) => {
        const error = new EngineError(`Could not start engine: ${err.message}`, 'spawn');
        this.opts.log?.(error.message);
        finish(error);
        if (this.proc === proc) {
          this.proc = null;
          this.ready = null;
          this.state = 'crashed';
          this.emit('state', this.state, { error: error.message });
        }
      };
      const onExit = (code, signal) => {
        const detail = code ?? signal ?? 'unknown';
        const error = new EngineError(`Engine exited before becoming ready (code ${detail}; command: ${command})`, 'exit');
        this.opts.log?.(error.message);
        finish(error);
      };

      timer = setTimeout(() => {
        const error = new EngineError(
          `Engine did not become ready within ${startupTimeout} ms (command: ${command})`,
          'timeout',
        );
        this.opts.log?.(`${error.message}; terminating process after ${Date.now() - startedAt} ms`);
        finish(error);
        proc.kill();
      }, startupTimeout);
      this.opts.log?.(`Starting engine: ${[command, ...args].join(' ')}`);
      this.once('$/ready', onReady);
      proc.once('error', onError);
      proc.once('exit', onExit);
    });
    this.ready.catch(() => {});

    readline.createInterface({ input: proc.stdout }).on('line', (line) => this._onLine(line));
    readline.createInterface({ input: proc.stderr }).on('line', (raw) => {
      const line = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''); // drop terminal colour codes (ONNX Runtime logs)
      if (/setPreferableTarget|^\s*$/.test(line)) return;
      this.opts.log?.(line);
      this.emit('stderr', line);
    });
    proc.on('exit', (code, signal) => {
      const err = new EngineError(`Engine exited (code ${code ?? signal})`, 'exit');
      for (const { reject } of this.pending.values()) reject(err);
      this.pending.clear();
      this.proc = null;
      this.ready = null;
      if (this.stopping) {
        this.state = 'stopped';
        this.emit('state', this.state);
        return;
      }
      this.state = 'crashed';
      this.emit('state', this.state, { code, signal });
      if (this.opts.restart && this.restarts < 5) {
        this.restarts += 1;
        this.restartTimer = setTimeout(() => this.start().catch(() => {}), 500 * this.restarts);
      }
    });
    return this.ready;
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.opts.log?.(`[engine stdout] ${line}`);
      return;
    }
    if (msg.id !== undefined && msg.id !== null && (msg.result !== undefined || msg.error)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new EngineError(msg.error.message, msg.error.code, msg.error.data));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method) {
      if (msg.method === '$/progress') {
        const p = this.pending.get(msg.params.id);
        p?.onProgress?.(msg.params);
      }
      this.emit(msg.method, msg.params);
      this.emit('notification', msg.method, msg.params);
    }
  }

  /**
   * Call an engine method. Returns a promise with `.cancel()` and `.id`.
   * @param {string} method
   * @param {object} params
   * @param {{onProgress?:(p:object)=>void, timeout?:number, signal?:AbortSignal}} [opts]
   */
  call(method, params = {}, opts = {}) {
    const id = this.nextId++;
    let cancel = () => {};
    const promise = (async () => {
      await this.start();
      // an 'abort' listener added after the fact never fires, so check first
      if (opts.signal?.aborted) throw new EngineError(`${method} cancelled`, -32800);
      return new Promise((resolve, reject) => {
        let timer;
        const done = (fn) => (v) => {
          clearTimeout(timer);
          fn(v);
        };
        this.pending.set(id, { resolve: done(resolve), reject: done(reject), onProgress: opts.onProgress });
        if (opts.timeout) {
          timer = setTimeout(() => {
            this.pending.delete(id);
            this._send({ jsonrpc: '2.0', method: '$/cancel', params: { id } });
            reject(new EngineError(`${method} timed out`, 'timeout'));
          }, opts.timeout);
        }
        cancel = () => this._send({ jsonrpc: '2.0', method: '$/cancel', params: { id } });
        opts.signal?.addEventListener('abort', cancel, { once: true });
        if (!this._send({ jsonrpc: '2.0', id, method, params })) {
          // nobody will ever answer a request that was not sent
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new EngineError(`${method}: the engine is not running`, 'exit'));
        }
      });
    })();
    promise.id = id;
    promise.cancel = () => cancel();
    return promise;
  }

  _send(obj) {
    if (!this.proc?.stdin?.writable) return false;
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this.restartTimer); // a crash just before stop() must not bring the engine back
    if (!this.proc) return;
    const proc = this.proc;
    const exited = new Promise((r) => {
      proc.once('exit', r);
      proc.once('error', r); // a process that never spawned emits no 'exit'
    });
    this._send({ jsonrpc: '2.0', id: this.nextId++, method: 'engine.shutdown', params: {} });
    proc.stdin.end();
    const t = setTimeout(() => proc.kill(), 3000);
    await exited;
    clearTimeout(t);
  }

  /** Final shutdown (the app is quitting): stop, and refuse every later start. */
  dispose() {
    this.disposed = true;
    return this.stop();
  }
}
