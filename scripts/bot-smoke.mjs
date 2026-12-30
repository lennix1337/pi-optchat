import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export async function smokeBot(launch, { waitMs = 20_000, spawnChild = spawn } = {}) {
  const child = spawnChild(process.execPath, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const began = Date.now();
  const titles = [];
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-400); });
  const result = await new Promise(resolve => {
    const finish = value => { clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), waitMs);
    child.once('error', error => finish({ ok: false, reason: `spawn: ${error.message}` }));
    child.once('close', code => finish({ ok: false, reason: `exited ${code}` }));
    createInterface({ input: child.stdout }).on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event?.method === 'setTitle') titles.push(String(event.title));
      if (event?.method === 'notify' && /OptChat v/.test(String(event.message))) finish({ ok: true, title: titles[0] ?? null, banner: String(event.message).split('\n')[0] });
    });
  });
  child.kill('SIGTERM');
  return { ...result, ms: Date.now() - began, ...(result.ok || !stderr ? {} : { stderr: stderr.trim() }) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const invalidWait = () => {
    console.error('bot-smoke.mjs: --wait must be a positive number of ms');
    process.exit(2);
  };
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, options: { profile: { type: 'string' }, wait: { type: 'string' } } });
  } catch (error) {
    if (error.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && error.message.startsWith("Option '--wait")) invalidWait();
    throw error;
  }
  const { values, positionals } = parsed;
  const [id] = positionals;
  if (!id) { console.error('usage: bot-smoke.mjs <bot-id> [--profile COORDINATOR_ID] [--wait MS]'); process.exit(2); }
  const waitMs = values.wait === undefined ? undefined : Number(values.wait);
  if (waitMs !== undefined && (!Number.isInteger(waitMs) || waitMs <= 0)) invalidWait();
  const home = process.env.OPTCHAT_HOME || join(homedir(), '.optchat');
  const coordinator = values.profile ?? process.env.OPTCHAT_PROFILE ?? 'default';
  const configPath = join(home, 'profiles', coordinator, 'config.json');
  let bots;
  try {
    bots = JSON.parse(readFileSync(configPath, 'utf8'))?.bots ?? {};
  } catch (error) {
    const reason = error instanceof SyntaxError ? 'invalid JSON in' : 'could not read';
    console.log(JSON.stringify({ bot: id, ok: false, reason: `${reason} ${configPath}` }));
    process.exit(1);
  }
  if (!bots[id]) { console.log(JSON.stringify({ bot: id, ok: false, reason: `no bot "${id}" in ${configPath}`, known: Object.keys(bots) })); process.exit(1); }
  const { program, programEnv } = await import('../assistant/src/ops/service.ts');
  const shown = spawnSync(program(), ['--show-bot', coordinator, id], { encoding: 'utf8', env: { ...process.env, ...programEnv() } });
  if (shown.status !== 0) { console.log(JSON.stringify({ bot: id, ok: false, reason: shown.stderr.trim() })); process.exit(1); }
  const launch = JSON.parse(shown.stdout);
  mkdirSync(join(launch.cwd, 'sessions'), { recursive: true, mode: 0o700 });
  const outcome = await smokeBot(launch, { waitMs });
  console.log(JSON.stringify({ bot: id, ...outcome }));
  process.exit(outcome.ok ? 0 : 1);
}
