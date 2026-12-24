import { expect, test } from 'bun:test';
import { formatJson } from './format-json';

test('it writes a value as JSON on one line', () => {
  expect(formatJson({ name: 'dev', note: 'a\nb' })).toBe(String.raw`{"name":"dev","note":"a\nb"}`);
});

test.each([
  ['U+0085', String.fromCodePoint(0x85), String.raw`"a\u0085b"`],
  ['U+2028', String.fromCodePoint(0x20_28), String.raw`"a\u2028b"`],
  ['U+2029', String.fromCodePoint(0x20_29), String.raw`"a\u2029b"`],
])('it escapes %s, which ends a line for some readers', (_name, character, expected) => {
  const text = `a${character}b`;

  expect(formatJson(text)).toBe(expected);
});
