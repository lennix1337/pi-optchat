import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { commandWords, segments, unquote } from './effect-classifier.ts';
import { stripHeredocBodies } from './shell-heredoc.ts';

const OWN_JOBS = /\$\(\s*jobs\s+-p[rs]?\s*\)/gu;
const ownJob = (arg: string) => /^(?:%(?:\d+|[%+-])?|"?\$!"?)\)*$/u.test(arg);
const refusal = 'Não executado: não foi possível comprovar que todos os processos foram iniciados por este Pi. Parar processo de outra pessoa é decisão do operador. '
  + 'Aceitos: shell_stop com o ID de um shell em segundo plano; kill "$!", kill %1 ou P=$! seguido de kill $P para o que este mesmo comando iniciou; kill com o número e pkill -f \'texto\' quando tudo o que casa foi iniciado pelo bash deste Pi ou de um agente dele, também em comandos anteriores. killall e kill com outra variável ou $(...) são sempre recusados: leia o número antes e use-o.';
const selfMatch = (pids: number[]) => 'Não executado: o texto do pkill -f também aparece no resto deste comando, então ele encerraria o próprio shell. '
  + (pids.length ? `Use kill ${pids.join(' ')}, que é o que casa agora.` : 'Nenhum processo casa agora.');

function parentOf(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    return Number.isSafeInteger(parent) && parent >= 0 ? parent : undefined;
  } catch { return undefined; }
}

function isDescendant(pid: number): boolean {
  for (let at: number | undefined = pid, hops = 0; at && at > 1 && hops < 64; at = parentOf(at), hops++) {
    if (at === process.pid) return pid !== process.pid;
  }
  return false;
}

// external: Pi's bash tool gives every child PI_SESSION_ID; a Pi that itself carries it would pass it to its own servers too.
function hasOwnMark(pid: number): boolean {
  const { OPTCHAT_PROFILE: profile, OPTCHAT_HOME: home, PI_SESSION_ID: inherited } = process.env;
  if (!profile || inherited) return false;
  try {
    const env = new Set(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0'));
    return env.has(`OPTCHAT_PROFILE=${profile}`) && (home === undefined || env.has(`OPTCHAT_HOME=${home}`)) && [...env].some(entry => /^PI_SESSION_ID=./.test(entry));
  } catch { return false; }
}
const isOwn = (pid: number) => pid !== process.pid && (isDescendant(pid) || hasOwnMark(pid));

const SIGNAL = /^-(?:\d+|(?:SIG)?[A-Z][A-Z0-9]+)$/;
interface NameTarget { lookup: string[]; pattern?: string }

function nameTarget(args: readonly string[]): NameTarget | undefined {
  const rest = args.filter((arg, i) => !SIGNAL.test(arg) && arg !== '--signal' && args[i - 1] !== '--signal');
  const closesSubshell = (arg: string) => arg.endsWith(')') && !arg.includes('(');
  if (!rest.length || rest.some(arg => /[$`]/.test(arg) || closesSubshell(arg))) return undefined;
  const options: string[] = [], patterns: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (/^-[uUP]$/.test(rest[i]) && rest[i + 1] !== undefined) options.push(rest[i], rest[++i]);
    else if (/^-[fxino]+$/.test(rest[i])) options.push(rest[i]);
    else if (rest[i] === '--') continue;
    else if (rest[i].startsWith('-')) return undefined;
    else patterns.push(rest[i]);
  }
  if (patterns.length > 1 || !patterns.length && !options.includes('-P')) return undefined;
  const full = options.some(option => /^-[xino]*f/.test(option));
  return { lookup: [...options, ...patterns.length ? ['--', ...patterns] : []], ...full && patterns.length ? { pattern: patterns[0] } : {} };
}

const matching = (args: string[]) => new Promise<number[] | undefined>(done => {
  execFile('pgrep', args, { timeout: 5_000 }, (error, stdout) => {
    if (error && error.code !== 1) done(undefined);
    else done(stdout.split('\n').filter(Boolean).map(Number));
  });
});

const hits = (pattern: string, command: string) => {
  try { return new RegExp(pattern).test(`bash -c ${command}`); } catch { return true; }
};

/**
 * `pkill -f text` also matches the shell that runs it, whose command line holds the text, and would end the command half
 * way. Bracketing the first character keeps the same targets and spares that shell.
 */
export function spareOwnShell(command: string): string {
  let out = command;
  for (const part of segments(command, '/', true)) {
    const [name, ...args] = commandWords(part.command).map(unquote);
    const pattern = name?.split('/').at(-1) === 'pkill' ? nameTarget(args)?.pattern : undefined;
    if (!pattern || !/^[A-Za-z0-9]/.test(pattern) || !hits(pattern, command) || out.split(part.command).length !== 2) continue;
    const at = part.command.lastIndexOf(pattern), quoted = /['"]/.test(part.command[at - 1] ?? '');
    if (at < 0) continue;
    const bracketed = `[${pattern[0]}]${pattern.slice(1)}`;
    out = out.replace(part.command, () => part.command.slice(0, at) + (quoted ? bracketed : `'${bracketed}'`) + part.command.slice(at + pattern.length));
  }
  return out;
}

function savedJob(arg: string, command: string): boolean {
  const name = /^"?\$\{?([A-Za-z_]\w*)\}?"?\)*$/.exec(arg)?.[1];
  if (!name || new RegExp(`\\bfor\\s+${name}\\b|\\bread\\b[^;\\n]*\\b${name}\\b|\\bprintf\\s+-v\\s+${name}\\b`).test(command)) return false;
  const assigned = [...command.matchAll(new RegExp(`(?<![\\w$])${name}=(\\S*)`, 'g'))];
  return assigned.length > 0 && assigned.every(([, value]) => /^"?\$!"?[;)&]*$/.test(value));
}

async function namedRefusal(args: string[], command: string): Promise<string | undefined> {
  const target = nameTarget(args);
  if (!target) return refusal;
  const pids = await matching(target.lookup);
  if (!pids?.every(isOwn)) return refusal;
  return target.pattern !== undefined && hits(target.pattern, command) ? selfMatch(pids) : undefined;
}

/** Best-effort check of literal bash commands; a process being this Pi's own does not prove it is unused by others. */
export async function killRefusal(command: string, cwd = '/'): Promise<string | undefined> {
  const code = stripHeredocBodies(command);
  for (const part of segments(command, cwd, true)) {
    const [rawName, ...args] = commandWords(part.command.replace(OWN_JOBS, '%%')).map(unquote);
    const name = rawName?.split('/').at(-1);
    if (name === 'killall') return refusal;
    if (name === 'pkill') {
      const refused = await namedRefusal(args, command);
      if (refused) return refused;
      continue;
    }
    if (name !== 'kill') continue;
    if (args.length === 1 && ['-l', '-L', '--list', '--help'].includes(args[0])) continue;
    if (args[0] === '-0' && args.slice(1).every(arg => /^-?\d+$/.test(arg))) continue;
    const operands = [...args];
    if (/^-(?:\d+|[A-Za-z][A-Za-z0-9]*)$/.test(operands[0] ?? '') && !['-s', '-n'].includes(operands[0])) operands.shift();
    else if (['-s', '-n', '--signal'].includes(operands[0])) operands.splice(0, 2);
    if (operands[0] === '--') operands.shift();
    const own = (arg: string) => ownJob(arg) || savedJob(arg, code) || /^[1-9]\d*$/.test(arg) && Number.isSafeInteger(Number(arg)) && isOwn(Number(arg));
    if (!operands.length || !operands.every(own)) return refusal;
  }
  return undefined;
}
