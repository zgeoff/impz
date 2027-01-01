import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { removeImp } from '../../test-utils/platform/remove-imp';
import { seedImpClaim } from '../../test-utils/platform/seed-imp-claim';
import { seedRunningImp } from '../../test-utils/platform/seed-running-imp';
import { createTestPreparedSessions } from '../../test-utils/vm/create-test-prepared-sessions';

async function setupTest() {
  const clock = createFakeClock();

  const database = await createTestDatabase(clock.now);
  const sessions = await createTestPreparedSessions(database.db);

  return { db: database.db, sessions, clock };
}

test('it knows a session that it recorded, and no other', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'ash', slot: 0, ip: '10.66.0.2' });
  const other = await seedRunningImp(ctx, { name: 'birch', slot: 1, ip: '10.66.0.6' });

  const refused = await ctx.sessions.write(imp.id, {
    generation: 'gen-a',
    listed: [],
    signal: undefined,
  });

  const known = {
    own: await ctx.sessions.probe(imp.id, 'gen-a'),
    later: await ctx.sessions.probe(imp.id, 'gen-b'),
    otherImp: await ctx.sessions.probe(other.id, 'gen-a'),
  };

  expect({ refused, known }).toStrictEqual({
    refused: null,
    known: { own: true, later: false, otherImp: false },
  });
});

test('it keeps an earlier session that the guest still lists', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'ash' });

  await ctx.sessions.write(imp.id, { generation: 'gen-a', listed: [], signal: undefined });
  await ctx.sessions.write(imp.id, { generation: 'gen-b', listed: ['gen-a'], signal: undefined });

  const known = await Promise.all([
    ctx.sessions.probe(imp.id, 'gen-a'),
    ctx.sessions.probe(imp.id, 'gen-b'),
  ]);

  expect(known).toStrictEqual([true, true]);
});

test('it drops an earlier session that the guest no longer lists', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'ash' });

  await ctx.sessions.write(imp.id, { generation: 'gen-a', listed: [], signal: undefined });
  await ctx.sessions.write(imp.id, { generation: 'gen-b', listed: [], signal: undefined });

  const known = await Promise.all([
    ctx.sessions.probe(imp.id, 'gen-a'),
    ctx.sessions.probe(imp.id, 'gen-b'),
  ]);

  expect(known).toStrictEqual([false, true]);
});

test('it keeps the time of the first record when it takes the same session twice', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_700_000_000_000);

  const imp = await seedRunningImp(ctx, { name: 'ash' });

  await ctx.sessions.write(imp.id, { generation: 'gen-a', listed: [], signal: undefined });

  ctx.clock.advance(5000);

  await ctx.sessions.write(imp.id, { generation: 'gen-a', listed: [], signal: undefined });

  const rows = await ctx.db.selectFrom('prepared_sessions').selectAll().execute();

  expect(rows).toStrictEqual([{ imp_id: imp.id, generation: 'gen-a', at_ms: 1_700_000_000_000 }]);
});

test('it forgets the sessions of an imp that is removed', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'ash' });

  await ctx.sessions.write(imp.id, { generation: 'gen-a', listed: [], signal: undefined });

  await removeImp(ctx.db, imp.id);

  await expect(ctx.sessions.probe(imp.id, 'gen-a')).resolves.toBeFalse();
});

test('it answers with the refusal of an imp that is gone', async () => {
  const ctx = await setupTest();

  const refused = await ctx.sessions.write('imp-gone', {
    generation: 'gen-a',
    listed: [],
    signal: undefined,
  });

  expect(refused).toStrictEqual({
    kind: 'refused',
    code: 'NOT_FOUND',
    message: 'The imp no longer exists.',
  });
});

test('it answers with the refusal of the claim on an imp, and records nothing', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'ash' });

  await seedImpClaim(ctx, imp.id);

  const refused = await ctx.sessions.write(imp.id, {
    generation: 'gen-a',
    listed: [],
    signal: undefined,
  });

  const known = await ctx.sessions.probe(imp.id, 'gen-a');

  expect({ refused, known }).toStrictEqual({
    refused: { kind: 'refused', code: 'MOVING', message: 'the imp is moving' },
    known: false,
  });
});

test('it changes nothing when the open is out of time', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'ash' });

  await ctx.sessions.write(imp.id, { generation: 'gen-a', listed: [], signal: undefined });

  const deadline = new AbortController();

  const writing = ctx.sessions.write(imp.id, {
    generation: 'gen-b',

    // read in the middle of the write, after its first check of the signal
    get listed() {
      deadline.abort(new Error('open timed out'));

      return [];
    },
    signal: deadline.signal,
  });

  await expect(writing).rejects.toThrow('open timed out');

  const known = await Promise.all([
    ctx.sessions.probe(imp.id, 'gen-a'),
    ctx.sessions.probe(imp.id, 'gen-b'),
  ]);

  expect(known).toStrictEqual([true, false]);
});
