import { expect, test } from 'bun:test';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { buildPausedHistorySeal } from './build-paused-history-seal';

function setupTest() {
  const opened: string[] = [];

  const storage: Pick<StorageBackend, 'openPart'> = {
    openPart: (key, part) => {
      opened.push(`${key}/${part}`);

      return Promise.resolve(`/artifacts/${key}/${part}`);
    },
  };

  return { storage, opened };
}

test('it holds the second open of a history part until the test lets it go', async () => {
  const ctx = setupTest();
  const paused = buildPausedHistorySeal();
  const storage = paused.wrap(ctx.storage);

  await storage.openPart('ch-one', 'delta-0');

  const sealing = storage.openPart('ch-one', 'delta-0');

  await paused.reached;

  const whilePaused = [...ctx.opened];

  paused.release();

  await sealing;

  expect({ whilePaused, opened: ctx.opened }).toStrictEqual({
    whilePaused: ['ch-one/delta-0'],
    opened: ['ch-one/delta-0', 'ch-one/delta-0'],
  });
});

test('it opens the parts of other artifacts at once, and counts none of them', async () => {
  const ctx = setupTest();
  const paused = buildPausedHistorySeal();
  const storage = paused.wrap(ctx.storage);

  await storage.openPart('sl-one', 'mem');
  await storage.openPart('sl-one', 'mem');
  await storage.openPart('ch-one', 'delta-0');

  expect(ctx.opened).toStrictEqual(['sl-one/mem', 'sl-one/mem', 'ch-one/delta-0']);
});
