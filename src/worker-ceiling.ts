import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model } from '@earendil-works/pi-ai';
import { accountGroup } from './account.ts';
import { familyOf } from './model-family.ts';
import { THINKING } from './profiles.ts';
import type { ModelChoice } from './compactor.ts';

/** `workerCeiling` of a profile: the highest effort a worker of each model family may run at; a family left out may not run a worker. A model of no family
 * goes by its provider (`commandcode`). */
export type WorkerCeiling = Record<string, ModelChoice['thinking']>;

const rank = (level: ModelChoice['thinking']) => THINKING.indexOf(level);

/** The effort a worker runs `model` at: as asked, or lowered to its family's limit (`lowered` is then what was asked); throws for a model the ceiling does not allow. */
export function underCeiling(ceiling: WorkerCeiling | undefined, model: Model<Api>, asked: ModelChoice['thinking']): { thinking: ModelChoice['thinking']; lowered?: ModelChoice['thinking'] } {
  if (!ceiling) return { thinking: asked };
  const owner = familyOf(model.id) ?? accountGroup(model.provider), limit = Object.hasOwn(ceiling, owner) ? ceiling[owner] : undefined;
  const within = (level: ModelChoice['thinking']) => limit !== undefined && rank(level) <= rank(limit);
  const clamped = limit === undefined ? undefined : clampThinkingLevel(model, within(asked) ? asked : limit);
  const thinking = clamped !== undefined && within(clamped) ? clamped : getSupportedThinkingLevels(model).findLast(within);
  if (thinking === undefined) throw new Error(`workerCeiling does not allow ${model.provider}/${model.id} for a worker. Allowed: ${Object.entries(ceiling).map(([name, level]) => `${name} up to ${level}`).join(', ') || 'none'}. Nothing was started.`);
  return { thinking, ...within(asked) ? {} : { lowered: asked } };
}
