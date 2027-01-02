import type { EffectRequest, Gateway } from '../policy/gateway.ts';
import type { Computer, ComputerManager } from './manager.ts';
import { normalizeOrigins, validateRead } from './egress.ts';
import { startBrowserRelay } from './relay.ts';
import { admitComputerProfile, computerRequest, runBrowserSession } from './effects.ts';

type Base = Omit<EffectRequest, 'adapter' | 'action' | 'account' | 'destination' | 'payload'>;
function payload(url: string, origins: readonly string[]) {
  const grants = normalizeOrigins(origins);
  validateRead({ id: 1, url, method: 'GET', headers: {} }, grants);
  return { url, origins: grants };
}

/** Authority binds both the top-level URL and explicit subresource/redirect origin grants. */
export function browserReadRequest(base: Base, computer: Computer, navigation: { url: string; origins: readonly string[] }): EffectRequest {
  const data = payload(navigation.url, navigation.origins);
  return computerRequest(base, computer, 'browser_read', Buffer.from(JSON.stringify(data)));
}

/** Public, credential-free HTTPS reads through a network-none browser and inspected STDIO broker. */
export async function openBrowserRead(gateway: Gateway, computers: ComputerManager, request: EffectRequest): Promise<{ snapshot: string; blockedRequests: number; caFingerprint: string }> {
  admitComputerProfile(computers, request.profileId, request.account, request.destination);
  let sinkFailure: unknown;
  return gateway.dispatch(request, (bytes, metadata) => (async () => {
    if (metadata.adapter !== 'computer' || metadata.action !== 'browser_read' || bytes.length > 16_384) throw new Error('invalid_request');
    admitComputerProfile(computers, metadata.profileId, metadata.account, metadata.destination);
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
    const data = payload(parsed.url, parsed.origins);
    const relay = await startBrowserRelay(computers, metadata.account, data.origins, metadata.expiresAt);
    const launchArgs = `--proxy-server=http://127.0.0.1:${relay.port},--proxy-bypass-list=<-loopback>,--disable-quic,--disable-background-networking,--disable-dev-shm-usage,--no-sandbox,--disable-gpu`;
    const verify = () => {
      admitComputerProfile(computers, metadata.profileId, metadata.account, metadata.destination);
      relay.assertActive();
    };
    let blockedRequests = 0;
    const snapshot = await runBrowserSession(computers, {
      prefix: 'public',
      account: metadata.account,
      destination: metadata.destination,
      url: data.url,
      extraArgs: ['--args', launchArgs],
      beforeOpen: verify,
      afterSnapshot: () => { verify(); blockedRequests = relay.failures(); },
      afterClose: () => relay.close(),
    });
    return { snapshot, blockedRequests, caFingerprint: relay.fingerprint };
  })().catch(error => { sinkFailure = error; throw error; })).catch(error => {
    const reason = sinkFailure instanceof Error ? sinkFailure.message : undefined;
    throw Object.assign(error, { browserReason: reason && /^[a-z_]+$/.test(reason) ? reason : 'egress_failed' });
  });
}
