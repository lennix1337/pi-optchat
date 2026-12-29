






/**
 * How long (seconds) a bash call holds the turn before its command goes on in a background shell. Below this, most calls end
 * by themselves, and a moved one costs a "[shell ID]" message, or an ended turn, to get the result the call returns.
 */
export const LONG_COMMAND_GRACE_SECONDS = 30;

/** What the bash tool's description says about the move, so the model reads the result as a shell ID. */
export const LONG_COMMAND_NOTE = `A command still running after ${LONG_COMMAND_GRACE_SECONDS} s, or when the operator writes, goes on as a background shell: the call returns its shell ID, and the outcome arrives later as a "[shell ID]" message. A timeout over ${LONG_COMMAND_GRACE_SECONDS} s kills the command, in the background too: leave it out unless you want that. A shorter one is ignored, except for a command that never ends (a server, a watcher).`;

const MAX_SHELL_DEPTH = 3;

const PREFIX_WRAPPERS = new Set(['time', 'nohup', 'exec', 'command', 'env', 'caffeinate', 'rtk']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'wsl', 'pwsh', 'powershell', 'cmd']);

const SHELL_COMMAND_FLAGS = new Set(['-c', '-lc', '-ic', '-e', '-command', '/c']);

const PROBE_FLAGS = new Set(['--help', '-h', '--version', '-v', '-V', '--list']);

const PACKAGE_SCRIPT_WORDS = new Set(['test', 'tests', 'build', 'ci', 'e2e', 'verify', 'check', 'typecheck', 'lint', 'coverage', 'bench', 'compile', 'dist', 'package', 'release', 'dev', 'start', 'serve', 'watch', 'storybook']);

const NPM_LIKE = new Set(['npm', 'pnpm', 'yarn', 'bun']);

const NPX = new Set(['npx', 'pnpx', 'bunx']);

const baseName = (word: string) => (word.split(/[\\/]/).pop() ?? word).toLowerCase().replace(/\.exe$/, '');


/**
 * Splits a command into simple commands, each a list of words, at `&&`, `||`, `;`, `|`, `&` and newlines outside quotes.
 * Quotes are removed, so `echo "npm test"` is one word list whose first word is `echo`.
 */
export function commandSegments(command: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [], word = '', quote: string | undefined, inWord = false;
  const endWord = () => { if (inWord) words.push(word); word = ''; inWord = false; };
  const endSegment = () => { endWord(); if (words.length) segments.push(words); words = []; };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) { if (ch === quote) quote = undefined; else { word += ch; inWord = true; } continue; }
    if (ch === '"' || ch === "'") { quote = ch; inWord = true; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { endWord(); continue; }
    if (ch === '\n' || ch === ';') { endSegment(); continue; }
    if (ch === '&' || ch === '|') { endSegment(); if (command[i + 1] === ch) i++; continue; }
    word += ch; inWord = true;
  }
  endSegment();
  return segments;
}

const unwrapped = (words: string[]) => {
  let at = 0;
  while (at < words.length && (/^\w+=/.test(words[at]) || PREFIX_WRAPPERS.has(baseName(words[at])))) at++;
  return words.slice(at);
};

const ENDLESS_WORDS = new Set(['dev', 'start', 'serve', 'server', 'watch', 'preview', 'storybook', 'tunnel', 'port-forward']);
const SERVERS = new Set(['vite', 'serve', 'nodemon', 'http-server', 'live-server', 'json-server', 'ngrok', 'cloudflared', 'uvicorn', 'gunicorn']);
const DEV_CLIS = new Set(['next', 'nuxt', 'astro', 'gatsby', 'wrangler', 'vercel', 'netlify', 'ng', 'webpack', 'expo', 'storybook', 'hugo', 'mkdocs', 'flask', 'rails', 'cargo', 'dotnet', 'tsx', 'kubectl']);
const SCRIPT_RUNNERS = new Set(['node', 'tsx', 'deno', 'python', 'python3', 'py']);
const VALUE_FLAGS = new Set(['--prefix', '--filter', '--dir', '--cwd', '--workspace', '-C', '-w', '-f']);

const namesWork = (words: string[]) => words.some(word => PACKAGE_SCRIPT_WORDS.has(word) && !ENDLESS_WORDS.has(word));
const endlessScript = (name: string) => {
  const words = name.split(/[:._-]+/);
  return words.includes('watch') || words.some(word => ENDLESS_WORDS.has(word)) && !namesWork(words);
};
const serverFile = (name: string) => {
  const words = name.split(/[._-]+/);
  return (words.includes('server') || words.includes('serve')) && !namesWork(words);
};

/** Whether `command` opens a browser to be driven from outside: it stays open, with what is on its pages, until someone closes it. */
export const opensBrowser = (command: string): boolean => /\s--remote-debugging-(?:port|pipe)\b/.test(command);

function endlessSegment(input: string[], depth: number): boolean {
  const [first = '', ...args] = unwrapped(input), head = baseName(first).replace(/^[({]+/, '');
  if (NPX.has(head)) return endlessSegment(args.slice(args.findIndex(arg => !arg.startsWith('-'))), depth);
  if (['timeout', 'gh', 'git'].includes(head) || args.some(arg => PROBE_FLAGS.has(arg))) return false;
  if (opensBrowser(` ${args.join(' ')}`)) return true;
  if (SHELLS.has(head)) {
    const at = args.findIndex(arg => SHELL_COMMAND_FLAGS.has(arg.toLowerCase()));
    return at >= 0 && depth < MAX_SHELL_DEPTH && runsForever(args.slice(at + 1).join(' '), depth + 1);
  }
  const plain = args.filter((arg, i) => !arg.startsWith('-') && !VALUE_FLAGS.has(args[i - 1] ?? '')), sub = plain[0]?.toLowerCase() ?? '';
  if (args.some(arg => /^--watch(?:All)?$/.test(arg)) || head === 'tsc' && args.includes('-w')) return true;
  if (['tail', 'journalctl'].includes(head) || ['docker', 'kubectl'].includes(head) && plain.includes('logs')) return args.some(arg => /^(?:-\w*[fF]\w*|--follow)$/.test(arg));
  if (head === 'ssh') return args.some(arg => /^-\w*N/.test(arg));
  if (head === 'docker') return sub === 'compose' && plain[1] === 'up' && !args.some(arg => arg === '-d' || arg === '--detach');
  if (NPM_LIKE.has(head)) { const at = plain.findIndex(word => word === 'run' || word === 'run-script'); return endlessScript(plain[at + 1] ?? ''); }
  if (SCRIPT_RUNNERS.has(head) && (args.includes('http.server') || serverFile(baseName(plain[0] ?? '')))) return true;
  return SERVERS.has(head) && sub !== 'build' || DEV_CLIS.has(head) && ENDLESS_WORDS.has(sub);
}

/** Whether `command` starts something that does not end by itself (a server, a watcher, a tunnel), so nothing should wait for its end. One that then kills what it started (or traps its exit to) does end; one that first kills the old server does not. */
export function runsForever(command: string, depth = 0): boolean {
  const segments = commandSegments(command), at = segments.findLastIndex(words => endlessSegment(words, depth));
  return at >= 0 && !segments.some((words, i) => (i > at || words[0] === 'trap') && /\b(?:kill|pkill|taskkill|Stop-Process)\b/.test(words.join(' ')));
}
