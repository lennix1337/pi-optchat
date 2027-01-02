import { randomUUID } from 'node:crypto';
import type { EffectRequest, Gateway } from '../policy/gateway.ts';
import type { Computer, ComputerManager, ExecResult } from './manager.ts';

type Base = Omit<EffectRequest, 'adapter' | 'action' | 'account' | 'destination' | 'payload'>;

/** Computer effects bind the same account/container boundary regardless of the payload adapter. */
export function computerRequest(base: Base, computer: Computer, action: string, payload: Uint8Array): EffectRequest {
  return { ...base, adapter: 'computer', action, account: computer.id, destination: computer.container, payload };
}

export function shellRequest(base: Base, computer: Computer, argv: readonly string[]): EffectRequest {
  return computerRequest(base, computer, 'shell', Buffer.from(JSON.stringify(argv)));
}

function parseArgv(bytes: Uint8Array): string[] {
  let value: unknown;
  try { value = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { throw new Error('invalid_request'); }
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw new Error('invalid_request');
  return value;
}

/**
 * Runs a shell command in an isolated computer through the effect gateway. The sink executes the
 * dispatched bytes on the dispatched account and destination, never the caller's request object.
 * A refusal raised by the sink after admission (a takeover that raced in) surfaces as `effect_uncertain`.
 */
export async function runShell(gateway: Gateway, computers: ComputerManager, request: EffectRequest, timeoutMs?: number): Promise<ExecResult> {

  computers.admit(request.account, request.destination);
  return gateway.dispatch(request, (bytes, metadata) => {
    if (metadata.adapter !== 'computer' || metadata.action !== 'shell') throw new Error('invalid_request');
    return computers.exec(metadata.account, parseArgv(bytes), { destination: metadata.destination, timeoutMs });
  });
}

/** A bounded, inert text artifact, not a URL or HTML document. */
export function browserTextRequest(base: Base, computer: Computer, text: string): EffectRequest {
  if (typeof text !== 'string' || !text.isWellFormed() || Buffer.byteLength(text) > 1000) throw new Error('invalid_request');
  return computerRequest(base, computer, 'browser_text', Buffer.from(text));
}

export type BrowserCleanupFailure = { sessionId: string; container: string; cleanupReason: string };

export type BrowserSessionOptions = {
  prefix: string;
  account: string;
  destination: string;
  url: string;
  extraArgs?: readonly string[];
  beforeOpen?: () => void | Promise<void>;
  afterSnapshot?: () => void | Promise<void>;
  afterClose?: () => void | Promise<void>;
  onCleanupFailure?: (failure: BrowserCleanupFailure) => void;
};

/** Admit a computer container and verify that its bound profile matches the requested profile. */
export function admitComputerProfile(computers: ComputerManager, profile: string, account: string, destination: string): void {
  computers.admit(account, destination);
  if (computers.get(account).profileId !== profile) throw new Error('computer_profile_mismatch');
}

/** Run an isolated agent-browser open, snapshot, and close lifecycle with guaranteed cleanup. */
export async function runBrowserSession(computers: ComputerManager, options: BrowserSessionOptions): Promise<string> {
  const sessionId = `${options.prefix}-${randomUUID()}`;
  const baseArgs = ['agent-browser', '--session', sessionId, ...(options.extraArgs ?? [])];
  const run = (args: string[]) => computers.exec(options.account, [...baseArgs, ...args], { destination: options.destination, timeoutMs: 60_000 });
  try {
    await options.beforeOpen?.();
    const opened = await run(['open', options.url]);
    if (opened.code !== 0) throw new Error('computer_browser_open_failed');
    const snapshot = await run(['snapshot']);
    if (snapshot.code !== 0 || snapshot.truncated) throw new Error('computer_browser_snapshot_failed');
    await options.afterSnapshot?.();
    return snapshot.stdout;
  } finally {
    let cleanupReason: string | undefined;
    try {
      const closed = await run(['close']);
      if (closed.code !== 0) throw new Error('computer_browser_close_failed');
    } catch (error) {
      cleanupReason = error instanceof Error ? error.message : 'computer_browser_close_failed';
    }
    if (options.afterClose) {
      try {
        await options.afterClose();
      } catch (error) {
        cleanupReason ??= error instanceof Error ? error.message : 'egress_cleanup_failed';
      }
    }
    if (cleanupReason) {
      const failure = { sessionId, container: options.destination, cleanupReason };
      options.onCleanupFailure?.(failure);
      throw Object.assign(new Error('computer_browser_cleanup_failed'), failure);
    }
  }
}

/** Open inert text in a fresh offline browser session and return its accessibility snapshot. */
export async function openBrowserText(gateway: Gateway, computers: ComputerManager, request: EffectRequest): Promise<string> {
  admitComputerProfile(computers, request.profileId, request.account, request.destination);
  let cleanupFailure: BrowserCleanupFailure | undefined;
  try { return await gateway.dispatch(request, async (bytes, metadata) => {
    if (metadata.adapter !== 'computer' || metadata.action !== 'browser_text') throw new Error('invalid_request');
    admitComputerProfile(computers, metadata.profileId, metadata.account, metadata.destination);
    const text = Buffer.from(bytes).toString('utf8');
    if (bytes.length > 1000 || !Buffer.from(text).equals(Buffer.from(bytes))) throw new Error('invalid_request');
    const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const html = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; sandbox"><pre>${escaped}</pre>`;
    // external: browsers can decode data URLs without a charset as Latin-1.
    const url = `data:text/html;charset=utf-8;base64,${Buffer.from(html).toString('base64')}`;
    return runBrowserSession(computers, {
      prefix: 'artifact',
      account: metadata.account,
      destination: metadata.destination,
      url,
      onCleanupFailure: failure => { cleanupFailure = failure; },
    });
  }); } catch (error) {
    if (cleanupFailure) throw Object.assign(new Error('computer_browser_cleanup_failed', { cause: error }), cleanupFailure);
    throw error;
  }
}
