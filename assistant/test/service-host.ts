import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { createServer as createListener } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Why a test that needs the running service is skipped here; false where it runs. */
export const noService = process.platform !== 'linux' && 'the service is built and runs only on Linux';
const blood = fileURLToPath(new URL('../blood/', import.meta.url));

function build(): string {
  const run = spawnSync('bash', [join(blood, 'build.sh')], { encoding: 'utf8', timeout: 900_000 });
  if (run.status !== 0) throw new Error(`The service was not built: ${run.stderr}${run.stdout}`);
  return join(blood, 'bin/assistant');
}
const builtBeforeAnyTest = noService ? '' : build();
/** The service, built from this checkout as the test file loads: a first build takes longer than a test may. */
export const program = (): string => builtBeforeAnyTest;

export async function freePort(): Promise<number> {
  const server = createListener(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address() as { port: number };
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

export type Service = Awaited<ReturnType<typeof startService>>;
/**
 * Runs the service on `database` (its folder becomes owner-only) until `stop`. `config` adds blocks to the configuration file,
 * which stays beside the database for the next start.
 */
export async function startService({ database, profileId, token = 'test-secret', config = {}, env = {}, endpoint }: { database: string; profileId: string; token?: string; config?: Record<string, unknown>; env?: NodeJS.ProcessEnv; endpoint?: string }) {
  const path = program(), file = join(dirname(database), 'service.json');
  chmodSync(dirname(database), 0o700);
  const address = endpoint ?? `http://127.0.0.1:${await freePort()}`;
  writeFileSync(file, JSON.stringify({ version: 1, profileId, databasePath: database, endpoint: address, token, ...config }), { mode: 0o600 });
  const child = spawn(path, ['--config', file], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  let output = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`The service did not start: ${output}`)), 20_000);
    const heard = (data: Buffer) => { output += data; if (output.includes('Assistant listening:')) { clearTimeout(timer); resolve(); } };
    child.stdout.on('data', heard); child.stderr.on('data', heard);
    void exited.then(() => { clearTimeout(timer); reject(new Error(`The service ended: ${output}`)); });
  });
  const end = async (signal: NodeJS.Signals) => { if (child.exitCode === null && child.signalCode === null) child.kill(signal); return exited; };
  return { pid: child.pid!, endpoint: address, token, output: () => output, stop: () => end('SIGTERM'), kill: () => end('SIGKILL') };
}

export type SlackCall = { call: string; method: string; sent?: unknown };
type Reply = { status?: number; headers?: Record<string, string>; raw?: string; base64?: string; json?: unknown; [field: string]: unknown };

/**
 * Slack on this machine: the Web API, its files, the command links and the Socket Mode link, under a certificate authority made for
 * the test. `env` points the service here; it still checks the certificate against Slack's own names.
 */
export class FakeSlack {
  readonly calls: SlackCall[] = [];
  links = 0;
  tlsConnections = 0;
  answer: (call: SlackCall) => Reply | 'drop' | Promise<Reply | 'drop'> = () => ({ ok: true });
  private readonly dir: string;
  private readonly name: string;
  private server!: Server;
  private readonly sockets = new Set<Duplex>();
  private link: Duplex | undefined;
  private waiting = new Map<string, (ack: unknown) => void>();
  private sent = 0;
  constructor(dir: string, name = 'DNS:slack.com,DNS:*.slack.com') { this.dir = join(dir, 'slack'); this.name = name; }
  get env(): NodeJS.ProcessEnv { return { SSL_CERT_FILE: join(this.dir, 'ca.pem'), SSL_CERT_DIR: this.dir, OPTCHAT_ASSISTANT_SLACK_AT: `127.0.0.1:${(this.server.address() as { port: number }).port}` }; }

  async open(): Promise<void> {
    if (!existsSync(this.dir)) mkdirSync(this.dir);
    const openssl = (...args: string[]) => { const run = spawnSync('openssl', args, { cwd: this.dir, encoding: 'utf8' }); if (run.status !== 0) throw new Error(run.stderr); };
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=test', '-addext', 'basicConstraints=critical,CA:TRUE');
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'slack.key', '-out', 'slack.csr', '-subj', '/CN=test');
    writeFileSync(join(this.dir, 'slack.ext'), `subjectAltName=${this.name}\n`);
    openssl('x509', '-req', '-in', 'slack.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'slack.pem', '-days', '2', '-extfile', 'slack.ext');
    this.server = createServer({ key: readFileSync(join(this.dir, 'slack.key')), cert: readFileSync(join(this.dir, 'slack.pem')) }, (request, response) => void this.request(request, response));
    this.server.on('secureConnection', socket => {
      this.tlsConnections++;
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    this.server.on('upgrade', (request, socket) => this.upgrade(request, socket));
    this.server.on('tlsClientError', () => {});
    this.server.listen(0, '127.0.0.1'); await once(this.server, 'listening');
  }
  dropIdleConnections(): void {
    for (const socket of this.sockets) {
      if (socket !== this.link) socket.destroy();
    }
  }
  async close(): Promise<void> { this.link?.destroy(); this.server.closeAllConnections(); await new Promise<void>(resolve => this.server.close(() => resolve())); }

  private async request(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const parts: Buffer[] = []; for await (const part of request) parts.push(part as Buffer);
    const body = Buffer.concat(parts), kind = request.headers['content-type'] ?? '', host = request.headers.host;
    const sent = kind.includes('json') ? JSON.parse(body.toString()) : kind.includes('urlencoded') ? Object.fromEntries(new URLSearchParams(body.toString())) : body.length ? `bytes:${createHash('sha256').update(body).digest('hex').slice(0, 12)}:${body.length}` : null;
    const call: SlackCall = { call: host === 'slack.com' ? request.url!.replace('/api/', '') : `${host}${request.url}`, method: request.method!, ...(sent === null ? {} : { sent }) };
    if (call.call === 'apps.connections.open') { this.links++; response.end(JSON.stringify({ ok: true, url: 'wss://wss-primary.slack.com/link/?ticket=t' })); return; }
    this.calls.push(call);
    const reply = await this.answer(call);
    if (reply === 'drop') { request.socket.destroy(); return; }
    response.statusCode = reply.status ?? 200;
    for (const [name, value] of Object.entries(reply.headers ?? {})) response.setHeader(name, value);
    if (reply.base64 !== undefined) response.end(Buffer.from(reply.base64, 'base64'));
    else response.end(reply.raw ?? JSON.stringify(reply.json ?? reply));
  }

  private upgrade(request: IncomingMessage, socket: Duplex): void {
    const key = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
    this.link = socket; let held = Buffer.alloc(0);
    socket.on('error', () => {}); socket.on('close', () => { if (this.link === socket) this.link = undefined; });
    socket.on('data', (data: Buffer) => {
      held = Buffer.concat([held, data]);
      while (held.length >= 6) {
        const short = held[1]! & 127, start = short === 126 ? 4 : 2, length = short === 126 ? held.readUInt16BE(2) : short;
        if (held.length < start + 4 + length) return;
        const mask = held.subarray(start, start + 4), text = Buffer.from(held.subarray(start + 4, start + 4 + length)).map((byte, at) => byte ^ mask[at & 3]!);
        if ((held[0]! & 15) === 1) { const ack = JSON.parse(Buffer.from(text).toString()) as { envelope_id: string; payload?: unknown }; this.waiting.get(ack.envelope_id)?.(ack.payload ?? true); }
        held = held.subarray(start + 4 + length);
      }
    });
    this.say({ type: 'hello' });
  }
  private say(value: unknown): void {
    const text = Buffer.from(JSON.stringify(value)), size = text.length < 126 ? Buffer.from([129, text.length]) : text.length < 65_536 ? Buffer.from([129, 126, text.length >> 8, text.length & 255]) : Buffer.concat([Buffer.from([129, 127, 0, 0, 0, 0]), Buffer.from(new Uint32Array([text.length]).buffer).reverse()]);
    this.link!.write(Buffer.concat([size, text]));
  }
  async linked(): Promise<void> { await until(() => this.link !== undefined, 'the Socket Mode link'); }
  unlink(): void { this.link?.destroy(); }
  /** Delivers an event and returns what the service acknowledged it with; null when it did not. */
  async event(type: string, payload: unknown): Promise<unknown> {
    await this.linked();
    const id = `envelope-${++this.sent}`;
    try {
      return await new Promise(resolve => {
        const timer = setTimeout(() => resolve(null), 3000);
        this.waiting.set(id, ack => { clearTimeout(timer); resolve(ack); });
        this.say({ envelope_id: id, type, payload });
      });
    } finally { this.waiting.delete(id); }
  }
}

export async function until(ready: () => boolean, what: string, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !ready();) { if (Date.now() > end) throw new Error(`Waited too long for ${what}`); await new Promise(resolve => setTimeout(resolve, 15)); }
}
export const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
