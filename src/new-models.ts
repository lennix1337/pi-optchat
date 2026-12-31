import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import { atomicWrite } from './store.ts';

/** Every model id an account in use has offered, so that a new one is announced once. */
export const SEEN_MODELS_FILE = 'seen-models.json';

/** The notice for model ids no account in use offered before; the first reading only records them. */
export function newModelsNotice(dir: string, available: readonly Pick<Model<Api>, 'provider' | 'id' | 'cost'>[]): string | undefined {
  if (!available.length) return undefined;
  const file = join(dir, SEEN_MODELS_FILE);
  let seen: string[] | undefined;
  try { seen = JSON.parse(readFileSync(file, 'utf8')) as string[]; } catch { seen = undefined; }
  const known = new Set(seen);
  const fresh = Map.groupBy(available.filter(model => !known.has(model.id)), model => model.id);
  if (!fresh.size) return undefined;
  atomicWrite(file, JSON.stringify([...known, ...fresh.keys()]));
  if (!seen) return undefined;
  const lines = [...fresh].map(([id, offers]) => {
    const price = offers.find(model => model.cost.input || model.cost.output)?.cost;
    return `- ${id} on ${offers.map(model => model.provider).join(', ')}: ${price ? `US$ ${price.input} in, ${price.output} out per million tokens` : 'no price listed'}`;
  });
  return `[OptChat models] New on your accounts:\n${lines.join('\n')}\nRun \`modelos\`, try it on one real task within the ceiling, and note in SELF.md what you learned.`;
}
