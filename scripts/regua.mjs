#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DAY_MS, dayOf, dayStart } from '../src/quota-economy.ts';
import { readQuotaHistory } from '../src/quota-history.ts';
import { loadEconomy } from '../src/quota-load.ts';
import { createRuler, rulerText } from '../src/ruler.ts';
import { aggregateCalls, updateUsageAggregate } from '../src/usage-aggregate.ts';
import { selectedProfile, selectedProfileDir } from './selected-profile.mjs';

const USAGE = 'usage: node --experimental-transform-types scripts/regua.mjs [--days N] [--since YYYY-MM-DD]  (read-only; N up to 20, default 14; the profile and the sessions come from OPTCHAT_HOME and PI_CODING_AGENT_DIR)';
let values;
try { ({ values } = parseArgs({ options: { days: { type: 'string', default: '14' }, since: { type: 'string' } } })); } catch (error) { console.error(`${error.message}. ${USAGE}`); process.exit(2); }
const days = Number(values.days), { since } = values;
if (!Number.isInteger(days) || days < 1 || days > 20 || since !== undefined && !/^\d{4}-\d\d-\d\d$/.test(since)) { console.error(USAGE); process.exit(2); }

const now = Date.now(), from = dayStart(now) - (days - 1) * DAY_MS, dir = selectedProfileDir();
const updated = await updateUsageAggregate({ dir, now, write: false }), economy = loadEconomy({ dir, now, ...updated && { aggregate: updated.aggregate } });
const account = economy.accounts.find(a => a.provider === economy.points?.provider);
const ruler = createRuler({ profile: selectedProfile(), account, calls: updated ? aggregateCalls(updated.aggregate) : [], history: readQuotaHistory(dir), from, now });

// external: V8 strings hold about 512 MB, less than a long session, so each line is decoded on its own.
function* events(file) {
  const bytes = readFileSync(file);
  for (let start = 0, end; start < bytes.length; start = end + 1) {
    end = bytes.indexOf(10, start);
    if (end < 0) end = bytes.length;
    try { yield JSON.parse(bytes.toString('utf8', start, end)); } catch { continue; }
  }
}
const root = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'sessions');
for (const name of readdirSync(root, { recursive: true }).filter(name => name.endsWith('.jsonl')).sort())
  if (statSync(join(root, name)).mtimeMs >= from) ruler.read(events(join(root, name)));
console.log(rulerText(ruler.days, dayOf(now), since));
if (account) console.log(`1 ponto = ${(account.tokensPerPoint / 1e6).toFixed(1)}M tokens de ${account.provider} (Haiku conta um quinto), pelo próprio histórico.`);
else console.log('Pontos não medidos: ainda não há histórico de cota com uso neste perfil.');
