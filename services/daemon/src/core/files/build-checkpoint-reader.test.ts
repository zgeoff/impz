import { expect, test } from 'bun:test';
import { buildMockNewCheckpoint } from '../../test-utils/features/build-mock-new-checkpoint';
import { seedAdoptedCheckpoint } from '../../test-utils/features/seed-adopted-checkpoint';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { buildCheckpointReader } from './build-checkpoint-reader';

test.each([
  { origin: '01945678-1111-7000-8000-abcdef123456' },
  { wasPending: false },
  { origin: null, wasPending: false },
  { origin: 'an-imp-name', wasPending: false },
  { origin: '01945678-1111-7000-8000-abcdef123456', wasPending: 0 },
  { origin: '01945678-1111-7000-8000-abcdef123456', wasPending: 'false' },
  { origin: '01945678-1111-7000-8000-abcdef123456', wasPending: false, needsNewIdentity: true },
])('it reads a checkpoint whose saved identity is %p without one', async (identity) => {
  const database = await createTestDatabase();
  const saved = await seedAdoptedCheckpoint(database.db, buildMockNewCheckpoint());

  await database.db
    .updateTable('artifacts')
    .set({ meta: JSON.stringify({ diskBytes: 16_384, identity }) })
    .where('id', '=', saved.id)
    .execute();

  const holders = { prefix: 'checkpoints:', except: 'checkpoints:pin:' };

  const held = await buildCheckpointReader(database.db).listHeld(holders, { id: saved.id });

  expect(held).toStrictEqual([{ ...saved, diskBytes: 16_384 }]);
});
