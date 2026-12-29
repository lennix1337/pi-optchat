import { execFile } from 'node:child_process';

const OUTPUT_MAX = 256 * 1024 * 1024;

/** For each file, the byte offsets at which lines that hold `text` start, any case; undefined when ripgrep is missing or fails.
 * The files are JSON lines written by `JSON.stringify`, so the text is looked for as that writes it. */
export function ripgrepLineStarts(files: readonly string[], text: string, signal?: AbortSignal): Promise<Set<number>[] | undefined> {
  const stored = JSON.stringify(text).slice(1, -1);
  const args = ['--no-config', '--text', '--fixed-strings', '--ignore-case', '--byte-offset', '--no-line-number', '--no-heading', '--with-filename', '--null', '--max-columns=1', '--color=never', '-e', stored, '--', ...files];
  return new Promise((resolve, reject) => {
    execFile('rg', args, { encoding: 'utf8', maxBuffer: OUTPUT_MAX, windowsHide: true, ...signal ? { signal } : {} }, (error, stdout) => {
      if (signal?.aborted) return reject(signal.reason);
      if (error && error.code !== 1) return resolve(undefined);
      const starts = new Map(files.map(file => [file, new Set<number>()]));
      for (const [, file, offset] of stdout.matchAll(/^([^\0\n]+)\0(\d+):/gm)) starts.get(file!)!.add(Number(offset));
      resolve([...starts.values()]);
    });
  });
}
