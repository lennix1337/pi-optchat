/** The name and the icon (an HTTPS URL or an `:emoji:`) a post carries. */
export type PosterIdentity = { name?: string | undefined; icon?: string | undefined };

export function validPersona(value: unknown): value is { name?: string; icon?: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  if (!Object.keys(p).every(key => key === 'name' || key === 'icon') || (p.name === undefined && p.icon === undefined)) return false;
  const name = p.name === undefined || (typeof p.name === 'string' && p.name.trim() !== '' && p.name === p.name.trim() && p.name.length <= 80);
  const icon = p.icon === undefined || (typeof p.icon === 'string' && p.icon.length <= 2048 && (/^:[\w+.-]+:$/.test(p.icon) || URL.canParse(p.icon) && new URL(p.icon).protocol === 'https:'));
  return name && icon;
}
