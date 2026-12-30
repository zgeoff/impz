import { expect, test } from 'bun:test';
import { ImpdError } from '../../platform/errors/impd-error';
import { withRefusal } from './with-refusal';

test('it answers what the work answers', async () => {
  await expect(withRefusal(() => Promise.resolve('now'))).resolves.toBe('now');
});

test('it answers a refusal with its code, its message and its data', async () => {
  const refused = new ImpdError('NOT_FOUND', {
    message: 'image tools not found',
    data: { kind: 'image', name: 'tools' },
  });

  await expect(withRefusal(() => Promise.reject(refused))).resolves.toStrictEqual({
    kind: 'refused',
    code: 'NOT_FOUND',
    message: 'image tools not found',
    data: { kind: 'image', name: 'tools' },
  });
});

test('it answers the refusal as the caller may see it', async () => {
  const refused = new ImpdError('CONFLICT', { message: 'imp secret holds the name' });

  const answer = withRefusal(
    () => Promise.reject(refused),
    () => new ImpdError('CONFLICT', { message: 'the name is taken' }),
  );

  await expect(answer).resolves.toStrictEqual({
    kind: 'refused',
    code: 'CONFLICT',
    message: 'the name is taken',
  });
});

test('it throws a failure that is no refusal', async () => {
  const failure = new Error('disk I/O error');

  await expect(withRefusal(() => Promise.reject(failure))).rejects.toBe(failure);
});
