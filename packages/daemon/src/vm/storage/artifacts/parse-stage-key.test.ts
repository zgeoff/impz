import { expect, test } from 'bun:test';
import { parseStageKey } from './parse-stage-key';

test.each([
  ['a create staging key', 'new-aa11', { operationId: 'aa11' }],
  ['a fetch staging key', 'fetch-bb22-img-x', { operationId: 'bb22' }],
  ['an artifact ID', 'img-x', null],
  ['a create key with no operation ID', 'new-', null],
  ['a create key with a second segment', 'new-aa11-img-1', null],
  ['a fetch key with no artifact ID', 'fetch-bb22', null],
  ['a fetch key with no operation ID', 'fetch--img-1', null],
  ['a bare fetch prefix', 'fetch-', null],
])('#parseStageKey reads %s', (_name, key, expected) => {
  expect(parseStageKey(key)).toStrictEqual(expected);
});
