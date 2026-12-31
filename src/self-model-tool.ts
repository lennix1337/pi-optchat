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
  model: Type.String({ minLength: 1, description: 'A family (e.g. "opus": its newest version), provider/id, an id, or a unique part of one.' }),
  thinking: Type.Optional(Type.String({ description: 'Thinking level for the new model; omitted keeps the current one.' })),
}, { additionalProperties: false });

/** Switches this session's own model on the same account; another account stays with the operator's `modelo` command, which asks him. */
export function selfModelTool<C>(host: (ctx: C) => SelfModelHost) {
  return {
    name: 'set_model', label: 'Set own model', exposure: 'deferred' as const,
    description: 'Switch the model this session runs on, on the same account, when the operator asks for it. The new model answers from the next request on. Another account is refused: the operator switches it with `modelo <name>` in Slack.',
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
