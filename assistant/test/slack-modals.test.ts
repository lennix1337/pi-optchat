import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { homeBlocks, HOME_INSTRUCTION, type HomeBody } from '../src/channels/home-view.ts';
import { SlackChannel, type SlackOptions } from '../src/channels/slack.ts';
import { SlackDraftReviews } from '../src/channels/slack-drafts.ts';
import {
  DISCARD_REASON_ACTION,
  DISCARD_REASON_BLOCK,
  DRAFT_BODY_ACTION,
  DRAFT_BODY_BLOCK,
  DRAFT_DISCARD_MODAL,
  DRAFT_EDIT_MODAL,
  HOME_INSTRUCTION_ACTION,
  HOME_INSTRUCTION_BLOCK,
  HOME_INSTRUCTION_MODAL,
  MODAL_INPUT_MAX,
  PLAN_ADJUST_MODAL,
  PLAN_CHANGES_ACTION,
  PLAN_CHANGES_BLOCK,
  decodeModalMetadata,
  encodeModalMetadata,
} from '../src/channels/slack-modals.ts';
import { HOME_CHANNEL, SlackPoster, SlackRelay } from '../src/channels/slack-relay.ts';
import { SlackSocket, type SocketLike } from '../src/channels/slack-socket.ts';
import { createGateway } from '../src/policy/gateway.ts';
import type { Draft, DraftSink } from '../src/connectors/google.ts';
import type { WriteContext } from '../src/connectors/mcp.ts';
import { channelFixture, PROFILE, slackEnvelope } from './channel-support.ts';

const TEAM = 'T0TEST', APP = 'A0TEST', OWNER = 'U0OWNER', DM = 'D0OWNER';
const DRAFT = { kind: 'message', connectionId: 'test-mail', to: ['customer@example.test'], subject: 'Re: Review', body: 'Original email body.' } as const;
const WRITE = { sessionId: 'session-1', taskId: 'task-1', runId: 'run-1', policyVersion: 'policy-1' };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

class FakeSocket implements SocketLike {
  sent: string[] = [];
  private listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
  addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(data: string) { this.sent.push(data); }
  close() {}
  deliver(message: unknown) { for (const l of this.listeners.get('message') ?? []) l({ data: JSON.stringify(message) }); }
}

function fakeGoogle(gateway: ReturnType<typeof createGateway>) {
  const effect = (draft: Draft, write: WriteContext) => ({
    ...write, version: 1 as const, profileId: PROFILE, adapter: 'google', action: 'gmail.send',
    account: 'operator@example.test', destination: draft.kind === 'message' ? draft.to.join(',') : 'invalid',
    payload: Buffer.from(JSON.stringify(draft.kind === 'message' ? { body: draft.body, subject: draft.subject, to: draft.to } : {})),
  });
  const prepared: string[] = [];
  const reviews = new Map<string, { reviewId: string; request: ReturnType<typeof effect> }>();
  const google = {
    prepareSend(draft: Draft, write: WriteContext) {
      prepared.push(write.operationId);
      const request = effect(draft, write), review = gateway.prepare(request);
      if (review.decision === 'review') reviews.set(write.operationId, { reviewId: review.reviewId, request });
      return review;
    },
    send<T>(draft: Draft, write: WriteContext, sink: DraftSink<T>, reviewId?: string) {
      assert.ok(reviewId);
      return gateway.dispatchReviewed(effect(draft, write), reviewId, sink);
    },
  };
  const reviewPending = (id: string) => {
    const item = reviews.get(id)!;
    return !!gateway.pendingReview(item.reviewId, item.request);
  };
  return { google, prepared, reviewPending };
}

function modalFixture(t: TestContext) {
  const f = channelFixture(), authority = {}, feedbackPath = join(f.dir, 'draft-feedback.sqlite');
  let time = 1_793_000_000_000;
  const now = () => time;
  const relay = new SlackRelay({ databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE, now });
  f.ledger.authorize('slack', TEAM, OWNER, 'operador', f.authority);
  const gateway = createGateway({
    databasePath: ':memory:', profileId: PROFILE, operatorAuthority: authority,
    policy: () => 'review', inspect: () => ({ decision: 'review', reasons: [] }), now,
  });
  const { google, prepared, reviewPending } = fakeGoogle(gateway);
  const dispatched: { id: string; bytes: string }[] = [];
  const calls: { url: string; body: Record<string, any>; ts: string }[] = [];
  let failNextOpenModal = false;
  const poster = new SlackPoster({
    botToken: 'xoxb-modal-test', operator: OWNER,
    fetch: async (url, init) => {
      const ts = `1793000000.${String(calls.length + 1).padStart(6, '0')}`;
      const body = JSON.parse(String(init?.body));
      calls.push({ url: String(url), body, ts });
      if (String(url).endsWith('views.open') && failNextOpenModal) {
        failNextOpenModal = false;
        return new Response(JSON.stringify({ ok: false, error: 'expired_trigger_id' }));
      }
      return new Response(JSON.stringify({ ok: true, channel: DM, ts }));
    },
  });
  relay.attach(poster);
  const logs: string[] = [];
  const drafts = new SlackDraftReviews({
    google, gateway, authority, poster, feedbackPath, ttlMs: 60_000, now, log: s => logs.push(s),
    sink: (bytes: Uint8Array, m: { operationId: string }) => {
      dispatched.push({ id: m.operationId, bytes: Buffer.from(bytes).toString() });
    },
  });
  const channelOptions: SlackOptions & { drafts: SlackDraftReviews } = {
    store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay, drafts, now,
  };
  const channel = new SlackChannel(channelOptions);
  t.after(() => { drafts.close(); gateway.close(); relay.close(); f.close(); });

  const stage = (body = DRAFT.body as string) => drafts.prepare({ ...DRAFT, to: [...DRAFT.to], body }, WRITE);
  const card = (i = 0) => calls.filter(c => c.url.endsWith('chat.postMessage') && !c.body.thread_ts)[i]!;
  const openedViews = () => calls.filter(c => c.url.endsWith('views.open'));
  function tapDraft(label: string, index = 0, extra: Record<string, unknown> = {}) {
    const post = card(index);
    const button = (post.body.blocks as { elements?: { action_id: string; value: string; text: { text: string } }[] }[])
      .flatMap(b => b.elements ?? []).find(a => a.text.text === label);
    assert.ok(button, `missing ${label}`);
    return channel.accept({
      type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
      channel: { id: DM }, container: { channel_id: DM, message_ts: post.ts },
      trigger_id: 'trig-draft-1',
      actions: [{ ...button, action_ts: '1793000001.000000' }],
      ...extra,
    });
  }
  let replySeq = 0;
  const replyThread = (text: string, index = 0) => channel.accept(slackEnvelope(`EvR${++replySeq}`, text, { user: OWNER, channel: DM, thread_ts: card(index).ts }));
  return {
    f, channel, relay, poster, drafts, calls, logs, prepared, dispatched, reviewPending,
    stage, card, openedViews, tapDraft, replyThread,
    failOpenModal: () => { failNextOpenModal = true; },
    advance: (ms: number) => { time += ms; },
  };
}

test('draft Edit under 3,000 chars opens a pre-filled modal and submitting stages a replacement card', async t => {
  const m = modalFixture(t);
  const id = await m.stage('Hello world');
  assert.equal(m.tapDraft('Editar').outcome, 'responded');
  await flush();
  assert.equal(m.openedViews().length, 1);
  const open = m.openedViews()[0]!;
  assert.equal(open.body.trigger_id, 'trig-draft-1');
  const view = open.body.view as { callback_id: string; private_metadata: string; blocks: { element: { initial_value: string } }[] };
  assert.equal(view.callback_id, DRAFT_EDIT_MODAL);
  assert.equal(view.blocks[0]!.element.initial_value, 'Hello world');
  assert.equal(m.reviewPending(id), true, 'opening edit modal keeps original draft pending');

  const submit = m.channel.accept({
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: {
      id: 'V0EDIT1', callback_id: view.callback_id, private_metadata: view.private_metadata,
      state: { values: { [DRAFT_BODY_BLOCK]: { [DRAFT_BODY_ACTION]: { value: 'Updated email body.' } } } },
    },
  });
  assert.equal(submit.outcome, 'responded');
  await flush();
  assert.equal(m.prepared.length, 2);
  assert.equal(m.reviewPending(id), false, 'original draft revoked once replacement card is staged');
  assert.ok(m.card(1), 'replacement card posted');
  assert.equal(m.tapDraft('Aprovar', 1).outcome, 'responded');
  await flush();
  assert.deepEqual(m.dispatched, [{ id: m.prepared[1], bytes: JSON.stringify({ body: 'Updated email body.', subject: DRAFT.subject, to: DRAFT.to }) }]);
});

test('draft Edit over 3,000 chars or when views.open fails falls back cleanly to thread-reply edit flow', async t => {
  const m = modalFixture(t);
  await m.stage('a'.repeat(MODAL_INPUT_MAX + 1));
  assert.equal(m.tapDraft('Editar', 0).outcome, 'responded');
  await flush();
  assert.equal(m.openedViews().length, 0, 'body over 3,000 chars skips views.open');
  assert.match(m.calls.at(-1)!.body.text, /Responda nesta thread com o novo corpo/i);
  assert.equal(m.replyThread('Short replacement via thread.').outcome, 'responded');
  await flush();
  assert.ok(m.card(1), 'thread fallback still creates a replacement card');

  const shortId = await m.stage('Short body');
  m.failOpenModal();
  assert.equal(m.tapDraft('Editar', 2).outcome, 'responded');
  await flush();
  assert.equal(m.openedViews().length, 1);
  assert.ok(m.logs.some(l => l.includes('falling back to thread reply')));
  assert.match(m.calls.at(-1)!.body.text, /Responda nesta thread com o novo corpo/i);
  assert.equal(m.replyThread('Fallback body after expired trigger.', 2).outcome, 'responded');
  await flush();
  assert.equal(m.reviewPending(shortId), false);
  assert.ok(m.card(3));
});

test('draft Discard opens reason modal, view_closed keeps draft pending, and submitting revokes and records feedback', async t => {
  const m = modalFixture(t);
  const id = await m.stage('Keep until confirmed');
  assert.equal(m.tapDraft('Descartar').outcome, 'responded');
  await flush();
  assert.equal(m.openedViews().length, 1);
  const view = m.openedViews()[0]!.body.view as { callback_id: string; private_metadata: string };
  assert.equal(view.callback_id, DRAFT_DISCARD_MODAL);
  assert.equal(m.reviewPending(id), true, 'discard modal keeps draft pending until submitted');

  const closed = m.channel.accept({
    type: 'view_closed', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: { id: 'V0DISC1', callback_id: view.callback_id, private_metadata: view.private_metadata },
  });
  assert.equal(closed.outcome, 'responded');
  assert.equal(m.reviewPending(id), true, 'closing discard modal leaves draft pending');
  assert.equal(m.drafts.feedback(id), undefined);

  const submitted = m.channel.accept({
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: {
      id: 'V0DISC2', callback_id: view.callback_id, private_metadata: view.private_metadata,
      state: { values: { [DISCARD_REASON_BLOCK]: { [DISCARD_REASON_ACTION]: { value: 'Wrong recipient.' } } } },
    },
  });
  assert.equal(submitted.outcome, 'responded');
  await flush();
  assert.equal(m.reviewPending(id), false, 'submitting discard modal revokes the draft');
  assert.equal(m.drafts.feedback(id), 'Wrong recipient.');
  assert.equal(m.tapDraft('Aprovar').outcome, 'stale', 'discarded draft cannot be approved');
  assert.deepEqual(m.dispatched, []);
});

test('expired draft modal submissions return stale and never mutate state', async t => {
  const m = modalFixture(t);
  const id = await m.stage('Will expire');
  assert.equal(m.tapDraft('Editar').outcome, 'responded');
  await flush();
  const editView = m.openedViews()[0]!.body.view as { callback_id: string; private_metadata: string };
  assert.equal(m.tapDraft('Descartar').outcome, 'responded');
  await flush();
  const discardView = m.openedViews()[1]!.body.view as { callback_id: string; private_metadata: string };

  m.advance(60_000);
  const editSubmit = m.channel.accept({
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: {
      id: 'V0EXP1', callback_id: editView.callback_id, private_metadata: editView.private_metadata,
      state: { values: { [DRAFT_BODY_BLOCK]: { [DRAFT_BODY_ACTION]: { value: 'Too late edit.' } } } },
    },
  });
  assert.equal(editSubmit.outcome, 'stale');
  const discardSubmit = m.channel.accept({
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: {
      id: 'V0EXP2', callback_id: discardView.callback_id, private_metadata: discardView.private_metadata,
      state: { values: { [DISCARD_REASON_BLOCK]: { [DISCARD_REASON_ACTION]: { value: 'Too late discard.' } } } },
    },
  });
  assert.equal(discardSubmit.outcome, 'stale');
  assert.equal(m.prepared.length, 1);
  assert.equal(m.drafts.feedback(id), undefined);
});

test('App Home renders Nova instrução when online, opens modal on click, and enqueues submission into HOME_CHANNEL', async t => {
  const m = modalFixture(t);
  const homeBody: HomeBody = { down: [], items: [], jarvis: '🟢 *Livre*.', status: 'Agora', details: [], working: false };
  const onlineBlocks = homeBlocks(homeBody) as { type: string; elements?: { action_id: string; text: { text: string } }[] }[];
  const footer = onlineBlocks.find(b => b.type === 'actions')!;
  assert.ok(footer.elements!.some(e => e.action_id === HOME_INSTRUCTION && e.text.text === 'Nova instrução'));

  const click = m.channel.accept({
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    trigger_id: 'trig-home-1',
    container: { type: 'view', view_id: 'V0HOME' }, view: { type: 'home' },
    actions: [{ action_id: HOME_INSTRUCTION, value: HOME_INSTRUCTION, action_ts: '1793000001.000100' }],
  });
  assert.equal(click.outcome, 'responded');
  await flush();
  assert.equal(m.openedViews().length, 1);
  const view = m.openedViews()[0]!.body.view as { callback_id: string; private_metadata: string };
  assert.equal(view.callback_id, HOME_INSTRUCTION_MODAL);

  const submit = m.channel.accept({
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: {
      id: 'V0HOMEINST1', callback_id: view.callback_id, private_metadata: view.private_metadata,
      state: { values: { [HOME_INSTRUCTION_BLOCK]: { [HOME_INSTRUCTION_ACTION]: { value: 'Verificar o status das campanhas hoje.' } } } },
    },
  });
  assert.equal(submit.outcome, 'relayed');
  assert.deepEqual(m.relay.after(0, 10).map(msg => [msg.channel, msg.sender, msg.text]), [
    [HOME_CHANNEL, OWNER, 'Verificar o status das campanhas hoje.'],
  ]);
});

test('blank or over-length modal submissions return response_action errors ack via SlackSocket.onMessage', async t => {
  const m = modalFixture(t);
  const sockets: FakeSocket[] = [];
  const socket = new SlackSocket({
    appToken: 'xapp-1-modal-test',
    accept: (payload, type) => m.channel.accept(payload, type),
    fetch: (async () => new Response(JSON.stringify({ ok: true, url: 'wss://wss.example/modal' }))) as typeof fetch,
    connect: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    delayMs: 5, maxDelayMs: 20,
  });
  t.after(() => socket.stop());
  socket.start();
  await new Promise(resolve => setTimeout(resolve, 25));
  const ws = sockets[0]!;

  const planMeta = encodeModalMetadata({ channel: DM, ts: '1793000000.000200', id: '0123abcd', title: 'Migrar' });
  ws.deliver({
    envelope_id: 'env-blank-plan',
    type: 'interactive',
    payload: {
      type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
      view: { id: 'V0ERR1', callback_id: PLAN_ADJUST_MODAL, private_metadata: planMeta, state: { values: { [PLAN_CHANGES_BLOCK]: { [PLAN_CHANGES_ACTION]: { value: '   ' } } } } },
    },
  });
  ws.deliver({
    envelope_id: 'env-long-home',
    type: 'interactive',
    payload: {
      type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
      view: { id: 'V0ERR2', callback_id: HOME_INSTRUCTION_MODAL, private_metadata: encodeModalMetadata({ channel: HOME_CHANNEL, ts: '1793000001.000100', id: HOME_INSTRUCTION }), state: { values: { [HOME_INSTRUCTION_BLOCK]: { [HOME_INSTRUCTION_ACTION]: { value: 'x'.repeat(MODAL_INPUT_MAX + 1) } } } } },
    },
  });

  const acks = ws.sent.map(raw => JSON.parse(raw));
  assert.equal(acks.length, 2);
  assert.equal(acks[0].envelope_id, 'env-blank-plan');
  assert.equal(acks[0].payload.response_action, 'errors');
  assert.ok(typeof acks[0].payload.errors[PLAN_CHANGES_BLOCK] === 'string');
  assert.equal(acks[1].envelope_id, 'env-long-home');
  assert.equal(acks[1].payload.response_action, 'errors');
  assert.ok(typeof acks[1].payload.errors[HOME_INSTRUCTION_BLOCK] === 'string');
  assert.deepEqual(m.relay.after(0, 10), []);
});

test('view_submission and view_closed enforce workspace, app, operator authorization, and bounded private_metadata', async t => {
  const m = modalFixture(t);
  const validMeta = encodeModalMetadata({ channel: HOME_CHANNEL, ts: '1793000001.000100', id: HOME_INSTRUCTION });
  const baseView = {
    id: 'V0AUTH1', callback_id: HOME_INSTRUCTION_MODAL, private_metadata: validMeta,
    state: { values: { [HOME_INSTRUCTION_BLOCK]: { [HOME_INSTRUCTION_ACTION]: { value: 'Rodar diagnóstico' } } } },
  };

  assert.equal(m.channel.accept({ type: 'view_submission', team: { id: 'T0FOREIGN' }, api_app_id: APP, user: { id: OWNER }, view: baseView }).outcome, 'foreign_workspace');
  assert.equal(m.channel.accept({ type: 'view_submission', team: { id: TEAM }, api_app_id: 'A0FOREIGN', user: { id: OWNER }, view: baseView }).outcome, 'foreign_workspace');
  assert.equal(m.channel.accept({ type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0STRANGER' }, view: baseView }).outcome, 'unauthorized_sender');
  assert.equal(m.channel.accept({ type: 'view_closed', team: { id: 'T0FOREIGN' }, api_app_id: APP, user: { id: OWNER }, view: baseView }).outcome, 'foreign_workspace');
  assert.equal(m.channel.accept({ type: 'view_closed', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0STRANGER' }, view: baseView }).outcome, 'unauthorized_sender');

  assert.equal(m.channel.accept({
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: { ...baseView, private_metadata: JSON.stringify({ channel: HOME_CHANNEL, ts: '1793000001.000100', id: HOME_INSTRUCTION, extra: 'injected' }) },
  }).outcome, 'ignored');
  assert.equal(decodeModalMetadata('x'.repeat(3001)), undefined);
  assert.equal(decodeModalMetadata('not-json'), undefined);
  assert.deepEqual(m.relay.after(0, 10), []);
});
