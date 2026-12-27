import './support.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanText, clipLine, clipText } from '../src/text-clip.ts';

test('clipText leaves text within or at max untouched and slices to max - 1 with ellipsis', () => {
  assert.equal(clipText('', 5), '');
  assert.equal(clipText('abc', 5), 'abc');
  assert.equal(clipText('abcde', 5), 'abcde');
  assert.equal(clipText('abcdef', 5), 'abcd…');
  assert.equal(clipText('ab', 1), '…');
});

test('clipText preserves trailing spaces before ellipsis unless trimEnd is true', () => {
  assert.equal(clipText('hello world', 7), 'hello …');
  assert.equal(clipText('hello world', 7, { trimEnd: false }), 'hello …');
  assert.equal(clipText('hello world', 7, { trimEnd: true }), 'hello…');
  assert.equal(clipText('abc   def', 7, { trimEnd: true }), 'abc…');
  assert.equal(clipText('abc   ', 6, { trimEnd: true }), 'abc   ');
});

test('clipLine collapses whitespace and trims before truncating', () => {
  assert.equal(clipLine('  hello\n\t  world  ', 20), 'hello world');
  assert.equal(clipLine('  hello\n\t  world  ', 11), 'hello world');
  assert.equal(clipLine('  hello\n\t  world  ', 10), 'hello wor…');
  assert.equal(clipLine('  hello\n\t  world  ', 7), 'hello …');
  assert.equal(clipLine('  hello\n\t  world  ', 7, { trimEnd: true }), 'hello…');
  assert.equal(clipLine('   \n\t  ', 5), '');
});

test('cleanText replaces ASCII and C1 control characters before collapsing and truncating', () => {
  assert.equal(cleanText('ok\x00\x07\x1f\x7f\x80\x9fnext', 20), 'ok next');
  assert.equal(cleanText('\x01\x02hello\r\n\tworld\x9f', 11), 'hello world');
  assert.equal(cleanText('hello\x00world!', 11), 'hello worl…');
  assert.equal(cleanText('hello\x07world', 7), 'hello …');
  assert.equal(cleanText('\x00\x1f\x7f\x85', 10), '');
});
