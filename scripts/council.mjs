import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { HttpError, assistantConfig, assistantRequest } from '../src/assistant-client.ts';
import { ADVISOR_MODEL, AGY_MODEL, ANSWER_MS, COUNSELLORS, agyAnswer, askAdvisor, councilReport, councilRow, decisionPost, holdCouncil, offersModel, optionsOf, pickAdvisor } from '../src/council.ts';
import { slackWords } from '../src/orders.ts';
import { areaNamed, areasOf, faceFrom, withoutHeader } from '../src/projects.ts';
import { readQuotaState } from '../src/quota-health.ts';
import { scrubSecrets } from '../src/secret-scrub.ts';
import { WAKE_LOG_CHANNEL } from '../src/wake-log.ts';

const COMMAND = `node --experimental-transform-types --no-warnings ${fileURLToPath(import.meta.url).replaceAll('\\', '/')}`;
const USAGE = `usage: ${COMMAND} [--area <slug>] --lean <letter> [--profile DIR] < facts, then the options as lines "A) ..."
then the command it prints, with --vote <letter> < decision`;
const refuse = why => { console.error(`${why}\n${USAGE}`); process.exit(2); };
const string = { type: 'string' };
const { values } = parseArgs({ options: { area: string, lean: string, reply: string, votes: string, vote: string, profile: string } });
const text = scrubSecrets(readFileSync(0, 'utf8').trim());
const dir = values.profile ?? join(process.env.OPTCHAT_HOME || join(homedir(), '.optchat'), 'profiles', process.env.OPTCHAT_PROFILE || 'default');
const areas = areasOf({ dir }), area = values.area === undefined ? undefined : areaNamed(areas, values.area);
if (values.area !== undefined && !area) refuse(`no area "${values.area}" (areas: ${areas.map(({ slug }) => slug).join(', ') || 'none'})`);
if (!text) refuse('nothing on stdin');
const { lean = '', vote } = values, channel = area?.channel ?? WAKE_LOG_CHANNEL;

const post = async (words, threadTs = null, persona = undefined) => {
  try { return await assistantRequest(assistantConfig({ dir }), '/v1/slack/send', { text: slackWords(words), threadTs, channel, ...(persona ? { persona } : {}) }, 15_000); }
  catch (error) { console.error(`not shown on Slack #${channel}: ${error instanceof HttpError ? `HTTP ${error.status}` : error.message}`); }
};

if (vote !== undefined) {
  if (![lean, vote].every(letter => /^[A-Z]$/.test(letter))) refuse('--lean and --vote take one capital letter each');
  appendFileSync(join(dir, 'council.jsonl'), `${JSON.stringify(councilRow(new Date().toISOString(), values.reply, lean, values.votes, vote))}\n`);
  if (values.reply) await post(decisionPost(vote, lean, text), values.reply);
  console.log(`recorded: ${vote}`);
} else {
  if (!optionsOf(text).includes(lean)) refuse(`--lean must be the letter of an option in the text (found: ${optionsOf(text).join(', ') || 'none'})`);
  const read = file => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
  const agyPc = join(homedir(), '.pi', 'agent', 'bin', 'agy-pc.mjs');
  const asks = {
    bento: async prompt => {
      const advisor = pickAdvisor(readQuotaState(), Date.now(), offersModel(read(join(homedir(), '.pi', 'agent', 'models.json'))));
      return advisor ? askAdvisor(['-p', '--no-session', '--no-extensions', '--no-skills', '--no-context-files', '--no-tools', '--model', advisor.model, '--thinking', 'high', prompt])
        : { error: `nenhuma conta Codex com ${ADVISOR_MODEL} e cota livre agora` };
    },
    iris: async prompt => existsSync(agyPc) ? new Promise(resolve => {
      const child = execFile(process.execPath, [agyPc, '--ask', '--name', 'council', '--model', AGY_MODEL, '--timeout', String(ANSWER_MS / 1000 - 10)], { timeout: ANSWER_MS, maxBuffer: 1 << 20 }, (error, stdout) => {
        const answer = agyAnswer(stdout);
        resolve(answer ? { text: answer } : { error: error?.killed ? `sem resposta em ${ANSWER_MS / 1000} s` : (stdout.trim().split('\n').slice(-2).join(' ') || 'sem saída').slice(-300) });
      });
      child.stdin.end(prompt);
    }) : { error: `${agyPc} não existe nesta máquina` },
  };
  const members = COUNSELLORS.map(({ slug, name }) => {
    const charter = read(join(dir, 'crew', slug, 'charter.md')), face = faceFrom(charter) ?? { name };
    return { face, name: face.name, charter: withoutHeader(charter), ask: asks[slug] };
  });
  const head = post(`*Conselho*\n${text}`);
  let posts = head;
  const votes = await holdCouncil(members, text, (name, words) => {
    posts = posts.then(async () => { const opening = await head; if (opening) await post(words, opening.ts, members.find(member => member.name === name).face); });
  });
  await posts;
  const reply = (await head)?.ts;
  console.log(councilReport(votes, [COMMAND, ...(area ? ['--area', area.slug] : []), ...(values.profile ? ['--profile', values.profile] : []), ...(reply ? ['--reply', reply] : []), '--lean', lean, '--votes', votes.map(({ letter }) => letter ?? '-').join(','), '--vote <letra>'].join(' ')));
  if (!votes.some(({ said }) => said.length)) process.exitCode = 3;
}
