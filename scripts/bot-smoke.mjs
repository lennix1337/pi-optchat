import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { profile: { type: 'string' }, wait: { type: 'string' } } });
  const [id] = positionals;
  if (!id) { console.error('usage: bot-smoke.mjs <bot-id> [--profile COORDINATOR_ID] [--wait MS]'); process.exit(2); }
  const home = process.env.OPTCHAT_HOME || join(homedir(), '.optchat');
  const coordinator = join(home, 'profiles', values.profile ?? process.env.OPTCHAT_PROFILE ?? 'default');
  const bots = JSON.parse(readFileSync(join(coordinator, 'config.json'), 'utf8')).bots ?? {};
  if (!bots[id]) { console.log(JSON.stringify({ bot: id, ok: false, reason: `no bot "${id}" in ${join(coordinator, 'config.json')}`, known: Object.keys(bots) })); process.exit(1); }
  const { botLaunch } = await import('../assistant/src/channels/slack-bots.ts');
  const launch = botLaunch(coordinator, id, bots[id], { endpoint: 'http://127.0.0.1:1', token: 'smoke' });
  const outcome = await smokeBot(launch, values.wait ? { waitMs: Number(values.wait) } : {});
  console.log(JSON.stringify({ bot: id, ...outcome }));
  process.exit(outcome.ok ? 0 : 1);
}
