import { expect, test } from 'bun:test';
import { toCanonicalJson } from './to-canonical-json';

test('it writes the same text for objects whose keys differ only in order', () => {
  const first = toCanonicalJson({ name: 'shelf', size: { width: 2, depth: 1 } });
  const second = toCanonicalJson({ size: { depth: 1, width: 2 }, name: 'shelf' });

  expect(second).toBe(first);
});

test('it keeps the order of array items', () => {
  const text = toCanonicalJson({ tags: ['b', 'a'] });

  expect(text).toBe('{"tags":["b","a"]}');
});

test('it writes a scalar as JSON', () => {
  const text = toCanonicalJson('plain');

  expect(text).toBe('"plain"');
});

test('it sorts keys by UTF-16 code unit, so "10" comes before "2"', () => {
  const text = toCanonicalJson({ '2': 'b', '10': 'a', other: { '9': 1, '80': 2 } });

  expect(text).toBe('{"10":"a","2":"b","other":{"80":2,"9":1}}');
});

test('it sorts a key outside the basic plane by its surrogate pair', () => {
  const text = toCanonicalJson({ '\u{1F600}': 1, '～': 2 });

  expect(text).toBe('{"\u{1F600}":1,"～":2}');
});
