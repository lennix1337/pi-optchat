#!/usr/bin/env node
import { cpSync, createReadStream, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { clarityOf, unclear } from '../src/clarity.ts';
import { registerRepeatBrake } from '../src/repeat-brake.ts';
import { SlackBridge } from '../src/slack-bridge.ts';
import { textContent } from '../src/transcript.ts';
import { selectedProfileDir } from './selected-profile.mjs';

const USAGE = `usage: npm run -s replay:chat -- [--session FILE] [--since ISO] [--until ISO] [--unclear]
Plays a recorded chat through the code of this checkout and prints what he would have read on Slack and when the brake would have fired.
Models and tools never run: their answers come from the recording, and Slack is a stub. To judge a change, run it in both checkouts and diff the outputs.
A run that began before --until is played to its end. The brake counts only failures with a recorded result: a call refused before it ran left none.
Not replayed: threads, cards, PR notices and what a changed prompt would make the model say.`;
const fail = message => { console.error(`${message}\n${USAGE}`); process.exit(2); };
let values;
try { ({ values } = parseArgs({ options: { session: { type: 'string' }, since: { type: 'string' }, until: { type: 'string' }, unclear: { type: 'boolean' }, help: { type: 'boolean' } } })); } catch (error) { fail(error.message); }
if (values.help) { console.log(USAGE); process.exit(0); }
const time = (name, missing) => { if (!values[name]) return missing; const at = Date.parse(values[name]); if (Number.isNaN(at)) fail(`--${name} is not a date`); return at; };
const since = time('since', 0), until = time('until', Infinity);

const newest = () => {
  const root = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'sessions');
  if (!existsSync(root)) return undefined;
  return readdirSync(root, { recursive: true }).filter(name => name.endsWith('.jsonl')).map(name => join(root, name)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
};
const file = values.session ?? newest();
if (!file || !existsSync(file)) fail('No session file');

const dir = mkdtempSync(join(tmpdir(), 'optchat-replay-')), profile = selectedProfileDir();
if (existsSync(join(profile, 'crew'))) for (const area of readdirSync(join(profile, 'crew'))) {
  const charter = join(profile, 'crew', area, 'charter.md');
  if (existsSync(charter)) cpSync(charter, join(dir, 'crew', area, 'charter.md'));
}

let now = 0, brakes = 0, open = false;
const day = [], clock = () => new Date(now).toLocaleTimeString('pt-BR');
const show = (where, text) => { if (now >= since && !values.unclear) console.log(`${clock()} ${where} ${text.replace(/\s*\n\s*/g, ' ⏎ ')}`); };
const owner = { dir, name: 'replay', bot: false };
const bridge = new SlackBridge({ sendUserMessage() {}, sendMessage() {} }, () => owner, {
  now: () => now, warn() {}, everyAnswer: () => true, schedule() {}, idle: () => true, restarting: () => false, failover: () => undefined, model: () => undefined,
  sent(channel, text) {
    if (now < since) return;
    const reasons = unclear(text);
    day.push({ at: now, channel, line: text, unclear: reasons });
    show(channel ? `#${channel}` : 'DM', `${reasons.length ? `[${reasons.join(', ')}] ` : ''}${text}`);
  },
  request: async (_owner, path) => path.startsWith('/v1/slack/inbox') ? { messages: [] } : { parts: 1, ts: `${Math.floor(now / 1000)}.000001`, channel: 'D1' },
});
const hooks = new Map();
registerRepeatBrake({ on: (name, run) => hooks.set(name, run), sendMessage: ({ content }) => { if (now >= since) brakes++; show('BRAKE', content); } });

const calls = new Map();
let run = [];
const seen = text => bridge.sawUserMessage(text);
const notice = text => {
  const ids = [...text.matchAll(/(?:^|\n\n)\[(shell )?([0-9a-f]{8}(?:-[0-9a-f-]{27})?)\] /g)].map(([, , id]) => id);
  bridge.reportedJobs(text, [{ text, runIds: ids.length && !text.startsWith('[shell ') ? ids : [] }]);
  bridge.sawReportNotice(text);
};
const end = async () => { if (run.length) await bridge.runEnded(run); run = []; };
const play = {
  user: message => { run.push(message); seen(textContent(message.content, false)); },
  assistant: message => {
    run.push(message);
    for (const part of Array.isArray(message.content) ? message.content : []) if (part.type === 'toolCall') { calls.set(part.id, part); bridge.toolStarted(part.name, part.arguments, part.id); }
    bridge.assistantSaid(message);
  },
  toolResult: async message => {
    const { toolCallId, toolName, content, details, isError } = message, asked = calls.get(toolCallId)?.arguments;
    run.push(message); calls.delete(toolCallId);
    hooks.get('tool_execution_end')({ toolCallId, toolName, isError, result: { content, details } });
    bridge.toolEnded(toolName, textContent(content, false), details, toolCallId);
    if (toolName === 'slack_send' && !isError && asked?.text) await bridge.report(asked.text, asked.channel, asked.topic, [], asked.choices);
  },
};
try {
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const at = Date.parse(entry.timestamp);
    if (at > until && !open) break;
    if (at) now = at;
    if (entry.type === 'custom' && entry.customType === 'optchat.run') {
      if (entry.data?.state === 'start') { open = true; hooks.get('agent_start')(); bridge.runStarted(); } else { open = false; await end(); }
    } else if (entry.type === 'custom_message') {
      const text = textContent(entry.content, false);
      if (entry.customType === 'optchat-report') notice(text); else if (entry.customType === 'gitwatch') seen(text);
    } else if (entry.type === 'message') await play[entry.message.role]?.(entry.message);
  }
  await new Promise(resolve => setImmediate(resolve));
  const { sent, clear, score, marked } = clarityOf(day);
  if (values.unclear) for (const { line, reasons } of marked) console.log(`${reasons.join(', ')} | ${line.replace(/\s*\n\s*/g, ' ⏎ ').slice(0, 300)}`);
  console.log(`\n${sent} messages, ${clear} clear (${score ?? '-'}%), ${marked.length ? 'list them with --unclear' : 'none unclear'}; brake fired ${brakes}x`);
} finally { bridge.stop(); rmSync(dir, { recursive: true, force: true }); }
