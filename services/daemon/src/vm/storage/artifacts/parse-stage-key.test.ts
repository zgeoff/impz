import { expect, test } from 'bun:test';
import { parseStageKey } from './parse-stage-key';

test.each([
  [
    'a create staging key',
    'new-00000000-0000-7000-8000-000000000001',
    { operationId: '00000000-0000-7000-8000-000000000001' },
  ],
  [
    'a fetch staging key',
    'fetch-00000000-0000-7000-8000-000000000001-img-x',
    { operationId: '00000000-0000-7000-8000-000000000001' },
  ],
  [
    'a fetch staging key of an artifact with a UUID',
    'fetch-00000000-0000-7000-8000-000000000001-img-00000000-0000-7000-8000-000000000001',
    { operationId: '00000000-0000-7000-8000-000000000001' },
  ],
  [
    'the staging dataset of a fetch that receives a zfs-stream',
    'fetch-00000000-0000-7000-8000-000000000001-',
    { operationId: '00000000-0000-7000-8000-000000000001' },
  ],
  ['an artifact ID', 'img-x', null],
  ['a create key that no operation ID follows', 'new-image', null],
  ['a create key with a second segment', 'new-00000000-0000-7000-8000-000000000001-img-1', null],
  ['a fetch key with no artifact ID', 'fetch-00000000-0000-7000-8000-000000000001', null],
  ['a fetch key with no operation ID', 'fetch--img-1', null],
  ['a fetch key that a short operation ID leads', 'fetch-bb22-img-x', null],
  ['a bare fetch prefix', 'fetch-', null],
])('#parseStageKey reads %s', (_name, key, expected) => {
  expect(parseStageKey(key)).toStrictEqual(expected);
});
