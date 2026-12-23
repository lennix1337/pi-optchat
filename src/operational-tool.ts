import { join } from 'node:path';
import { Type } from 'typebox';
import type { Memory } from './memory.ts';
import { latestOperatorMessage } from './operator-words.ts';
import { inForce, type OperationalUpdate, OperationalUpdateSchema, readOperationalState, updateOperationalState } from './operational-state.ts';
import { FROM_SLACK } from './message-kind.ts';
import { beforeQuotes, withoutBridgeNotes } from './slack-policy.ts';
import { result } from './tools.ts';



const MIN_FRAGMENT_CHARS = 12;
const fragment = (part: string, whole: string) => part.length >= MIN_FRAGMENT_CHARS && whole.includes(part);

function checkSource(memory: Memory, update: OperationalUpdate): OperationalUpdate {
  const latest = latestOperatorMessage(memory.root, i => memory.isHidden(i));
  if (update.sourceMessageId === 'latest') {
    if (!latest) throw new Error('sourceMessageId "latest": no operator message yet in this profile');
    update = { ...update, sourceMessageId: String(latest.i) };
  }
  const source = /^(0|[1-9]\d*)$/.test(update.sourceMessageId) ? memory.root[Number(update.sourceMessageId)] : undefined;
  if (!source || memory.isHidden(source.i)) throw new Error(`sourceMessageId must reference a visible original message in this profile, or be "latest"${latest ? ` (the latest operator message is ${latest.i})` : ''}`);
  if (source.kind !== 'user' || source.origin)
    throw new Error('Authorization/constraint records require a direct non-imported user source; historical records grant no permission');

  const said = withoutBridgeNotes(source.text);
  const quoted = withoutTagCaseAndSpacing(update.text), his = withoutTagCaseAndSpacing(beforeQuotes(said));
  if (!his || quoted !== his && !fragment(his, quoted) && !fragment(quoted, his))
    throw new Error(`Authorization/constraint text must quote message ${source.i}, which reads ${JSON.stringify(said.slice(0, 200))}. Cite the message where he said it.`);
  return { ...update, text: said };
}


const withoutTagCaseAndSpacing = (text: string) => text.replace(FROM_SLACK, '').replace(/\s+/g, ' ').trim().toLowerCase();


function recordReply(file: string, update: OperationalUpdate) {

  const before = readOperationalState(file).entries.at(-1)?.id, next = updateOperationalState(file, update);
  const recorded = next.entries.at(-1)?.id !== before ? next.entries.at(-1) : undefined;
  return JSON.stringify({ recorded: recorded ?? 'already recorded (identical entry exists)', entries: next.entries.length });
}

export function operationalStateTool(current: () => { dir: string; memory: Memory }, flush: () => void) {
  return {
    name: 'operational_state', label: 'Operational state', exposure: 'deferred' as const,
    description: 'Record what the operator allowed (authorization) or forbade (constraint), in his words; with no update, what is in force now. Goals and rules go to mission.md, open work to commitments. sourceMessageId: an original memory message ID or "latest" (his last message). The text must quote the entire non-imported user source exactly; this tool never grants permission. Supersede outdated entries. An authorization may carry a grant (scope: repo root or path glob; until: ISO time or done) covering only what the quoted words say; a newer overlapping grant for the same action replaces it.',
    parameters: Type.Object({ update: Type.Optional(OperationalUpdateSchema) }, { additionalProperties: false }),
    async execute(_id: string, args: { update?: OperationalUpdate }) {
      const { dir, memory } = current(), file = join(dir, 'operational-state.json');
      if (!args.update) return result(JSON.stringify({ inForce: inForce(readOperationalState(file)) }));
      flush();
      return result(recordReply(file, checkSource(memory, args.update)));
    },
  };
}
