import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';

const DEFERRED_SPECIALIZED_TOOLS = ['slack_send', 'operational_state', 'retarget'] as const;
const CORE_EAGER_TOOLS = ['zoom', 'date', 'commitments', 'spawn', 'tell', 'shell_start', 'shell_status', 'shell_stop', 'read_many', 'output_read', 'self_reload'] as const;

test('performance diagnostics and specialized tools stay out of default tool schemas and are available on demand', () => {
  const tools = new Map<string, ToolDefinition>();
  optchat({ on() {}, events: { on: () => () => {} }, registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    registerFlag() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {} } as unknown as ExtensionAPI);
  for (const name of ['context_metrics', ...DEFERRED_SPECIALIZED_TOOLS]) {
    const tool = tools.get(name);
    assert.ok(tool, `${name} remains registered for optional use`);
    assert.equal(tool.defaultActive, false, `${name} must stay out of default active tools`);
    assert.equal(tool.exposure, 'deferred', `tool search should discover ${name} only when requested`);
  }
  for (const name of CORE_EAGER_TOOLS) {
    const tool = tools.get(name);
    assert.ok(tool, `core tool ${name} remains registered`);
    assert.notEqual(tool.defaultActive, false, `core tool ${name} must remain active by default`);
    assert.notEqual(tool.exposure, 'deferred', `core tool ${name} must remain eager`);
  }
});
