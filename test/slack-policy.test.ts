import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import * as policy from '../src/slack-policy.ts';
import { DEFAULT_WORD_BUDGET, words, wordBudget } from '../src/slack-policy.ts';

test('the DM and project channels share a 100-word default; a channel override wins', () => {
  assert.equal(DEFAULT_WORD_BUDGET, 100);
  assert.equal(wordBudget(null), 100, 'the DM');
  assert.equal(wordBudget('dentai'), 100, 'a channel without an override');
  assert.equal(wordBudget('dentai', { dentai: 60 }), 60);
  assert.equal(wordBudget(null, { dentai: 60 }), 100, 'an override never changes the DM');
});

test('words counts whitespace-separated tokens, line breaks included', () => {
  assert.equal(words(''), 0);
  assert.equal(words('  um\ndois\t três  '), 3);
});

test('a post over the budget still goes out whole: no head, pointer or thread reply', () => {
  assert.ok(!('fitPost' in policy), 'nothing splits a post');
});

test('the budget note teaches the scannable contract and still comes off a message title', () => {
  const note = policy.budgetNote(100);
  assert.match(note, /\*\*negrito\*\*/, 'bold key sentence');
  assert.match(note, /\[PR #42\]\(url\)/, 'named links, not bare URLs');
  assert.match(note, /^\(Responda em até 100 palavras, numa mensagem só/);
  const title = `e o deploy?\n\n${note}`;
  assert.equal(policy.withoutBridgeNotes(title), 'e o deploy?');
  assert.equal(policy.withoutBridgeNotes('oi\n\n(Responda em até 100 palavras, numa mensagem só.)'), 'oi', 'older notes still match');
  assert.equal(policy.withoutBridgeNotes('oi\n\n(Responda em até 60 palavras; o que passar disso vai para a thread.)'), 'oi');
});

test('inbound history limits and beforeQuotes strip hydrated thread context cleanly', () => {
  assert.equal(policy.THREAD_HISTORY_LIMIT, 20);
  assert.equal(policy.CHANNEL_HISTORY_DEFAULT, 50);
  assert.equal(policy.READ_HISTORY_MAX, 200);
  assert.ok(policy.THREAD_ROOT_MAX_CHARS > 0);
  assert.ok(policy.THREAD_REPLY_MAX_CHARS > 0);
  assert.ok(policy.THREAD_CONTEXT_MAX_CHARS >= policy.THREAD_ROOT_MAX_CHARS);
  assert.ok(policy.READ_MESSAGE_MAX_CHARS > 0);
  const enriched = [
    '[Slack #dentai] aprova esse PR',
    'Em resposta à thread que começa com (Alice); o assunto dele é este:\n> Deploy do serviço\nAnexos da mensagem inicial:\n- spec.pdf [application/pdf]: /tmp/spec.pdf\nMensagens recentes da thread (2):\n- Bob: já corrigi o bug\n- Alice: conferido',
  ].join('\n\n');
  assert.equal(policy.beforeQuotes(enriched), '[Slack #dentai] aprova esse PR');
  assert.equal(policy.beforeQuotes('oi\n\nHistórico da thread:\n- Alice: oi'), 'oi');
  assert.equal(policy.beforeQuotes('oi\n\nContexto da thread:\n- Alice: oi'), 'oi');
});

test('slack.events policy validates group and per-event toggles and defaults passive groups to opt-in', () => {
  assert.equal(policy.invalidSlackEventsPolicy(undefined), undefined);
  assert.equal(policy.invalidSlackEventsPolicy({ edits: true, deletes: false, reactions: true, pins: false, membership: false }), undefined);
  assert.equal(policy.invalidSlackEventsPolicy({ reaction_added: true, reaction_removed: false, channel_rename: false }), undefined);
  assert.match(policy.invalidSlackEventsPolicy('edits') ?? '', /must be an object/);
  assert.match(policy.invalidSlackEventsPolicy(['edits']) ?? '', /must be an object/);
  assert.match(policy.invalidSlackEventsPolicy({ bogus: true }) ?? '', /slack\.events\.bogus/);
  assert.match(policy.invalidSlackEventsPolicy({ edits: 'yes' }) ?? '', /must be a boolean/);

  for (const kind of policy.SLACK_LIFECYCLE_EVENT_KINDS) {
    const expected = kind === 'message_changed';
    assert.equal(policy.isSlackEventAllowed(kind), expected, `${kind} default when policy omitted`);
    assert.equal(policy.isSlackEventAllowed(kind, {}), expected, `${kind} default when policy empty`);
  }
  assert.equal(policy.isSlackEventAllowed('message_changed', { edits: false }), false);
  assert.equal(policy.isSlackEventAllowed('message_changed', { edits: false, message_changed: true }), true);
  assert.equal(policy.isSlackEventAllowed('message_deleted', { deletes: true }), true);
  assert.equal(policy.isSlackEventAllowed('message_deleted', { deletes: false }), false);
  assert.equal(policy.isSlackEventAllowed('reaction_added', { reactions: true }), true);
  assert.equal(policy.isSlackEventAllowed('reaction_removed', { reactions: true, reaction_removed: false }), false);
  assert.equal(policy.isSlackEventAllowed('reaction_removed', { reactions: false, reaction_removed: true }), true);
  assert.equal(policy.isSlackEventAllowed('pin_added', { pins: true }), true);
  assert.equal(policy.isSlackEventAllowed('pin_removed', { pins: false, pin_removed: true }), true);
  assert.equal(policy.isSlackEventAllowed('member_joined_channel', { membership: true }), true);
  assert.equal(policy.isSlackEventAllowed('member_left_channel', { membership: true }), true);
  assert.equal(policy.isSlackEventAllowed('channel_rename', { membership: false, channel_rename: true }), true);
  assert.equal(policy.isSlackEventAllowed('channel_rename', { channel_rename: true }), true);
  assert.equal(policy.isSlackEventAllowed('member_joined_channel', { channel_rename: true }), false);
});

test('slack.actions policy validates group and per-action toggles including members and emojis and defaults to all enabled', () => {
  assert.ok(policy.SLACK_ACTION_NAMES.includes('member_info'));
  assert.ok(policy.SLACK_ACTION_NAMES.includes('emoji_list'));
  assert.ok(policy.SLACK_ACTION_GROUPS.includes('members'));
  assert.ok(policy.SLACK_ACTION_GROUPS.includes('emojis'));

  assert.equal(policy.invalidSlackActionsPolicy(undefined), undefined);
  assert.equal(policy.invalidSlackActionsPolicy({ messages: true, reactions: false, pins: true, members: false, emojis: false }), undefined);
  assert.equal(policy.invalidSlackActionsPolicy({ member_info: true, emoji_list: false }), undefined);
  assert.match(policy.invalidSlackActionsPolicy('members') ?? '', /must be an object/);
  assert.match(policy.invalidSlackActionsPolicy(['emojis']) ?? '', /must be an object/);
  assert.match(policy.invalidSlackActionsPolicy({ bogus: true }) ?? '', /slack\.actions\.bogus/);
  assert.match(policy.invalidSlackActionsPolicy({ members: 'yes' }) ?? '', /must be a boolean/);

  for (const action of policy.SLACK_ACTION_NAMES) {
    assert.equal(policy.isSlackActionAllowed(action), true, `${action} enabled by default`);
  }
  assert.equal(policy.isSlackActionAllowed('member_info', { members: false }), false);
  assert.equal(policy.isSlackActionAllowed('member_info', { members: false, member_info: true }), true);
  assert.equal(policy.isSlackActionAllowed('emoji_list', { emojis: false }), false);
  assert.equal(policy.isSlackActionAllowed('emoji_list', { emojis: false, emoji_list: true }), true);
});

