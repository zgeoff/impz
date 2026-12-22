import { expect, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { readArtifactHolders } from '../../../test-utils/vm/read-artifact-holders';
import { ARTIFACT_CREATE_KIND } from './constants';
import { removeStaleOperationHolders } from './remove-stale-operation-holders';

async function setupTest() {
  const ctx = await createTestArtifacts();

  const readCreates = () => readOperationsOfKind(ctx.db, ARTIFACT_CREATE_KIND);

  const startFrozen = async (stopAfterCalls: number) => {
    let calls = 0;

    const frozen = ctx.createStack({
      withTransaction: (run) => {
        calls += 1;

        return calls <= stopAfterCalls
          ? ctx.db.transaction().execute(run)
          : new Promise<never>(() => {});
      },
    });

    ignoreRejection(
      frozen.artifacts.createArtifact({
        kind: 'checkpoint',
        origin: { impId: 'imp-a' },
        source: { kind: 'imp-disk', impId: 'imp-a' },
        tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
      }),
      'the cut host never finishes this call, and the test reads what recovery leaves',
    );

    await waitFor(async () => {
      const operations = await readCreates();

      expect(operations).toHaveLength(1);
    });
  };

  return { ...ctx, readCreates, startFrozen };
}

test('it drops the holder of an operation that is queued', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const heldResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const held = ctx.requireCreated(heldResult);

  await ctx.startFrozen(1);

  const [, queued] = await ctx.readCreates();

  await ctx.artifacts.holdArtifact(held.id, { holder: `operation:${queued?.id}` });

  const dropped = await removeStaleOperationHolders(ctx.db);

  expect({
    state: queued?.state,
    dropped,
    holders: await readArtifactHolders(ctx.db, held.id),
  }).toStrictEqual({ state: 'queued', dropped: 1, holders: ['pin:owner'] });
});

test('it drops the holder of an operation that has ended', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const heldResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const held = ctx.requireCreated(heldResult);

  await ctx.artifacts.holdArtifact(held.id, { holder: 'operation:gone' });

  const dropped = await removeStaleOperationHolders(ctx.db);

  expect({ dropped, holders: await readArtifactHolders(ctx.db, held.id) }).toStrictEqual({
    dropped: 1,
    holders: ['pin:owner'],
  });
});

test('it keeps the holder of an operation that is running', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const heldResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const held = ctx.requireCreated(heldResult);

  const cut = ctx.createStack({
    storage: { ...ctx.storage, captureArtifactDisk: () => new Promise<number>(() => {}) },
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

    expect(operations.map((operation) => operation.state)).toStrictEqual(['succeeded', 'running']);
  });

  const [, running] = await ctx.readCreates();

  await ctx.artifacts.holdArtifact(held.id, { holder: `operation:${running?.id}` });

  const dropped = await removeStaleOperationHolders(ctx.db);

  expect({ dropped, holders: await readArtifactHolders(ctx.db, held.id) }).toStrictEqual({
    dropped: 0,
    holders: [`operation:${running?.id}`, 'pin:owner'],
  });
});

test('it keeps a holder that no operation names', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const heldResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const held = ctx.requireCreated(heldResult);

  await ctx.artifacts.holdArtifact(held.id, { holder: 'imp:imp-a' });

  await removeStaleOperationHolders(ctx.db);

  const holders = await readArtifactHolders(ctx.db, held.id);

  expect(holders).toStrictEqual(['imp:imp-a', 'pin:owner']);
});
