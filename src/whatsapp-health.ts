import { probeWhatsApp, type ProbeWhatsAppOptions, type WhatsAppProbeReport } from '../assistant/src/channels/whatsapp-probe.ts';
import type { LocalProbe, ProbeResult } from './prod-health.ts';

/** State file persisted inside the profile directory for the WhatsApp `wacli` monitor. */
export const WHATSAPP_HEALTH_FILE = 'whatsapp-health.json';
/** Display name of the WhatsApp `wacli` probe in `/optchat-health`. */
export const WHATSAPP_PROBE = 'WhatsApp (wacli)';

/** Creates the local WhatsApp `wacli` readiness probe for `defaultMonitors`. */
export function whatsappProbe(
  options: ProbeWhatsAppOptions & { probe?: (opts?: ProbeWhatsAppOptions) => Promise<WhatsAppProbeReport> } = {},
): LocalProbe {
  const { probe = probeWhatsApp, ...probeOptions } = options;
  const now = probeOptions.now ?? Date.now;
  return {
    name: WHATSAPP_PROBE,
    async check(): Promise<ProbeResult> {
      const started = now();
      const report = await probe({ ...probeOptions, timeoutMs: Math.min(probeOptions.timeoutMs ?? 5000, 5000) });
      const ms = Math.max(0, now() - started);
      if (report.state === 'unconfigured') {
        return { ok: true, ms: 0, detail: 'WhatsApp não configurado' };
      }
      if (report.ok) {
        return { ok: true, ms };
      }
      const code = report.error ? `${report.error}: ` : '';
      return { ok: false, ms, problem: `${code}${report.detail}` };
    },
  };
}

/** Terminal wake instructions when WhatsApp `wacli` fails two consecutive health rounds. */
export const WHATSAPP_WAKE_NOTE = 'WhatsApp (wacli) failed two consecutive read-only health checks. Tell the operator here in the terminal. Run `node assistant/scripts/health.mjs --probe` or `node assistant/scripts/health.mjs --doctor` to see the exact error (`wacli_unauthenticated`, `wacli_store_locked`, `wacli_sync_stale`, `wacli_timeout`, or `wacli_not_found`) and remediation command.';
