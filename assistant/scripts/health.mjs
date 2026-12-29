#!/usr/bin/env node

import { cli } from './cli.mjs';
import { readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { serviceDoctor, serviceHealth } from '../src/ops/service.ts';

const usage = `Usage: node assistant/scripts/health.mjs [--config <absolute-path>] [--probe] [--doctor]
Without --config it reads the only ~/.optchat-assistant/<profile>/server.json (refuses when there are several).
Default mode is fast and local-only (no external network calls).
  --probe   Also query GET /v1/health/channels?probe=1 (Slack) and run read-only WhatsApp wacli checks.
  --doctor  Run strictly read-only diagnostics (config privacy, schema, record/lock, port, channels) with fix commands.
Exit 0 = healthy (or degraded on --probe; --doctor exits 0 after emitting all findings).`;
cli(usage, { config: { type: 'string', path: true }, probe: { type: 'boolean' }, doctor: { type: 'boolean' } }, async values => {
  const configPath = values.config ?? soleConfig();
  if (values.doctor) {
    const report = await serviceDoctor({ configPath });
    return { ...report, exitCode: 0 };
  }
  const report = await serviceHealth({ configPath, probe: values.probe === true });
  const exitCode = report.state === 'healthy' || (values.probe === true && report.state === 'degraded') ? 0 : 1;
  return { ...report, exitCode };
});

function soleConfig() {
  const root = join(homedir(), '.optchat-assistant');
  const found = existsSync(root) ? readdirSync(root).map(name => join(root, name, 'server.json')).filter(existsSync) : [];
  if (found.length !== 1) throw new Error(found.length ? 'config_ambiguous' : 'config_missing');
  return found[0];
}
