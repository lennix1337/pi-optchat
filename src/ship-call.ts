import { commandWords, scriptCommands, segments, unquote } from './effect-classifier.ts';

/** One place where a shell command runs `ship`: the text of that command, and what comes after the name. */
export interface ShipCall { command: string; args: string[] }

const QUOTED_VALUE = /(^|\s)([A-Za-z_]\w*)=(?:"(?:[^"\\]|\\.)*"|'[^']*')(?=\s|$)/g;
const SHELL = /(?:^|\/)(?:bash|sh|zsh)$/, SHELL_COMMAND = /^-[a-z]*c$/;

/**
 * Where a shell command runs `ship`, by name or by path; older sessions called it as a Node script. Follows what goes before
 * a command (`X=1`, `env`, `timeout`, `nice`, `time`, `nohup`, `if`), `bash -c "…"` and `$(…)`. A quoted text, a comment and
 * a here-document are data: `git commit -m "x; ship y"` runs no ship.
 */
export function shipCalls(text: string): ShipCall[] {
  if (!/\bship\b/.test(text)) return [];
  return segments(text, '', true).flatMap(({ command }) => {
    const [name = '', ...args] = commandWords(command.replace(QUOTED_VALUE, '$1$2=1')).map(word => unquote(word)), program = name.replace(/[)}]+$/, '');
    if (/^(?:.*[\\/])?ship(?:\.exe)?$/.test(program)) return [{ command, args }];
    const script = args.findIndex(arg => !arg.startsWith('-'));
    if (/^(?:.*[\\/])?node(?:\.exe)?$/.test(program) && /(?:^|[\\/])ship\.mjs$/.test(args[script] ?? '')) return [{ command, args: args.slice(script + 1) }];
    const inner = SHELL.test(program) ? args[args.findIndex(arg => SHELL_COMMAND.test(arg)) + 1] : undefined;
    if (inner !== undefined && args.some(arg => SHELL_COMMAND.test(arg))) return shipCalls(inner.replace(/\\(["\\$`])/g, '$1'));
    return [...command.replace(/'[^']*'/g, "''").matchAll(/\$\(([^()]*)\)/g)].flatMap(found => shipCalls(found[1]!));
  });
}
/** The same in the arguments of a tool call: the shell command, or each one that a script of `codemode` runs. */
export const shipCallsIn = ({ command, code }: { command?: unknown; code?: unknown } = {}): ShipCall[] =>
  typeof command === 'string' ? shipCalls(command) : typeof code === 'string' ? scriptCommands(code).flatMap(shipCalls) : [];
/** A run that only shows what it would do. */
export const dryShip = ({ args }: ShipCall): boolean => args.some(arg => /^(?:--dry-run|--help|-h)$/.test(arg));
