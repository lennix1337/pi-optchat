import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { DraftSink, GoogleConnections, MessageDraft } from '../connectors/google.ts';
import type { WriteContext } from '../connectors/mcp.ts';
import { isReviewedDispatchRefusal, type Gateway } from '../policy/gateway.ts';
import type { Outcome } from './inbound.ts';
import { buildDraftDiscardModal, buildDraftEditModal, DISCARD_REASON_MAX, MODAL_INPUT_MAX } from './slack-modals.ts';
import type { DraftAction, SlackPoster } from './slack-relay.ts';

export type DraftReviewOptions = {
  google: Pick<GoogleConnections, 'prepareSend' | 'send'>; gateway: Pick<Gateway, 'decide' | 'revoke' | 'status'>; authority: object;
  poster: SlackPoster; sink: DraftSink<unknown>; feedbackPath: string;
  ttlMs?: number; now?: () => number; log: (message: string) => void;
};

type Write = Omit<WriteContext, 'operationId' | 'expiresAt'>;
type Post = { channel: string; ts: string };
type Entry = {
  write: WriteContext; timer: NodeJS.Timeout;
  reviewId?: string; draft?: MessageDraft; post?: Post; replacement?: string;
  state: 'pending' | 'sending' | 'edit' | 'replacing' | 'reason';
};
const DEFAULT_TTL_MS = 15 * 60_000;
const DRAFT_LIMIT = 32;

async function dispatchDraft({ google, gateway, authority, sink, log }: DraftReviewOptions, entry: Entry) {
  const { draft, write, reviewId } = entry;
  if (!draft || !reviewId) return 'uncertain';
  try {
    gateway.decide(reviewId, 'approve', authority);
    await google.send(draft, write, sink, reviewId);
    return 'sent';
  } catch (error) {
    try {
      gateway.revoke(reviewId, authority);
      delete entry.reviewId;
      if (isReviewedDispatchRefusal(error, write.operationId, reviewId) && gateway.status(write.operationId) === 'absent') return 'not_sent';
    } catch { log('Draft send status could not be verified.'); }
    return 'uncertain';
  }
}

export class SlackDraftReviews {
  private readonly options: DraftReviewOptions;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly entries = new Map<string, Entry>();
  private closed = false;

  constructor(options: DraftReviewOptions) {
    const ttl = options.ttlMs ?? DEFAULT_TTL_MS;
    if (!Number.isSafeInteger(ttl) || ttl < 1_000 || ttl > 24 * 60 * 60_000) throw new Error('invalid_draft_ttl');
    this.options = options;
    this.now = options.now ?? Date.now;
    this.ttlMs = ttl;
    this.db = new DatabaseSync(options.feedbackPath);
    this.db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS slack_draft_feedback (id TEXT PRIMARY KEY, reason TEXT NOT NULL, recorded_at INTEGER NOT NULL)');
  }

  prepare(input: MessageDraft, context: Write): Promise<string> {
    return this.stage(input, context, this.now() + this.ttlMs);
  }

  private async stage(input: MessageDraft, context: Write, expiresAt: number, previous?: Entry): Promise<string> {
    if (this.closed || this.entries.size >= DRAFT_LIMIT || expiresAt <= this.now()) throw new Error('draft_review_unavailable');
    if (input.kind !== 'message') throw new Error('invalid_draft');
    const draft = { ...input, to: [...input.to] };
    const id = randomUUID();
    const write = { ...context, operationId: id, expiresAt };
    const { google, poster } = this.options;
    const review = google.prepareSend(draft, write);
    if (review.decision !== 'review') throw new Error('draft_review_required');
    const timer = setTimeout(() => this.expire(id), expiresAt - this.now()).unref();
    const entry: Entry = { reviewId: review.reviewId, draft, write, timer, state: 'replacing' };
    this.entries.set(id, entry);
    try {
      const { body, subject } = JSON.parse(Buffer.from(review.payload).toString('utf8')) as { body: string; subject: string };
      entry.post = await poster.postDraftReview(id, `De: ${review.metadata.account}\nPara: ${review.metadata.destination}\nAssunto: ${subject}\n\n${body}`, expiresAt);
      if (this.entries.get(id) !== entry || expiresAt <= this.now()) throw new Error('draft_review_unavailable');
      if (previous) {
        const previousId = previous.write.operationId;
        if (this.entries.get(previousId) !== previous || previous.state !== 'replacing') throw new Error('draft_review_unavailable');
        if (previous.reviewId) this.options.gateway.revoke(previous.reviewId, this.options.authority);
        this.forget(previousId, previous, false);
      }
      entry.state = 'pending';
      return id;
    } catch (error) {
      if (this.entries.get(id) === entry) this.forget(id, entry, true);
      if (entry.post) this.update(entry.post, 'Rascunho indisponível. Não foi enviado.');
      throw error;
    }
  }

  private resolveActiveEntry(user: string, post: Post, id: string): Entry | 'unauthorized_sender' | 'stale' {
    if (user !== this.options.poster.operator) return 'unauthorized_sender';
    const entry = this.entries.get(id);
    if (!entry || entry.post?.channel !== post.channel || entry.post.ts !== post.ts) return 'stale';
    if (entry.write.expiresAt <= this.now()) { this.expire(id); return 'stale'; }
    return entry;
  }

  private openModalOrFallback(
    id: string,
    entry: Entry,
    triggerId: string | undefined,
    buildView: () => Record<string, unknown>,
    logMessage: string,
    fallback: () => void,
  ): void {
    if (!triggerId) {
      fallback();
      return;
    }
    void this.options.poster.openModal(triggerId, buildView()).catch(() => {
      if (this.entries.get(id) !== entry || entry.state !== 'pending' || entry.write.expiresAt <= this.now()) return;
      this.options.log(logMessage);
      fallback();
    });
  }

  tap(user: string, post: Post, id: string, action: DraftAction, triggerId?: string): Outcome {
    const entry = this.resolveActiveEntry(user, post, id);
    if (typeof entry === 'string') return entry;
    if (action === 'edit' && entry.replacement !== undefined) return this.replace(entry, post, entry.replacement);
    if (entry.state !== 'pending') return 'stale';
    if (action === 'approve') {
      entry.state = 'sending';
      void this.send(id, entry, post);
    } else if (action === 'edit') {
      const canOpenModal = Boolean(entry.draft && entry.draft.body.length <= MODAL_INPUT_MAX);
      this.openModalOrFallback(
        id,
        entry,
        canOpenModal ? triggerId : undefined,
        () => buildDraftEditModal({ channel: post.channel, ts: post.ts, id, body: entry.draft!.body }),
        'Draft edit modal could not be opened; falling back to thread reply.',
        () => this.beginThreadEdit(entry, post),
      );
    } else {
      this.openModalOrFallback(
        id,
        entry,
        triggerId,
        () => buildDraftDiscardModal({ channel: post.channel, ts: post.ts, id }),
        'Draft discard modal could not be opened; falling back to thread reply.',
        () => this.beginThreadDiscard(entry, post),
      );
    }
    return 'responded';
  }

  /** Applies an edited email body submitted from the draft edit modal, staging a replacement card. */
  submitEdit(user: string, post: Post, id: string, body: string): Outcome {
    const entry = this.resolveActiveEntry(user, post, id);
    if (typeof entry === 'string') return entry;
    if (entry.state !== 'pending' && entry.state !== 'edit') return 'stale';
    if (!entry.draft || !body.trim() || !body.isWellFormed() || body.length > MODAL_INPUT_MAX) return 'ignored';
    entry.state = 'edit';
    return this.replace(entry, post, body);
  }

  /** Confirms a draft discard submitted from the discard modal, revoking the draft and recording feedback. */
  submitDiscard(user: string, post: Post, id: string, reason: string): Outcome {
    const entry = this.resolveActiveEntry(user, post, id);
    if (typeof entry === 'string') return entry;
    if (entry.state !== 'pending' && entry.state !== 'reason') return 'stale';
    if (!reason.trim() || !reason.isWellFormed() || reason.length > DISCARD_REASON_MAX) return 'ignored';
    entry.state = 'reason';
    delete entry.draft;
    this.revoke(entry.reviewId);
    this.recordFeedback(id, entry, post, reason.trim());
    return 'responded';
  }

  private beginThreadEdit(entry: Entry, post: Post): void {
    entry.state = 'edit';
    this.update(post, 'Rascunho em edição. Responda nesta thread com o novo corpo do e-mail para gerar outro cartão.', true);
  }

  private beginThreadDiscard(entry: Entry, post: Post): void {
    entry.state = 'reason';
    delete entry.draft;
    this.revoke(entry.reviewId);
    this.update(post, 'Rascunho descartado. Responda nesta thread com o motivo.');
  }

  reply(user: string, post: Post, text: string): Outcome | undefined {
    if (user !== this.options.poster.operator) return undefined;
    for (const [id, entry] of this.entries) {
      if (entry.post?.channel !== post.channel || entry.post.ts !== post.ts) continue;
      if (entry.write.expiresAt <= this.now()) { this.expire(id); return 'stale'; }
      if (entry.state === 'replacing') return 'stale';
      if (entry.state !== 'edit' && entry.state !== 'reason') return 'review_required';
      if (!text.trim() || !text.isWellFormed() || text.length > (entry.state === 'reason' ? DISCARD_REASON_MAX : 30_000)) return 'ignored';
      if (entry.state === 'edit') return this.replace(entry, post, text);
      this.recordFeedback(id, entry, post, text.trim());
      return 'responded';
    }
    return undefined;
  }

  private recordFeedback(id: string, entry: Entry, post: Post, reason: string): void {
    try { this.db.prepare('INSERT INTO slack_draft_feedback VALUES (?, ?, ?)').run(id, reason, this.now()); }
    catch {
      this.options.log('Draft feedback could not be recorded.');
      this.update(post, 'Não foi possível registrar o motivo. Responda novamente nesta thread.', true);
      return;
    }
    this.forget(id, entry, false);
    this.update(post, 'Rascunho descartado. Motivo registrado.');
  }

  feedback(id: string): string | undefined {
    const row = this.db.prepare('SELECT reason FROM slack_draft_feedback WHERE id = ?').get(id);
    return row?.reason as string | undefined;
  }

  close(): void {
    this.closed = true;
    for (const [id, entry] of this.entries) this.forget(id, entry, entry.state !== 'reason');
    this.db.close();
  }

  private async send(id: string, entry: Entry, post: Post): Promise<void> {
    const outcome = await dispatchDraft(this.options, entry);
    if (this.entries.get(id) !== entry) return;
    if (outcome === 'not_sent' && entry.write.expiresAt > this.now()) {
      entry.state = 'edit';
      entry.replacement = entry.draft!.body;
      this.update(post, 'O e-mail não foi enviado. Toque em Editar para criar outro cartão com o mesmo texto, ou responda nesta thread com outro texto. O novo cartão precisa de aprovação.', true);
      return;
    }
    this.forget(id, entry, false);
    this.update(post, {
      sent: 'E-mail enviado.',
      not_sent: 'O e-mail não foi enviado. O rascunho expirou.',
      uncertain: 'Envio não confirmado. Confira a pasta Enviados do Gmail; não reenvie enquanto o resultado estiver incerto.',
    }[outcome]);
  }

  private replace(entry: Entry, post: Post, body: string): Outcome {
    if (entry.state !== 'edit') return 'stale';
    entry.state = 'replacing';
    entry.replacement = body;
    void this.finishReplacement(entry, post, body);
    return 'responded';
  }

  private async finishReplacement(entry: Entry, post: Post, body: string): Promise<void> {
    const id = entry.write.operationId;
    try {
      await this.stage({ ...entry.draft!, body }, entry.write, entry.write.expiresAt, entry);
    } catch {
      if (this.entries.get(id) !== entry) return;
      if (entry.write.expiresAt <= this.now()) { this.expire(id); return; }
      entry.state = 'edit';
      const revoked = entry.reviewId ? '' : ' O cartão anterior continua sem poder ser aprovado.';
      this.update(post, `Não foi possível criar o novo cartão.${revoked} O texto foi mantido: toque em Editar para usar o mesmo texto ou responda nesta thread com outro.`, true);
      return;
    }
    this.update(post, 'Rascunho anterior cancelado. Revise a nova versão no DM.');
  }

  private expire(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.state === 'sending') return;
    this.forget(id, entry, entry.state !== 'reason');
    if (entry.post && entry.state !== 'reason') this.update(entry.post, 'Rascunho expirado. Não foi enviado.');
  }

  private forget(id: string, entry: Entry, revoke: boolean): void {
    this.entries.delete(id);
    clearTimeout(entry.timer);
    if (revoke) this.revoke(entry.reviewId);
  }

  private revoke(reviewId: string | undefined): void {
    if (!reviewId) return;
    try { this.options.gateway.revoke(reviewId, this.options.authority); }
    catch { this.options.log('Draft review could not be revoked.'); }
  }

  private update(post: Post, text: string, thread = false): void {
    const { poster, log } = this.options;
    const delivery = thread ? poster.replyToDraftReview(post, text) : poster.update(post.channel, post.ts, text);
    void delivery.catch(() => log('Draft review Slack message could not be updated.'));
  }
}
