import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runToolCall, type AgentTool } from '@earendil-works/pi-agent-core';
import { validateToolArguments } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { emptyUsage } from '../src/usage.ts';
import { childToolSchemas } from '../src/child-resources.ts';
import { registerReapingBash } from '../src/shell-reaper.ts';
import { createBashToolDefinition } from '@earendil-works/pi-coding-agent';


function registeredTools() {
  const tools = new Map<string, ToolDefinition>();
  optchat({ on() {}, events: { on: () => () => {} }, registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    registerFlag() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {} } as unknown as ExtensionAPI);
  return tools;
}
const validInputs: Record<string, Record<string, unknown>> = {
  zoom: { id: 0 }, date: { id: 0 }, search: { text: 'fixture' }, output_read: { ref: 'a'.repeat(64) }, read_many: { files: [{ path: 'a.ts', offset: 1, limit: 5 }] },
  shell_start: { command: 'not executed', timeout: 1, notify: 'none' }, shell_status: {}, shell_stop: { id: 'fixture' },
  operation_state: {}, operational_state: {}, context_metrics: {}, machine: { view: 'top', window: 60 }, heap_report: { gc: true, snapshot: false }, spawn: { tasks: [{ task: 'not launched', cwd: '.' }] },
  tell: { id: 'fixture', message: 'not sent' }, retarget: { id: 'fixture', message: 'not sent', model: 'provider/model' }, catchup_report: {}, self_reload: { checkpoint: 'Verified fixture; next inspect receipt.' },
  slack_send: { text: 'not sent' }, tool_inventory: {}, skills_on_disk: { name: 'fixture' }, commitments: { action: 'list' },
  crew: { action: 'read', project: 'harness', part: 'memory' }, predictions: { day: '2026-11-16', text: 'fixture', status: 'predicted', evidence: 'recurring' },
  ideas: { action: 'list' }, set_model: { model: 'provider/model', thinking: 'high' },
};
test('spawn accepts a worker kind and a project specialist', () => {
  const args = { tasks: [{ task: 'not launched', cwd: '.', kind: 'code', project: 'dentai' }] };
  assert.deepEqual(validate(tools.get('spawn')!, args), args);
  const created = { tasks: [{ task: 'not launched', kind: 'code', project: 'lolidle-save-editor' }] };
  assert.deepEqual(validate(tools.get('spawn')!, created), created, 'a project outside the known four is a new specialist');
  const paired = { tasks: [{ task: 'not launched', kind: 'plan', project: 'harness', peer: 'abcd1234' }] };
  assert.deepEqual(validate(tools.get('spawn')!, paired), paired, 'a reviewer names its author with peer');
  assert.match(JSON.stringify(tools.get('spawn')!.parameters), /tell_peer/, 'the schema documents the pairing');
  assert.throws(() => validate({ name: 'tell_peer', parameters: childToolSchemas.peer }, { message: 'x', id: 'abcd1234' }), /id/, 'tell_peer names no recipient: only its own peer');
  const explicit = { tasks: [{ task: 'not launched', kind: 'code', model: 'anthropic-account-2/claude-sonnet-5-5' }] };
  assert.deepEqual(validate(tools.get('spawn')!, explicit), explicit, 'a task may carry an explicit provider/model');
  assert.match(JSON.stringify(tools.get('spawn')!.parameters), /Explicit model as provider\/model/, 'the schema documents it');
  const mcpOpt = { tasks: [{ task: 'not launched', kind: 'plan', mcp: true }, { task: 'not launched', kind: 'code', mcp: false }] };
  assert.deepEqual(validate(tools.get('spawn')!, mcpOpt), mcpOpt, 'a task may opt in/out of external MCP servers');
  const crewCall = { action: 'read', project: 'lolidle-save-editor', part: 'proposals' };
  assert.deepEqual(validate(tools.get('crew')!, crewCall), crewCall);
  const linked = { action: 'add', text: 'fixture', source: 'latest', links: { prs: ['o/r#1'], runs: ['abcd1234'], reload: true, next: 'verify' } };
  assert.deepEqual(validate(tools.get('commitments')!, linked), linked, 'commitments accept event links');
  assert.throws(() => validate(tools.get('commitments')!, { action: 'update', id: 'c_abcdef', links: { prs: ['o/r#1'], status: 'done' } }), /status/, 'a link cannot close an item');
  const acceptCall = { action: 'accept', run: 'abcd1234', title: 'feat: x', text: 'Problema, mudança, evidência.' };
  assert.deepEqual(validate(tools.get('crew')!, acceptCall), acceptCall, 'accept takes the run, the PR title and its description');
  const editCall = { action: 'edit', project: 'harness', part: 'memory', edits: [{ oldText: 'old line', newText: '' }, { oldText: 'x', newText: 'y' }], append: '- new line' };
  assert.deepEqual(validate(tools.get('crew')!, editCall), editCall, 'edit takes replacements and an optional appended line');
  assert.throws(() => validate(tools.get('crew')!, { ...editCall, edits: [{ oldText: 'x' }] }), /newText/, 'a replacement names both texts');
  const auditCall = { action: 'audit', project: 'harness' };
  assert.deepEqual(validate(tools.get('crew')!, auditCall), auditCall);
  for (const call of [{ action: 'view', project: 'harness' }, { action: 'zoom', project: 'harness', id: 0, n: 2, findText: 'fixture' }]) {
    assert.deepEqual(validate(tools.get('crew')!, call), call);
    assert.throws(() => validate(tools.get('crew')!, { ...call, misspelled_option: true }), /misspelled_option/);
  }
  assert.throws(() => validate(tools.get('crew')!, { action: 'zoom', project: 'harness', id: -1 }), /id/);
});


const nativeOverrides = ['bash'];
const nativeExtras: Record<string, string[]> = { bash: ['full_output'] };
const tools = registeredTools();
test('the registered tool set is completely covered by strict input cases', () => {
  assert.deepEqual([...tools.keys()].sort(), [...Object.keys(validInputs), ...nativeOverrides].sort());
});
test('a re-registered native tool keeps Pi\'s own input schema', () => {
  const pi = createBashToolDefinition(process.cwd()).parameters as { properties: Record<string, unknown>; required?: string[] };
  for (const name of nativeOverrides) {
    const ours = tools.get(name)!.parameters as typeof pi;
    const extras = nativeExtras[name] ?? [];
    assert.deepEqual(Object.keys(ours.properties).filter(key => !(key in pi.properties)), extras);
    for (const key of Object.keys(pi.properties)) assert.deepEqual(ours.properties[key], pi.properties[key]);
    assert.deepEqual(ours.required ?? [], pi.required ?? []);
    assert.deepEqual({ ...ours, properties: undefined }, { ...pi, properties: undefined });
  }
});
const validate = (tool: Pick<ToolDefinition, 'name' | 'parameters'>, args: Record<string, unknown>) => validateToolArguments(tool as never,
  { type: 'toolCall', id: 'fixture', name: tool.name, arguments: args as never });

for (const [name, args] of Object.entries(validInputs)) test(`${name}: native registration rejects extra keys without changing documented inputs`, () => {
  const tool = tools.get(name)!;
  assert.ok(tool, `${name} must be registered`);
  assert.deepEqual(validate(tool, args), args);
  assert.throws(() => validate(tool, { ...args, misspelled_option: true }), /misspelled_option/);
});

test('spawn rejects a misspelled per-task directory instead of silently using the parent cwd', () => {
  assert.throws(() => validate(tools.get('spawn')!, { tasks: [{ task: 'not launched', cwdd: '.' }] }), /cwdd/);
});

test('parent and child delegation share strict schemas, including nested task directories', () => {
  assert.strictEqual(tools.get('spawn')!.parameters, childToolSchemas.spawn);
  assert.strictEqual(tools.get('tell')!.parameters, childToolSchemas.tell);
  for (const [name, parameters, args] of [
    ['spawn', childToolSchemas.spawn, validInputs.spawn],
    ['tell', childToolSchemas.tell, validInputs.tell],
    ['tell_parent', childToolSchemas.parent, { message: 'not sent' }],
    ['tell_peer', childToolSchemas.peer, { message: 'not sent' }],
    ['spawn', childToolSchemas.spawn, { tasks: [{ task: 'not launched', kind: 'plan', project: 'harness', peer: 'abcd1234' }] }],
    ['specialist_memory', childToolSchemas.specialistMemory, { id: 0, n: 2, findText: 'fixture', offset: 0, limit: 100 }],
    ['specialist_memory', childToolSchemas.specialistMemory, { run: 'abcd1234', offset: 0 }],
  ] as const) {
    const tool = { name, parameters };
    assert.deepEqual(validate(tool, args), args);
    assert.throws(() => validate(tool, { ...args, misspelled_option: true }), /misspelled_option/);
  }
  assert.throws(() => validate({ name: 'spawn', parameters: childToolSchemas.spawn },
    { tasks: [{ task: 'not launched', cwdd: '.' }] }), /cwdd/);
  assert.throws(() => validate({ name: 'specialist_memory', parameters: childToolSchemas.specialistMemory }, { project: 'dentai' }), /project/,
    'a worker cannot name another project');
});

test('native dispatch rejects a misspelled timeout before a shell body can run', async () => {
  let executions = 0;
  const tool = { ...tools.get('shell_start')!, execute: async () => { executions++; return { content: [{ type: 'text' as const, text: 'stubbed execution' }] }; } } as unknown as AgentTool;
  const assistantMessage = { role: 'assistant' as const, content: [], api: 'openai-completions', provider: 'fixture', model: 'fixture', usage: emptyUsage(), stopReason: 'stop' as const, timestamp: 1 };
  const dispatch = (args: Record<string, unknown>) => runToolCall({ type: 'toolCall', id: 'dispatch', name: tool.name, arguments: args as never },
    { tools: [tool], assistantMessage, context: { messages: [], tools: [tool] } });
  const rejected = await dispatch({ command: 'not executed', timeot: 1 });
  assert.equal(rejected.isError, true);
  assert.equal(executions, 0, 'validation must precede side effects');
  assert.match(JSON.stringify(rejected.result.content), /timeot/);
  const accepted = await dispatch({ command: 'not executed', timeout: 1 });
  assert.equal(accepted.isError, false);
  assert.equal(executions, 1, 'valid input reaches only the in-memory stub');
});

test('native bash dispatch treats the literal "null" as absent without accepting other unknown values', async () => {
  const calls: { command: string; timeout?: number }[] = [];
  let definition!: ToolDefinition;
  registerReapingBash({ registerTool: (tool: ToolDefinition) => { definition = tool; }, on() {} } as unknown as ExtensionAPI,
    args => {
      calls.push(args);
      return Promise.resolve({ content: [{ type: 'text', text: 'stubbed execution' }] });
    });
  const tool = { ...definition, execute: (id, args, signal, onUpdate) => definition.execute(id, args, signal, onUpdate, { cwd: process.cwd() } as never) } as AgentTool;
  const assistantMessage = { role: 'assistant' as const, content: [], api: 'openai-completions', provider: 'fixture', model: 'fixture', usage: emptyUsage(), stopReason: 'stop' as const, timestamp: 1 };
  const command = 'git status --short';
  const dispatch = (args: Record<string, unknown>) => runToolCall({ type: 'toolCall', id: 'dispatch', name: tool.name, arguments: { command, ...args } as never },
    { tools: [tool], assistantMessage, context: { messages: [], tools: [tool] } });

  assert.equal((await dispatch({})).isError, false);
  assert.equal((await dispatch({ full_output: 'null' })).isError, false);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  calls.length = 0;
  assert.equal((await dispatch({ full_output: true })).isError, false);
  assert.deepEqual(calls.splice(0), [{ command }]);
  for (const args of [{ full_output: 'NULL' }, { full_output: 'true' }, { full_output: 1 }, { full_output: {} }]) {
    assert.equal((await dispatch(args)).isError, true, JSON.stringify(args));
    assert.equal(calls.length, 0, 'validation must precede execution');
  }
});
