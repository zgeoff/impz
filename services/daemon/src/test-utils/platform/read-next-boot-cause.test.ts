import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { readNextBootCause } from './read-next-boot-cause';
import { seedImpFact } from './seed-imp-fact';
import { seedRunningImp } from './seed-running-imp';

test('it reads the cause that the end of a VM left for the next boot', async () => {
  const ctx = await createTestDatabase();
  const running = await seedRunningImp(ctx);
  const before = await readNextBootCause(ctx.db, running.id);

  await seedImpFact(ctx.db, running.id, {
    kind: 'stopped',
    how: 'vm-gone',
    fault: null,
    oom: false,
    awakeUntil: new Date(50),
  });

  const after = await readNextBootCause(ctx.db, running.id);

  expect([before, after]).toStrictEqual([null, 'recovery']);
});
