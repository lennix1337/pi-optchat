








import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readTail } from '../src/file-tail.ts';

const USAGE = `usage: crew-stats.mjs <profileDir> [sinceISO] [untilISO] [--metrics] [--wakes <file>] [--compare <baseline.json>]
       crew-stats.mjs <profileDir> --runs|--json [--days N]   worker runs per kind, model and effort (default 14 days)`;
const SMALL_SAMPLE = 5;
const CHUNK_BYTES = 1 << 16;
const TOKEN_KINDS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const AUTOMATIC = /^(?:\[shell |\[OptChat|\[optchat-reload|Your (?:previous )?model account |Pi restarted while you were working)/;
const UNAVAILABLE = 'unavailable';
const DAY_MS = 86_400_000;
const REREAD_WINDOW_MS = DAY_MS;
const LEDGER_ORDER_SLACK_MS = 3_600_000;
const BRASILIA_OFFSET_MS = 3 * 3_600_000;
const QUOTA_ERROR = /usage limit|insufficient_credits|\b429\b|credit balance|rate.?limit|quota|billing/i;
const PROJECT_PREFIX = /^(?:.*?\/)?(?=(?:src|test|scripts|apps|packages)\/)/;

export function crewStats(lines, sinceMs = 0, untilMs = Infinity) {
  const groups = new Map();
  const opusByDay = {};
  const routeByDay = {};
  const mainRouteByDay = {};
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const at = Date.parse(row.date);
    if (!(at >= sinceMs && at < untilMs)) continue;
    const key = `${row.role ?? '?'} ${row.model ?? '?'}`;
    const group = groups.get(key) ?? { role: row.role ?? '?', model: row.model ?? '?', calls: 0, cost: 0, tokens: 0 };
    group.calls++;
    group.cost += Number(row.usage?.cost?.total ?? 0);
    group.tokens += Number(row.usage?.totalTokens ?? 0);
    groups.set(key, group);
    const day = new Date(at - BRASILIA_OFFSET_MS).toISOString().slice(0, 10);
    if (row.role === 'main' || row.role === 'subagent') {
      for (const byDay of row.role === 'main' ? [routeByDay, mainRouteByDay] : [routeByDay]) {
        const routes = byDay[day] ?? {};
        const route = routes[row.provider ?? '?'] ?? { calls: 0, tokens: 0 };
        route.calls++;
        route.tokens += Number(row.usage?.totalTokens ?? 0);
        routes[row.provider ?? '?'] = route;
        byDay[day] = routes;
      }
    }
    if (row.role === 'main' && /opus/.test(row.model ?? '')) {
      const entry = opusByDay[day] ?? { calls: 0, cost: 0 };
      entry.calls++;
      entry.cost += Number(row.usage?.cost?.total ?? 0);
      opusByDay[day] = entry;
    }
  }
  const rows = [...groups.values()]
    .map(g => ({ role: g.role, model: g.model, calls: g.calls, cost: Math.round(g.cost * 100) / 100, tokensPerCall: Math.round(g.tokens / g.calls) }))
    .sort((a, b) => b.cost - a.cost);
  const opus = rows.filter(r => r.role === 'main' && /opus/.test(r.model));
  const total = rows.reduce((sum, r) => sum + r.cost, 0);
  return {
    opusMain: { calls: opus.reduce((s, r) => s + r.calls, 0), cost: Math.round(opus.reduce((s, r) => s + r.cost, 0) * 100) / 100 },
    total: Math.round(total * 100) / 100,
    opusMainByDay: Object.fromEntries(Object.keys(opusByDay).sort().map(d => [d, { calls: opusByDay[d].calls, cost: Math.round(opusByDay[d].cost * 100) / 100 }])),
    routesByDay: withShare(routeByDay),
    mainRoutesByDay: withShare(mainRouteByDay),
    rows,
  };
}

function withShare(byDay) {
  return Object.fromEntries(Object.keys(byDay).sort().map(d => {
    const all = Object.values(byDay[d]).reduce((sum, r) => sum + r.tokens, 0);
    return [d, Object.fromEntries(Object.entries(byDay[d]).map(([provider, r]) => [provider, { ...r, share: all ? Math.round(r.tokens / all * 100) / 100 : 0 }]))];
  }));
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; }
}

function readLines(path) {
  try { return readFileSync(path, 'utf8').split('\n').filter(Boolean); } catch { return undefined; }
}

function* linesOf(path) {
  const fd = openSync(path, 'r');
  try {
    const chunk = Buffer.alloc(CHUNK_BYTES);
    let parts = [];
    for (let read; (read = readSync(fd, chunk, 0, CHUNK_BYTES, null)) > 0;) {
      const data = chunk.subarray(0, read);
      let from = 0;
      for (let end; (end = data.indexOf(10, from)) >= 0; from = end + 1) {
        const tail = data.subarray(from, end);
        yield parts.length ? Buffer.concat([...parts, tail]) : tail;
        parts = [];
      }
      if (from < read) parts.push(Buffer.from(data.subarray(from)));
    }
    if (parts.length) yield Buffer.concat(parts);
  } finally { closeSync(fd); }
}

function ledgerLinesSince(profileDir, sinceMs) {
  const file = join(profileDir, 'usage.jsonl');
  for (let bytes = 16 << 20; ; bytes *= 2) {
    const lines = readTail(file, bytes).split('\n').filter(Boolean);
    if (bytes >= statSync(file).size || Date.parse(parseJson(lines[0])?.date) < sinceMs - LEDGER_ORDER_SLACK_MS) return lines;
  }
}

function parseJson(line) {
  try { return JSON.parse(line); } catch { return undefined; }
}

const normalizePath = path => String(path).replace(/\\/g, '/').toLowerCase().replace(PROJECT_PREFIX, '');

function median(values) {
  if (!values.length) return UNAVAILABLE;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const round = (value, digits = 0) => Math.round(value * 10 ** digits) / 10 ** digits;


function readSession(sessionFile) {
  if (!existsSync(sessionFile)) return undefined;
  const session = { toolCalls: 0, reads: 0, files: new Set(), tellParent: 0, contexts: [], startedAt: undefined, reportedAt: undefined, endedAt: undefined, tokens: 0, cost: 0, split: Object.fromEntries(TOKEN_KINDS.map(kind => [kind, 0])) };
  for (const line of linesOf(sessionFile)) {
    const head = line.subarray(0, 300), result = head.includes('"role":"toolResult"');
    if (head.includes('"type":"compaction"')) continue;
    const entry = result ? undefined : parseJson(line.toString('utf8')), message = result ? { role: 'toolResult' } : entry?.message;
    if (!message) continue;
    const at = Date.parse(result ? /"timestamp":"([^"]+)"/.exec(head.toString('utf8'))?.[1] : entry.timestamp);
    session.startedAt ??= at;
    session.endedAt = at;
    if (message.role !== 'assistant') continue;
    if (message.stopReason === 'stop') session.reportedAt ??= at;
    const usage = message.usage;
    session.tokens += Number(usage?.totalTokens ?? 0);
    session.cost += Number(usage?.cost?.total ?? 0);
    for (const kind of TOKEN_KINDS) session.split[kind] += Number(usage?.[kind] ?? 0);
    if (usage) session.contexts.push(Number(usage.input ?? 0) + Number(usage.cacheRead ?? 0) + Number(usage.cacheWrite ?? 0));
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (part?.type !== 'toolCall') continue;
      session.toolCalls++;
      if (part.name === 'tell_parent') session.tellParent++;
      else if (part.name === 'read') {
        session.reads++;
        const path = part.arguments?.path;
        if (typeof path === 'string' && path) session.files.add(normalizePath(path));
      }
    }
  }
  return session;
}

function workerMetrics(profileDir, sinceMs, untilMs) {
  const runsDir = join(profileDir, 'runs');
  if (!existsSync(runsDir)) return UNAVAILABLE;
  const runs = [];
  for (const name of readdirSync(runsDir)) {
    if (!name.endsWith('.optchat.json')) continue;
    const run = readJson(join(runsDir, name));
    if (!run?.kind || !(run.started < untilMs && run.started >= sinceMs - REREAD_WINDOW_MS)) continue;
    runs.push({ project: run.project, started: run.started, inWindow: run.started >= sinceMs, session: run.sessionFile ? readSession(run.sessionFile) : undefined });
  }
  runs.sort((a, b) => a.started - b.started);
  const inWindow = runs.filter(r => r.inWindow);
  const read = inWindow.filter(r => r.session);
  const reReadsByProject = {};
  let reReads = 0;
  for (const run of read) {
    if (!run.project) continue;
    const earlier = runs.filter(e => e !== run && e.session && e.project === run.project && e.started < run.started && run.started - e.started <= REREAD_WINDOW_MS);
    for (const file of run.session.files) {
      if (!earlier.some(e => e.session.files.has(file))) continue;
      reReads++;
      reReadsByProject[run.project] = (reReadsByProject[run.project] ?? 0) + 1;
    }
  }
  const contexts = read.flatMap(r => r.session.contexts);
  return {
    contractWorkers: inWindow.length,
    sessionsMissing: inWindow.length - read.length,
    toolCalls: read.reduce((s, r) => s + r.session.toolCalls, 0),
    reads: read.reduce((s, r) => s + r.session.reads, 0),
    reReads,
    reReadsByProject,
    tellParent: read.reduce((s, r) => s + r.session.tellParent, 0),
    contextPerCall: contexts.length ? round(contexts.reduce((s, c) => s + c, 0) / contexts.length) : UNAVAILABLE,
    firstCallContextMedian: median(read.filter(r => r.session.contexts.length).map(r => r.session.contexts[0])),
  };
}

/** Our own evidence for choosing a worker's model: per kind, model and effort, the runs of the window, how many failed, were interrupted or were sent back after their first report, and what one costs. */
export function runStats(profileDir, sinceMs = 0, untilMs = Infinity) {
  const runsDir = join(profileDir, 'runs'), groups = new Map();
  for (const name of existsSync(runsDir) ? readdirSync(runsDir) : []) {
    if (!name.endsWith('.optchat.json')) continue;
    const run = readJson(join(runsDir, name));
    if (!run?.model || !(run.started >= sinceMs) || run.connected || run.state === 'running' || run.parked?.queued) continue;
    const session = run.sessionFile ? readSession(run.sessionFile) : undefined;
    const startedAt = session?.startedAt ?? run.started;
    if (!(startedAt >= sinceMs && startedAt < untilMs)) continue;
    const kind = run.kind ?? 'plain', model = run.model.slice(run.model.indexOf('/') + 1), effort = run.thinking;
    const key = `${kind} ${model} ${effort}`;
    const group = groups.get(key) ?? { kind, model, effort, runs: 0, failed: 0, interrupted: 0, followUp: 0, minutes: [], tokens: 0, cost: 0, priced: 0, split: Object.fromEntries(TOKEN_KINDS.map(token => [token, 0])) };
    groups.set(key, group);
    group.runs++;
    if (run.state === 'failed') group.failed++;
    if (run.state === 'interrupted') group.interrupted++;
    if (!session) continue;
    group.minutes.push(((session.reportedAt ?? session.endedAt) - startedAt) / 60_000);
    group.tokens += session.tokens;
    group.cost += session.cost;
    if (session.cost > 0) group.priced++;
    for (const token of TOKEN_KINDS) group.split[token] += session.split[token];
    if ((run.guidance ?? []).some(g => g.date > session.reportedAt && !AUTOMATIC.test(g.text))) group.followUp++;
  }
  const rows = [...groups.values()].map(({ minutes, tokens, cost, priced, split, ...g }) => {
    const measured = minutes.length, perRun = total => measured ? round(total / measured) : null;
    return { ...g, measured, medianMinutes: measured ? round(median(minutes), 1) : null, tokensPerRun: perRun(tokens),
      splitPerRun: measured ? Object.fromEntries(TOKEN_KINDS.map(token => [token, perRun(split[token])])) : null,
      costPerRun: priced ? round(cost / priced, 4) : null, priced, small: g.runs < SMALL_SAMPLE };
  }).sort((a, b) => a.kind.localeCompare(b.kind) || b.runs - a.runs || a.model.localeCompare(b.model) || a.effort.localeCompare(b.effort));
  return { since: new Date(sinceMs).toISOString(), until: new Date(Math.min(untilMs, Date.now())).toISOString(), smallSample: SMALL_SAMPLE, rows };
}

function runTable({ since, until, rows, smallSample }) {
  const head = ['kind', 'model', 'effort', 'runs', 'failed', 'interrupted', 'followUp', 'minutes', 'tokens/run', 'US$/run'];
  const cells = rows.map(r => [r.kind, r.model, r.effort, `${r.runs}${r.small ? '*' : ''}`, String(r.failed), String(r.interrupted), `${r.followUp}/${r.measured}`,
    String(r.medianMinutes ?? '-'), String(r.tokensPerRun ?? '-'), String(r.costPerRun ?? '-')]);
  const widths = head.map((title, i) => Math.max(title.length, ...cells.map(row => row[i].length)));
  const line = row => row.map((cell, i) => i < 3 ? cell.padEnd(widths[i]) : cell.padStart(widths[i])).join('  ');
  return [`Worker runs from ${since.slice(0, 10)} to ${until.slice(0, 10)}`, line(head), ...cells.map(line),
    `* fewer than ${smallSample} runs: too few to compare. followUp: sent back after the first report, of the runs with a transcript. US$: list price Pi recorded, "-" when it recorded none.`].join('\n');
}

function wakeMetrics(profileDir, sinceMs, untilMs, wakesFile) {
  const heartbeat = readJson(join(profileDir, 'heartbeat.json'));
  const extra = wakesFile ? readJson(resolve(profileDir, wakesFile)) : undefined;
  if (!heartbeat && !extra) return UNAVAILABLE;
  const byAt = new Map();
  for (const wake of [...(extra?.wakeLog ?? []), ...(heartbeat?.wakeLog ?? [])]) {
    if (typeof wake?.at === 'number' && wake.at >= sinceMs && wake.at < untilMs) byAt.set(wake.at, wake);
  }
  const wakes = [...byAt.values()];
  const done = wakes.filter(w => w.outcome === 'done');
  const errors = wakes.filter(w => w.outcome === 'error');
  const firstDay = Math.floor(sinceMs / DAY_MS) * DAY_MS;
  const days = Array.isArray(heartbeat?.daily)
    ? heartbeat.daily.filter(d => { const at = Date.parse(`${d.day}T00:00:00Z`); return at >= firstDay && at < untilMs; })
    : undefined;
  const sum = key => days.reduce((s, d) => s + Number(d[key] ?? 0), 0);
  return {
    total: wakes.length,
    done: done.length,
    empty: done.filter(w => !(w.commits?.length > 0)).length,
    errors: errors.length,
    quotaErrors: errors.filter(w => QUOTA_ERROR.test(String(w.reply ?? ''))).length,
    interrupted: wakes.filter(w => w.outcome === 'interrupted').length,
    daily: days ? { wakes: sum('wakes'), errors: sum('errors'), skippedQuota: sum('skippedQuota'), skippedIdle: sum('skippedIdle') } : UNAVAILABLE,
  };
}

function managerMetrics(profileDir, sinceMs, untilMs) {
  const mainDir = join(profileDir, 'main');
  if (!existsSync(mainDir)) return UNAVAILABLE;
  const metrics = { tells: 0, spawns: 0, workerMessages: 0 };
  for (const name of readdirSync(mainDir)) {
    const day = /^(\d{4}-\d\d-\d\d)\.jsonl$/.exec(name)?.[1];
    if (!day) continue;
    const dayStart = Date.parse(`${day}T00:00:00Z`);
    if (!(dayStart - DAY_MS < untilMs && dayStart + 2 * DAY_MS > sinceMs)) continue;
    for (const line of readLines(join(mainDir, name)) ?? []) {
      const entry = parseJson(line);
      const at = Date.parse(entry?.date);
      if (!(at >= sinceMs && at < untilMs)) continue;
      const text = String(entry.text ?? '');
      if (entry.kind === 'tool' && text.startsWith('tell ')) metrics.tells++;
      else if (entry.kind === 'tool' && text.startsWith('spawn ')) metrics.spawns++;
      else if (entry.kind === 'work' && text.includes('Message from subagent (still running)')) metrics.workerMessages++;
    }
  }
  return metrics;
}

export function crewMetrics(profileDir, sinceMs = 0, untilMs = Infinity, options = {}) {
  const usage = existsSync(join(profileDir, 'usage.jsonl')) ? ledgerLinesSince(profileDir, sinceMs) : undefined;
  return {
    ...(usage ? crewStats(usage, sinceMs, untilMs) : { opusMain: UNAVAILABLE, total: UNAVAILABLE, rows: UNAVAILABLE }),
    workers: workerMetrics(profileDir, sinceMs, untilMs),
    wakes: wakeMetrics(profileDir, sinceMs, untilMs, options.wakesFile),
    manager: managerMetrics(profileDir, sinceMs, untilMs),
  };
}


function flatten(value, prefix = '', out = {}) {
  if (typeof value === 'number' || value === UNAVAILABLE) out[prefix] = value;
  else if (Array.isArray(value)) {
    for (const item of value) if (item && typeof item.role === 'string') flatten({ ...item, role: undefined, model: undefined }, `${prefix}[${item.role} ${item.model}]`, out);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) if (child !== undefined) flatten(child, prefix ? `${prefix}.${key}` : key, out);
  }
  return out;
}

export function compareMetrics(current, baseline) {
  const now = flatten(current);
  const before = flatten(baseline);
  const rows = {};
  for (const key of new Set([...Object.keys(now), ...Object.keys(before)])) {
    const row = {};
    if (key in now) row.current = now[key];
    if (key in before) row.baseline = before[key];
    if (typeof row.current === 'number' && typeof row.baseline === 'number') row.delta = round(row.current - row.baseline, 4);
    rows[key.replace(/^\./, '')] = row;
  }
  return rows;
}

function parseArgs(argv) {
  const positional = [];
  const options = { metrics: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--metrics') options.metrics = true;
    else if (arg === '--runs') options.runs = true;
    else if (arg === '--json') options.runs = options.json = true;
    else if (arg === '--days') options.days = Number(argv[++i]);
    else if (arg === '--wakes') options.wakes = argv[++i];
    else if (arg === '--compare') options.compare = argv[++i];
    else positional.push(arg);
  }
  return { positional, options };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { positional, options } = parseArgs(process.argv.slice(2));
  if (process.argv.slice(2).some(a => a === '--help' || a === '-h')) { console.log(USAGE); process.exit(0); }
  const [profileDir, sinceArg, untilArg] = positional;
  if (!profileDir || (process.argv.includes('--wakes') && !options.wakes) || (process.argv.includes('--compare') && !options.compare)) { console.error(USAGE); process.exit(2); }
  const since = sinceArg ? Date.parse(sinceArg) : Date.now() - 7 * DAY_MS;
  const until = untilArg ? Date.parse(untilArg) : Infinity;
  if (options.runs) {
    const days = options.days ?? 14;
    if (!(days > 0)) { console.error(USAGE); process.exit(2); }
    const report = runStats(profileDir, sinceArg ? since : Date.now() - days * DAY_MS, until);
    console.log(options.json ? JSON.stringify(report) : runTable(report));
  } else if (options.metrics || options.compare) {
    const metrics = crewMetrics(profileDir, since, until, { wakesFile: options.wakes });
    if (!options.compare) console.log(JSON.stringify(metrics, null, 2));
    else {
      const baseline = readJson(resolve(options.compare));
      if (!baseline) { console.error(`cannot read baseline ${options.compare}`); process.exit(2); }
      const compare = compareMetrics(metrics, baseline);
      console.log(JSON.stringify(options.metrics ? { metrics, compare } : { compare }, null, 2));
    }
  } else {
    console.log(JSON.stringify(crewStats(ledgerLinesSince(profileDir, since), since, until), null, 2));
  }
}
