import type { Received } from './inbound.ts';

/**
 * Slack Socket Mode: the assistant opens an outbound WebSocket with the app-level token, so Slack reaches a
 * loopback-only service without a public HTTPS endpoint. Envelopes arrive only on that authenticated connection;
 * the channel still checks workspace, app and sender. An envelope is acknowledged after it was admitted, so a
 * failure leaves Slack to redeliver it, and the delivery-derived task ID makes the redelivery a duplicate.
 */
export type SocketLike = {
  send(data: string): void; close(): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: { data?: unknown }) => void): void;
};
/** Live connection state of the outbound Slack Socket Mode link. */
export type SlackSocketState = 'connecting' | 'connected' | 'reconnecting' | 'stopped';
/** Snapshot of live Slack Socket Mode transport health, containing no secrets. */
export type SlackSocketStatus = {
  state: SlackSocketState;
  lastHelloAt?: string;
  reason?: string;
  lastError?: string;
  reconnectAttempts: number;
};
export type SlackSocketOptions = {
  appToken: string;
  accept: (payload: unknown, envelopeType?: string) => Received;
  log?: (line: string) => void;
  fetch?: typeof fetch;
  connect?: (url: string) => SocketLike;
  now?: () => number;
  /** Delay before reconnecting; grows to `maxDelayMs` and resets after a `hello`. */
  delayMs?: number; maxDelayMs?: number;
};

const OPEN_URL = 'https://slack.com/api/apps.connections.open';
const sanitizeCode = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value.replace(/[^\w.-]/g, '').slice(0, 60)
    ? value.replace(/[^\w.-]/g, '').slice(0, 60)
    : fallback;

export class SlackSocket {
  private readonly options: Required<Omit<SlackSocketOptions, 'log'>> & { log: (line: string) => void };
  private socket: SocketLike | null = null;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private delay: number;
  private state: SlackSocketState = 'stopped';
  private lastHelloAt: string | undefined;
  private reason: string | undefined;
  private lastError: string | undefined;
  private reconnectAttempts = 0;

  constructor(options: SlackSocketOptions) {
    if (!/^xapp-[\x21-\x7e]+$/.test(options.appToken)) throw new Error('invalid_app_token');
    this.options = {
      fetch: globalThis.fetch, connect: url => new WebSocket(url) as unknown as SocketLike, now: Date.now, delayMs: 1000, maxDelayMs: 60_000,
      log: () => {}, ...options,
    };
    this.delay = this.options.delayMs;
  }

  /** Returns the current Socket Mode transport status without exposing tokens. */
  status(): SlackSocketStatus {
    return {
      state: this.state,
      ...(this.lastHelloAt ? { lastHelloAt: this.lastHelloAt } : {}),
      ...(this.reason ? { reason: this.reason } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      reconnectAttempts: this.reconnectAttempts,
    };
  }

  start(): void {
    this.stopped = false;
    this.state = 'connecting';
    this.reason = undefined;
    this.lastError = undefined;
    this.reconnectAttempts = 0;
    void this.open();
  }

  stop(reason?: string): void {
    this.stopped = true;
    this.state = 'stopped';
    if (reason) this.reason = sanitizeCode(reason, 'stopped');
    else if (!this.reason) this.reason = 'stopped';
    clearTimeout(this.timer);
    this.socket?.close();
    this.socket = null;
  }

  private async open(): Promise<void> {
    if (this.stopped) return;
    let url: string;
    try {
      const response = await this.options.fetch(OPEN_URL, { method: 'POST', headers: { authorization: `Bearer ${this.options.appToken}`, 'content-type': 'application/x-www-form-urlencoded' }, redirect: 'error' });
      const body = await response.json() as { ok?: boolean; url?: unknown; error?: unknown };
      if (!body.ok || typeof body.url !== 'string' || !body.url.startsWith('wss://')) {
        const error = sanitizeCode(body.error, `http_${response.status}`);
        this.options.log(`Slack Socket Mode connection refused: ${error}.`);
        this.lastError = error;
        this.reason = error;

        if (error === 'invalid_auth' || error === 'not_allowed_token_type' || error === 'token_revoked') {
          this.stopped = true;
          this.state = 'stopped';
          return;
        }
        return this.retry();
      }
      url = body.url;
    } catch {
      this.options.log('Slack Socket Mode connection failed: network.');
      this.lastError = 'network';
      this.reason = 'network';
      return this.retry();
    }
    if (this.stopped) return;
    const socket = this.options.connect(url);
    this.socket = socket;
    socket.addEventListener('message', event => this.onMessage(socket, event.data));
    socket.addEventListener('close', () => {
      if (this.socket === socket) {
        this.socket = null;
        if (!this.stopped) {
          if (!this.reason) this.reason = 'socket_closed';
          this.retry();
        }
      }
    });
    socket.addEventListener('error', () => {   });
  }

  private retry(): void {
    if (this.stopped) return;
    this.state = 'reconnecting';
    this.reconnectAttempts++;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.open(), this.delay);
    this.timer.unref?.();
    this.delay = Math.min(this.delay * 2, this.options.maxDelayMs);
  }

  private onMessage(socket: SocketLike, data: unknown): void {
    let message: Record<string, any>;
    try { message = JSON.parse(String(data)); } catch { return; }
    if (message?.type === 'hello') {
      this.delay = this.options.delayMs;
      this.state = 'connected';
      this.lastHelloAt = new Date(this.options.now()).toISOString();
      this.reason = undefined;
      this.lastError = undefined;
      this.reconnectAttempts = 0;
      this.options.log('Slack Socket Mode connected.');
      return;
    }
    if (message?.type === 'disconnect') {
      const disconnectReason = sanitizeCode(message.reason, 'disconnect');
      if (message.reason === 'link_disabled') {
        this.lastError = 'link_disabled';
        this.options.log('Slack Socket Mode disabled for this app.');
        this.stop('link_disabled');
        return;
      }
      this.reason = disconnectReason;
      socket.close();
      return;
    }
    if (typeof message?.envelope_id !== 'string') return;
    const envelopeType = typeof message.type === 'string' ? message.type : undefined;
    let result: Received;
    try { result = this.options.accept(message.payload, envelopeType); }
    catch {
      // external: Slack redelivers unacknowledged Socket Mode events.
      this.options.log('Slack event not admitted: internal error; left for redelivery.');
      return;
    }
    socket.send(JSON.stringify({ envelope_id: message.envelope_id, ...(result.ack ? { payload: result.ack } : {}) }));
    this.options.log(`Slack event: ${result.outcome}.`);
  }
}
