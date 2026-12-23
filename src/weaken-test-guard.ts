import type { ToolUse } from './tool-use.ts';

const TEST_PATH = /(?:^|[\\/])(?:test|tests|__tests__)(?:[\\/])|\.(?:test|spec)\.[cm]?[jt]sx?$/iu;
const NAMED_LIMIT = /\b(?:timeout|budget)[\w]*\s*[:=]\s*(\d+)/iu;

/** An edit of a test file that adds a skip or a retry, or raises a named timeout or budget: the test is loosened, not fixed. */
export function weakensTest(call: ToolUse): boolean {
  if (call.name !== 'edit' || !TEST_PATH.test(String(call.arguments?.path ?? ''))) return false;
  const edits = Array.isArray(call.arguments?.edits) ? call.arguments.edits : [call.arguments];
  return edits.some((e: { oldText?: string; newText?: string }) => {
    const old = e.oldText ?? '', next = e.newText ?? '';
    if (/\.skip\b|\bretry\b/iu.test(next) && !/\.skip\b|\bretry\b/iu.test(old)) return true;
    const before = old.match(NAMED_LIMIT), after = next.match(NAMED_LIMIT);
    return !!before && !!after && Number(after[1]) > Number(before[1]);
  });
}
