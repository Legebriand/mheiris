// Resident helper around client/helpers/key-reader-service.ps1.
// Spawns one long-lived PowerShell process and multiplexes requests over its
// stdin/stdout with request ids, so the C# helper is only compiled once.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export class KeyReaderService {
  constructor(opts = {}) {
    this.processName = opts.processName || 'PetitPlanet';
    this.keyRvas = opts.keyRvas || null;
    this.scriptPath = opts.scriptPath || path.join(HERE, 'helpers', 'key-reader-service.ps1');
    this.powershell = opts.powershell || 'powershell.exe';
    this.timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 4000;
    this.spawnImpl = opts.spawnImpl || spawn;
    this.child = null;
    this.buffer = '';
    this.pending = new Map();
    this.reqSeq = 0;
    this.closed = false;
  }

  _buildArgs() {
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath,
      '-ProcessName', this.processName];
    const rvas = this.keyRvas || {};
    if (rvas.key1 !== undefined && rvas.key1 !== null && rvas.key1 !== '') args.push('-Key1Rva', String(rvas.key1));
    if (rvas.key2 !== undefined && rvas.key2 !== null && rvas.key2 !== '') args.push('-Key2Rva', String(rvas.key2));
    if (rvas.flag !== undefined && rvas.flag !== null && rvas.flag !== '') args.push('-FlagRva', String(rvas.flag));
    return args;
  }

  _ensureChild() {
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.child;
    const child = this.spawnImpl(this.powershell, this._buildArgs(), {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.buffer = '';
    if (child.stdout && typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => this._onData(chunk));
    child.stderr?.on('data', () => { /* diagnostics ignored */ });
    child.once('error', (error) => {
      if (this.child === child) this.child = null;
      this._failAll(new Error('key reader failed: ' + error.message));
    });
    child.once('exit', (code) => {
      if (this.child === child) this.child = null;
      this._failAll(new Error('key reader exited code=' + code));
    });
    return child;
  }

  _onData(chunk) {
    this.buffer += chunk;
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      const sp = line.indexOf(' ');
      if (sp <= 0) continue;
      const reqId = line.slice(0, sp);
      const payload = line.slice(sp + 1);
      const waiter = this.pending.get(reqId);
      if (!waiter) continue;
      this.pending.delete(reqId);
      clearTimeout(waiter.timer);
      try { waiter.resolve(JSON.parse(payload)); }
      catch { waiter.reject(new Error('bad key reader JSON: ' + payload.slice(0, 120))); }
    }
  }

  _failAll(error) {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
      this.pending.delete(id);
    }
  }

  readKey(pid = null) {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new Error('key reader closed')); return; }
      let child;
      try { child = this._ensureChild(); } catch (error) { reject(error); return; }
      const reqId = String(++this.reqSeq);
      const timer = setTimeout(() => {
        if (!this.pending.has(reqId)) return;
        this.pending.delete(reqId);
        reject(new Error('key reader timeout'));
        try { child.kill(); } catch { /* ignore */ }
        if (this.child === child) this.child = null;
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(reqId, { resolve, reject, timer });
      try {
        child.stdin.write(reqId + (pid ? ' ' + pid : '') + '\n');
      } catch (error) {
        this.pending.delete(reqId);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this._failAll(new Error('key reader closed'));
    const child = this.child;
    this.child = null;
    if (!child) return;
    try { child.stdin.write('QUIT\n'); } catch { /* ignore */ }
    try { child.stdin.end(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
  }
}
