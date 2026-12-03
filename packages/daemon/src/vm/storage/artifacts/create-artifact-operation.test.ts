import { expect, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { readArtifactHolders } from '../../../test-utils/vm/read-artifact-holders';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';
import { ARTIFACT_CREATE_KIND } from './constants';

async function setupTest() {
  const ctx = await createTestArtifacts();

  const readCreates = () => readOperationsOfKind(ctx.db, ARTIFACT_CREATE_KIND);

  return { ...ctx, readCreates };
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

  void cut.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    parentId: parent.id,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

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

  void cut.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
  });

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

  void cut.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
  });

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

  void cut.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    parentId: parent.id,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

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

  void cut.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
  });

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
