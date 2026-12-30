import { boundedText, object, oneOf, optionalFields } from '../contracts/validation.ts';

export type CardTone = 'good' | 'warn' | 'bad';
/**
 * The day in big numbers, drawn as one picture: Block Kit has no large text. The words, the numbers and what a colour
 * means come from the command the profile names; this file only checks and draws them.
 */
export type HomeCard = {
  title: string;
  figures: { value: string; label: string; tone?: CardTone }[];
  rows: { name: string; detail: string; value: string; note: string; tone?: CardTone }[];
  foot?: string;
};

const WORDS = boundedText(80), TONE = oneOf('good', 'warn', 'bad');
const listOf = (value: unknown, min: number, max: number, fields: string[]) => {
  if (!Array.isArray(value) || value.length < min || value.length > max) return false;
  for (const item of value) object(item, { ...Object.fromEntries(fields.map(field => [field, WORDS])), ...optionalFields(item, { tone: TONE }) });
  return true;
};
export function validHomeCard(value: unknown): value is HomeCard {
  try {
    object(value, { title: WORDS, figures: v => listOf(v, 1, 3, ['value', 'label']), rows: v => listOf(v, 0, 6, ['name', 'detail', 'value', 'note']), ...optionalFields(value, { foot: WORDS }) });
    return true;
  } catch { return false; }
}
