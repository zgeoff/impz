import { expect, test } from 'bun:test';
import { parseStoredPolicy } from './parse-stored-policy';

test('it reads a stored leading-zero IPv4 entry as decimal', () => {
  expect(parseStoredPolicy({ mode: 'box', allow: '["008.0.0.1"]' })).toStrictEqual({
    mode: 'box',
    allow: ['8.0.0.1'],
  });
});

test.each([
  { title: 'a missing row', stored: undefined },
  { title: 'an unknown mode', stored: { mode: 'wide', allow: '[]' } },
  { title: 'a list that is not JSON', stored: { mode: 'open', allow: 'x' } },
  { title: 'a list with a bad entry', stored: { mode: 'box', allow: '["not a host!"]' } },
])('it lets $title reach nothing', (row) => {
  expect(parseStoredPolicy(row.stored)).toStrictEqual({ mode: 'none', allow: [] });
});
