import { expect, test } from 'bun:test';
import { requireOutsideSecretQueue, runInSecretQueue } from './require-outside-secret-queue';

test('it throws inside a queue', async () => {
  const running = runInSecretQueue(() => {
    requireOutsideSecretQueue();

    return Promise.resolve();
  });

  await expect(running).rejects.toThrow("inside a secret's queue");
});

test('it passes for work that outlives its queue', async () => {
  const ended = Promise.withResolvers<void>();
  const late: Promise<void>[] = [];

  await runInSecretQueue(() => {
    late.push(ended.promise.then(requireOutsideSecretQueue));

    return Promise.resolve();
  });

  ended.resolve();

  await expect(Promise.all(late)).toResolve();
});

test('it throws for work that outlives an inner queue while the outer one is held', async () => {
  const running = runInSecretQueue(async () => {
    const ended = Promise.withResolvers<void>();
    const late: Promise<void>[] = [];

    await runInSecretQueue(() => {
      late.push(ended.promise.then(requireOutsideSecretQueue));

      return Promise.resolve();
    });

    ended.resolve();

    await Promise.all(late);
  });

  await expect(running).rejects.toThrow("inside a secret's queue");
});
