/** Narrows an unknown value to a non-null, non-array object record. */
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Coerces an unknown value to a plain object record, returning `{}` otherwise. */
export function asRecord(value: unknown): Record<string, unknown> {
  return record(value) ? value : {};
}
