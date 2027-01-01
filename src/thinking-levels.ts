/** Ordered thinking levels shared across profile validation, schemas, diagnostics, and run parsing. */
export const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const THINKING_SET: ReadonlySet<string> = new Set(THINKING);
