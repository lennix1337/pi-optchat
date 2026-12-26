import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fail } from '../src/fail.ts';

test('fail throws an Error instance with the given message', () => {
  for (const code of ['unauthorized', 'invalid_options', 'some error message', '']) {
    assert.throws(
      () => fail(code),
      (error: unknown) => error instanceof Error && error.message === code,
    );
  }
});
