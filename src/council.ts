


import { execFile } from 'node:child_process';
import { modelId } from './model-family.ts';
import { accounts } from './quota-health.ts';

export const ADVISOR_MODEL = 'sol';
export interface Advisor { account: string; model: string; used: number }

/** What agy-worker answered, from agy-pc's output: the lines after agy-worker's conversation line and before its
 *  "(agy model: ...)" footer; undefined when the footer is missing (a refused or failed run). */
export function agyAnswer(output: string): string | undefined {
  const end = output.indexOf('\n(agy model:');
  if (end < 0) return undefined;
  const lines = output.slice(0, end).split('\n');
  const start = lines.findLastIndex(l => l.startsWith('agy-worker: conversation'));
  return lines.slice(start + 1).filter(l => !/^(started PiTask|Fetching available models)/.test(l)).join('\n').trim() || undefined;
}

/** The Codex account that offers the advisor model with the most room now (lowest used % of its fullest window);
 *  undefined when none can answer. `offers` gives the id an account has for the advisor model. */
export function pickAdvisor(state: unknown, now: number, offers: (account: string) => string | undefined = () => ADVISOR_MODEL): Advisor | undefined {
  const usable = accounts(state, now)
    .filter(a => a.id.startsWith('openai-codex') && offers(a.id) !== undefined && a.blockedUntil === undefined && a.used !== undefined && a.used < 100)
    .sort((a, b) => a.used! - b.used! || a.id.localeCompare(b.id));
  const best = usable[0];
  return best && { account: best.id, model: `${best.id}/${offers(best.id)}`, used: best.used! };
}

/** The model behind the counsellor who runs on agy (Gemini, its own quota) on the PC, through agy-pc --ask. */
export const AGY_MODEL = 'gemini-4-neon-high';
/** The longest a counsellor is waited for: two turns at most, so a council ends in four minutes. */
export const ANSWER_MS = 120_000;
/** The people of the crew folder who vote, in the order their votes are listed. */
export const COUNSELLORS = [{ slug: 'bento', name: 'Bento' }, { slug: 'iris', name: 'Íris' }] as const;

export interface Answer { text?: string; error?: string }
export interface Counsellor { name: string; charter: string; ask: (prompt: string) => Promise<Answer> }
/** What one counsellor said, in order, and the letter it stands on; `error` says why it did not answer. */
export interface Vote { name: string; said: string[]; letter?: string; error?: string }

/** The letters of the options in a text: lines that open with "A)", "B." or "C:". */
export const optionsOf = (facts: string) => [...facts.matchAll(/^[\s*•-]*([A-Z])[*]*[).:]/gm)].map(([, letter]) => letter!);
export const letterOf = (answer: string) => /[Vv]oto\s*:[\s*]*([A-Z])\b/.exec(answer)?.[1];

const about = (charter: string, facts: string) => `${charter.trim()}

A Rika precisa fazer a escolha abaixo e pediu o seu voto. Ela gasta dinheiro ou vai a público. Tudo o que se sabe agora está aqui:

${facts}
`;
const FORM = 'Escreva para ele em português, em até 90 palavras, sem cumprimento, lista ou título.';

/** A counsellor's first turn: who it is and the facts. It never holds the leaning or the other's vote, so the two votes are independent. */
export const votePrompt = (charter: string, facts: string) => `${about(charter, facts)}
Antes de votar, confira o plano inteiro, não só a diferença entre as opções: o erro mais caro costuma estar no que todas dão como certo.
${FORM} Comece com "Voto: X", com a letra da opção. Depois diga o motivo: o fato que mais pesa e onde o dinheiro ou a chance se perde. Vote na melhor da lista, mesmo que queira um ajuste nela. Letra nova só quando todas repetem o mesmo erro: escreva "Voto: D, nenhuma destas.", com a letra seguinte à última, e diga qual é o erro e o que fazer.`;

/** The second and last turn, only when the letters differ: the other's words, and keep or change. */
export const answerPrompt = (charter: string, facts: string, own: string, other: { name: string; text: string }) => `${about(charter, facts)}
Você disse: ${own}

${other.name} votou diferente: ${other.text}

${FORM} Comece com "Mantenho o voto: X." ou "Mudo o voto: X.", com a letra. Responda ao ponto mais forte de ${other.name} e diga o que ele muda, ou por que não muda. Não troque para agradar.`;

/** The votes: everyone at the same time, then one answer each when they differ. `said` gets each turn as it arrives. */
export async function holdCouncil(members: readonly Counsellor[], facts: string, said: (name: string, text: string) => void): Promise<Vote[]> {
  const turn = async ({ name, ask }: Counsellor, prompt: string) => {
    const { text, error } = await ask(prompt);
    if (text) said(name, text);
    return text ? { text, letter: letterOf(text) } : { error: error ?? 'resposta vazia' };
  };
  const first = await Promise.all(members.map(async (member): Promise<Vote> => {
    const { text, letter, error } = await turn(member, votePrompt(member.charter, facts));
    return { name: member.name, said: text ? [text] : [], letter, error };
  }));
  const [a, b] = first;
  if (!a?.letter || !b?.letter || a.letter === b.letter) return first;
  return Promise.all(first.map(async (vote, i) => {
    const other = first[1 - i]!, { text, letter } = await turn(members[i]!, answerPrompt(members[i]!.charter, facts, vote.said[0]!, { name: other.name, text: other.said[0]! }));
    return text ? { ...vote, said: [...vote.said, text], letter: letter ?? vote.letter } : vote;
  }));
}

/** The advisor model a provider lists in Pi's models.json, a family name as its newest version there; a missing or unreadable file offers none. */
export function offersModel(modelsJson: string | undefined, model = ADVISOR_MODEL): (account: string) => string | undefined {
  let providers: Record<string, { models?: { id?: string }[] }> = {};
  try { providers = JSON.parse(modelsJson ?? '{}').providers ?? {}; } catch {   }
  return account => {
    const listed = (providers[account]?.models ?? []).flatMap(m => m.id ? [{ provider: account, id: m.id }] : []);
    const id = modelId(listed, account, model);
    return listed.some(m => m.id === id) ? id : undefined;
  };
}

/** Runs the advisor (`pi -p ...` by default) and returns its answer or a short error. Stdin is closed at once:
 *  `pi -p` reads a piped stdin to its end, so an open pipe hangs it until the timeout. */
export function askAdvisor(args: string[], options: { command?: string; timeoutMs?: number } = {}): Promise<Answer> {
  const timeoutMs = options.timeoutMs ?? ANSWER_MS;
  return new Promise(resolve => {
    const child = execFile(options.command ?? 'pi', args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      if (!error) return resolve({ text: stdout.trim() });
      if (error.killed) return resolve({ error: `sem resposta em ${timeoutMs / 1000} s` });
      resolve({ error: (stderr.trim() || `saiu com código ${error.code}`).slice(-300) });
    });
    child.stdin?.end();
  });
}

/** What Rika reads: every turn whole, one per line, then the exact command that records the decision. */
export function councilReport(votes: readonly Vote[], next: string): string {
  const lines = votes.flatMap(({ name, said, error }) => error ? [`${name} não respondeu: ${error}`] : said.map((text, i) => `${name}${i ? ', depois de ler o outro voto' : ''}: ${text.trim().replace(/\s*\n\s*/g, ' ')}`));
  return [...lines, `decida (nenhum voto obriga) e rode, com a decisão e o motivo no stdin, em português, ditos a quem votou, em até 90 palavras e sem lista: ${next}`].join('\n');
}

/** The decision's post: Rika's words under the letter he takes and the one he leaned to before the votes. */
export const decisionPost = (vote: string, lean: string, text: string) => `*Decisão: ${vote}.* ${vote === lean ? 'Eu já pendia para ela.' : `Antes eu pendia para ${lean}.`}\n${text}`;
export const councilRow = (at: string, ts: string | undefined, lean: string, votes: string | undefined, vote: string) => ({ at, ts: ts ?? null, lean, votes: votes?.split(',') ?? [], vote, changed: lean !== vote });
