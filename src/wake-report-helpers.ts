export interface WakeMessage {
  role: string;
  content?: unknown;
  toolCallId?: string;
  isError?: boolean;
  stopReason?: string;
  errorMessage?: string;
}

export interface ContentBlock {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

export interface GitCommit {
  branch: string;
  sha: string;
}

/** Object blocks inside a message's content array, or empty when content is not an array. */
export const blocks = (content: unknown): ContentBlock[] => Array.isArray(content) ? content.filter((b): b is ContentBlock => !!b && typeof b === 'object') : [];

/** Plain text of a message's content string or text content blocks joined by newlines. */
export const textOf = (content: unknown) => typeof content === 'string' ? content : blocks(content).filter(b => b.type === 'text').map(b => b.text ?? '').join('\n');

/** Local-time `HH:MM` clock string for an epoch timestamp. */
export const clock = (at: number) => { const d = new Date(at); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

/** Branch and SHA pairs parsed from `git commit` summary headers, stripping a trailing ` (root-commit)` suffix. */
export function parseGitCommits(output: string): GitCommit[] {
  return [...output.matchAll(/^\[(.+?) ([0-9a-f]{7,40})\]/gm)].map(m => ({
    branch: m[1]!.replace(/ \(root-commit\)$/, ''),
    sha: m[2]!,
  }));
}
