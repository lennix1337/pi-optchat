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
import { extractPlan, planBlocks } from '../src/channels/plan-card.ts';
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
    store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay, drafts, now, log: s => logs.push(s),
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

test('expired draft modal submissions return stale with inline error ack via SlackSocket.onMessage and never mutate state', async t => {
  const m = modalFixture(t);
  const id = await m.stage('Will expire');
  assert.equal(m.tapDraft('Editar').outcome, 'responded');
  await flush();
  const editView = m.openedViews()[0]!.body.view as { callback_id: string; private_metadata: string };
  assert.equal(m.tapDraft('Descartar').outcome, 'responded');
  await flush();
  const discardView = m.openedViews()[1]!.body.view as { callback_id: string; private_metadata: string };

  const sockets: FakeSocket[] = [];
  const socket = new SlackSocket({
    appToken: 'xapp-1-modal-exp',
    accept: (payload, type) => m.channel.accept(payload, type),
    fetch: (async () => new Response(JSON.stringify({ ok: true, url: 'wss://wss.example/exp' }))) as typeof fetch,
    connect: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    delayMs: 5, maxDelayMs: 20,
  });
  t.after(() => socket.stop());
  socket.start();
  await new Promise(resolve => setTimeout(resolve, 25));
  const ws = sockets[0]!;

  m.advance(60_000);
  const editPayload = {
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: {
      id: 'V0EXP1', callback_id: editView.callback_id, private_metadata: editView.private_metadata,
      state: { values: { [DRAFT_BODY_BLOCK]: { [DRAFT_BODY_ACTION]: { value: 'Too late edit.' } } } },
    },
  };
  const discardPayload = {
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: {
      id: 'V0EXP2', callback_id: discardView.callback_id, private_metadata: discardView.private_metadata,
      state: { values: { [DISCARD_REASON_BLOCK]: { [DISCARD_REASON_ACTION]: { value: 'Too late discard.' } } } },
    },
  };

  const editSubmit = m.channel.accept(editPayload);
  assert.equal(editSubmit.outcome, 'stale');
  assert.equal(editSubmit.ack?.response_action, 'errors');
  assert.match(String((editSubmit.ack?.errors as Record<string, string>)[DRAFT_BODY_BLOCK]), /expirou|tratado/i);

  const discardSubmit = m.channel.accept(discardPayload);
  assert.equal(discardSubmit.outcome, 'stale');
  assert.equal(discardSubmit.ack?.response_action, 'errors');
  assert.match(String((discardSubmit.ack?.errors as Record<string, string>)[DISCARD_REASON_BLOCK]), /expirou|tratado/i);

  ws.deliver({ envelope_id: 'env-exp-edit', type: 'interactive', payload: editPayload });
  ws.deliver({ envelope_id: 'env-exp-discard', type: 'interactive', payload: discardPayload });
  const acks = ws.sent.map(raw => JSON.parse(raw));
  assert.equal(acks.length, 2);
  assert.equal(acks[0].envelope_id, 'env-exp-edit');
  assert.equal(acks[0].payload.response_action, 'errors');
  assert.ok(typeof acks[0].payload.errors[DRAFT_BODY_BLOCK] === 'string');
  assert.equal(acks[1].envelope_id, 'env-exp-discard');
  assert.equal(acks[1].payload.response_action, 'errors');
  assert.ok(typeof acks[1].payload.errors[DISCARD_REASON_BLOCK] === 'string');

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

test('missing handlers and duplicate plan/home modal submissions return modalValidationAck targeted at the input block', async t => {
  const m = modalFixture(t);
  const bareChannel = new SlackChannel({
    store: m.f.store, ledger: m.f.ledger, profileId: PROFILE, team: TEAM, appId: APP, now: () => 1_793_000_000_000,
  });

  const draftMeta = encodeModalMetadata({ channel: DM, ts: '1793000000.000100', id: 'draft-1' });
  const planMeta = encodeModalMetadata({ channel: DM, ts: '1793000000.000200', id: '0123abcd', title: 'Migrar' });
  const homeMeta = encodeModalMetadata({ channel: HOME_CHANNEL, ts: '1793000001.000100', id: HOME_INSTRUCTION });

  const missingCases = [
    {
      block: DRAFT_BODY_BLOCK,
      view: { id: 'V0MISS1', callback_id: DRAFT_EDIT_MODAL, private_metadata: draftMeta, state: { values: { [DRAFT_BODY_BLOCK]: { [DRAFT_BODY_ACTION]: { value: 'Corpo' } } } } },
    },
    {
      block: DISCARD_REASON_BLOCK,
      view: { id: 'V0MISS2', callback_id: DRAFT_DISCARD_MODAL, private_metadata: draftMeta, state: { values: { [DISCARD_REASON_BLOCK]: { [DISCARD_REASON_ACTION]: { value: 'Motivo' } } } } },
    },
    {
      block: PLAN_CHANGES_BLOCK,
      view: { id: 'V0MISS3', callback_id: PLAN_ADJUST_MODAL, private_metadata: planMeta, state: { values: { [PLAN_CHANGES_BLOCK]: { [PLAN_CHANGES_ACTION]: { value: 'Ajuste' } } } } },
    },
    {
      block: HOME_INSTRUCTION_BLOCK,
      view: { id: 'V0MISS4', callback_id: HOME_INSTRUCTION_MODAL, private_metadata: homeMeta, state: { values: { [HOME_INSTRUCTION_BLOCK]: { [HOME_INSTRUCTION_ACTION]: { value: 'Instrução' } } } } },
    },
  ];
  for (const c of missingCases) {
    const res = bareChannel.accept({ type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER }, view: c.view });
    assert.equal(res.outcome, 'ignored');
    assert.equal(res.ack?.response_action, 'errors');
    assert.ok(typeof (res.ack?.errors as Record<string, string>)[c.block] === 'string');
  }

  const planPayload = {
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: { id: 'V0DUPPLAN', callback_id: PLAN_ADJUST_MODAL, private_metadata: planMeta, state: { values: { [PLAN_CHANGES_BLOCK]: { [PLAN_CHANGES_ACTION]: { value: 'Ajuste repetido' } } } } },
  };
  assert.equal(m.channel.accept(planPayload).outcome, 'relayed');
  const dupPlan = m.channel.accept(planPayload);
  assert.equal(dupPlan.outcome, 'duplicate');
  assert.equal(dupPlan.ack?.response_action, 'errors');
  assert.ok(typeof (dupPlan.ack?.errors as Record<string, string>)[PLAN_CHANGES_BLOCK] === 'string');

  const homePayload = {
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: { id: 'V0DUPHOME', callback_id: HOME_INSTRUCTION_MODAL, private_metadata: homeMeta, state: { values: { [HOME_INSTRUCTION_BLOCK]: { [HOME_INSTRUCTION_ACTION]: { value: 'Instrução repetida' } } } } },
  };
  assert.equal(m.channel.accept(homePayload).outcome, 'relayed');
  const dupHome = m.channel.accept(homePayload);
  assert.equal(dupHome.outcome, 'duplicate');
  assert.equal(dupHome.ack?.response_action, 'errors');
  assert.ok(typeof (dupHome.ack?.errors as Record<string, string>)[HOME_INSTRUCTION_BLOCK] === 'string');
});

test('plan_adjust enqueues repeat submissions for the same plan card when viewId differs (or timestamp advances without viewId)', async t => {
  const m = modalFixture(t);
  const planMeta = encodeModalMetadata({ channel: DM, ts: '1793000000.000200', id: '0123abcd', title: 'Migrar' });

  const first = m.channel.accept({
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: { id: 'V0PLAN1', callback_id: PLAN_ADJUST_MODAL, private_metadata: planMeta, state: { values: { [PLAN_CHANGES_BLOCK]: { [PLAN_CHANGES_ACTION]: { value: 'Primeiro ajuste.' } } } } },
  });
  const second = m.channel.accept({
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: { id: 'V0PLAN2', callback_id: PLAN_ADJUST_MODAL, private_metadata: planMeta, state: { values: { [PLAN_CHANGES_BLOCK]: { [PLAN_CHANGES_ACTION]: { value: 'Segundo ajuste.' } } } } },
  });
  const noViewIdFirst = m.channel.accept({
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: { callback_id: PLAN_ADJUST_MODAL, private_metadata: planMeta, state: { values: { [PLAN_CHANGES_BLOCK]: { [PLAN_CHANGES_ACTION]: { value: 'Sem viewId 1.' } } } } },
  });
  m.advance(1000);
  const noViewIdSecond = m.channel.accept({
    type: 'view_submission', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    view: { callback_id: PLAN_ADJUST_MODAL, private_metadata: planMeta, state: { values: { [PLAN_CHANGES_BLOCK]: { [PLAN_CHANGES_ACTION]: { value: 'Sem viewId 2.' } } } } },
  });

  assert.equal(first.outcome, 'relayed');
  assert.equal(second.outcome, 'relayed');
  assert.equal(noViewIdFirst.outcome, 'relayed');
  assert.equal(noViewIdSecond.outcome, 'relayed');

  const queued = m.relay.after(0, 10);
  assert.equal(queued.length, 4);
  assert.match(queued[0]!.text, /Primeiro ajuste\./);
  assert.match(queued[1]!.text, /Segundo ajuste\./);
  assert.match(queued[2]!.text, /Sem viewId 1\./);
  assert.match(queued[3]!.text, /Sem viewId 2\./);
});

test('planClick adjust falls back to thread reply and settles plan card when trigger_id or poster is missing', async t => {
  const m = modalFixture(t);
  const plan = extractPlan('<proposed_plan>\n# Migrar\n- [ ] Passo 1\n</proposed_plan>')!;
  const blocks = planBlocks(plan, { actions: true }) as { type: string; elements?: { action_id?: string; value?: string }[] }[];
  const adjustValue = blocks.at(-1)!.elements![1]!.value!;
  const postTs = '1793000000.000200';

  const missingTrigger = m.channel.accept({
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    channel: { id: DM }, container: { type: 'message', message_ts: postTs, channel_id: DM },
    message: { ts: postTs, text: 'Plano proposto: Migrar', blocks },
    actions: [{ action_id: 'optchat_plan_adjust', value: adjustValue, action_ts: '1793000001.000300' }],
  });
  assert.equal(missingTrigger.outcome, 'relayed');
  assert.equal(m.openedViews().length, 0);
  assert.ok(m.logs.some(l => l.includes('missing_trigger_id')));
  const msgs = m.relay.after(0, 10);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]!.thread, postTs);
  assert.match(msgs[0]!.text, /pergunte o que eu quero mudar antes de implementar/i);
  await m.relay.idle();
  const update = m.calls.find(c => c.url.endsWith('chat.update'));
  assert.ok(update, 'plan card blocks settled on missing trigger fallback');
  assert.equal((update.body.blocks as { type: string }[]).some(b => b.type === 'actions'), false);

  const noPosterRelay = new SlackRelay({ databasePath: join(m.f.dir, 'relay-noposter.sqlite'), profileId: PROFILE, now: () => 1_793_000_000_000 });
  t.after(() => noPosterRelay.close());
  const noPosterLogs: string[] = [];
  const noPosterChannel = new SlackChannel({
    store: m.f.store, ledger: m.f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay: noPosterRelay, log: s => noPosterLogs.push(s),
  });
  const missingPoster = noPosterChannel.accept({
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    trigger_id: 'trig-plan-noposter',
    channel: { id: DM }, container: { type: 'message', message_ts: postTs, channel_id: DM },
    message: { ts: postTs, text: 'Plano proposto: Migrar', blocks },
    actions: [{ action_id: 'optchat_plan_adjust', value: adjustValue, action_ts: '1793000001.000400' }],
  });
  assert.equal(missingPoster.outcome, 'relayed');
  assert.ok(noPosterLogs.some(l => l.includes('poster_unavailable')));
  const noPosterMsgs = noPosterRelay.after(0, 10);
  assert.equal(noPosterMsgs.length, 1);
  assert.equal(noPosterMsgs[0]!.thread, postTs);
  assert.match(noPosterMsgs[0]!.text, /pergunte o que eu quero mudar antes de implementar/i);
});

test('homeInstructionClick logs failure and sends DM fallback notice when views.open fails or trigger_id is missing', async t => {
  const m = modalFixture(t);
  m.failOpenModal();
  const openFail = m.channel.accept({
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    trigger_id: 'trig-home-expired',
    container: { type: 'view', view_id: 'V0HOME' }, view: { type: 'home' },
    actions: [{ action_id: HOME_INSTRUCTION, value: HOME_INSTRUCTION, action_ts: '1793000001.000100' }],
  });
  assert.equal(openFail.outcome, 'responded');
  await flush();
  await flush();
  assert.equal(m.openedViews().length, 1);
  assert.ok(m.logs.some(l => l.includes('Home instruction modal could not be opened')));
  const dmNotices = m.calls.filter(c => c.url.endsWith('chat.postMessage'));
  assert.equal(dmNotices.length, 1);
  assert.match(String(dmNotices[0]!.body.text), /Não foi possível abrir o modal.*DM/i);

  const missingTrigger = m.channel.accept({
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    container: { type: 'view', view_id: 'V0HOME' }, view: { type: 'home' },
    actions: [{ action_id: HOME_INSTRUCTION, value: HOME_INSTRUCTION, action_ts: '1793000001.000200' }],
  });
  assert.equal(missingTrigger.outcome, 'responded');
  await flush();
  assert.ok(m.logs.some(l => l.includes('missing_trigger_id')));
  assert.equal(m.calls.filter(c => c.url.endsWith('chat.postMessage')).length, 2);

  const noPosterRelay = new SlackRelay({ databasePath: join(m.f.dir, 'relay-home-noposter.sqlite'), profileId: PROFILE, now: () => 1_793_000_000_000 });
  t.after(() => noPosterRelay.close());
  const noPosterLogs: string[] = [];
  const noPosterChannel = new SlackChannel({
    store: m.f.store, ledger: m.f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay: noPosterRelay, log: s => noPosterLogs.push(s),
  });
  const missingPoster = noPosterChannel.accept({
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: OWNER },
    trigger_id: 'trig-home-noposter',
    container: { type: 'view', view_id: 'V0HOME' }, view: { type: 'home' },
    actions: [{ action_id: HOME_INSTRUCTION, value: HOME_INSTRUCTION, action_ts: '1793000001.000300' }],
  });
  assert.equal(missingPoster.outcome, 'ignored');
  assert.ok(noPosterLogs.some(l => l.includes('poster_unavailable')));
});
