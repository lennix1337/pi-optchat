import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMcpExtension } from '@earendil-works/pi-coding-agent';
import { piMcpConfigLoader } from '../src/bot-mcp.ts';

test('the installed Pi still ships the MCP pieces the bot allowlist builds on', async () => {
  assert.equal(typeof createMcpExtension, 'function');
  const load = await piMcpConfigLoader();
  assert.equal(typeof load, 'function');
});
