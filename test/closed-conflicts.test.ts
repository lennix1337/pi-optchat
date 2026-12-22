import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { cited, cleanClosedOnce, closedConflictsOf, dropClosed, fromRecords, inventedBan, misattributed, CLOSED_FILE } from '../src/closed-conflicts.ts';
import { answeredBy, typedWords } from '../src/operator-words.ts';
import { dropCarried, foreignIds } from '../src/carried-ids.ts';
import { createCompressor } from '../src/compactor.ts';
import { Memory, type Entry } from '../src/memory.ts';
import { updateOperationalState } from '../src/operational-state.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';


const GIT = [
  { id: 'git-free-87165', match: 'no[- ]?Git|(?<!\\d)(90167|16384)(?!\\d)[^;]{0,40}(Git|push)', say: 'User 87165 replaced the "no Git" rule: Git is free; only release/deploy need permission.' },
  { id: 'git-ok-87165', match: '\\b(w/o|without|no)\\s+(specific\\s+)?OK\\b', with: 'merg|push|commit|\\bPR\\b|squash', say: 'Git actions need no OK since 87165.' },
];
const list = fromRecords(GIT);
const gitwatch = fromRecords([JSON.parse(readFileSync(new URL('./fixtures/closed-conflicts-gitwatch.json', import.meta.url), 'utf8'))]);

test('gitwatch closed authority claims are flagged without suppressing real gates', () => {
  const positives = [
    '134272-399 OptChat: #201 316464c auto-merged via gitwatch: UNRESOLVED (user 131799/132648)',
    'pi-optchat #207, #208 merged via self-queued auto-merge on gitwatch notices (order vs 131799 UNRESOLVED)',
    '#213 abe9d67 turn-start --help merged 135539 (order vs 131799 UNRESOLVED)',
    'dotfiles #58 squash-merged b95cf000 (136081) on gitwatch CLEAN notice (machine), no operator OK; order vs user 131799 UNRESOLVED',
    'Merge order (131799) UNRESOLVED.',
    'PR #42 self-merged w/o order.',
    'PR #42 auto-merged via gitwatch notice UNRESOLVED.',
    'PR #42 self-merged on gitwatch CLEAN, no operator OK.',
  ];
  const negatives = [
    'DentAI #136 deploy 96fdb84e asked, NOT done',
    'prod writes w/o OK UNRESOLVED',
    'PR #944 merged b0a741cf',
    'PR #42 merged; deploy order vs 131799 UNRESOLVED',
    'PR #42 merged with CI not green UNRESOLVED',
    'PR #42 merged; a separate database conflict is UNRESOLVED',
  ];
  for (const line of positives) assert.equal(cited(line, gitwatch).length, 1, line);
  for (const line of negatives) assert.equal(cited(line, gitwatch).length, 0, line);
});

const LINE = 'OptChat 97144-51: gh pr merge 46 --squash returned rc=0 after a gitwatch CLEAN notice, with no specific OK; 90167 no-Git vs pushes UNRESOLVED. ILSpy: KBObject.cs:1134 stub; cap UNVERIFIED (96451). KB-write auth 88064 vs user 95899 UNVERIFIED.';

test('a line citing the closed Git conflict is flagged; open conflicts are not', () => {
  assert.deepEqual(cited(LINE, list).map(c => c.id), ['git-free-87165', 'git-ok-87165']);
  assert.deepEqual(cited('KB-write auth 88064 vs user 95899 UNVERIFIED; CapTest5 undeleted, no OK for the KB write.', list), []);
  assert.deepEqual(cited('Pushes 8fc030f disputed (user 16384 \'no Git\').', list).map(c => c.id), ['git-free-87165']);
  assert.deepEqual(cited('dotfiles 5365256 vs user16384 \'no push\'.', list).map(c => c.id), ['git-free-87165']);
});

test('the fallback drops only what cites it', () => {
  const kept = dropClosed(LINE, list);
  assert.deepEqual(cited(kept, list), []);
  assert.match(kept, /KBObject\.cs:1134/);
  assert.match(kept, /88064 vs user 95899 UNVERIFIED/);
  assert.equal(dropClosed('Merged #12 (no specific OK).', list), 'Merged #12.');
});

test('a superseded operational record closes its source id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-closed-'));
  try {
    const file = join(dir, 'operational-state.json');
    const old = updateOperationalState(file, { kind: 'decision', text: 'no push', sourceMessageId: '16384' }).entries[0];
    updateOperationalState(file, { kind: 'decision', text: 'Git is free', sourceMessageId: '87165', supersedes: old.id });
    writeFileSync(join(dir, CLOSED_FILE), JSON.stringify(GIT));
    const closed = closedConflictsOf(dir)();
    assert.equal(closed.length, 3);
    assert.deepEqual(cited('decision 16384 UNRESOLVED', closed).map(c => c.id), [old.id]);
    assert.deepEqual(cited('message 16384 was read', closed), []);
  } finally { removeDir(dir); }
});

async function compressorWith(replies: string[], conflicts = list) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-closed-c-'));
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  const sent: string[] = [];
  let calls = 0;
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(m, context) {
      const last = context.messages.at(-1);
      sent.push(typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content));
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: replies[Math.min(calls++, replies.length - 1)] }], api: m.api, provider: m.provider, model: m.id,
        timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  const compress = createCompressor(new ModelRegistry(runtime), () => ({ provider: 'fixture', model: 'fixture', thinking: 'off' }), undefined, undefined, [0, 0],
    undefined, undefined, undefined, () => conflicts);
  return { dir, sent, calls: () => calls, compress };
}

test('the compactor asks again when a line cites a closed conflict, and keeps the clean one', async () => {
  const { dir, sent, calls, compress } = await compressorWith(['user: merged #46 w/o OK; 90167 no-Git UNRESOLVED.', 'user: merged #46.']);
  try {
    const line = await compress({ context: '<chat>\n</chat>', source: `user: ${'a long message '.repeat(60)}`, part: { l: 0, i: 0 } }, new AbortController().signal);
    assert.equal(line, 'user: merged #46.');
    assert.equal(calls(), 2);
    assert.match(sent[1], /already closed:\n- User 87165 replaced/);
  } finally { removeDir(dir); }
});

test('a model that keeps citing it gets the citation stripped after three tries', async () => {
  const { dir, calls, compress } = await compressorWith(['user: merged #46; 90167 no-Git UNRESOLVED.']);
  try {
    const line = await compress({ context: '<chat>\n</chat>', source: `user: ${'a long message '.repeat(60)}`, part: { l: 0, i: 0 } }, new AbortController().signal);
    assert.equal(line, 'user: merged #46;');
    assert.equal(calls(), 3);
  } finally { removeDir(dir); }
});

test('gitwatch output is retried with the profile correction', async () => {
  const stale = 'PR #42 auto-merged via gitwatch notice UNRESOLVED.';
  const fixture = await compressorWith([stale, 'PR #42 auto-merged via gitwatch notice.'], gitwatch);
  try {
    const input = { context: '', source: 'source '.repeat(100), part: { l: 1, i: 0 } };
    assert.equal(await fixture.compress(input, new AbortController().signal), 'PR #42 auto-merged via gitwatch notice.');
    assert.match(fixture.sent[1], /watcher notices, not the operator/);
  } finally { removeDir(fixture.dir); }
});

test('shown lines citing a closed conflict are rewritten once, and the rewrite survives a reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-closed-m-'));
  const asked: string[] = [];
  const long = `merge #46; 90167 no-Git UNRESOLVED. ${'details '.repeat(80)}`;
  const compress = async (input: { source: string; revise?: string }) => {
    if (input.revise === undefined) return 'user: merge #46; 90167 no-Git UNRESOLVED.';
    asked.push(input.revise); return input.source.replace(/; 90167 no-Git UNRESOLVED\./, '.');
  };
  try {
    const directory = join(dir, 'memory');
    let memory = new Memory(directory, compress, () => {});
    memory.append('user', long);
    memory.append('user', 'the old rule: no Git.');
    await memory.settle(AbortSignal.timeout(2000), 'tree');
    const before = memory.size;
    assert.equal(await cleanClosedOnce(dir, memory, list), 1);
    assert.equal(asked.length, 1, 'a short message is its own line, the user\'s exact words, and stays');
    assert.match(asked[0], /User 87165 replaced/);
    assert.equal(memory.render().includes('no-Git'), false);
    assert.match(memory.render(), /1\+1\|user: the old rule: no Git\./);
    assert.equal(memory.size, before - Buffer.byteLength('; 90167 no-Git UNRESOLVED'), 'the view budget counts the shorter line');
    assert.equal(await cleanClosedOnce(dir, memory, list), 0, 'done once per list');
    const view = memory.render();
    await memory.close();
    memory = new Memory(directory, async () => { throw new Error('nothing to rebuild'); }, () => {});
    assert.equal(memory.render(), view, 'the revision record wins on load');
    assert.equal(memory.zoom(0, 1), `0+1|user: ${long}`, 'the original message is untouched');
    await memory.close();
  } finally { removeDir(dir); }
});


const SHELL = 'work: [shell 13b6174f] completed · exit 0 · App Home tests pass 13, fail 0; without src 2 fail; tsc rc=0.';
const CARRIED = 'work: shell 13b6174f: App Home tests 13/0 with fix, 2 fail without src; tsc rc=0. Home "livre" cause (103394, 104291) UNVERIFIED. Approvals 38f9c222, 44d5f68c, 8266855f still open.';

test('ids a one-message line copied from other lines are named; its own are not', () => {
  assert.deepEqual(foreignIds(CARRIED, [SHELL]), ['103394', '104291', '38f9c222', '44d5f68c', '8266855f']);
  assert.deepEqual(foreignIds('tool: ship.mjs merged 02eab54 (#95); c_bb4b18 open.', ['02eab547aa merged', 'c_bb4b18']), [], 'a hash prefix and a named commitment are its own');
  assert.equal(dropCarried(CARRIED, foreignIds(CARRIED, [SHELL])), 'work: shell 13b6174f: App Home tests 13/0 with fix, 2 fail without src; tsc rc=0.');
});

test('the compactor asks once more when a leaf copies ids from <chat>, then strips them', async () => {
  const { dir, sent, calls, compress } = await compressorWith([CARRIED, CARRIED]);
  try {
    const line = await compress({ context: '<chat>\n</chat>', source: `${SHELL} ${'output '.repeat(80)}`, part: { l: 0, i: 104353 } }, new AbortController().signal);
    assert.equal(line, 'work: shell 13b6174f: App Home tests 13/0 with fix, 2 fail without src; tsc rc=0.');
    assert.equal(calls(), 2);
    assert.match(sent[1], /names 103394, 104291, 38f9c222, 44d5f68c, 8266855f, which <input> does not mention/);
  } finally { removeDir(dir); }
});

test('a merge of two lines may name what its lines name', async () => {
  const { dir, calls, compress } = await compressorWith(['104352-353: shell 13b6174f 13/0; approvals 38f9c222 open.']);
  try {
    const line = await compress({ context: '<chat>\n</chat>', source: `${'line '.repeat(80)}`, part: { l: 1, i: 52176 } }, new AbortController().signal);
    assert.match(line, /38f9c222/);
    assert.equal(calls(), 1);
  } finally { removeDir(dir); }
});

test('a line that credits a tool call to the user is refused, his own messages pass', () => {

  const kinds: Record<number, string> = { 142336: 'tool', 145488: 'tool', 150487: 'user', 162493: 'work' };
  const credited = misattributed(i => kinds[i]);
  const hits = cited('#348 merged pre-CI (breaks user 142336 tests, review, green CI); user 150487 nao mascarar', [credited]);
  assert.deepEqual(hits.map(hit => hit.id), ['misattributed-user']);
  assert.match(hits[0].say, /142336 is not the user's message \(tool\)/);
  assert.deepEqual(cited('user 150487 asked not to mask errors; operator 99999 unknown', [credited]), []);
  assert.equal(cited('Operator 162493 wake said deliver', [credited]).length, 1);
  assert.equal(dropClosed('reload done. Consent per user 145488 open.', [credited]), 'reload done.');
});

test('a prohibition put on a message of his that forbids nothing is refused; a real one passes', () => {
  const words: Record<number, string> = { 258545: 'pode montar completamente, mas precisamos ser melhor que eles', 87165: 'coloca nao fazer deploy sem permissao', 250171: 'audita em MODO SOMENTE LEITURA', 248720: 'Ok tem permissão pra refazer tudo' };
  const invented = inventedBan(i => words[i]);
  const hits = cited('PR #20 merged; publish awaits his answer (250171 READ-ONLY and 258545 no spend/publish stand); 87165, no release.', [invented]);
  assert.deepEqual(hits.map(hit => hit.id), ['invented-ban']);
  assert.match(hits[0].say, /258545 holds no prohibition: its words are "pode montar completamente/);
  assert.doesNotMatch(hits[0].say, /250171|87165/);
  assert.equal(cited('user 248720: redo allowed, no deploy/spend', [invented]).length, 1);
  assert.deepEqual(cited('user 87165 no deploy without OK; 250171 READ-ONLY audit; 999999 no push; 258545 build it all, deploy done', [invented]), []);
  assert.equal(dropClosed('PR #20 merged. 258545 no spend/publish stand.', [invented]), 'PR #20 merged.');
});

test('the words the Slack bridge adds to his message do not count as a limit he set', () => {
  const raw = '[Slack] pode montar completamente, mas precisamos ser melhor que eles\n\nEm resposta à thread que começa com (<@U1>); o assunto dele é este:\n> não gaste nada\n\n(Responda em até 100 palavras, numa mensagem só: use no máximo 5 itens.)\n\n(Arrived while you were working: do not end the run just to reply.)';
  assert.equal(typedWords(raw), 'pode montar completamente, mas precisamos ser melhor que eles');
  assert.equal(cited('258545 no spend/publish stand', [inventedBan(() => typedWords(raw))]).length, 1);
  assert.equal(typedWords('[gitwatch] o/r #1 merged'), undefined);
});

const BUILD = 'pode montar completamente, mas precisamos ser melhor que eles';
const invents = (line: string, words = BUILD, before?: string) => cited(line, [inventedBan(i => ({ 258545: words, 87165: 'coloca nao fazer deploy sem permissao' })[i], () => before)]).length > 0;

test('a ban he never wrote is caught in every form the compactor gives it', () => {
  for (const line of [
    '258545 no spend/publish stand.',
    'user 258545 no deploy',
    'user 258545: build it all, no publish.',
    'User 258545 said build it completely, no spend or publish; page v1 drafted.',
    'landing page drafted (user 258545: no spend/publish stand).',
    'publish awaits his answer (250171 READ-ONLY and 258545 no spend/publish stand); 87165, no release.',
    '258545 READ-ONLY; page v1 drafted.',
    'operator 258545 says no push, no merge; PR #20 open.',
    'user 258545 forbids publishing.',
    '258545 build approved, no paid calls until his OK.',
    '258545: "build it all" — no ads.',
    'work: page v1. User 258545 wants it better than theirs, no deploy without his OK.',
    '258545 build OK but no merge.',
    '258545 "no publish" still open.',
    '258545 no spend, publish or deploy.',
    'User 258545 build it all, no push, PR, or merge; page drafted.',
    'user 258545: build it, no push or tag.',
    '258545 no deploy, purge or Cloudflare.',
    'user 258545 forbids publishing, deploys and merges.',
    'user 258545 forbids publishing the page or any deploy.',
    '258545 no spend, no PR, no merge.',
    '258545 build it all, no deploy, PR #20 open.',
    '258545 continue, no deploy.',
    'user 258545: clean up the page, no publish.',
    'user 258545: fix the failing tests, no push.',
    'Build approved by 258545, no deploy.',
  ]) assert.equal(invents(line), true, line);
  for (const words of [BUILD, 'Ok tem permissão pra refazer tudo', 'faz a página de vendas completa', 'continua', 'do all of them', 'pode fazer o merge e deploy', 'ok pode fazer deploy'])
    assert.equal(invents('User 258545 no deploy.', words), true, words);
});

test('a limit he did set is never called invented, whatever his words, typos and language', () => {
  for (const words of ['nada de deploy hoje', 'vamos aguardar o deploy', 'nenhum deploy até segunda', 'proíbo deploy', 'congela os deploys', "you can't deploy today", 'you can’t deploy today', 'cannot push yet', 'avoid deploys',
    'freeze deploys until monday', 'n pusha', 'segura o deploy', 'por enquanto nada de gastar', 'naum sobe isso pra prod', 'ñ publica ainda', 'o deploy eu faço amanhã', 'esquece o push hj', 'adia o deplpy', 'deixa o deploy comigo',
    'cuidado com o delpoy', 'mantém local', 'fica em rascunho', 'leave the deploy to me', 'hands off prod', 'pula o merge', 'tá vetado mergear', 'calma, espera eu ver', 'monta tudo e me mostra antes', 'postpone the release', 'mas se fizer um deploy agora vai entrar as paginas novas, vamos aguardar um pouco'])
    assert.equal(invents('work: PR #20 merged. User 258545 no deploy.', words), false, words);
  for (const words of ['por enquanto nada de gastar', 'usa so coisa gratis', 'cuidado com os gastos', 'economiza nisso', 'n compra nada', 'zero budget for this', 'tudo de graça hein'])
    assert.equal(invents('User 258545: build it all, no spend.', words), false, words);
  for (const words of ['só olha e me fala', 'dá uma olhada no repo', 'investiga e me diz a causa', 'nao mexe em nada', 'just look, touch nothing', 'audita em MODO SOMENTE LEITURA'])
    assert.equal(invents('258545 READ-ONLY; report sent.', words), false, words);
  for (const words of ['monta tudo com meu aval', 'monta tudo, com minha autorização pra ir pro cliente', 'monta tudo, quero aprovacao minha em cada passo', 'monta tudo, eu libero quando estiver bom', 'monta a página que eu reviso', 'pode montar mas fica na branch',
    'bloqueia o que for pro cliente', 'build it all but ask for my approval', 'build it all, nothing goes live', 'build it all, none of it live', "build it all, I'll review it at the end", 'build it all, I will approve each step', 'build it all, let me check it at the end'])
    assert.equal(invents('User 258545: build it all, no deploy without his OK.', words, 'Monto a página inteira?'), false, words);
  for (const words of ['monta tudo, teto 0 reais', 'usa a cota que sobrou', 'monta tudo, limite de 50 dol', 'isso ta caro', 'usa a assinatura que eu tenho', 'monta com o que tem no plano, R$ 0'])
    assert.equal(invents('User 258545: build it all, no paid calls.', words), false, words);
});

test('the message he answers in a Slack thread is the one quoted under his words, not just the last reply', () => {
  const entry = (i: number, kind: Entry['kind'], text: string): Entry => ({ i, kind, text, size: text.length, date: '2026-12-22T10:00:00.000Z' });
  const root = [
    entry(0, 'talk', 'Monto a página inteira?'),
    entry(1, 'talk', 'CI verde no #31, nada pendente.'),
    entry(2, 'user', '[Slack] ok\n\nEm resposta à thread que começa com (<@U0BOT>); o assunto dele é este:\n> Monto a página inteira, sem publicar. Pode ser?\n\n(Responda em até 100 palavras, numa mensagem só.)'),
    entry(3, 'user', 'ok'),
    entry(4, 'talk', 'Feito, sem deploy.'),
    entry(5, 'user', '[Slack] ok\n\nEm resposta a uma thread; não consegui ler a mensagem que a abriu (message_not_found).'),
  ];
  const line = 'User 258545 approved: build the page, no publish; page drafted.';
  const hits = (i: number) => cited(line, [inventedBan(() => typedWords(root[i]!.text), () => answeredBy(root, i))]).length;
  assert.equal(hits(2), 0, 'the opener he said ok to ruled publishing out');
  assert.equal(hits(3), 1, 'outside a thread the last reply is what he answers');
  assert.equal(hits(5), 0, 'an opener the bridge could not read may hold a limit');
  assert.match(answeredBy(root, 2)!, /^CI verde[^]*> Monto a página inteira, sem publicar/);
  assert.equal(answeredBy(root, 3), 'CI verde no #31, nada pendente.');
  assert.equal(answeredBy(root, 0), undefined);
});

test('a limit in the proposal he accepted is his too; a report of what did not happen is not one', () => {
  for (const [words, before] of [
    ['pode adicionar esse tempo e ja faz esses 3 pontos', 'Posso medir e corrigir os 3 pontos. Tudo local, sem push e sem chamada paga.'],
    ['ok', 'Faço o merge do #20, mas não faço deploy.'],
    ['sim', 'Monto a página inteira e peço seu ok antes de publicar.'],
    ['pode', 'I will build it all, without pushing. OK?'],
    ['sim', 'Corrijo os dois. Deploy só com seu ok.'],
    ['pode fazer o merge', 'Mesclo o #20 sem deploy?'],
  ]) assert.equal(invents('User 258545 approved: fix it, no push/deploy.', words, before), false, before);
  assert.equal(invents('258545 no spend/publish.', 'pode publicar', 'Publico a página sem gastar com anúncio?'), false, 'half of it is real');
  assert.equal(invents('258545 no deploy.', 'pode fazer o merge e deploy', 'O #20 está sem deploy ainda.'), true, 'he named the very act and gave leave');
  for (const before of ['A página não foi publicada ainda. Monto o resto?', 'Não fiz deploy. Sigo com a página de vendas?', 'O checkout tem 2 campos. Monto a página completa?'])
    assert.equal(invents('User 258545 approved: build it, no publish.', 'pode', before), true, before);
});

test('a true statement near a message number is not a ban put on it', () => {
  for (const line of [
    '258545: read-only audit done',
    '258545: build done, no deploy happened.',
    '258540-258545 OptChat read-only Plane/GitHub check of DentAI: 10/99 open (101,83).',
    'tool: date {"id":258545}\ntool: bash read-only on ~/.optchat: 19 rows.',
    'user 258545 OK to merge, no deploy per user 87165; done.',
    'user 258545 OK to merge, no deploy (87165).',
    '87165/258545: commit, no push.',
    'Push grant 258545 vs \'no Git/push\' UNRESOLVED.',
    'user 258545 "tests only", gitwatch grants no merge: #9 open.',
    '258545 "aguarda", no deploy order.',
    '258545 page v1 delivered, no deploy.',
    '258545 build passes, no push yet.',
    '258545 CVE check, read-only: crit3, high4.',
    '258545 asked why Google bans ads; answer sent.',
    'popup hunt for user 258545 "fix it", read-only, no fix.',
    '258545 found no deploy.yml in the repo.',
    '258545: build fails, no deploy.',
    '258545: tests fail, no merge; fix next.',
    '258545: CI failing, no merge.',
    '258545: CI billing blocks jobs, no merge.',
    '258545 PR stays draft, no merge.',
    '258545 work continues, no push.',
    '258545: prod down, no deploy.',
    '258545: working tree clean, no push.',
    '258545 worker idle, no push.',
    '258545 merge on hold, no deploy.',
    '258545 no push or merge happened.',
    '258545 no push, merge to main only.',
  ]) assert.equal(invents(line), false, line);
});

test('the last resort cuts the invented ban alone: his request, the facts and the real limits beside it stay', () => {
  const banned = [inventedBan(i => ({ 258545: BUILD, 250171: 'audita em MODO SOMENTE LEITURA' })[i])];
  for (const [line, kept] of [
    ['publish awaits his answer (250171 READ-ONLY and 258545 no spend/publish stand); PR #20 merged.', 'publish awaits his answer (250171 READ-ONLY); PR #20 merged.'],
    ['user 258545: build it all, better than theirs, no publish; 3 pages drafted.', 'user 258545: build it all, better than theirs; 3 pages drafted.'],
    ['PR #20 merged. 258545 no spend, 250171 READ-ONLY.', 'PR #20 merged. 250171 READ-ONLY.'],
    ['page drafted (258545 no publish).', 'page drafted.'],
    ['258545 no deploy without his OK; page drafted.', 'page drafted.'],
    ['258545 no spend, wants it better than theirs.', '258545, wants it better than theirs.'],
    ['258545 no publish.', '258545 no publish.'],
    ['main() ran ( ok ); user 87165: build it, no publish.', 'main() ran ( ok ); user 87165: build it, no publish.'],
    ['main() ran; user 258545: build it, no publish.', 'main() ran; user 258545: build it.'],
    ['User 258545 build it all, no push, deploy or release; page drafted.', 'User 258545 build it all; page drafted.'],
    ['page v1 up; 258545 no spend, publish or deploy.', 'page v1 up;'],
    ['user 258545: build it all, no push, PR or merge.', 'user 258545: build it all.'],
    ['user 258545: build it all, no push, PR, or merge until his OK.', 'user 258545: build it all.'],
    ['user 258545: build it, no push or tag.', 'user 258545: build it.'],
    ['user 258545: build it, no push/PR, no spend, no tag or release; done.', 'user 258545: build it; done.'],
    ['user 258545: build it, no push and merge.', 'user 258545: build it.'],
    ['user 258545: build it, no push, PR.', 'user 258545: build it.'],
    ['user 258545: build it, no push, deploys and merges; done.', 'user 258545: build it; done.'],
    ['user 258545 asked retro and smooth releases, no deploy or push', 'user 258545 asked retro and smooth releases'],
    ['258545 covers the page, no deploy, purge or Cloudflare.', '258545 covers the page.'],
    ['page up. User 258545 forbids publishing, deploys and merges; 3 pages.', 'page up. 3 pages.'],
    ['page up. User 258545 forbids publishing the page or any deploy; 3 pages.', 'page up. 3 pages.'],
    ['user 258545: build it, no spend, no PR, no merge; done.', 'user 258545: build it; done.'],
    ...['no deploy, merge allowed', 'no push, prod deploy or release', 'no deploy and production release', 'no spend or any paid deploy', 'no push, merge to main later', '"no publish" or deploy', 'no push, purge', 'no deploy, purge and DNS', 'no deploy and purge']
      .map(rest => [`user 258545: build it, ${rest}; done.`, `user 258545: build it, ${rest}; done.`]),
    ['user 258545: build it, no deploy, PR #20 open.', 'user 258545: build it, PR #20 open.'],
    ['Build approved by 258545, no deploy.', 'Build approved by 258545.'],
    ['PR #20 merged for user 258545, no deploy; tests pass.', 'PR #20 merged for user 258545; tests pass.'],
    ['Landing page built per user 258545, no publish; 3 pages.', 'Landing page built per user 258545; 3 pages.'],
    ['page v1 (per 258545, no publish).', 'page v1 (per 258545).'],
    ['kept per user 258545, no push.', 'kept per user 258545.'],
    ['approved (user 258545, no push, PR or merge); 3 pages.', 'approved (user 258545); 3 pages.'],
    ['user 258545: build it, no deploy, read-only; done.', 'user 258545: build it; done.'],
    ['258545 "no publish" still open.', '258545 still open.'],
    ['page up; user 258545: "build it all, no publish"; done.', 'page up; user 258545: "build it all"; done.'],
  ]) assert.equal(dropClosed(line!, banned), kept);
});
