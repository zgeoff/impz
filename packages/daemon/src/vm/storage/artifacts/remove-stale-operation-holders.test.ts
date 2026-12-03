import { expect, test } from 'bun:test';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { ArtifactCreateParamsSchema } from './artifact-create-params';
import { readArtifactHolders } from './read-artifact-holders';
import { removeStaleOperationHolders } from './remove-stale-operation-holders';

async function setupTest() {
  const ctx = await createTestArtifacts();

  ctx.seedImpDisk('imp-a', 'disk of a');

  const held = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const queueCreate = async () => {
    const queued = await ctx.runner.start(ctx.operation.definition, {
      params: ArtifactCreateParamsSchema.parse({
        artifactId: 'tpl-queued',
        kind: 'template',
        origin: null,
        parentId: null,
        source: { kind: 'imp-disk', impId: 'imp-a' },
        meta: null,
        tag: null,
        holder: null,
      }),
      principal: 'impd',
      targetId: 'tpl-queued',
      parentId: null,
      retryKey: null,
    });

    return queued.operationId;
  };

  return { ...ctx, held, queueCreate };
}

test('it drops the holder of an operation that is not open and keeps the holder of one that is', async () => {
  const ctx = await setupTest();
  const open = await ctx.queueCreate();

  await ctx.artifacts.holdArtifact(ctx.held.id, { holder: `operation:${open}` });
  await ctx.artifacts.holdArtifact(ctx.held.id, { holder: 'operation:gone' });

  const dropped = await removeStaleOperationHolders(ctx.db);
  const holders = await readArtifactHolders(ctx.db, ctx.held.id);

  expect([dropped, holders]).toStrictEqual([1, [`operation:${open}`, 'pin:owner']]);
});

test('it keeps a holder that no operation names', async () => {
  const ctx = await setupTest();

  await ctx.artifacts.holdArtifact(ctx.held.id, { holder: 'imp:imp-a' });

  await removeStaleOperationHolders(ctx.db);

  const holders = await readArtifactHolders(ctx.db, ctx.held.id);

  expect(holders).toStrictEqual(['imp:imp-a', 'pin:owner']);
});
