import type { ModelRegistry } from '@earendil-works/pi-coding-agent';

/** A family name stands for its newest version, so no configuration has to name one. */
const FAMILY = /^(?:sonnet|opus|haiku|fable|terra|luna|sol|astra)$/;
export const isFamily = (name: string) => FAMILY.test(name);
// Anthropic writes `claude-<family>-<major>[-<minor>]`, OpenAI `gpt-<major>[.<minor>]-<family>`, both with an optional date; any other suffix is another product.
const CLAUDE = /^claude-(?<family>sonnet|opus|haiku|fable)-(?<major>\d+)(?:-(?<minor>\d{1,2}))?(?<date>-\d{8})?$/;
const GPT = /^gpt-(?<major>\d+)(?:\.(?<minor>\d+))?-(?<family>terra|luna|sol|astra)(?<date>-\d{4}-\d{2}-\d{2})?$/;

interface Offered { provider: string; id: string }

function parse(id: string) {
  const found = (CLAUDE.exec(id) ?? GPT.exec(id))?.groups;
  return found && { id, family: found.family!, major: Number(found.major), minor: Number(found.minor ?? 0), dated: !!found.date };
}
const newestFirst = (a: { major: number; minor: number }, b: { major: number; minor: number }) => b.major - a.major || b.minor - a.minor;

/** One id per version of `family` at `provider`, newest first; a dated snapshot stands for its version only without the undated id. */
function versions(models: readonly Offered[], provider: string, family: string) {
  const all = models.flatMap(model => {
    const found = model.provider === provider ? parse(model.id) : undefined;
    return found?.family === family ? [found] : [];
  }).sort((a, b) => newestFirst(a, b) || Number(a.dated) - Number(b.dated) || b.id.localeCompare(a.id));
  return all.filter((found, i) => i === 0 || newestFirst(all[i - 1]!, found) !== 0);
}

/** The id `name` means at `provider`: a family name is its newest version there; an offered id, or a family the provider lacks, stays as asked. */
export function modelId(models: readonly Offered[], provider: string, name: string): string {
  if (!isFamily(name) || models.some(model => model.provider === provider && model.id === name)) return name;
  return versions(models, provider, name)[0]?.id ?? name;
}

/** The versions of the family of `id` that `provider` offers and are older than it, newest first. */
export function olderIds(models: readonly Offered[], provider: string, id: string): string[] {
  const own = parse(id);
  return own ? versions(models, provider, own.family).filter(found => newestFirst(own, found) < 0).map(found => found.id) : [];
}

/** `choice` with its family name turned into the registry's id, so comparisons, prices, records and quota routes see the real model. */
export function realChoice<C extends { provider: string; model: string }>(registry: Pick<ModelRegistry, 'getAll'>, choice: C): C {
  if (!isFamily(choice.model)) return choice;
  return { ...choice, model: modelId(registry.getAll(), choice.provider, choice.model) };
}
