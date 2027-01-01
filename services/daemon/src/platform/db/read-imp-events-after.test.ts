import { expect, test } from 'bun:test';
import { appendEvent, pruneEvents } from '@impz/durable';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { removeImp } from '../../test-utils/platform/remove-imp';
import { readImpEventsAfter } from './read-imp-events-after';

function setupTest() {
  return createTestDatabase();
}

test('it reads each event after the cursor back with its seq and time', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await removeImp(ctx.db, imp.id);

  const read = await readImpEventsAfter(ctx.db, { after: 1, limit: 10 });

  expect(read).toStrictEqual({
    kind: 'events',
    events: [{ ev: 'ImpRemoved', imp, seq: 2, at: expect.any(Date) }],
    throughSeq: 2,
    hasMore: false,
  });
});

test('it skips a row it cannot read and moves the cursor past it', async () => {
  const ctx = await setupTest();

  await appendEvent(ctx.db, {
    at: 1_800_000_000_000,
    kind: 'shelf.stocked',
    targetId: null,
    operationId: null,
    payload: { aisle: 4 },
  });

  const read = await readImpEventsAfter(ctx.db, { after: 0, limit: 10 });

  expect(read).toStrictEqual({
    kind: 'events',
    events: [],
    throughSeq: 1,
    hasMore: false,
  });
});

test('it reports more to read when the read fills its limit', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'first-imp',
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 0,
    }),
  );

  await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'second-imp',
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 1,
      ip: '10.66.0.6',
    }),
  );

  const read = await readImpEventsAfter(ctx.db, { after: 0, limit: 1 });

  expect(read).toStrictEqual({
    kind: 'events',
    events: [expect.objectContaining({ ev: 'ImpAdded', seq: 1 })],
    throughSeq: 1,
    hasMore: true,
  });
});

test('it reports a reset for a cursor a prune passed', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(ctx.db, buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }));

  await ctx.db.transaction().execute((trx) => pruneEvents(trx, Date.now() + 8 * 86_400_000));

  const read = await readImpEventsAfter(ctx.db, { after: 0, limit: 10 });

  expect(read).toStrictEqual({
    kind: 'reset',
    prunedThrough: 1,
  });
});

test('it skips the event of an operation without a warning', async () => {
  const ctx = await setupTest();

  const lines = captureImpdLogs();

  await appendEvent(ctx.db, {
    at: 1_800_000_000_000,
    kind: 'operation.started',
    targetId: 'imp-1',
    operationId: 'op-1',
    payload: { kind: 'vm.boot' },
  });

  const read = await readImpEventsAfter(ctx.db, { after: 0, limit: 10 });

  expect({ read, lines }).toStrictEqual({
    read: { kind: 'events', events: [], throughSeq: 1, hasMore: false },
    lines: [],
  });
});
