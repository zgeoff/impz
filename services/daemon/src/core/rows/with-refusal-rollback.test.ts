import { expect, test } from 'bun:test';
import { buildRefused } from '../tables/refused';
import { withRefusalRollback } from './with-refusal-rollback';

test('it answers with what the work returns', async () => {
  const answer = await withRefusalRollback(() => Promise.resolve('done'));

  expect(answer).toBe('done');
});

test('it ends the work at a refusal, and answers with that very refusal', async () => {
  const refusal = buildRefused('CONFLICT', 'the name is taken');

  const answer = await withRefusalRollback(async (refuse) => {
    await Promise.resolve();

    return refuse(refusal);
  });

  expect(answer).toBe(refusal);
});

test('it throws a failure of the work, also one that follows a refusal', async () => {
  const failure = new Error('the rollback failed');

  const working = withRefusalRollback((refuse) => {
    try {
      return refuse(buildRefused('CONFLICT', 'the name is taken'));
    } catch {
      return Promise.reject(failure);
    }
  });

  await expect(working).rejects.toBe(failure);
});
