/** Throws an Error with the given code or message. */
export function fail(code: string): never {
  throw new Error(code);
}
