import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { textContent } from './transcript.ts';

/**
 * A reply's verifiable claims that no output of the run shows: a pass count ("31/31", "105 de 105"), a commit hash, a file:line
 * reference, a merged PR or "no ar" with no health check. The operator reads them as observed facts (13-18/11: "31/31", "no ar",
 * "causa encontrada" sent with no output behind them), so the run gets one chance to check them before the reply leaves, and what
 * is still unbacked goes out marked.
 */
export const CLAIM_CHECK_PREFIX = '[OptChat claim check]';

const KEYWORD = /\b(?:test|teste|testes|tests|pass|passed|passou|passaram|passando|verde|green|checks?|specs?|suites?|ok|falh\w*|fail\w*|validad\w*|verificad\w*)\b|✓/iu;
const MERGED = /\b(?:mesclad[oa]s?|merged|mergead[oa]s?|entrou na main)\b/iu;
const MERGE_TO_COME = /(?:\b(?:quando|depois\s+que|assim\s+que|ap[oó]s|at[eé]\s+que|caso|se|once|when|after|until|if)\b[^.;:,]{0,40}|\b(?:for|forem|estiver|estiverem|seja|sejam)\s+)$/iu;
const LIVE = /\b(?:no ar|est[aá] live|deployed|deployad[oa])\b/iu;
const LIVE_EVIDENCE = /\b(?:200|healthy|rollouts? done|RESUMO|ACTIVE)\b/u;
const RELOADED = /\b(?:reloaded|recarregad[oa]s?)\b|\breload\s+(?:feito|conclu[ií]do|done|completed?)\b|\brecarga\s+(?:feita|conclu[ií]da)\b/iu;
const RELOAD_NOT_DONE = /(?:\b(?:n[aã]o|ainda n[aã]o|not|nem|sem|precisa|falta|ser|be|needs?|must|should|deve|para|pra)\b[^.]{0,30}|\bse\s+)$/iu;
const RELOAD_EVIDENCE = /\[optchat-reload-resume\]|Pi reloaded natively|Reload nativo conclu|"Código carregado no Pi":\{[^}]*"down":false[^}]*Pi carregou às \d\d\/\d\d \d\d:\d\d; o HEAD/iu;


const DIFF_REVIEWED = /\b(?:revisei|revisado|revisada|reviewed)\b[^.;]{0,25}\b(?:diff|patch|PR|pull request)\b|\b(?:diff|patch)\s+(?:revisado|reviewed)\b/iu;
const DIFF_EVIDENCE = /^diff --git |^@@ .*@@|\b\d+ files? changed\b|^\s*\S+\s+\|\s+\d+\s+[+-]+/mu;

const FILE_EXT = 'ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|jsonl|md|mdx|ya?ml|toml|ini|cfg|conf|env|sh|bash|zsh|ps1|psm1|bat|cmd|py|pyi|rs|go|java|kt|kts|rb|php|c|h|cc|cpp|cxx|hh|hpp|cs|fs|swift|sql|css|scss|sass|less|html?|xml|svg|vue|svelte|astro|prisma|graphql|gql|proto|tf|hcl|lua|dart|exs?|erl|zig|scala|groovy|gradle|cmake|mk|txt|csv|log|lock';
const PATH_LINE = new RegExp(
  `(?<![\\w/\\\\.-])((?:[A-Za-z]:[/\\\\]|/)?(?:[\\w@.-]+[/\\\\])*\\.?[\\w-][\\w.-]*\\.(?:${FILE_EXT})):([1-9]\\d{0,6})(?!\\.\\d|[\\w/\\\\])`,
  'giu',
);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function pathLineSeen(normEvidence: string, rawPath: string, line: number): boolean {
  const path = rawPath.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '').toLowerCase();
  if (!normEvidence.includes(path)) return false;
  const escPath = escapeRegex(path);
  if (new RegExp(`(?<![\\w.-])${escPath}(?:(?::|#l)${line}(?!\\d)|-${line}-|\\(${line}(?:,\\d+)?\\))`, 'u').test(normEvidence)) return true;
  for (const m of normEvidence.matchAll(new RegExp(`(?<![\\w.-])${escPath}(?::|#l)(\\d+)-l?(\\d+)(?!\\d)`, 'gu'))) {
    if (Number(m[1]) <= line && line <= Number(m[2])) return true;
  }
  if (normEvidence.includes('p="')) {
    for (const m of normEvidence.matchAll(new RegExp(`(?<![\\w.-])${escPath}"`, 'gu'))) {
      const open = normEvidence.lastIndexOf('<', m.index);
      const close = normEvidence.indexOf('>', m.index);
      if (open < 0 || close < 0 || normEvidence.slice(open, m.index).includes('>') || normEvidence.slice(open, close).includes('\n')) continue;
      if (!/\bp="[^"]*$/u.test(normEvidence.slice(open, m.index))) continue;
      const l = /\bl="(\d+)(?:-(\d+))?"/u.exec(normEvidence.slice(open, close));
      if (l && Number(l[1]) <= line && line <= Number(l[2] ?? l[1])) return true;
    }
  }
  if (normEvidence.includes('@@ -')) {
    const fileHeader = new RegExp(`^(?:\\+\\+\\+ (?:b/)?|--- (?:a/)?)(?:[^\\n]*\\/)?${escPath}(?:\\t|\\r|$)`, 'u');
    let inFile = false;
    for (const row of normEvidence.split('\n')) {
      if (row.startsWith('diff --git ')) { inFile = false; continue; }
      if (row.startsWith('--- ')) { inFile = fileHeader.test(row); continue; }
      if (row.startsWith('+++ ')) {
        if (fileHeader.test(row)) inFile = true;
        else if (!row.startsWith('+++ /dev/null')) inFile = false;
        continue;
      }
      if (!inFile) continue;
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(row);
      if (!hunk) continue;
      const oldStart = Number(hunk[1]), oldCount = Number(hunk[2] ?? 1);
      const newStart = Number(hunk[3]), newCount = Number(hunk[4] ?? 1);
      if ((oldCount > 0 && oldStart <= line && line < oldStart + oldCount) ||
        (newCount > 0 && newStart <= line && line < newStart + newCount)) return true;
    }
  }
  return false;
}

function runnerShows(evidence: string, a: number, b: number): boolean {
  for (const m of evidence.matchAll(new RegExp(`\\bpass(?:ed)?\\s*[:=]?\\s*${a}\\b|\\b${a}\\s+pass(?:ed|ing)?\\b`, 'giu'))) {

    const near = evidence.slice(evidence.lastIndexOf('\n', m.index) + 1).split('\n').slice(0, 3).join('\n');
    if (a === b ? !/\bfail(?:ed|ures?)?\s*[:=]?\s*[1-9]|\b[1-9]\d*\s+fail(?:ed|ing|ures?)?\b/iu.test(near) : new RegExp(`\\b(?:tests?|total)\\s*[:=]?\\s*${b}\\b|\\(${b}\\)`, 'iu').test(near)) return true;
  }
  return false;
}

function sentences(text: string): string[] {
  return text.replace(/`/gu, '').split(/(?<=[.!?;])\s+|\n+/u).filter(Boolean);
}

/** The text every tool result and incoming message of the run showed: what a claim may rest on. */
export function evidenceText(messages: readonly AgentMessage[]): string {
  return messages.filter(m => m.role !== 'assistant').map(m => textContent((m as { content?: unknown }).content, false)).join('\n');
}

/**
 * What the session branch holds that may back a claim: its messages and the notices injected between runs (gitwatch's
 * "#167 merged af268f09" is a custom message, not a message entry, and was left out: a merge it reported was flagged as unbacked).
 */
export function branchEvidenceMessages(entries: readonly { type: string; message?: AgentMessage; content?: unknown }[]): AgentMessage[] {
  return entries.flatMap((e): AgentMessage[] => e.type === 'message' && e.message ? [e.message]
    : e.type === 'custom_message' ? [{ role: 'user', content: e.content, timestamp: 0 } as AgentMessage] : []);
}

export function unbackedClaims(reply: string, evidence: string): string[] {
  const out = new Set<string>();
  let lowercaseEvidence: string | undefined;
  let normPathEvidence: string | undefined;
  const seen = (token: string) => evidence.includes(token);
  for (const s of sentences(reply)) {
    if (KEYWORD.test(s)) {
      for (const m of s.matchAll(/(?<![\w/]|\d[.,])([1-9]\d{0,5})(?:\s*\/\s*|\s+(?:de|of)\s+)([1-9]\d{0,5})(?![\w/]|[.,]\d)/gu)) {
        const [a, b] = [Number(m[1]), Number(m[2])];
        if (a <= b && ![`${a}/${b}`, `${a} de ${b}`, `${a} of ${b}`].some(seen) && !runnerShows(evidence, a, b)) out.add(m[0].trim());
      }
    }
    for (const m of s.matchAll(/(?<![\w/.-])([0-9a-f]{7,40})(?![\w/-])/gu)) {
      const sha = m[1]!;
      if (/\d/u.test(sha) && /[a-f]/u.test(sha) && !(lowercaseEvidence ??= evidence.toLowerCase()).includes(sha.slice(0, 7))) out.add(sha);
    }
    for (const m of s.matchAll(PATH_LINE)) {
      normPathEvidence ??= (lowercaseEvidence ??= evidence.toLowerCase()).replaceAll('\\', '/');
      if (!pathLineSeen(normPathEvidence, m[1]!, Number(m[2]))) out.add(m[0]);
    }
    for (const w of s.matchAll(new RegExp(MERGED.source, 'giu'))) {

      const before = s.slice(0, w.index);
      if (/\b(?:n[aã]o|not|nem)\b[^.#]{0,25}$/iu.test(before) || MERGE_TO_COME.test(before)) continue;
      const near = s.slice(Math.max(0, w.index - 40), w.index + w[0].length + 40);
      for (const m of near.matchAll(/#(\d{1,6})\b/gu)) {
        const n = m[1]!;
        if (!new RegExp(`(?:#|/pull/|PR\\s?)${n}\\b[\\s\\S]{0,200}\\b(?:MERGED|merged|Merged)\\b|\\b(?:MERGED|merged|Merged)\\b[\\s\\S]{0,200}(?:#|/pull/|PR\\s?)${n}\\b`, 'u').test(evidence)) out.add(`#${n} mesclado`);
      }
    }
    for (const w of s.matchAll(new RegExp(RELOADED.source, 'giu'))) {
      if (!RELOAD_NOT_DONE.test(s.slice(Math.max(0, w.index - 40), w.index)) && !RELOAD_EVIDENCE.test(evidence)) out.add('reload feito');
    }
    if (DIFF_REVIEWED.test(s) && !RELOAD_NOT_DONE.test(s.slice(0, s.search(DIFF_REVIEWED))) && !DIFF_EVIDENCE.test(evidence)) out.add('diff revisado');
    if (LIVE.test(s) && !/\b(?:n[aã]o|ainda n[aã]o|not)\b[^.]{0,30}\b(?:no ar|live|deployed)/iu.test(s) && !LIVE_EVIDENCE.test(evidence)) out.add('no ar');
  }
  return [...out];
}

/** First-person "I did not confirm/verify/check": the operator's rule is that the run always has a way to check (18/11). */
export const UNCHECKED_ADMISSION = /\b(?:(?:ainda\s+)?n[ãa]o\s+(?:confirmei|verifiquei|conferi|chequei|validei)|I\s+(?:did\s+not|didn't|have\s+not|haven't)\s+(?:confirm|verif|check)\w*)\b/iu;

/** A phrase in quotes is cited, not admitted (describing a check fired it). */
export const withoutQuotes = (s: string): string => s.replace(/"[^"]*"|“[^”]*”|'[^']*'/gu, '');

const phrase = (...alternatives: string[]) => `(?<![\\p{L}\\p{N}_-])(?:${alternatives.join('|')})(?![\\p{L}\\p{N}_])`;
const ASKS = new RegExp(phrase(String.raw`posso|devo|quer(?:es)?\s+que\s+eu`,
  String.raw`(?<!(?<!\p{L})(?:[oa]|um|n[oa]|d[oa]|ao|cada|pr[óo]ximo|[úu]ltimo|esse|este)\s)(?:mesclo|merg(?:ei|e)?o|publico|abro|subo|troco|rodo|(?:re)?fa[çc]o|recarrego|reinicio|marco|sigo|continuo|(?:re)?gero|regenero|implemento|corrijo|aplico|investigo|mudo|deixo|crio|removo|atualizo|instalo|testo|valido|ajusto|come[çc]o|fecho|passo|coloco|ponho|empurro|monto|confiro|escrevo|delego|reverto|retomo|adapto|analiso)`), 'iu');
const OPEN_OR_CHOICE = new RegExp(String.raw`(?:^|[:,;–—-])\s*(?:e\s+|ent[ãa]o\s+)?(?:como|onde|(?:(?:por|em|n?o|com|para)\s+)+qu[eê])(?!\p{L})|${phrase('ou|quais|qual|quem|quant[oa]s?')}`, 'iu');
const HIS = new RegExp(String.raw`\$|\/\s?dia(?!\p{L})|\S@\S|--(?:force|admin|allow-rules|no-verify|skip-review)|` + phrase(
  String.raw`pre[çc]os?|or[çc]amentos?|verbas?|tetos?|d[óo]lares|por\s+dia|(?<!sem\s)(?:pag(?:[oa]s?|ar|ue|amentos?)|gast(?:os?|ar|e))|cr[ée]ditos?|compr(?:[oae]|ar)|assin(?:[oe]|ar|aturas?)|cobr(?:o|ar)|(?<!por\s)cobran[çc]as?`,
  String.raw`(?<!(?:d[eo]|no|com)\s)pix|\d+(?:,\d\d|\s+reais)|valor(?:es)?|mensalidades?|descontos?|cup(?:om|ons)|estorn\p{L}*|reembols\p{L}*|transf(?:ir[ao]|er(?:ir|e))|renov(?:o|ar)|contrat\p{L}*`,
  String.raw`an[úu]ncios?|ads|campanhas?|conjuntos?|eventos?|criativos?|pixels?|convers(?:[ãa]o|[õo]es)|tr[áa]fego|paus(?:[oe]|ar)`,
  String.raw`(?<!(?:recarreg\p{L}*|reload|reinici\p{L}*)[^?]*\spara\s)(?:(?:re)?lig(?:o|ar|ue|ad[oa]s?)|(?:re)?ativ(?:[oe]|ar)|habilit(?:[oe]|ar))|libero|posso\s+liberar|(?:para|pra)\s+rodar|(?:retom|rod)(?:o|ar)\s+(?:\S+\s+){0,2}v[íi]deos?`,
  String.raw`deploy\p{L}*|produ[çc][ãa]o|prod|(?:coloco|colocar|subo|subir)\s[^?]*\sno\s+ar`,
  String.raw`apag\p{L}*|delet\p{L}*|exclu\p{L}*|descart\p{L}*|limp(?:[oe]|ar|eza)|drop|truncate|zerar|bancos?|remov\p{L}*\s[^?]*(?:backup|registro|cadastro|dado|usu[áa]rio)s?`,
  String.raw`senhas?|tokens?|chaves?|credencia\p{L}*|secrets?|segredos?|logins?|entr(?:o|ar)\s+n[oa]|suas?\s+contas?|cart[ãa]o|termos|acessos?|permiss\p{L}*`,
  String.raw`clientes?|grupos?|mensage\p{L}*|(?<!te\s)(?:mand|envi|encaminh|convid|pergunt)(?:[oe]|ar)(?!\s+[oa]s?\s+(?:branch|commit|PR)s?(?!\p{L}))|respond\p{L}*|avis(?:e|ar)|fal(?:[oe]|ar)\s+(?:com|para|pra)|escrev(?:o|er)\s+(?:para|pra)|whatsapp|reuni[ãa]o`,
  String.raw`force|for[çc](?:[oe]|ar)|mesmo\s+(?:assim|com)|ignorando|vermelh[oa]s?|autoriz\p{L}*|com\s+voc[êe]\s+\p{L}+ndo|processos?`), 'iu');
const OWN_SUBJECT = /(?<!\p{L})[oa]s?\s+(?!(?:duas|dois|tr[êe]s|\d)(?![\p{L}\d.]))[\p{L}\d]|#\d/iu;
const TAKES_EFFECT = new RegExp(phrase(String.raw`(?:mud|troc|alter|baix|dispar|(?:re)?ativ|(?:re)?lig)(?:a|am|aria)|sobe|volt(?:a|am|aria)\s+a|fic(?:a|am|ar[áa]|aria)\s+(?:ativ[oa]s?|no\s+ar|valendo)`), 'iu');
const POINTS_BACK = new RegExp(phrase('isso|isto'), 'iu');

/**
 * Questions that ask leave for work already the agent's (22/12: the check that named merge, push and reload caught 10 of the 188 questions of 11 days).
 * Left out: open questions, choices, and whatever touches what stays his (HIS: money, prices and ads, turning on, deploys, deletion,
 * credentials, other people, passing over a check), also when the sentence before says so of a named one ("A #14 muda o preço. Mesclo a
 * #14?"). One with no subject of its own ("Mesclo?", "Faço isso agora?") is judged, and returned, with the two sentences before it.
 */
export function freeActionQuestions(reply: string): string[] {
  if (!reply.includes('?')) return [];
  return sentences(withoutQuotes(reply)).flatMap((s, i, all) => {
    if (!/\?[\s*_)\]]*$/u.test(s) || !ASKS.test(s) || OPEN_OR_CHOICE.test(s)) return [];
    const asked = POINTS_BACK.test(s) || !OWN_SUBJECT.test(s) ? all.slice(Math.max(0, i - 2), i + 1).join(' ') : s, before = all[i - 1] ?? '';
    return HIS.test(asked) || TAKES_EFFECT.test(before) && HIS.test(before) ? [] : [asked];
  });
}

/** The reply up to those questions: each goes out with the rest of its line ("Recomendo que sim."). Empty when nothing else is left to say, or when one is not found. */
export function withoutQuestions(reply: string, asked: readonly string[]): string {
  let found = 0;
  const lines = reply.split('\n').map(line => {
    const parts = line.split(/(?<=[.!?;])\s+/u), at = parts.findIndex(s => s.includes('?') && asked.some(q => q.endsWith(withoutQuotes(s).replace(/`/gu, ''))));
    if (at < 0) return line;
    found++;
    const kept = parts.slice(0, at).join(' ');
    return kept.split('**').length % 2 ? kept : `${kept}**`;
  });
  return found < asked.length ? '' : lines.join('\n').trim();
}

/** Holds a free question once: one hold per run whatever the words, and never the same words again in this session. */
export function questionHold() {
  const asked = new Set<string>();
  let spent = false;
  return {
    fresh: (text: string) => spent ? [] : freeActionQuestions(text).filter(q => !asked.has(q)),
    held(questions: readonly string[]) { for (const q of questions) { asked.add(q); spent = true; } },
    runEnded() { spent = false; },
  };
}

export function uncheckedAdmissions(reply: string): string[] {
  return sentences(reply).filter(s => UNCHECKED_ADMISSION.test(withoutQuotes(s)));
}

/** "Cause not found": the operator's rule (15/11, "se nao sabe pq parou de investigar?") is that a run does not stop at an unknown cause. */
export const ABANDONED_CAUSE = /\b(?:causas?\s+n[ãa]o\s+(?:(?:foi|foram)\s+)?encontrad[ao]s?|sem\s+causa\s+encontrada|causes?\s+(?:(?:is|were|was|still)\s+)*not\s+found)\b/iu;

export function abandonedCauses(reply: string): string[] {
  return sentences(reply).filter(s => ABANDONED_CAUSE.test(withoutQuotes(s)));
}

/** A clock time in UTC ("12:43Z"): the operator reads Brasília time (profile rule; 36 hits in 7 days with no guard). */
export const UTC_CLOCK = /\b\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z\b/u;

export function utcTimes(reply: string): string[] {
  return sentences(reply).filter(s => UTC_CLOCK.test(withoutQuotes(s)));
}

/**
 * A final reply that promises later work ("vou medir depois", "amanhã reviso", "te aviso") ends the run, so nothing keeps the
 * promise unless the run left a commitment, a background shell, a started worker, a gitwatch follow or a reload behind it, one per promise (operator 25/11: "i dont
 * want false promises"; the same day a reply promised five fixes with no PR, commitment or job behind any).
 */
export const PROMISE = /(?<!\bn[ãa]o\s)\b(?:vou|irei|vamos|prometo|amanh[ãa]\s+(?:eu\s+)?\p{L}+(?:o|ei|a)|depois\s+(?:eu\s+)?(?:te\s+)?(?:aviso|mando|reviso|meço|corrijo|fa[çc]o)|te\s+(?:aviso|mando|conto|passo)|aviso\s+(?:quando|assim|depois)|I'll|I\s+will|will\s+report)(?![\p{L}\p{N}_])/iu;
const PROMISE_BACKING = /^Added .*\bc_[0-9a-f]{6}|\bmoved to background shell\b|\bBackground shell \S+ started\b|\[gitwatch\] now following\b|\bReload requested\b|^Started: .*Reports? will arrive|^Started: .*reports will arrive/mu;

export function unbackedPromises(reply: string, evidence: string): string[] {
  const promises = sentences(reply).filter(s => PROMISE.test(withoutQuotes(s)));
  const backed = evidence.match(new RegExp(PROMISE_BACKING.source, 'gmu'))?.length ?? 0;
  return backed >= promises.length ? [] : promises;
}

/** The final text of a check that changed nothing. A word, not silence: Opus ends no turn without text (0 of 842), so he got a second message saying that nothing changed. */
export const NOTHING_NEW = '[nada]';

export function claimRetryText(claims: readonly string[], admissions: readonly string[] = [], causes: readonly string[] = [], utc: readonly string[] = [], freeActions: readonly string[] = [], promises: readonly string[] = [], memoryShaped = false, told = false): string {
  const parts = [`${CLAIM_CHECK_PREFIX}`];
  if (memoryShaped) parts.push('Your reply is written as a memory summary line (an id range such as `199529-199533`, `id+n|`, `talk:`/`echo:` tags or machine-notice wording), and the operator reads it as a broken answer. Rewrite it for him in Portuguese (pt-BR), in plain sentences, outcome first.');
  if (claims.length) parts.push(`Your reply states facts that no output of this run shows: ${claims.join(', ')}.`);
  if (admissions.length) parts.push(`Your reply admits not having checked: ${admissions.map(a => `"${a}"`).join(' ')} You always have a way to check (operator, 18/11): make the tool call for each one now, in this round. Writing "not verified" again without a call is not an answer; keep it only for what needs something only the operator holds, and name that thing.`);
  if (causes.length) parts.push(`Your reply gives up on a cause: ${causes.map(a => `"${a}"`).join(' ')} Take one more cheap step before sending (read the failing log, run the narrowest test, diff against the last good state) and report what it showed, or ship the diagnostic that would answer it.`);
  if (utc.length) parts.push(`Your reply gives a time in UTC: ${utc.map(a => `"${a}"`).join(' ')} The operator reads Brasília time (UTC-3): convert every time and write it as HH:MM, without Z.`);
  if (freeActions.length) parts.push(`Your reply asks permission: ${freeActions.map(a => `"${a}"`).join(' ')} The operator's order is the approval for what it names, and these are free without one: Git, pull requests, merges with green checks, fixes, tests, drafts, his own pages and the next step of a task he already gave. Do the action now and report it as done, or drop the question; do not ask again in other words. Only this stays his: production deploy of a client system, spending, prices, ads, messages to other people, account or credential changes, force-push, deleting what cannot be recovered, stopping processes that are not yours or are in use by someone else, or anything he asked to see, or told you to wait on, first. If your question is about one of these, send it as it is.`);
  if (promises.length) parts.push(`Your reply promises later work with nothing in this run to keep it: ${promises.map(a => `"${a}"`).join(' ')} The run ends with this reply, so do it now and keep working until it is done: a request with no deadline is for now, never a commitment with a due time. Only if it waits on an outside event (a build or CI still running, the operator's own test) or the operator asked for later, start the background job that delivers it or record it with the commitments tool (due + probe), then say that; otherwise drop the promise.`);
  if (told) parts.push(`He already has that reply${freeActions.length ? ' without the question' : ''}. Do now what each point asks, with tool calls. Then send only what changes or adds to it, in Portuguese. If nothing does, answer only ${NOTHING_NEW}: it is not sent to him.`);
  else if (claims.length || admissions.length || causes.length || utc.length) parts.push('Before it reaches the operator, check each one with a read-only tool (test run, gh, curl, git log) and correct the reply' +
    (admissions.length ? '' : '. Make the checking call now, in this round; "not verified" is kept only for what needs something only the operator holds, naming that thing') +
    '. Then give the final reply again, in Portuguese.');
  else parts.push('Then give the final reply again, in Portuguese.');
  return parts.join(' ');
}

export function unbackedNote(claims: readonly string[]): string {
  return `⚠️ Não verificado nesta execução: ${claims.join(', ')}.`;
}
