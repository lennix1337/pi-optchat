import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cardDot, cardText, validHomeCard, type HomeCard } from '../src/channels/home-card.ts';
import { homeBlocks, homeShape, slackEscape, type HomeBody, type HomeItem } from '../src/channels/home-view.ts';
import { object } from '../src/contracts/validation.ts';
import { SlackPoster } from '../src/channels/slack-relay.ts';

const CARD: HomeCard = { title: 'Hoje, 22/12', figures: [{ value: '0', label: 'vendas' }, { value: 'R$ 20,22', label: 'em anúncios' }],
  rows: [{ name: 'Produto <A> & "B"', detail: '1 visita', value: 'R$ 2,43/visita', note: '7× o teto', tone: 'warn' }], foot: 'Amarelo: cedo para julgar.' };
const HOME: HomeBody = { down: [], items: [], jarvis: '🟢 *Livre*.', status: 'Conferido agora', details: ['*PRs abertas (1)*'], working: true };
const NO_DOT = { skip: spawnSync('dot', ['-V']).status !== 0 };

function slackHome(refuses: (types: string[]) => boolean = () => false, options: { dotPath?: string; silentMs?: number } = {}) {
  const calls: string[] = [], views: any[][] = [], deleted: unknown[] = [];
  let uploads = 0;
  const fetcher: typeof fetch = async (url, init) => {
    const name = String(url).split('/').pop()!;
    calls.push(name);
    if (name === 'files.getUploadURLExternal') return new Response(JSON.stringify({ ok: true, upload_url: 'https://files.slack.com/upload/test', file_id: `F0${++uploads}` }));
    if (name === 'files.delete') deleted.push(JSON.parse(String(init?.body)).file);
    if (name !== 'views.publish') return new Response(JSON.stringify({ ok: true }));
    const blocks = JSON.parse(String(init?.body)).view.blocks;
    views.push(blocks);
    return new Response(JSON.stringify(refuses(blocks.map((b: any) => b.type)) ? { ok: false, error: 'invalid_arguments' } : { ok: true }));
  };
  return { calls, views, deleted, poster: new SlackPoster({ botToken: 'xoxb-test', operator: 'U123', fetch: fetcher, imageRetryMs: 0, dotPath: 'dot', ...options }) };
}
const has = (blocks: any[], type: string) => blocks.some(b => b.type === type);

test('the card takes only bounded words and draws them as words, whatever they hold', NO_DOT, () => {
  assert.ok(validHomeCard(CARD));
  for (const bad of [{ ...CARD, figures: [] }, { ...CARD, rows: Array(7).fill(CARD.rows[0]) }, { ...CARD, title: 'x'.repeat(81) }, { ...CARD, rows: [{ ...CARD.rows[0], tone: 'red' }] }, { ...CARD, extra: 1 }]) assert.ok(!validHomeCard(bad));
  const drawn = spawnSync('dot', ['-Tplain'], { input: cardDot({ ...CARD, title: '</TABLE>> ]; evil [label="x"]' }), encoding: 'utf8' });
  assert.equal(drawn.status, 0, drawn.stderr);
  assert.equal(drawn.stdout.match(/^node /gm)?.length, 1);
});

test('a card that cannot be drawn goes out in words, with every number', async () => {
  const { poster, views, calls } = slackHome(undefined, { dotPath: '/no/such/dot' });
  await poster.publishHome({ ...HOME, card: CARD });
  assert.deepEqual(calls, ['views.publish']);
  assert.ok(!has(views[0]!, 'image'));
  for (const part of ['0 vendas', 'R$ 20,22 em anúncios', 'Produto &lt;A&gt; &amp;', 'R$ 2,43/visita', '7× o teto', 'cedo para julgar']) assert.ok(JSON.stringify(views[0]).includes(part), part);
});

test('the picture is uploaded only when a number changes, and the old one is deleted after the new view is up', NO_DOT, async () => {
  const { poster, calls, views, deleted } = slackHome();
  await poster.publishHome({ ...HOME, card: CARD });
  await poster.publishHome({ ...HOME, card: CARD, status: 'outra hora' });
  assert.equal(calls.filter(c => c === 'files.getUploadURLExternal').length, 1);
  assert.deepEqual(views.map(v => v[0]).map(b => [b.type, b.slack_file.id, b.alt_text]), Array(2).fill(['image', 'F01', cardText(CARD)]));
  await poster.publishHome({ ...HOME, card: { ...CARD, title: 'Hoje, 23/12' } });
  assert.deepEqual(deleted, ['F01']);
  assert.ok(calls.lastIndexOf('views.publish') < calls.indexOf('files.delete'));
});

test('Slack still processing the upload is waited for; a picture it never takes costs only the picture', NO_DOT, async () => {
  let refusals = 2;
  const slow = slackHome(types => types.includes('image') && refusals-- > 0);
  await slow.poster.publishHome({ ...HOME, card: CARD });
  assert.deepEqual(slow.views.map(v => has(v, 'image')), [true, true, true]);
  const never = slackHome(types => types.includes('image'));
  await never.poster.publishHome({ ...HOME, card: CARD });
  assert.deepEqual([has(never.views.at(-1)!, 'image'), has(never.views.at(-1)!, 'container')], [false, true]);
  await never.poster.publishHome({ ...HOME, card: CARD });
  assert.equal(never.calls.filter(c => c === 'files.getUploadURLExternal').length, 2, 'the refused file is not offered again: the next view uploads a new one');
});

test('a workspace without the container block gets the details laid open, and the picture back on the next view', NO_DOT, async () => {
  const { poster, views } = slackHome(types => types.includes('container'));
  await poster.publishHome({ ...HOME, card: CARD });
  assert.ok(!has(views.at(-1)!, 'container') && JSON.stringify(views.at(-1)).includes('PRs abertas (1)'));
  const before = views.length;
  await poster.publishHome({ ...HOME, card: CARD });
  assert.equal(views.length, before + 1, 'the refused view is not tried again');
  assert.ok(has(views.at(-1)!, 'image'));
});

test('a session that stops reading its inbox turns its own Home red, once, and comes back when it returns', async () => {
  const { poster, views } = slackHome(undefined, { silentMs: 60 });
  const wait = (ms: number) => new Promise(done => setTimeout(done, ms));
  await poster.publishHome(HOME);
  await wait(40); poster.seen(); await wait(40);
  assert.equal(views.length, 1, 'each read says it is alive');
  await wait(120);
  assert.equal(views.length, 2);
  const red = JSON.stringify(views[1]);
  assert.match(red, /🔴 \*Rika parou de responder\*, <!date\^\d+\^último sinal \{ago\}/);
  assert.doesNotMatch(red, /Livre|optchat_home_stop/);
  await poster.publishHome(HOME);
  assert.match(JSON.stringify(views[2]), /🟢 \*Livre\*/);
});

test('homeShape validates optional itemsTotal and homeBlocks renders true total and overflow under 100 blocks', () => {
  const makeItems = (n: number): HomeItem[] => Array.from({ length: n }, (_, i) => ({
    title: `Item ${i + 1}`,
    text: `Detalhe ${i + 1}`,
    url: `https://example.com/${i + 1}`,
    approval: `1700000000.${i + 1}`,
    choices: ['Sim', 'Não', 'Depois', 'Cancelar'],
  }));

  object(HOME, homeShape(HOME));
  const twoItems: HomeBody = { ...HOME, items: makeItems(2) };
  object(twoItems, homeShape(twoItems));
  object({ ...twoItems, itemsTotal: 2 }, homeShape({ ...twoItems, itemsTotal: 2 }));
  object({ ...twoItems, itemsTotal: 15 }, homeShape({ ...twoItems, itemsTotal: 15 }));

  for (const bad of [0, -1, 1, 1.5, Number.NaN, '10', null]) {
    const candidate = { ...twoItems, itemsTotal: bad };
    assert.throws(() => object(candidate, homeShape(candidate)), TypeError, `reject itemsTotal=${String(bad)}`);
  }

  const compatBlocks = homeBlocks(twoItems) as any[];
  assert.ok(compatBlocks.some(b => b.type === 'header' && b.text?.text === 'Precisa de você (2)'));
  assert.ok(!compatBlocks.some(b => b.type === 'context' && String(b.elements?.[0]?.text).includes('e mais')));

  const overflowBody: HomeBody = {
    ...HOME,
    down: ['🔴 *site* com falha'],
    card: CARD,
    caption: 'Lido agora',
    items: makeItems(10),
    itemsTotal: 25,
    done: '*Terminou hoje*\n✓ Feito',
    details: ['*D1*', '*D2*', '*D3*', '*D4*', '*D5*'],
    settings: {
      model: 'openai/gpt-5',
      models: [{ value: 'openai/gpt-5', label: 'GPT-5' }],
      level: 'high',
      levels: ['low', 'medium', 'high'],
    },
    working: true,
  };
  object(overflowBody, homeShape(overflowBody));
  const blocks = homeBlocks(overflowBody, { flat: true, silentSince: Date.parse('2026-12-22T22:00:00Z') }) as any[];
  assert.ok(blocks.length <= 37 && blocks.length < 100, `expected <= 37 blocks, got ${blocks.length}`);
  const headerIdx = blocks.findIndex(b => b.type === 'header' && b.text?.text === 'Precisa de você (25)');
  const jarvisIdx = blocks.findIndex(b => b.type === 'header' && b.text?.text === 'Rika');
  assert.ok(headerIdx >= 0 && jarvisIdx > headerIdx);
  assert.deepEqual(blocks[jarvisIdx - 1], { type: 'context', elements: [{ type: 'mrkdwn', text: 'e mais 15' }] });
});

test('homeShape validates sessionAllow and homeBlocks renders Aprovar, optional Aprovar nesta sessão, and Negar with unique action_ids', () => {
  const valid: HomeBody = {
    ...HOME,
    items: [
      { title: 'Aprovar: git push', approval: '1700000000.1', sessionAllow: 'git -C c:/projetos/x push origin main' },
      { title: 'Aprovar: deploy', approval: '1700000000.2' },
      { title: 'Apenas aviso', sessionAllow: 'git -C c:/projetos/x push origin main' },
    ],
  };
  object(valid, homeShape(valid));
  for (const bad of ['', '   ', 'x'.repeat(151), 42, null]) {
    const candidate = { ...HOME, items: [{ title: 'Aprovar: push', approval: '1700000000.1', sessionAllow: bad }] };
    assert.throws(() => object(candidate, homeShape(candidate)), TypeError, `reject sessionAllow=${String(bad)}`);
  }

  const blocks = homeBlocks(valid) as any[];
  const actions = blocks.filter(b => b.type === 'actions');
  assert.deepEqual(actions[0].elements.map((e: any) => [e.action_id, e.text.text, e.value, e.style]), [
    ['optchat_home_approve_0', 'Aprovar', '1700000000.1', 'primary'],
    ['optchat_home_approve_session_0', 'Aprovar nesta sessão', '1700000000.1', undefined],
    ['optchat_home_deny_0', 'Negar', '1700000000.1', 'danger'],
  ]);
  assert.equal(actions[0].elements[1].confirm.title.text, 'Liberar nesta sessão?');
  assert.match(actions[0].elements[1].confirm.text.text, /Libera só: git -C c:\/projetos\/x push origin main\. Vale até a sessão reiniciar; qualquer outra chamada continua pedindo aprovação\./);
  assert.deepEqual(actions[1].elements.map((e: any) => [e.action_id, e.text.text, e.value, e.style]), [
    ['optchat_home_approve_1', 'Aprovar', '1700000000.2', 'primary'],
    ['optchat_home_deny_1', 'Negar', '1700000000.2', 'danger'],
  ]);
  assert.equal(actions.length, 3, 'an item with sessionAllow but no approval renders no action block; only the two approvals plus the footer actions exist');
  const ids = actions.flatMap((a: any) => a.elements.map((e: any) => e.action_id));
  assert.equal(new Set(ids).size, ids.length, 'every action_id in the Home view is unique');
});

test('offline homeBlocks omits approval, choice, stop, and setting controls while keeping read-only context and Abrir links', () => {
  const body: HomeBody = {
    ...HOME,
    items: [
      { title: 'Aprovar: git push', text: 'origin main', approval: '1700000000.1', sessionAllow: 'git push origin main', url: 'https://example.com/pr/1' },
      { title: 'Pergunta pendente', text: 'Qual caminho?', choices: ['Caminho A', 'Caminho B'] },
    ],
    details: ['*PRs abertas (1)*'],
    settings: {
      model: 'openai/gpt-5',
      models: [{ value: 'openai/gpt-5', label: 'GPT-5' }],
      level: 'high',
      levels: ['low', 'medium', 'high'],
    },
    working: true,
  };
  const blocks = homeBlocks(body, { silentSince: Date.parse('2026-12-22T22:00:00Z') }) as any[];
  const allBlocks = blocks.flatMap(b => b.type === 'container' ? [b, ...(b.child_blocks ?? [])] : [b]);
  const elements = allBlocks.filter(b => b.type === 'actions').flatMap(b => b.elements ?? []);
  const ids = elements.map((e: any) => e.action_id);

  assert.ok(!ids.some((id: string) => /^optchat_home_(?:approve|deny|approve_session)/.test(id)), 'no approval buttons when offline');
  assert.ok(!ids.some((id: string) => id.startsWith('optchat_home_choice')), 'no choice buttons when offline');
  assert.ok(!ids.includes('optchat_home_model') && !ids.includes('optchat_home_thinking'), 'no model or thinking selects when offline');
  assert.ok(!ids.includes('optchat_home_stop'), 'no stop button when offline');
  assert.deepEqual(ids, ['optchat_home_open_0', 'optchat_home_refresh']);

  const serialized = JSON.stringify(allBlocks);
  assert.match(serialized, /Aprovar: git push/);
  assert.match(serialized, /Pergunta pendente/);
  assert.match(serialized, /PRs abertas \(1\)/);
  assert.match(serialized, /https:\/\/example\.com\/pr\/1/);
});

test('slackEscape escapes &, <, and > in order without double-escaping', () => {
  assert.equal(slackEscape('plain text'), 'plain text');
  assert.equal(slackEscape('A & B <C>'), 'A &amp; B &lt;C&gt;');
  assert.equal(slackEscape('<!channel> <@U123> <https://example.com|x>'), '&lt;!channel&gt; &lt;@U123&gt; &lt;https://example.com|x&gt;');
  assert.equal(slackEscape('&lt;already&gt; &amp; raw <tag>'), '&amp;lt;already&amp;gt; &amp;amp; raw &lt;tag&gt;');
});
