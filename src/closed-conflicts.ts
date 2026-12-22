import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dropWhere } from './carried-ids.ts';
import { readOperationalState } from './operational-state.ts';

/** A conflict the operator already closed, which a memory line must stop citing. The compactor copies what the lines it merges
 * say, so one stale "UNRESOLVED" spreads to every line after it; an instruction alone did not stop that (31/10: 95 of 146 view
 * lines still cited the "no Git" rule the operator replaced at 87165). The compactor refuses such a line and asks again. `cut` takes the claim
 * alone out of a line, for a conflict whose item may hold other things worth keeping. */
export interface ClosedConflict { id: string; say: string; cites: (segment: string) => boolean; cut?: (line: string) => string }


interface ClosedRecord { id: string; match: string; with?: string; say: string }
export const CLOSED_FILE = 'closed-conflicts.json';

function isRecord(value: unknown): value is ClosedRecord {
  const v = value as Partial<ClosedRecord> | null;
  return typeof v === 'object' && v !== null && typeof v.id === 'string' && typeof v.match === 'string' && typeof v.say === 'string'
    && (v.with === undefined || typeof v.with === 'string');
}

export function fromRecords(records: unknown): ClosedConflict[] {
  if (!Array.isArray(records) || !records.every(isRecord)) throw new Error(`${CLOSED_FILE} must be a list of {id, match, with?, say}.`);
  return records.map(record => {
    // external: JSON parses \b as backspace, not a regex word boundary.
    for (const pattern of [record.match, record.with ?? '']) if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(pattern)) {
      throw new Error(`${CLOSED_FILE} entry ${record.id} has a control character in a pattern: write \\\\b, \\\\d in JSON for \\b, \\d.`);
    }
    const match = new RegExp(record.match, 'i'), also = record.with === undefined ? undefined : new RegExp(record.with, 'i');
    return { id: record.id, say: record.say, cites: segment => match.test(segment) && (!also || also.test(segment)) };
  });
}

const OPEN_WORDS = /UNRESOLVED|disputed|\bvs\.?\s|conflict/i;
/** A superseded operational record, cited as still open (its source id next to "UNRESOLVED", "vs", "disputed"). */
export function fromOperationalState(file: string): ClosedConflict[] {
  if (!existsSync(file)) return [];
  const { entries } = readOperationalState(file);
  return entries.flatMap(next => {
    const old = next.supersedes ? entries.find(entry => entry.id === next.supersedes) : undefined;
    if (!old || old.sourceMessageId === next.sourceMessageId) return [];
    const id = new RegExp(`\\b${old.sourceMessageId.replace(/[^\w]/g, '')}\\b`);
    return [{ id: old.id, say: `${old.sourceMessageId} was replaced by ${next.sourceMessageId}: ${next.text.slice(0, 200)}`,
      cites: (segment: string) => id.test(segment) && OPEN_WORDS.test(segment) }];
  });
}

/** The profile's closed conflicts, reread only when one of its two files changes. */
export function closedConflictsOf(dir: string, warn: (text: string) => void = () => {}) {
  const files = [join(dir, CLOSED_FILE), join(dir, 'operational-state.json')];
  let stamp = '', list: ClosedConflict[] = [];
  return (): readonly ClosedConflict[] => {
    const now = files.map(file => existsSync(file) ? `${statSync(file).mtimeMs}` : '-').join('|');
    if (now === stamp) return list;
    stamp = now;
    try { list = [...existsSync(files[0]) ? fromRecords(JSON.parse(readFileSync(files[0], 'utf8'))) : [], ...fromOperationalState(files[1])]; }
    catch (error) { list = []; warn(`Closed conflicts ignored: ${error instanceof Error ? error.message : String(error)}`); }
    return list;
  };
}




const CREDITED = /\b(?:user|operator|operador)\s+(\d{5,6})\b/gi;
const NOT_HIS = new Set(['tool', 'echo', 'talk', 'work']);
export function misattributed(kindOf: (i: number) => string | undefined): ClosedConflict {
  let wrong: string[] = [];
  return {
    id: 'misattributed-user',
    get say() { return `${wrong.join(', ')} ${wrong.length === 1 ? 'is' : 'are'} not the user's message (${wrong.map(id => kindOf(Number(id))).join(', ')}): never credit it to the user or operator; say what it is, or drop the claim.`; },
    cites: segment => {
      const found = [...segment.matchAll(CREDITED)].map(match => match[1]).filter(id => NOT_HIS.has(kindOf(Number(id)) ?? ''));
      if (found.length) wrong = [...new Set(found)];
      return found.length > 0;
    },
  };
}


const items = (line: string) => line.split(/(?<=[;.])\s+/);
export function cited(line: string, list: readonly ClosedConflict[]): ClosedConflict[] {
  const parts = [...items(line), ...line.match(/\([^()]*\)/g) ?? []];
  return list.filter(conflict => parts.some(part => conflict.cites(part)));
}

/** The correction the compactor sends after a line that cites a closed conflict. */
export const closedFeedback = (hits: readonly ClosedConflict[]) => `Your line cites ${hits.length === 1 ? 'a conflict' : 'conflicts'} the user already closed:
${hits.map(hit => `- ${hit.say}`).join('\n')}
Write the whole line again for the same <input> without mentioning ${hits.length === 1 ? 'it' : 'them'}, and keep everything else.`;

/** Rewrites the shown lines that cite a closed conflict, once per list of conflicts (`closed-conflicts.done` keeps the ids done). */
export async function cleanClosedOnce(dir: string, memory: { revise(stale: (text: string) => string | undefined): Promise<number> }, list: readonly ClosedConflict[]) {
  const version = list.map(conflict => conflict.id).sort().join(','), marker = join(dir, 'closed-conflicts.done');
  if (!list.length || existsSync(marker) && readFileSync(marker, 'utf8') === version) return 0;
  const changed = await memory.revise(text => { const hits = cited(text, list); return hits.length ? hits.map(hit => `- ${hit.say}`).join('\n') : undefined; });
  writeFileSync(marker, version);
  return changed;
}

/** Last resort when the model keeps citing it: cut the claim alone when the conflict knows how, then drop the parentheses, then the items, that
 * still cite it. Never returns an empty line. */
export const dropClosed = (line: string, list: readonly ClosedConflict[]) =>
  dropWhere(list.reduce((text, conflict) => conflict.cut?.(text) || text, line), text => cited(text, list).length > 0);

const BAN = new RegExp(String.raw`(?<!\d|\d{5,6}(?:\s?[-–/,&+]\s?|\s(?:and|or|e)\s))(\d{5,6})(?!\d)([^;.()\d\n]{0,40}?)\b(?:`
  + String.raw`(read[- ]only|(?:(?:forbids?|bans?|prohibits?) [\w/-]+(?: (?!(?:and|but)\b)[\w/-]+){0,6}|no (?:ACT)\b(?: (?:calls?|traffic|spend))?)(?:\/[\w-]+|(?:, ?(?:no )?[a-z][\w/-]*)*,? n?or (?:no )?[a-z][\w/-]*|,?(?: and)? (?:read[- ]only|no (?:ACT|prs?|tags?|commits?))\b`
    .replaceAll('ACT', 'spend|publish|deploy|push|merge|release|paid|git|ads?')
  + String.raw`|(?:,|,? (?:and|&)) ?(?:(?:spend|publish|deploy|push|merg|releas|git|ads?)(?:e?s?|ing)\b(?! (?:allowed|permitted|ok)\b)|(?:pr|tag|commit)s?\b(?=\s*(?:$|[;.,)]|(?:and|n?or)\b))))*)`
  + String.raw`(?: (?:still )?(?:stands?|holds?|appl(?:y|ies)|remains?|allowed|permitted)\b)?(?: (?:for now|(?:until|unless|without|w\/o)\b[^;.,()\d\n]{0,60}))?)`, 'gi');
const FACT = /\b(?:read[- ]only|vs|versus|against|despite|over|lifts?|ends?|replaces?|cancels?|done|did|was|were|has|had|got|ran|made|built|sent|wrote|found|shows?|pass(?:es)?|ready|green|live|status|progress|pending|waiting|fails?|down|stays?|stops?|holds|on hold|blocks?|continues|keeps|remains|waits|idle|stuck|(?:clean|open|broken|failing)(?!\s+\w)|(?!(?:allow|approv|ask|order|grant|authori[sz]|request|permitt|limit|scop)ed\b)\w+ed)\b/i;
const CLAIM = /(?:^\s*|[,:+&/"'“”=—–-]\s*|\b(?:and|but|ok|allowed|approved|only|says?|said|wants?|asks?|asked|orders?|ordered|sets?|means)\s+)$/i;
const BARE = /^[\s"'“”,:=—–-]*(?:(?:is|was|says?|said|asked|ordered|wants?|sets?|still|explicitly)\s+)?["'“”]?$/i;
const ENDS = /^\s*(?:$|[;,)\]"'”]|\.(?!\w)|(?:and|but)\b)/i, SOURCE = /^["'”\]]?,?\s*(?:[([]|(?:per|by|from|por|since|see|as|under|via)\s)[^;.]{0,20}?\d{5,6}/i;
const LEFT = /^[^;.()]*\b(?:n?or|(?:spend|publish|deploy|push|merg|releas)(?:e?s?|ing))\b|^(?:(?:, ?| and )[a-z][\w/-]*)+\s*(?:[;.)]|$)/i, STARTS = /(?:^|[;.(,&+]|\b(?:and|e|or))\s*(?:(?:user|operator|operador)\s+)?$/i;
const bansIn = (text: string) => [...text.matchAll(BAN)].map(({ 0: all, 1: id, 2: gap, 3: ban, index }) => ({ id: id!, gap: gap!, ban: ban!, from: index, to: index + all.length, rest: text.slice(index + all.length) }))
  .filter(({ gap, ban, rest }) => (/^no/i.test(ban) ? CLAIM.test(gap) && !FACT.test(gap) : BARE.test(gap)) && ENDS.test(rest) && !LEFT.test(rest) && !SOURCE.test(rest));

const LIMIT = /\b(?:na+o+|nn?|num|naum|noa|nops?|nope|nunca|nem|nada|nenhum\w*|jamais|sem|menos|exceto|so|soh|somente|apenas|leitura|par(?:a|e|em|ar|ado|ada)|paus\w*|esper\w*|aguard\w*|calma|aguent\w*|trav(?:a|e|ar)|segur(?:a|e|em|ar|ando)|deix\w*|ainda|depois|dps|antes|primeiro|amanha|enquanto|cancel\w*|suspen\w*|congel\w*|evit\w*|proib\w*|vet(?:o|a|ado|ar)|not|no|never|\w+n't|(?:ca|do|wo)nt|cannot|without|only|stop|wait|hold|pause|read|avoid\w*|fr[eo]ez\w*|frozen|skip|until|unless|before|first|later|leave|off|forbid\w*|banned|pera\w{0,2}|cuidado|careful|chega|basta|abort\w*|stand ?by|nothing|none|limit\w*|blo(?:ck|que)\w*|aval|approval|(?:minha|meu|my) (?:aprov|autoriz|permiss|ok\b)\w*|(?:aprovacao|autorizacao|permissao|ok) minha|eu (?:mesmo )?(?:libero|aprovo|reviso|confiro|valido|decido|vejo)|vou (?:liberar|aprovar|revisar|conferir|validar|decidir)|(?:i(?:'ll| will| want to)?|let me) (?:review|approve|check|decide)|let me see|pergunt\w*|ask me|(?:by|with) me|comigo|quero (?:ver|aprovar)|mais tarde|semana que vem|next week)\b/;
const ruledOut = (acts: string, also: string) => new RegExp(String.raw`\b(?:(?:sem|nada de|nenhum\w*|nem|without|never|(?:nao|not|won't|don't)(?! (?:fiz|fez|foi|foram|houve|ha|tem|teve|esta|estao|rodei|abri)\b)) (?:[\w-]+ ){0,2}(?:${acts})\w*(?<!ad[oa]s?|ed|ei|ou|xi)`
  + String.raw`|(?:ok|aval|aprov\w*|autoriz\w*|confirm\w*|avis\w*|pergunt\w*|approv\w*|ask\w*) [^.;\n]{0,25}\b(?:antes de|before) (?:[\w-]+ ){0,2}(?:${acts})\w*|(?:${acts})\w* (?:so|somente|apenas|only) (?:com|depois|quando|after|with|when)|${also})\b`);
const ACTS = [
  { ban: /spend|paid|\bads?\b/i, denied: ruledOut(String.raw`gast|pag[ao]|custos?\b|cobranc|compra|spend|paid|pay|costs?\b`, String.raw`no (?:paid|spend\w*|cost)`),
    said: /\b(?:gast\w*|gats\w*|pag(?:a|as|o|os|ar|ue|amentos?)|custo\w*|cust(?:a|ar|e)|cobr\w*|compr(?:a|as|ar|e)|dinheiro|grana|verba|saldo|orcamento|credito\w*|econom\w*|barat\w*|gratis|gratuit\w*|de graca|free|r\$ ?\d+|reais|dol(?:ar\w*)?|teto|caro|cota|quota|assinatura|subscription|ads?|anunci\w*|campanha\w*|trafego|spen[dt]\w*|pay\w*|paid|buy\w*|cost\w*|money|budget)\b/ },
  { ban: /deploy|publish|push|merge|release|git|prod/i, denied: ruledOut('push|deploy|merg|mescl|publi|releas|commit|subir|git', String.raw`no (?:push|deploy|merge|release|publish\w*)|(?:so|somente|apenas|only|tudo) (?:em )?(?:local\w*|rascunho|draft)`),
    said: /\b(?:de?pl\w*|depo[iy](?!s\b)\w*|delpo\w*|p[uo]s[hs]\w*|puhs\w*|puxa\w*|merg\w*|mesc\w*|publi\w*|plubi\w*|pulbi\w*|rele?as\w*|relea?s\w*|lanc\w*|launch\w*|ship\w*|commit\w*|comit\w*|git\w*|prs?|pull|sub(?:ir|a|e|i|o|indo)|sob[ea]|no ar|live|online|branch\w*|prod|producao|production|post(?:a|ar|e|ing)|local\w*|rascunho\w*|drafts?|privad\w*|private|staging|homolog\w*|preview|simul\w*|dry|sandbox)\b/ },
  { ban: /read|forbid|ban|prohibit/i, denied: ruledOut('mex|alter|edit|toca|toco|mud|chang|touch|writ', String.raw`(?:so|somente|apenas|modo|only) (?:de |em )?(?:leitura|ler|read\w*)|read[- ]only`),
    said: /\b(?:leitura|ler|le|leia|read\w*|olh\w*|ve|veja|ver|mostr\w*|mex\w*|alter\w*|edit\w*|toc(?:a|ar)|toque|mud\w*|analis\w*|audit\w*|investig\w*|verific\w*|confer\w*|chec\w*|revis\w*|explic\w*|pesquis\w*|diagnos\w*|valid\w*|relatorio\w*|touch\w*|chang\w*|modif\w*|writ\w*|look\w*|check\w*|review\w*|inspect\w*|analy\w*|report\w*)\b/ },
];
const PERMISSION = /\b(?:ok|okay|sim|yes|blz|beleza|isso|podem?|vai|bora|faz|fazer|faca|manda\w*|libera\w*|autoriz\w*|aprov\w*|ja|agora|tudo|todos?|os?|as?|e|ai|go|ahead|do|the|it|and|all|now|deploy\w*|merg\w*|mescl\w*|push\w*|publi\w*|releas\w*|commit\w*|gastar?|spend|subir?)\b/g;
const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/’/g, "'").toLowerCase();

/** A line that credits one of his messages with a ban ("258545 no spend/publish stand") that neither its words nor the talk it answers (`before`)
 * holds: an order that does not mention deploys is not a "no deploy". 22/12: "pode montar completamente" was carried in 84 places that way.
 * A false alarm erases a limit of his for good and a miss keeps a noisy label, so any doubt is silence: he mentions the act in whatever words, the
 * proposal ruled it out, the line names another source, the list of bans has no clear end (half a cut "no push, PR or merge" is an order), or the
 * phrase tells what happened ("read-only audit", "no deploy happened"). */
export function inventedBan(hisWords: (i: number) => string | undefined, before: (i: number) => string | undefined = () => undefined): ClosedConflict {
  let wrong: string[] = [];
  const invented = (id: string, ban: string) => {
    const words = plain(hisWords(Number(id)) ?? ''), acts = ACTS.filter(act => act.ban.test(ban)), mentioned = acts.filter(act => act.said.test(words));
    if (!/\w/.test(words) || LIMIT.test(words)) return false;
    const granted = !/\w/.test(words.replace(PERMISSION, '')), names = (ban.match(/deploy|merge|push|publi|release/gi) ?? []).map(act => act.toLowerCase());
    if (mentioned.length && !(granted && names.length && names.every(act => words.includes(act)))) return false;
    const proposal = before(Number(id));
    return proposal === undefined ? !granted || mentioned.length > 0 : !acts.some(act => !mentioned.includes(act) && act.denied.test(plain(proposal)));
  };
  const found = (text: string) => bansIn(text).filter(({ id, ban }) => invented(id, ban));
  return {
    id: 'invented-ban',
    get say() { return wrong.map(id => `${id} holds no prohibition: its words are "${hisWords(Number(id))!.replace(/\s+/g, ' ').slice(0, 120)}". What he did not mention is not forbidden: drop the "read-only" or "no …" put on it.`).join('\n- '); },
    cites: segment => {
      const ids = found(segment).map(claim => claim.id);
      if (ids.length) wrong = [...new Set(ids)];
      return ids.length > 0;
    },
    cut: line => {
      const claims = found(line);
      return !claims.length ? line : claims.reduceRight((text, { id, gap, from, to, rest }) => {
        const quoted = /["'“]$/.test(gap) && /^["'”]/.test(rest) ? 1 : 0, head = text.slice(0, from);
        const alone = STARTS.test(head) && !/,|\p{L}{2}/u.test(gap) && /^\s*(?:$|[;.)]|,?\s*(?:and\s+)?(?:user\s+)?\d{5,6})/i.test(rest.slice(quoted));
        return (alone ? `${head.replace(/(?:,|\s(?:and|e|or|&|\+))?\s*(?:\b(?:user|operator|operador)\s+)?$/i, '')} ` : head + id + gap.slice(0, gap.length - quoted).replace(/[\s,:—–-]+(?:but\s+|and\s+)?$/i, '')) + text.slice(to + quoted);
      }, line).replace(/\s*\( +\)/g, '').replace(/\( +[,;]?\s*/g, '(').replace(/ +\)/g, ')').replace(/([;.])\s+[;.,](?=\s|$)/g, '$1').replace(/^\s*[;.,]\s*/, '').trimEnd();
    },
  };
}
