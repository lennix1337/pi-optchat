import { Type } from 'typebox';
import { resolveModel, type ModelRef } from './remote-commands.ts';
import { result } from './tools.ts';

export interface SelfModelHost {
  models(): readonly ModelRef[];
  current(): string | undefined;
  select(model: ModelRef): Promise<boolean>;
  thinkingLevels(model: ModelRef): readonly string[];
  setThinking(level: string): string;
}

const parameters = Type.Object({
  model: Type.String({ minLength: 1, description: 'provider/id, id, or unique substring.' }),
  thinking: Type.Optional(Type.String({ description: 'Thinking level; omit to keep current.' })),
}, { additionalProperties: false });

/** Switches this session's own model on the same account; another account stays with the operator's `modelo` command, which asks him. */
export function selfModelTool<C>(host: (ctx: C) => SelfModelHost) {
  return {
    name: 'set_model', label: 'Set own model', exposure: 'deferred' as const,
    description: 'Switch this session model on the same account when asked (takes effect next request). Other accounts are refused; operator uses `modelo <name>` in Slack.',
    parameters,
    async execute(_id: string, args: { model: string; thinking?: string }, _signal: AbortSignal | undefined, _update: unknown, ctx: C) {
      const h = host(ctx), current = h.current();
      const found = resolveModel(args.model, h.models(), current);
      if (typeof found === 'string') throw new Error(found);
      const name = `${found.provider}/${found.id}`;
      const account = current?.split('/')[0];
      if (account !== found.provider) throw new Error(`${name} is on another account (${found.provider}, now ${account ?? 'none'}); the operator switches accounts with \`modelo ${name}\` in Slack.`);
      const levels = h.thinkingLevels(found);
      if (args.thinking !== undefined && !levels.includes(args.thinking)) throw new Error(`${name} does not accept thinking "${args.thinking}"; it takes: ${levels.join(', ')}. Nothing changed.`);
      if (name !== current && !await h.select(found)) throw new Error(`Pi refused ${name} (no valid credential?); still on ${current ?? 'none'}.`);
      const level = args.thinking !== undefined ? ` · thinking ${h.setThinking(args.thinking)}` : '';
      return result(name === current ? `Already on ${name}${level}.` : `Model switched to ${name}${level}; it answers from the next request.`);
    },
  };
}
