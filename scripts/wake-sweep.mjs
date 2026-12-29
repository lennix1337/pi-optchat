import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { attention, describe, openCommitments, readCommitments } from '../src/commitments.ts';
import { openMajors } from '../src/merge-ci-guard.ts';

const OWNER = 'lennix1337';
const REPO = /^lennix1337\/[a-z0-9_.-]+$/i;
export const BUDGET_MS = 20_000;
const HOUR = 3_600_000;
const STATES = new Set(['DIRTY', 'BLOCKED', 'UNSTABLE']);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function sweep({ prs, commitments, now }) {
  const overdue = openCommitments(commitments.toSorted((a, b) => compare(a.id, b.id)), now)
    .filter(item => attention(item, now)?.startsWith('OVERDUE '))
    .map(item => describe(item, now).replace(/\s+/g, ' ').slice(0, 360));
  const stuck = prs.flatMap(pr => {
    const repo = pr.repository?.nameWithOwner;
    if (pr.state?.toLowerCase() !== 'open' || !repo || !REPO.test(repo) || !Number.isSafeInteger(pr.number) || pr.number < 1) return [];
    const major = openMajors(pr.body).length > 0;
    const blocked = STATES.has(pr.mergeStateStatus);
    const age = (now - Date.parse(pr.updatedAt)) / HOUR || 0;
    const flags = [major && 'Revisor blocks merge', blocked && pr.mergeStateStatus, age > 24 && `no update for ${Math.floor(age)}h`].filter(Boolean);
    if (!flags.length) return [];
    const url = `https://github.com/${repo}/pull/${pr.number}`;
    return [{ rank: major ? 0 : blocked ? 1 : 2, age, url, line: `${url} — ${flags.join('; ')}` }];
  });
  stuck.sort((a, b) => a.rank - b.rank || b.age - a.age || compare(a.url, b.url));
  return [...overdue, ...stuck.map(item => item.line)];
}

const exec = promisify(execFile);
const gh = async (args, signal) => JSON.parse((await exec('gh', args, {
  signal, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GH_HOST: 'github.com' },
})).stdout);

const MAX_PRS = 1000;
const SEARCH_Q = `is:pr is:open user:${OWNER}`;
const SEARCH_QUERY = 'query($q:String!,$after:String){search(query:$q,type:ISSUE,first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{... on PullRequest{id number state updatedAt body mergeStateStatus repository{nameWithOwner}}}}}';

export async function collectWakeSweep(commitments, now, run = gh, cancel) {
  const signal = AbortSignal.any([AbortSignal.timeout(BUDGET_MS), ...cancel ? [cancel] : []]);
  const warnings = [];
  const prs = [];
  const seen = new Set();
  let after;
  let firstPage = true;
  let hitLimit = false;
  let incomplete = false;
  let missingMergeStatus = false;

  while (true) {
    if (signal.aborted) {
      if (firstPage) return { lines: sweep({ prs: [], commitments, now }), warnings: ['GitHub PR search unavailable'] };
      incomplete = true;
      break;
    }
    let res;
    try {
      const args = ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${SEARCH_QUERY}`, '-f', `q=${SEARCH_Q}`, ...after ? ['-f', `after=${after}`] : []];
      // external: gh exits non-zero on any GraphQL error, so a failure of the merge state alone would lose the page.
      res = await run(args, signal).catch(() => run(args.map(arg => arg.replace(' mergeStateStatus', '')), signal));
      if (!res || typeof res !== 'object' || !Array.isArray(res.data?.search?.nodes)) throw new Error('invalid PR search response');
    } catch {
      if (firstPage) return { lines: sweep({ prs: [], commitments, now }), warnings: ['GitHub PR search unavailable'] };
      incomplete = true;
      break;
    }
    firstPage = false;
    const { search } = res.data;
    let overflow = false;
    for (const node of search.nodes) {
      if (!node || typeof node !== 'object' || typeof node.id !== 'string' || !node.id || !Number.isSafeInteger(node.number)) continue;
      if (seen.has(node.id)) continue;
      if (prs.length >= MAX_PRS) { overflow = true; break; }
      seen.add(node.id);
      if (!node.mergeStateStatus) missingMergeStatus = true;
      prs.push(node);
    }
    if (res.errors?.length) { incomplete = true; break; }
    const hasNextPage = Boolean(search.pageInfo?.hasNextPage);
    if (prs.length >= MAX_PRS) {
      if (hasNextPage || overflow) hitLimit = true;
      break;
    }
    if (!hasNextPage) break;
    const endCursor = typeof search.pageInfo?.endCursor === 'string' && search.pageInfo.endCursor ? search.pageInfo.endCursor : undefined;
    if (!endCursor || endCursor === after) { incomplete = true; break; }
    after = endCursor;
  }

  if (hitLimit) warnings.push('GitHub PR search reached its 1000-result limit');
  if (incomplete) warnings.push('GitHub PR search incomplete');
  if (missingMergeStatus) warnings.push('GitHub merge status unavailable for some PRs');
  return { lines: sweep({ prs, commitments, now }), warnings };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { values } = parseArgs({ options: { 'profile-dir': { type: 'string' }, help: { type: 'boolean' } } });
    if (values.help) {
      console.log('node --experimental-transform-types scripts/wake-sweep.mjs [--profile-dir DIR]');
    } else {
      const profile = process.env.OPTCHAT_PROFILE || 'default';
      const dir = values['profile-dir'] ?? join(process.env.OPTCHAT_HOME || join(homedir(), '.optchat'), 'profiles', profile);
      const { lines, warnings } = await collectWakeSweep(readCommitments(dir), Date.now());
      if (lines.length) console.log(lines.join('\n'));
      for (const warning of warnings) console.error(`Wake sweep: ${warning}`);
      if (warnings.length) process.exitCode = 1;
    }
  } catch (error) {
    console.error(`Wake sweep: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
