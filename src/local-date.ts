/** Formats a Unix timestamp in milliseconds as a local `YYYY-MM-DD` date string. */
export function localDate(at: number): string {
  return new Date(at).toLocaleDateString('sv-SE');
}
