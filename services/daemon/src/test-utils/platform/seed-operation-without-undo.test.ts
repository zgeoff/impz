import { expect, test } from 'bun:test';
import { readOperation } from '@impz/durable';
import { createTestDatabase } from './create-test-database';
import { seedOperation } from './seed-operation';
import { seedOperationWithoutUndo } from './seed-operation-without-undo';

test.each([
  { marker: null, hasRecord: false },
  { marker: 'null', hasRecord: true },
] as const)('it stores the marker $marker for the named failed step only', async (row) => {
  const ctx = await createTestDatabase();

  const input = {
    kind: 'room.tidy',
    params: { room: 'hall' },
    targetId: 'hall',
    state: 'undoing',
    nowMs: 1_800_000_000_000,
  } as const;

  const legacy = await seedOperation(ctx.db, input);
  const other = await seedOperation(ctx.db, input);

  await seedOperationWithoutUndo(ctx.db, legacy, 'run', row.marker);

  const legacyRow = await readOperation(ctx.db, legacy);
  const otherRow = await readOperation(ctx.db, other);

  expect({
    legacy: legacyRow?.steps[0]?.hasUndoRecord,
    value: legacyRow?.steps[0]?.undoRecord,
    other: otherRow?.steps[0]?.hasUndoRecord,
  }).toStrictEqual({ legacy: row.hasRecord, value: null, other: true });
});
