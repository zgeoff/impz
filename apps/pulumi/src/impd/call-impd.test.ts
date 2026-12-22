import { expect, test } from 'bun:test';
import { ORPCError } from '@impz/client';
import { callImpd } from './call-impd';

test('it fails with the procedure and the code of an impd refusal, and not its text', async () => {
  const refusal = new ORPCError('BAD_REQUEST', { message: 'rejected dummy-credential-marker' });

  await expect(callImpd('secrets.add', () => Promise.reject(refusal))).rejects.toMatchObject({
    message: 'impd call failed: secrets.add with BAD_REQUEST',
    code: 'BAD_REQUEST',
  });
});

test('it fails with UNREACHABLE for a call that never reached impd, and not with its text', async () => {
  const failure = new Error('connect failed for Bearer dummy-credential-marker');

  await expect(callImpd('tokens.list', () => Promise.reject(failure))).rejects.toMatchObject({
    message: 'impd call failed: tokens.list with UNREACHABLE',
    code: 'UNREACHABLE',
  });
});

test('it returns what the call returns', async () => {
  const result = await callImpd('tokens.list', () => Promise.resolve(['dispatcher']));

  expect(result).toStrictEqual(['dispatcher']);
});
