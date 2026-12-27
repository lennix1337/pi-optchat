export interface ClipOptions {
  /** Strip trailing whitespace from the sliced prefix before appending the ellipsis. */
  trimEnd?: boolean;
}

/** Truncates `text` to at most `max` characters, appending `…` when it exceeds `max`. */
export function clipText(text: string, max: number, options?: ClipOptions): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max - 1);
  return `${options?.trimEnd ? slice.trimEnd() : slice}…`;
}

/** Collapses runs of whitespace and trims `text`, then truncates to at most `max` characters with `…`. */
export function clipLine(text: string, max: number, options?: ClipOptions): string {
  return clipText(text.replace(/\s+/g, ' ').trim(), max, options);
}

/** Replaces ASCII and C1 control characters with spaces, collapses whitespace, and truncates to at most `max` characters with `…`. */
export function cleanText(text: string, max: number): string {
  return clipLine(text.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' '), max);
}
