import { randomUUID } from 'node:crypto';
import { HOME_CHANNEL, type SlackRelay } from './slack-relay.ts';
import type { HomeSettings } from './home-view.ts';

export type CompactionState = 'idle' | 'running' | 'ok' | 'error';
export type SessionCompaction = { state: CompactionState; message: string | null; updatedAt: number | null };
export type SessionModelOption = { value: string; label: string };
export type SessionControlsUnavailableReason = 'slack_relay_disabled' | 'pi_offline';

export type SessionControlsSnapshot = {
  available: boolean;
  reason: SessionControlsUnavailableReason | null;
  model: string | null;
  models: readonly SessionModelOption[];
  level: string | null;
  levels: readonly string[];
  working: boolean;
  compaction: SessionCompaction;
  updatedAt: number | null;
};

export type SessionControlAction =
  | { action: 'model'; value: string; confirmCrossAccount?: boolean }
  | { action: 'thinking'; value: string }
  | { action: 'compact' };

export type SessionControlResult = {
  status: 200 | 400 | 503;
  body: Record<string, unknown>;
};

export type HomeCompactionInput = {
  state: CompactionState;
  message?: string;
  updatedAt: number;
};

export type HomeUpdateInput = {
  settings?: HomeSettings;
  working?: boolean;
  compaction?: HomeCompactionInput;
};

const DEFAULT_GRACE_MS = 2 * 60_000;
const IDLE_COMPACTION: SessionCompaction = { state: 'idle', message: null, updatedAt: null };

export function unavailableSessionControls(reason: SessionControlsUnavailableReason = 'slack_relay_disabled'): SessionControlsSnapshot {
  return {
    available: false,
    reason,
    model: null,
    models: [],
    level: null,
    levels: [],
    working: false,
    compaction: { ...IDLE_COMPACTION },
    updatedAt: null,
  };
}

/** In-memory cache of the latest Pi extension session controls snapshot, backed by the existing Slack relay queue. */
export class SessionControlsStore {
  private readonly relay: SlackRelay | undefined;
  private readonly now: () => number;
  private readonly graceMs: number;
  private model: string | null = null;
  private models: SessionModelOption[] = [];
  private level: string | null = null;
  private levels: string[] = [];
  private working = false;
  private compaction: SessionCompaction = { ...IDLE_COMPACTION };
  private updatedAt: number | null = null;

  constructor(options: { relay?: SlackRelay | undefined; now?: () => number; graceMs?: number } = {}) {
    this.relay = options.relay;
    this.now = options.now ?? Date.now;
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  }

  /** Updates the cached snapshot from a Pi extension status publication. */
  update(input: HomeUpdateInput): void {
    this.updatedAt = this.now();
    if (typeof input.working === 'boolean') this.working = input.working;
    if (input.settings) {
      this.model = input.settings.model ?? null;
      this.models = input.settings.models.map(item => ({ value: item.value, label: item.label }));
      this.level = input.settings.level ?? null;
      this.levels = input.settings.levels ? [...input.settings.levels] : [];
    }
    if (input.compaction) {
      this.compaction = {
        state: input.compaction.state,
        message: input.compaction.message ?? null,
        updatedAt: input.compaction.updatedAt,
      };
    }
  }

  /** Returns the latest cached session controls snapshot with live availability state. */
  read(): SessionControlsSnapshot {
    if (!this.relay) return unavailableSessionControls('slack_relay_disabled');
    const now = this.now();
    const fresh = (this.updatedAt !== null && now - this.updatedAt <= this.graceMs) || this.relay.isReaderActive(now);
    const available = fresh && this.updatedAt !== null;
    return {
      available,
      reason: available ? null : 'pi_offline',
      model: this.model,
      models: this.models.map(item => ({ ...item })),
      level: this.level,
      levels: [...this.levels],
      working: this.working,
      compaction: { ...this.compaction },
      updatedAt: this.updatedAt,
    };
  }

  /** Enqueues a remote control command (`modelo`, `thinking`, or `compactar`) or flags cross-account model switches for confirmation. */
  enqueue(input: SessionControlAction): SessionControlResult {
    const snapshot = this.read();
    if (!snapshot.available || !this.relay) {
      const reason = snapshot.reason ?? 'pi_offline';
      return { status: 503, body: { error: reason, available: false, reason } };
    }
    const now = this.now();
    const ts = `${Math.floor(now / 1000)}.${String(now % 1000).padStart(3, '0')}000`;
    if (input.action === 'model') {
      if (snapshot.models.length > 0 && !snapshot.models.some(item => item.value === input.value)) {
        return { status: 400, body: { error: 'Bad request' } };
      }
      const currentAccount = snapshot.model?.split('/')[0] ?? null;
      const targetAccount = input.value.split('/')[0] ?? null;
      const crossAccount = currentAccount !== null && targetAccount !== null && currentAccount !== targetAccount;
      if (crossAccount && input.confirmCrossAccount !== true) {
        return {
          status: 200,
          body: {
            ok: false,
            confirmationRequired: true,
            currentAccount,
            targetAccount,
            model: input.value,
            message: `Trocar para ${input.value} muda a conta (de ${currentAccount} para ${targetAccount}). Confirme para continuar.`,
          },
        };
      }
      this.relay.enqueue({
        delivery: `web:model:${randomUUID()}`,
        sender: 'web-operator',
        channel: HOME_CHANNEL,
        ts,
        text: `modelo ${input.value}`,
      });
      if (!crossAccount) this.model = input.value;
      return {
        status: 200,
        body: { ok: true, queued: true, action: 'model', command: 'modelo', value: input.value, crossAccount, snapshot: this.read() },
      };
    }
    if (input.action === 'thinking') {
      if (snapshot.levels.length > 0 && !snapshot.levels.includes(input.value)) {
        return { status: 400, body: { error: 'Bad request' } };
      }
      this.relay.enqueue({
        delivery: `web:thinking:${randomUUID()}`,
        sender: 'web-operator',
        channel: HOME_CHANNEL,
        ts,
        text: `thinking ${input.value}`,
      });
      this.level = input.value;
      return {
        status: 200,
        body: { ok: true, queued: true, action: 'thinking', command: 'thinking', value: input.value, snapshot: this.read() },
      };
    }
    this.relay.enqueue({
      delivery: `web:compact:${randomUUID()}`,
      sender: 'web-operator',
      channel: HOME_CHANNEL,
      ts,
      text: 'compactar',
    });
    this.compaction = { state: 'running', message: 'Compactação solicitada…', updatedAt: now };
    return {
      status: 200,
      body: { ok: true, queued: true, action: 'compact', command: 'compactar', snapshot: this.read() },
    };
  }
}
