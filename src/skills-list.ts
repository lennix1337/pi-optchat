import { basename, dirname } from 'node:path';
import type { BuildSystemPromptOptions } from '@earendil-works/pi-coding-agent';

type Skills = NonNullable<BuildSystemPromptOptions['skills']>;
const SHOWN = 150;
const short = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= SHOWN ? line : `${line.slice(0, SHOWN).replace(/\s+\S*$/, '')}…`;
};

/** The prompt's skill list, one line a skill under its folder: Pi's own list repeats three XML tags, a full path and the whole description
 * for each (26 KB for 60 skills, in every request); the skill's file has the rest. Undefined when the model may load none. */
export function skillsList(skills: Skills): string | undefined {
  const shown = skills.filter(skill => !skill.disableModelInvocation);
  if (!shown.length) return undefined;
  const slashed = (path: string) => path.replaceAll('\\', '/');
  const folders = Map.groupBy(shown, skill => {
    const own = dirname(slashed(skill.filePath));
    return basename(own) === skill.name && /\/SKILL\.md$/i.test(slashed(skill.filePath)) ? dirname(own) : '';
  });
  return ['Before a task that a skill below covers, read its file whole and follow it. The file is <folder>/<name>/SKILL.md; paths inside it are relative to it. Descriptions are cut: when one may fit, open it.',
    ...[...folders].flatMap(([folder, list]) => [...folder ? [`\n${folder}/`] : ['\nElsewhere:'],
      ...list.map(skill => `- ${skill.name}${folder ? '' : ` (${slashed(skill.filePath)})`}: ${short(skill.description)}`)])].join('\n');
}
