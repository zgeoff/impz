import { expect, test } from 'bun:test';
import { buildEdit } from './build-edit';

test('it treats replacements literally and counts lines with multibyte text', () => {
  const edit = buildEdit('ø\npear\n', 'pear', '$&', false);

  expect(new TextDecoder().decode(edit.bytes)).toBe('ø\n$&\n');
  expect(edit.summary).toBe('line 2');
});

test('it refuses missing and ambiguous text and replaces all only on request', () => {
  expect(() => buildEdit('a\nb\na', 'a', '', false)).toThrow('2 matches on lines 1, 3');
  expect(() => buildEdit('a', 'b', '', false)).toThrow('No exact match');

  const edit = buildEdit('a\nb\na', 'a', '', true);

  expect(new TextDecoder().decode(edit.bytes)).toBe('\nb\n');
});

test('it bounds the edited bytes before expanding every match', () => {
  expect(() => buildEdit('a'.repeat(4096), 'a', 'é'.repeat(1024), true)).toThrow('4 MiB');
});

test('it counts overlapping candidates when a match must be unique', () => {
  expect(() => buildEdit('aaa', 'aa', 'X', false)).toThrow('2 matches');

  const edit = buildEdit('aaa', 'aa', 'X', true);

  expect(new TextDecoder().decode(edit.bytes)).toBe('Xa');
});
