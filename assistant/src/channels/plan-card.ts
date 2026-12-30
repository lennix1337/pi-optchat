import { createHash } from 'node:crypto';

const PLAN = /<proposed_plan>\s*([\s\S]*?)\s*<\/proposed_plan>/i;
const STEP = /^\s*(?:[-*]\s+\[[ xX]\]|\d+[.)](?:\s+\[[ xX]\])?)\s+(.*\S)\s*$/;
const CARD_MAX = 12_000;
const TITLE_MAX = 80;

export type Plan = { before: string; plan: string; after: string };

/** The first plan in a message and the text around it, or undefined. The service finds and draws the same plan (`assistant/blood/plan.blood`). */
export function extractPlan(text: string): Plan | undefined {
  const match = PLAN.exec(text);
  if (!match?.[1]) return undefined;
  return { before: text.slice(0, match.index).trim(), plan: match[1], after: text.slice(match.index + match[0].length).trim() };
}

const plain = (line: string) => line.replace(/^[\s#>*_-]+/, '').replace(/^\[[ xX]\]\s*/, '').replace(/^\d+[.)]\s+/, '').replace(/[*_`~]/g, '').replace(/<([^|>]+)\|([^>]+)>/g, '$2').trim();

function planTitle(plan: string): string {
  const line = plan.split('\n').map(plain).find(Boolean) ?? 'Plano';
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
}

/** Eight hex digits that name a plan by its title and the text of its steps, ignoring which boxes are ticked: the same plan keeps one shape as it progresses. */
export const planShape = (plan: string): string => createHash('sha256').update(`${planTitle(plan)}\n${plan.split('\n').flatMap(line => STEP.exec(line)?.[1] ?? []).join('\n')}`).digest('hex').slice(0, 8);

export const canCard = (plan: Plan): boolean => plan.plan.length <= CARD_MAX;
