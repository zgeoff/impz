import { expect, test } from 'bun:test';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildRefused } from '../tables/refused';
import { RefusalError } from './refusal-error';
import { withRefusalAnswer } from './with-refusal-answer';

test('it answers with what the work returns', async () => {
  const answer = await withRefusalAnswer(() => Promise.resolve('woken'));

  expect(answer).toBe('woken');
});

test('it answers with the very refusal that the work threw', async () => {
  const refused = buildRefused('BUSY', 'The imp is in use.');

  const answer = await withRefusalAnswer(() => Promise.reject(new RefusalError(refused)));

  expect(answer).toBe(refused);
});

test('it answers with a refusal that the work threw before its first wait', async () => {
  const refused = buildRefused('BUSY', 'The imp is in use.');

  const answer = await withRefusalAnswer(() => {
    throw new RefusalError(refused);
  });

  expect(answer).toBe(refused);
});

test('it throws a failure of the host', async () => {
  const failure = new ImpdError('VM_ALIVE', { message: 'the VM is still up' });

  await expect(withRefusalAnswer(() => Promise.reject(failure))).rejects.toBe(failure);
});
