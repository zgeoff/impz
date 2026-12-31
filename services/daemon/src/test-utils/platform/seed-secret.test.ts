import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { readSecret } from '../../services/secrets-and-grants/storage/read-secret';
import { createTestDatabase } from './create-test-database';
import { seedSecret } from './seed-secret';

async function setupTest() {
  const clock = createFakeClock();

  const database = await createTestDatabase(clock.now);

  return { ...database, clock };
}

test('it stores the secret with the time of the database clock', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_700_000_000_000);

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });

  const secret = await readSecret(ctx.db, 'gh');

  expect(secret?.createdAt).toStrictEqual(new Date(1_700_000_000_000));
});
