import { expect, test } from 'bun:test';
import { pickSealWait } from './pick-seal-wait';

test.each([
  [
    'every row is sealed',
    [{ id: 'img-a', state: 'ready', digest: 'sha256:aa', seal_failures: 0, seal_error: null }],
    { kind: 'done' },
  ],
  [
    'a row has no digest yet',
    [{ id: 'img-a', state: 'ready', digest: null, seal_failures: 0, seal_error: null }],
    { kind: 'waiting' },
  ],
  [
    'a seal has failed twice',
    [{ id: 'img-a', state: 'ready', digest: null, seal_failures: 2, seal_error: 'x' }],
    { kind: 'waiting' },
  ],
  [
    'a seal has failed 3 times',
    [{ id: 'img-a', state: 'ready', digest: null, seal_failures: 3, seal_error: 'disk gone' }],
    { kind: 'rejected', reason: 'the seal of artifact img-a failed 3 times: disk gone' },
  ],
  ['a row is missing', [], { kind: 'rejected', reason: 'artifact img-a does not exist' }],
  [
    'a row is removing',
    [{ id: 'img-a', state: 'removing', digest: null, seal_failures: 0, seal_error: null }],
    { kind: 'rejected', reason: 'artifact img-a is being removed' },
  ],
] as const)('#pickSealWait picks the outcome when %s', (_name, rows, expected) => {
  expect(pickSealWait(['img-a'], rows)).toStrictEqual(expected);
});
