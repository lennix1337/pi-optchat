import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { attention, describe, openCommitments, readCommitments } from '../src/commitments.ts';
import { openMajors } from '../src/merge-ci-guard.ts';

const OWNER = 'lennix1337';
const REPO = /^lennix1337\/[a-z0-9_.-]+$/i;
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

export async function collectWakeSweep(commitments, now, run = gh) {
  const signal = AbortSignal.timeout(8_000);
  const warnings = [];
  let prs;
  try {
    prs = await run(['search', 'prs', '--state', 'open', '--owner', OWNER, '--limit', '1000', '--json', 'id,number,repository,state,updatedAt,body'], signal);
    if (!Array.isArray(prs)) throw new Error('invalid PR search response');
  } catch {
    return { lines: sweep({ prs: [], commitments, now }), warnings: ['GitHub PR search unavailable'] };
  }
  if (prs.length === 1000) warnings.push('GitHub PR search reached its 1000-result limit');
  const byId = new Map();
  const query = 'query($ids:[ID!]!) { nodes(ids:$ids) { ... on PullRequest { id mergeStateStatus } } }';
  const batches = [];
  for (let offset = 0; offset < prs.length; offset += 100) {
    const ids = prs.slice(offset, offset + 100).map(pr => pr.id);
    batches.push((async () => {
      const { data, errors } = await run(['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`, ...ids.flatMap(id => ['-f', `ids[]=${id}`])], signal);
      const nodes = data?.nodes ?? [];
      for (const node of nodes) if (node?.id && node.mergeStateStatus) byId.set(node.id, node.mergeStateStatus);
      if (errors?.length || ids.some(id => !byId.has(id))) throw new Error('incomplete merge status');
    })());
  }
  const results = await Promise.allSettled(batches);
  if (results.some(result => result.status === 'rejected')) warnings.push('GitHub merge status unavailable for some PRs');
  const enriched = prs.map(pr => ({ ...pr, mergeStateStatus: byId.get(pr.id) }));
  return { lines: sweep({ prs: enriched, commitments, now }), warnings };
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
