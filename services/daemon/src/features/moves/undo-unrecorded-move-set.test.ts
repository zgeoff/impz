import { expect, test } from 'bun:test';
import { createTestArtifactSets } from '../../test-utils/imp-ops/create-test-artifact-sets';
import { createTestMoveFileHolds } from '../../test-utils/imp-ops/create-test-move-file-holds';
import { readArtifactHolders } from '../../test-utils/vm/read-artifact-holders';
import { undoUnrecordedMoveSet } from './undo-unrecorded-move-set';

async function setupTest() {
  const host = await createTestArtifactSets();

  return {
    ...host,
    undo: () =>
      undoUnrecordedMoveSet(
        {
          db: host.db,
          fileHolds: createTestMoveFileHolds(host.db),
          findRunner: () => host.runner,
        },
        'ticket-a',
      ),
  };
}

test('it drops an interrupted capture’s holds and keeps a set sharing its old holder', async () => {
  const ctx = await setupTest();
  const captured = await ctx.createImage('imp-a', 'the captured disk');
  const shared = await ctx.createImage('imp-b', 'the disk in the published set');

  await ctx.artifacts.holdArtifact(captured.id, { holder: 'set:move/ticket-a' });

  await ctx.sets.publishSet({
    name: 'kept',
    repository: 'peer',
    artifactIds: [shared.id],
    holder: 'set:move/ticket-a',
    annotations: {},
  });

  await ctx.undo();

  expect({
    captured: await readArtifactHolders(ctx.db, captured.id),
    shared: await readArtifactHolders(ctx.db, shared.id),
  }).toStrictEqual({
    captured: ['pin:test'],
    shared: ['pin:test', 'set:move/ticket-a'],
  });
});

test('it keeps every hold and fails when another holder has the set of the move', async () => {
  const ctx = await setupTest();
  const captured = await ctx.createImage('imp-a', 'the captured disk');

  await ctx.artifacts.holdArtifact(captured.id, { holder: 'set:move/ticket-a' });

  await ctx.sets.publishSet({
    name: 'move/ticket-a',
    repository: 'peer',
    artifactIds: [captured.id],
    holder: 'pin:other',
    annotations: {},
  });

  await expect(ctx.undo()).rejects.toThrow();

  await expect(readArtifactHolders(ctx.db, captured.id)).resolves.toStrictEqual([
    'pin:other',
    'pin:test',
    'set:move/ticket-a',
  ]);
});
