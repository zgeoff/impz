import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedImp } from '../../test-utils/platform/seed-imp';
import { seedImpClaim } from '../../test-utils/platform/seed-imp-claim';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedPartialImpClaim } from '../../test-utils/platform/seed-partial-imp-claim';
import { listImps, readImpById, removeImp } from './list-imps';

test('it reads the public claim fields without the claim key', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedImp(ctx);

  await seedImpClaim(ctx, imp.id);

  const read = await readImpById(ctx.db, imp.id);

  expect(read).toStrictEqual({
    ...imp,
    claim: {
      ownerMay: 'keep',
      isHidden: false,
      refusal: { kind: 'refused', code: 'MOVING', message: 'the imp is moving' },
    },
  });
});

test('it includes a claimed imp in the host inventory', async () => {
  const ctx = await createTestDatabase();
  const held = await seedImp(ctx, { name: 'ash', slot: 0, ip: '10.66.0.2' });
  const free = await seedImp(ctx, { name: 'birch', slot: 1, ip: '10.66.0.6' });

  await seedImpClaim(ctx, held.id);

  const records = await listImps(ctx.db);

  expect(records.map((imp) => imp.id)).toStrictEqual([held.id, free.id]);
});

test('it refuses to read a partial claim without exposing the claim key', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedImp(ctx);

  seedPartialImpClaim(ctx, imp.id, 'private-claim-key');

  const read = readImpById(ctx.db, imp.id);

  await expect(read).rejects.toThrow(`Invalid claim for imp ${imp.id}.`);
  await expect(read).rejects.not.toHaveProperty('cause');
});

test.each([
  ['removal', removeImp],
  [
    'move mark',
    (db: Parameters<typeof removeImp>[0], id: string) => updateImpMove(db, id, 'sending'),
  ],
])('it rolls back the %s of a claimed imp and logs no event', async (_label, write) => {
  const ctx = await createTestDatabase();
  const imp = await seedImp(ctx);

  await seedImpClaim(ctx, imp.id);

  const before = await runSql(ctx.db, 'SELECT * FROM imps');
  const head = await ctx.db.log.readHead();

  await expect(write(ctx.db, imp.id)).rejects.toThrow(`imp ${imp.id} is claimed`);

  const after = await runSql(ctx.db, 'SELECT * FROM imps');
  const logged = await readLoggedEvents(ctx.db, head);

  expect({ rows: after, logged }).toStrictEqual({ rows: before, logged: [] });
});
