import { expect, test } from 'bun:test';
import { buildStubLiveGuard } from '../../test-utils/platform/build-stub-live-guard';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedOperation } from '../../test-utils/platform/seed-operation';
import { ARTIFACT_CREATE_KIND } from './artifacts/constants';
import { readLiveStorage } from './read-live-storage';

test('it names the stage and the saved memory of open work, and nothing of work that ended', async () => {
  const database = await createTestDatabase();

  const work = { kind: 'sleep', params: {}, targetId: 'imp-a', nowMs: 1_800_000_000_000 };

  const queued = await seedOperation(database.db, { ...work, state: 'queued' });
  const undoing = await seedOperation(database.db, { ...work, state: 'undoing' });

  await seedOperation(database.db, { ...work, state: 'ended' });

  const live = await readLiveStorage(database.db);

  expect({ stages: live.openOperationIds, files: live.artifactKeys }).toStrictEqual({
    stages: new Set([queued, undoing]),
    files: new Set([`sl-${queued}`, `sl-${undoing}`]),
  });
});

test('it names the artifact that open work makes before the artifact has a row', async () => {
  const database = await createTestDatabase();

  const operationId = await seedOperation(database.db, {
    kind: ARTIFACT_CREATE_KIND,
    params: {},
    targetId: 'cp-made',
    state: 'queued',
    nowMs: 1_800_000_000_000,
  });

  const live = await readLiveStorage(database.db);

  expect(live.artifactKeys).toStrictEqual(new Set([`sl-${operationId}`, 'cp-made']));
});

test('it runs the guard once, in the transaction that reads the names', async () => {
  const database = await createTestDatabase();

  const live = buildStubLiveGuard();

  await readLiveStorage(database.db, new Set(), live.guard);

  expect(live.inTransaction).toStrictEqual([true]);
});

test('it names files that are in place before their row commits', async () => {
  const database = await createTestDatabase();
  const live = await readLiveStorage(database.db, new Set(['bt-build-1']));

  expect(live.artifactKeys).toStrictEqual(new Set(['bt-build-1']));
});
