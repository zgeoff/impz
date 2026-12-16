import { expect, test } from 'bun:test';
import { runAuthenticators } from './run-authenticators';
import type { Authenticator } from './types';

test('it moves on from an absent answer to the next authenticator', async () => {
  const asked: string[] = [];

  const absent: Authenticator = {
    name: 'first',
    authenticate: () => {
      asked.push('first');

      return Promise.resolve({ kind: 'absent' });
    },
  };

  const refusing: Authenticator = {
    name: 'second',
    authenticate: () => {
      asked.push('second');

      return Promise.resolve({ kind: 'refused', message: 'no' });
    },
  };

  const never: Authenticator = {
    name: 'third',
    authenticate: () => {
      asked.push('third');

      return Promise.resolve({ kind: 'absent' });
    },
  };

  const answer = await runAuthenticators(new Request('http://imp:7070/'), [
    absent,
    refusing,
    never,
  ]);

  expect(answer).toStrictEqual({ kind: 'refused', message: 'no' });
  expect(asked).toStrictEqual(['first', 'second']);
});
