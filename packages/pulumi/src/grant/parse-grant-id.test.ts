import { expect, test } from 'bun:test';
import { parseGrantID } from './parse-grant-id';

test('it splits the ID into the imp and the secret name', () => {
  expect(parseGrantID('worker/relay-key')).toStrictEqual({ imp: 'worker', secret: 'relay-key' });
});

test.each([['worker'], ['worker/'], ['/relay-key'], ['worker/relay-key/extra']])(
  'it returns null for the ID %s',
  (id) => {
    expect(parseGrantID(id)).toBeNull();
  },
);
