/** Rounds the Revisor gets per branch, dry runs included; from the last one on, its majors stay in the PR as notes and the merge goes ahead. */
export const REVISOR_MAX_ROUNDS = 3;

/** Line of the Revisor block that counts its rounds on this branch. */
export const REVISOR_ROUND = 'Rodada do Revisor: ';

/** Line of the Revisor block with what the author answered to a point (`--answer`), so a later review still reads it. */
export const REVISOR_ANSWER = 'Resposta do autor: ';

/** The PR page says that the merge waits on the Revisor and what to do next; the findings alone read as notes. */
export const REVISOR_WAITING = '**⚠️ Aguardando correções do Revisor:** o auto-merge fica parado até corrigir os pontos abaixo e rodar `ship --pr <n>` de novo.';

/** How that line starts, whatever command it names: descriptions already on GitHub have an older one. */
export const REVISOR_WAITING_MARK = '**⚠️ Aguardando correções do Revisor:**';

/** A shell command that runs `ship`. Older sessions called it as a Node script. */
export const SHIP_CALL = /(?:^|[\n;&|(])\s*(?:\w+=\S*\s+)*(?:(?:nice|time|timeout\s+\S+)\s+)?(?:[^\s;&|"']*\/)?ship(?=\s|$)|\bship\.mjs\b/;

function unquoted(value: string) {
  if (!value.startsWith('"')) return value;
  for (const text of [value, `${value.replace(/\\u?[\da-f]{0,3}$/i, '')}…"`]) try { return String(JSON.parse(text)); } catch { continue; }
  return value.slice(1);
}
/** `ship` prints a flat `key: value` object; values with colons are JSON-quoted. */
export function parseShip(out: string) {
  const fields: Record<string, string> = {};
  for (const line of out.split(/\r?\n/)) {
    const found = /^([a-z_]+): (.*)$/.exec(line);
    if (found) fields[found[1]!] = unquoted(found[2]!);
  }
  return fields;
}

/** The PR a `ship` output names. */
export function shippedPr(out: string): { url: string; repo: string; key: string } | undefined {
  const { status, review_round, url } = parseShip(out), found = /^https:\/\/github\.com\/([\w.-]+\/([\w.-]+))\/pull\/(\d+)$/.exec(url ?? '');
  return (status || review_round) && found ? { url: found[0], repo: found[2]!, key: `${found[1]}#${found[3]}` } : undefined;
}

/** What the Revisor said in one round. `stoppedBefore`: the round before had stopped the work; `answer`: what the author wrote to him. */
export interface RevisorWords { verdict: 'approve' | 'changes' | 'block'; round: number; points: string[]; notes: string[]; stoppedBefore: boolean; answer?: string }
const VERDICTS: Record<string, string> = { approve: 'Passou', changes: 'Pede mudança', block: 'Bloqueado' };
/** The Revisor's words in a `ship` output; undefined when no model reviewed, so no round counted. */
export function revisorWords(out: string): RevisorWords | undefined {
  const { review, review_round, review_previous, review_answer, review_findings = '' } = parseShip(out);
  if (!review_round || !Object.hasOwn(VERDICTS, review ?? '')) return undefined;
  const points: string[] = [], notes: string[] = [];
  for (const line of review_findings.split('\n')) {
    const found = /^\[[\w./-]+:(\w+)\]:?\s*(.+)$/.exec(line);
    if (found) (found[1] === 'minor' ? notes : points).push(found[2]!.replace(/^(\S+\.\w+(?::\d+)?): (.+)$/, '$2 (`$1`)'));
  }
  return { verdict: review as RevisorWords['verdict'], round: Number(review_round), points, notes, stoppedBefore: review_previous === 'stopped', ...review_answer ? { answer: review_answer } : {} };
}
/** Those words as the author reads them; `brief`, on Slack, keeps the first sentence of each note. */
export function revisorText({ verdict, round, points, notes }: RevisorWords, brief = false): string {
  const list = (lines: string[]) => lines.map((line, i) => `${i + 1}. ${line}`);
  return [`*${VERDICTS[verdict]}* (rodada ${round}${round > REVISOR_MAX_ROUNDS ? '' : ` de ${REVISOR_MAX_ROUNDS}`})`, ...list(points),
    ...notes.length ? ['Só aviso, não impede:', ...list(brief ? notes.map(note => /^.*?[.!?](?=\s|$)/.exec(note)?.[0] ?? note) : notes)] : []].join('\n');
}
