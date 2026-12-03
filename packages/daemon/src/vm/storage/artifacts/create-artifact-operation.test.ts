import { expect, test } from 'bun:test';
import { readOperation, readOperationsOfKind } from '@impz/durable';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { ARTIFACT_CREATE_KIND } from './artifact-create-params';
import { readArtifactHolders } from './read-artifact-holders';

async function setupTest() {
  const ctx = await createTestArtifacts();

  ctx.seedImpDisk('imp-a', 'disk of a');

  const readCreates = () => readOperationsOfKind(ctx.db, ARTIFACT_CREATE_KIND);

  const findStep = (name: string) => {
    const step = ctx.operation.definition.steps.find((candidate) => candidate.name === name);

    invariant(step?.resolve, `step ${name} resolves`);

    return step.resolve;
  };

  return { ...ctx, readCreates, findStep };
}

test('it undoes a capture that a restart cut, dropping the staged files and the parent hold', async () => {
  const ctx = await setupTest();

  const parent = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  const cut = ctx.createStack({
    ...ctx.storage,
    captureArtifactDisk: async (key, impId) => {
      await ctx.storage.captureArtifactDisk(key, impId);

      return new Promise<number>(() => {});
    },
  });

  void cut.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    parentId: parent.id,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  await waitFor(() => expect(ctx.readStoredKeys()).toHaveLength(2));

  const heldDuring = await readArtifactHolders(ctx.db, parent.id);

  await ctx.createStack().runner.recover();

  const [, child] = await ctx.readCreates();

  expect([
    heldDuring.some((holder) => holder.startsWith('operation:')),
    child?.state,
    ctx.readStoredKeys(),
    await readArtifactHolders(ctx.db, parent.id),
    await ctx.db.selectFrom('artifacts').select('id').execute(),
  ]).toStrictEqual([true, 'failed', [parent.id], ['imp:imp-a'], [{ id: parent.id }]]);
});

test('it commits a create that a restart cut before its rename, and moves the files to the key', async () => {
  const ctx = await setupTest();

  const reached = Promise.withResolvers<void>();

  const cut = ctx.createStack({
    ...ctx.storage,
    renameArtifact: () => {
      reached.resolve();

      return new Promise<void>(() => {});
    },
  });

  void cut.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
  });

  await reached.promise;

  await ctx.createStack().runner.recover();

  const [operation] = await ctx.readCreates();
  const row = await ctx.db.selectFrom('artifacts').selectAll().executeTakeFirstOrThrow();

  expect([
    operation?.state,
    ctx.readStoredKeys(),
    row.storage_key,
    ctx.readStoredFile(row.storage_key, 'disk.ext4'),
    await readArtifactHolders(ctx.db, row.id),
  ]).toStrictEqual(['succeeded', [row.id], row.id, 'disk of a', []]);
});

test('it resolves a commit as done when the row exists', async () => {
  const ctx = await setupTest();

  const created = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const [operation] = await ctx.readCreates();

  invariant(operation, 'the create ran as an operation');

  const resolveCommit = ctx.findStep('commit');
  const context = { operationId: operation.id, targetId: created.id, undoRecord: null };

  const found = await resolveCommit({ ...context, params: operation.params });

  const missing = await resolveCommit({
    ...context,
    params: ctx.operation.definition.parseParams({
      ...ctx.operation.definition.parseParams(operation.params),
      artifactId: 'img-missing',
    }),
  });

  expect([found, missing]).toStrictEqual(['succeeded', 'rerun']);
});

test('it ends the operation and drops the operation holder when a create succeeds', async () => {
  const ctx = await setupTest();

  const created = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const [operation] = await ctx.readCreates();
  const read = await readOperation(ctx.db, operation?.id ?? '');

  expect([read?.state, await readArtifactHolders(ctx.db, created.id)]).toStrictEqual([
    'succeeded',
    ['pin:owner'],
  ]);
});
