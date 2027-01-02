import { Type } from 'typebox';
import { chooseModel, type ModelRef } from './remote-commands.ts';
import { result } from './tools.ts';

export interface SelfModelHost {
  models(): readonly ModelRef[];
  current(): string | undefined;
  /** The cached quota state, which picks the account when the name does not. */
  quota(): unknown;
  select(model: ModelRef): Promise<boolean>;
  thinkingLevels(model: ModelRef): readonly string[];
  setThinking(level: string): string;
}

const parameters = Type.Object({
  model: Type.String({ minLength: 1, description: 'A family (e.g. "opus": its newest version), provider/id, an id, or a unique part of one.' }),
  thinking: Type.Optional(Type.String({ description: 'Thinking level for the new model; omitted keeps the current one.' })),
}, { additionalProperties: false });

export function selfModelTool<C>(host: (ctx: C) => SelfModelHost) {
  return {
    name: 'set_model', label: 'Set own model', exposure: 'deferred' as const,
    description: 'Switch the model this session runs on, when the operator asks for it. The new model answers from the next request on. A name without a provider runs on the account of that model with the most quota left now.',
    parameters,
    async execute(_id: string, args: { model: string; thinking?: string }, _signal: AbortSignal | undefined, _update: unknown, ctx: C) {
      const h = host(ctx), current = h.current();
      const found = chooseModel(args.model, h.models(), current, h.quota(), Date.now());
      if (typeof found === 'string') throw new Error(found);
      const name = `${found.provider}/${found.id}`;
      const levels = h.thinkingLevels(found);
      if (args.thinking !== undefined && !levels.includes(args.thinking)) throw new Error(`${name} does not accept thinking "${args.thinking}"; it takes: ${levels.join(', ')}. Nothing changed.`);
      if (name !== current && !await h.select(found)) throw new Error(`Pi refused ${name} (no valid credential?); still on ${current ?? 'none'}.`);
      const level = args.thinking !== undefined ? ` · thinking ${h.setThinking(args.thinking)}` : '';
      return result(name === current ? `Already on ${name}${level}.` : `Model switched to ${name}${level}; it answers from the next request.`);
    },
  };
}
