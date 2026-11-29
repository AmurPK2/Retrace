import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import { startPhoneServer } from './phone-server';

const privateURL = /^https:\/\/retrace-phone(?:-\d+)?\.[a-z0-9.-]+\.ts\.net$/;
export class PhoneAccess {
  private server: Server | null = null;
  private child: ChildProcess | null = null;
  private origin = '';
  private issue = '';
  private operation: Promise<unknown> = Promise.resolve();
  private stopping = false;
  constructor(private root: string, private assets: string, private gateway: string,
    private call: (c: any) => Promise<any>, private launch: typeof spawn = spawn) {}
  private get directory() { return path.join(this.root, 'phone-private'); }
  private read(name: string): any {
    try { return JSON.parse(readFileSync(path.join(this.directory, name), 'utf8')); }
    catch { return null; }
  }
  private write(name: string, value: unknown) {
    mkdirSync(this.directory, { recursive: true });
    const file = path.join(this.directory, name), temporary = file + '.' + randomBytes(6).toString('hex') + '.tmp';
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    renameSync(temporary, file);
  }
  private enabled() {
    const file = path.join(this.directory, 'access.json');
    if (existsSync(file)) {
      const value = this.read('access.json');
      return value?.version === 1 && value.enabled === true;
    }
    // Migrate only a previously connected, owner-enrolled RETRACE node.
    const previous = this.read('status.json');
    return previous?.ready === true && typeof previous.url === 'string' && privateURL.test(previous.url)
      && existsSync(path.join(this.directory, 'tailnet', 'tailscaled.state'));
  }
  private remember(enabled: boolean) { this.write('access.json', { version: 1, enabled }); }
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.operation.then(action);
    this.operation = next.then(() => undefined, () => undefined);
    return next;
  }
  status() {
    const health = this.read('status.json');
    let login = '';
    if (this.child && health?.ready === true && typeof health.url === 'string' && privateURL.test(health.url))
      this.origin = health.url;
    try { login = readFileSync(path.join(this.directory, 'login-url.txt'), 'utf8').trim(); } catch {}
    return { enabled: this.enabled(), running: !!this.child, url: this.child ? this.origin : '',
      login: this.child && !this.origin && /^https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9]+$/.test(login) ? login : '',
      state: this.stopping ? 'stopping' : this.child ? this.origin ? 'ready' : 'connecting' : 'off', issue: this.issue };
  }
  enable() {
    this.remember(true);
    return this.serial(() => this.start());
  }
  disable() {
    this.remember(false);
    return this.stop();
  }
  restore() {
    if (!this.enabled()) return Promise.resolve(this.status());
    this.remember(true); // Preserve the migrated preference before replacing stale health.
    return this.serial(() => this.start());
  }
  private async start() {
    if (this.child) return this.status();
    if (!existsSync(this.gateway)) throw Error('Phone gateway is missing. Install the complete RETRACE package.');
    this.issue = ''; this.origin = '';
    this.write('status.json', { ready: false });
    writeFileSync(path.join(this.directory, 'login-url.txt'), '', { mode: 0o600 });
    const secret = randomBytes(32).toString('hex');
    this.server = await startPhoneServer({ assets: this.assets, secret, origin: () => { this.status(); return this.origin; },
      journal: id => this.call({ type: 'phone.journal', id }) });
    try {
      const address = this.server.address();
      if (!address || typeof address === 'string') throw Error('Phone listener failed.');
      this.write('bridge.json', { upstream: `http://127.0.0.1:${address.port}`, secret });
      const child = this.launch(this.gateway, ['--state', this.directory, '--parent', String(process.pid)], {
        windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, TS_AUTHKEY: '', TS_CLIENT_ID: '',
          TS_CLIENT_SECRET: '', TS_ID_TOKEN: '', TS_AUDIENCE: '', TS_CONTROL_URL: '' } });
      this.child = child;
      child.once('error', () => {
        if (this.child !== child) return;
        this.issue = 'Phone gateway could not start.'; this.child = null; this.origin = '';
        this.write('status.json', { ready: false }); void this.closeServer();
      });
      child.once('exit', code => {
        if (this.child !== child || this.stopping) return;
        this.child = null; this.origin = '';
        this.issue = code ? 'Private connection stopped. Reconnect on this PC.' : 'Phone connection stopped.';
        this.write('status.json', { ready: false });
        void this.closeServer();
      });
      return this.status();
    } catch (error) { await this.closeServer(); throw error; }
  }
  private async closeServer() {
    const server = this.server; this.server = null;
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  }
  // Graceful app shutdown stops the listener, retaining the owner's enabled preference.
  stop() {
    return this.serial(async () => {
      this.stopping = true;
      try {
        const child = this.child;
        if (child) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => { child.off('close', done); reject(Error('Phone connection is still stopping. Try closing RETRACE again.')); }, 10000);
            const done = () => { clearTimeout(timer); resolve(); };
            child.once('close', done);
            child.stdin?.end();
          });
        }
        this.child = null; this.origin = '';
        await this.closeServer();
        this.write('status.json', { ready: false });
        this.stopping = false;
        return this.status();
      } finally { this.stopping = false; }
    });
  }
}
