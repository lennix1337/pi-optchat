/** Supported mid-run delivery modes for remote chat surfaces. */
export const QUEUE_MODES = ['steer', 'followup'] as const;
export type QueueMode = typeof QUEUE_MODES[number];
/** Remote chat surfaces that can configure independent default queue modes. */
export type QueueSurface = 'slack-dm' | 'slack-channel' | 'whatsapp';
/** Native Pi `deliverAs` mode corresponding to a `QueueMode`. */
export type DeliveryMode = 'steer' | 'followUp';
/** Per-surface default queue modes stored in profile `config.json`. */
export interface QueueConfig {
  default?: QueueMode;
  slackDm?: QueueMode;
  slackChannel?: QueueMode;
  whatsapp?: QueueMode;
}

/** Remote command names that control queue mode or per-message delivery override. */
export const QUEUE_COMMANDS: ReadonlySet<string> = new Set(['fila', 'depois', 'desviar']);

const VALID_QUEUE_KEYS = new Set(['default', 'slackDm', 'slackChannel', 'whatsapp']);

/** Parses a user-supplied queue mode token (`steer`, `followup`, `follow-up`), or undefined if invalid. */
export function parseQueueMode(raw: string): QueueMode | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'steer') return 'steer';
  if (normalized === 'followup' || normalized === 'follow-up') return 'followup';
  return undefined;
}

/** Maps a `QueueMode` to Pi's native `deliverAs` option. */
export function deliveryModeOf(mode: QueueMode): DeliveryMode {
  return mode === 'followup' ? 'followUp' : 'steer';
}

/** Returns an error string if `value` is not a valid `queue` profile config object, or undefined if valid. */
export function invalidQueueConfig(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return 'queue must be an object mapping default, slackDm, slackChannel, or whatsapp to "steer" or "followup"';
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!VALID_QUEUE_KEYS.has(key)) return `queue.${key} is not a supported queue config key`;
    if (entry !== 'steer' && entry !== 'followup') return `queue.${key} must be "steer" or "followup"`;
  }
  return undefined;
}

/** Resolves the active queue mode for `surface`: runtime override -> per-surface config -> config default -> `'steer'`. */
export function resolveQueueMode(
  surface: QueueSurface,
  config?: QueueConfig,
  overrides?: ReadonlyMap<QueueSurface, QueueMode>,
): QueueMode {
  const override = overrides?.get(surface);
  if (override) return override;
  const configured = surface === 'slack-dm'
    ? config?.slackDm
    : surface === 'slack-channel'
      ? config?.slackChannel
      : config?.whatsapp;
  return configured ?? config?.default ?? 'steer';
}

/** Returns a new `QueueConfig` with `surface` set to `mode`. */
export function withQueueSurfaceMode(config: QueueConfig | undefined, surface: QueueSurface, mode: QueueMode): QueueConfig {
  const next: QueueConfig = { ...(config ?? {}) };
  if (surface === 'slack-dm') next.slackDm = mode;
  else if (surface === 'slack-channel') next.slackChannel = mode;
  else next.whatsapp = mode;
  return next;
}

/** Human-readable Portuguese label for a remote queue surface. */
export function queueSurfaceLabel(surface: QueueSurface): string {
  if (surface === 'slack-dm') return 'DM do Slack';
  if (surface === 'slack-channel') return 'canais do Slack';
  return 'WhatsApp';
}
