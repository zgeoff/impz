import { expect, test } from 'bun:test';
import { createTestArtifactSets } from '../../test-utils/imp-ops/create-test-artifact-sets';
import { createTestMoveFileHolds } from '../../test-utils/imp-ops/create-test-move-file-holds';
import { readArtifactHolders } from '../../test-utils/vm/read-artifact-holders';
import { undoUnrecordedMoveSet } from './undo-unrecorded-move-set';

test('it drops an interrupted capture’s holds and keeps a set sharing its old holder', async () => {
  const ctx = await createTestArtifactSets();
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

  await undoUnrecordedMoveSet(
    {
      db: ctx.db,
      fileHolds: createTestMoveFileHolds(ctx.db),
      sets: ctx.sets,
      findRunner: () => ctx.runner,
    },
    'ticket-a',
    'capture',
  );

  expect({
    captured: await readArtifactHolders(ctx.db, captured.id),
    shared: await readArtifactHolders(ctx.db, shared.id),
  }).toStrictEqual({
    captured: ['pin:test'],
    shared: ['pin:test', 'set:move/ticket-a'],
  });
});
