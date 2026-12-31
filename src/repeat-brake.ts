import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { textContent } from './transcript.ts';

const BRAKE_TYPE = 'optchat-brake';
const BRAKE_AT = 3;

function errorKey(tool: string, text: string): string | undefined {
  const said = text.replace(/\s*Command exited with code \d+\s*$/, '').replace(/^\(no output\)$/, '').trim();
  const plain = said.slice(0, 400).replace(/\b[\w:-]*\d[\w:-]*\b/g, word => /^[45]\d\d$/.test(word) ? word : '#').replace(/\s+/g, ' ').trim();
  return /\p{L}/u.test(plain) ? `${tool} ${plain}` : undefined;
}

const brakeText = (tool: string, error: string) => `[OptChat brake] \`${tool}\` has now failed ${BRAKE_AT} times in this run with the same error, even where the calls differ: "${error.replace(/\s+/g, ' ').trim().slice(0, 200)}". Another variation will fail the same way. Find what produces this error first, take a different route to the goal, or say in one line what only the operator can supply. Machine notice, not the operator's words.`;

/**
 * Wakes the agent once per run and error when the same error came back `BRAKE_AT` times. It counts ended calls, not results:
 * a call another extension refused has no `tool_result`, and refusals are most of what repeats.
 */
export function registerRepeatBrake(pi: Pick<ExtensionAPI, 'on' | 'sendMessage'>) {
  const errors = new Map<string, number>();
  pi.on('agent_start', () => { errors.clear(); });
  pi.on('tool_execution_end', event => {
    if (!event.isError) return;
    const text = textContent(event.result?.content, false), key = errorKey(event.toolName, text);
    if (!key) return;
    const count = (errors.get(key) ?? 0) + 1;
    errors.set(key, count);
    if (count === BRAKE_AT) pi.sendMessage({ customType: BRAKE_TYPE, content: brakeText(event.toolName, text), display: true }, { deliverAs: 'steer' });
  });
}
