import { expect, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { readArtifactHolders } from '../../../test-utils/vm/read-artifact-holders';
import { readArtifactInvariantBreaks } from '../../../test-utils/vm/read-artifact-invariant-breaks';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';
import { ARTIFACT_CREATE_KIND } from './constants';

async function setupTest() {
  const ctx = await createTestArtifacts();

  const readCreates = () => readOperationsOfKind(ctx.db, ARTIFACT_CREATE_KIND);

  // Stops the host at its first transaction after the step reaches the state, as a kill that lands
  // there would. The stop never settles.
  const makeCut =
    (step: string, state: 'running' | 'succeeded') =>
    async <T>(run: (trx: ImpTransaction) => Promise<T>): Promise<T> => {
      const [operation] = await readCreates();

      const hasReached =
        operation?.steps.some(
          (candidate) => candidate.name === step && candidate.state === state,
        ) ?? false;

      return hasReached ? ctx.stop() : ctx.db.transaction().execute(run);
    };

  const waitForStep = (step: string, state: 'running' | 'succeeded') =>
    waitFor(async () => {
      const [operation] = await readCreates();

      expect(
        operation?.steps.some((candidate) => candidate.name === step && candidate.state === state),
      ).toBe(true);
    });

  return { ...ctx, readCreates, makeCut, waitForStep };
}

test('it undoes a capture that a restart cut, dropping the staged files and the parent hold', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const parentResult = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  const parent = ctx.requireCreated(parentResult);

  const cut = ctx.createStack({
    storage: {
      ...ctx.storage,
      captureArtifactDisk: async (key, impId) => {
        await ctx.storage.captureArtifactDisk(key, impId);

        return ctx.stop();
      },
    },
  });

  ignoreRejection(
    cut.artifacts.createArtifact({
      kind: 'sleep',
      origin: { impId: 'imp-a' },
      parentId: parent.id,
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder: 'imp:imp-a',
    }),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await waitFor(() => {
    expect(ctx.readStoredKeys()).toHaveLength(2);
  });

  await ctx.createStack().runner.recover();

  const operations = await ctx.readCreates();
  const artifactIDsRows = await readArtifacts(ctx.db);

  expect({
    states: operations.map((operation) => operation.state),
    keys: ctx.readStoredKeys(),
    parentHolders: await readArtifactHolders(ctx.db, parent.id),
    artifactIDs: artifactIDsRows.map((artifact) => artifact.id),
  }).toStrictEqual({
    states: ['succeeded', 'failed'],
    keys: [parent.id],
    parentHolders: ['imp:imp-a'],
    artifactIDs: [parent.id],
  });
});

test('it commits a create that a restart cut after its rename, with one row and one set of files', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const cut = ctx.createStack({
    storage: {
      ...ctx.storage,
      renameArtifact: async (from, to) => {
        await ctx.storage.renameArtifact(from, to);

        return ctx.stop();
      },
    },
  });

  ignoreRejection(
    cut.artifacts.createArtifact({
      kind: 'checkpoint',
      origin: { impId: 'imp-a' },
      source: { kind: 'imp-disk', impId: 'imp-a' },
      tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
    }),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await waitFor(() => {
    expect(ctx.readStoredKeys().some((key) => !key.startsWith('new-'))).toBe(true);
  });

  await ctx.createStack().runner.recover();

  const [operation] = await ctx.readCreates();
  const [artifact] = await readArtifacts(ctx.db);

  invariant(artifact, 'the create committed a row');

  const artifactCountRows = await readArtifacts(ctx.db);

  expect({
    state: operation?.state,
    artifactCount: artifactCountRows.length,
    keys: ctx.readStoredKeys(),
    holders: await readArtifactHolders(ctx.db, artifact.id),
    disk: ctx.readStoredFile(artifact.storageKey, 'disk.ext4'),
  }).toStrictEqual({
    state: 'succeeded',
    artifactCount: 1,
    keys: [artifact.id],
    holders: [],
    disk: 'disk of a',
  });
});

test('it ends a create that a restart cut after its commit, with one row and no operation holder', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const cut = ctx.createStack({
    withTransaction: async (run) => {
      const committed = await readArtifacts(ctx.db);

      return committed.length > 0 ? ctx.stop() : ctx.db.transaction().execute(run);
    },
  });

  ignoreRejection(
    cut.artifacts.createArtifact({
      kind: 'checkpoint',
      origin: { impId: 'imp-a' },
      source: { kind: 'imp-disk', impId: 'imp-a' },
      tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
    }),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await waitFor(async () => {
    const artifacts = await readArtifacts(ctx.db);

    expect(artifacts).toHaveLength(1);
  });

  await ctx.createStack().runner.recover();

  const [operation] = await ctx.readCreates();
  const [artifact] = await readArtifacts(ctx.db);

  invariant(artifact, 'the create committed a row');

  expect({
    state: operation?.state,
    keys: ctx.readStoredKeys(),
    holders: await readArtifactHolders(ctx.db, artifact.id),
  }).toStrictEqual({ state: 'succeeded', keys: [artifact.id], holders: [] });
});

test('it leaves no hold on the parent when a restart cut the capture before its undo record', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const parentResult = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  const parent = ctx.requireCreated(parentResult);

  const cut = ctx.createStack({
    withTransaction: async (run) => {
      const operations = await ctx.readCreates();

      const capture = operations.find((operation) => operation.state === 'running')?.steps[0];

      return capture?.state === 'running' && !capture.hasUndoRecord
        ? ctx.stop()
        : ctx.db.transaction().execute(run);
    },
  });

  ignoreRejection(
    cut.artifacts.createArtifact({
      kind: 'sleep',
      origin: { impId: 'imp-a' },
      parentId: parent.id,
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder: 'imp:imp-a',
    }),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await waitFor(async () => {
    const operations = await ctx.readCreates();

    expect(operations.map((operation) => operation.state)).toStrictEqual(['succeeded', 'running']);
  });

  await ctx.createStack().runner.recover();

  const operations = await ctx.readCreates();

  expect({
    states: operations.map((operation) => operation.state),
    keys: ctx.readStoredKeys(),
    parentHolders: await readArtifactHolders(ctx.db, parent.id),
  }).toStrictEqual({
    states: ['succeeded', 'failed'],
    keys: [parent.id],
    parentHolders: ['imp:imp-a'],
  });
});

test('it captures no disk for an imp-disk create that a restart left queued', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  let calls = 0;

  const cut = ctx.createStack({
    withTransaction: (run) => {
      calls += 1;

      return calls === 1 ? ctx.db.transaction().execute(run) : ctx.stop();
    },
  });

  ignoreRejection(
    cut.artifacts.createArtifact({
      kind: 'checkpoint',
      origin: { impId: 'imp-a' },
      source: { kind: 'imp-disk', impId: 'imp-a' },
      tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
    }),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await waitFor(async () => {
    const operations = await ctx.readCreates();

    expect(operations.map((operation) => operation.state)).toStrictEqual(['queued']);
  });

  await ctx.createStack().runner.recover();

  const operations = await ctx.readCreates();

  expect({
    states: operations.map((operation) => operation.state),
    keys: ctx.readStoredKeys(),
    artifacts: await readArtifacts(ctx.db),
  }).toStrictEqual({ states: ['failed'], keys: [], artifacts: [] });
});

test('it ends the operation and drops the operation holder when a create succeeds', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const created = ctx.requireCreated(createdResult);

  const operations = await ctx.readCreates();

  expect({
    states: operations.map((operation) => operation.state),
    holders: await readArtifactHolders(ctx.db, created.id),
  }).toStrictEqual({ states: ['succeeded'], holders: ['pin:owner'] });
});

test.each([
  ['capture', 'running'],
  ['capture', 'succeeded'],
  ['commit', 'running'],
  ['commit', 'succeeded'],
  ['release', 'running'],
] as const)(
  'it leaves no stray files and no tagged artifact without files when a restart cut a checkpoint create at its %s step in the %s state',
  async (step, state) => {
    const ctx = await setupTest();

    await ctx.seed.impDisk('imp-a', 'disk of a');

    const cut = ctx.createStack({ withTransaction: ctx.makeCut(step, state) });

    ignoreRejection(
      cut.artifacts.createArtifact({
        kind: 'checkpoint',
        origin: { impId: 'imp-a' },
        source: { kind: 'imp-disk', impId: 'imp-a' },
        tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
        holder: 'imp:imp-a',
      }),
      'the cut host never finishes this call, and the test reads what recovery leaves',
    );

    await ctx.waitForStep(step, state);
    await ctx.createStack().runner.recover();

    const breaks = await readArtifactInvariantBreaks(ctx);

    expect(breaks).toStrictEqual([]);
  },
);
