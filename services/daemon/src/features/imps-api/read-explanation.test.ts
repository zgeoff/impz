import { expect, onTestFinished, test } from 'bun:test';
import { pruneEvents } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { seedSleepMeta } from '../../test-utils/vm/seed-sleep-meta';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { frozenClockMs: Date.UTC(2026, 0, 1) });

  await harness.createTestImage('base');

  const idleSleep = harness.impd.idleSleep;

  invariant(idleSleep);

  const imp = await createReadyImp(harness.client, { name: 'cedar' });

  // what the next look at the guest gives
  const followGuest = async (cpuMs: number) => {
    const [seen] = await harness.impd.tableCore.readViewImps([imp.id]);

    invariant(seen);

    await idleSleep.follow(seen, {
      kind: 'answered',
      cpuMs,
      atMs: harness.now(),
      reading: { tcpConnections: 0 },
    });
  };

  return {
    imp,
    client: harness.client,
    db: harness.db,
    fake: harness.fake,
    now: harness.now,
    advance: harness.advance,
    followGuest,
    openExec: () =>
      harness.imps.openGuest({ kind: 'name', name: 'cedar' }, { countAs: 'exec', mode: 'wake' }),
  };
}

test('it explains that an open connection keeps an imp awake', async () => {
  const ctx = await setupTest();

  await ctx.openExec();
  await ctx.followGuest(0);

  const explained = await ctx.client.imps.explain({ name: 'cedar' });

  expect(explained.awake).toStrictEqual({
    because: 'exec',
    message: 'A connection through impd is open, counted as exec.',
  });
});

test('it explains that its CPU keeps an imp awake', async () => {
  const ctx = await setupTest();

  await ctx.followGuest(0);

  ctx.advance(1000);

  await ctx.followGuest(900);

  const explained = await ctx.client.imps.explain({ name: 'cedar' });

  expect(explained.awake).toStrictEqual({
    because: 'cpu',
    message: expect.stringMatching(/^The guest used more than \d+% of one core\.$/u),
  });
});

test('it gives the cold boots of an imp newest first, after its old events are gone', async () => {
  const ctx = await setupTest();

  const startedAtMs = ctx.now();

  await ctx.client.imps.sleep({ name: 'cedar' });

  ctx.fake.queue('load', 'fail');
  ctx.advance(60_000);

  await ctx.client.imps.wake({ name: 'cedar' });

  await withImpTransaction(ctx.db, (trx) => pruneEvents(trx, Number.MAX_SAFE_INTEGER));

  const explained = await ctx.client.imps.explain({ name: 'cedar' });

  expect(explained.lastColdBoots).toStrictEqual([
    {
      bootId: expect.any(String),
      cause: 'wake_fallback',
      at: new Date(startedAtMs + 60_000).toISOString(),
    },
    { bootId: expect.any(String), cause: 'start', at: expect.any(String) },
  ]);
});

test('it says why the next wake of a sleeping imp is cold, and nothing keeps it awake', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.sleep({ name: 'cedar' });

  const meta = await readSleepMeta(ctx.db, ctx.imp.id);

  invariant(meta);

  await seedSleepMeta(ctx.db, ctx.imp.id, { ...meta, firecrackerVersion: 'v0.0.1' });

  const explained = await ctx.client.imps.explain({ name: 'cedar' });

  expect(explained).toStrictEqual({
    awake: null,
    claimed: null,
    parked: null,
    lastColdBoots: [expect.objectContaining({ cause: 'start' })],
    nextBootIsCold: [
      `firecrackerVersion changed (v0.0.1 → ${meta.firecrackerVersion ?? 'unknown'})`,
    ],
  });
});

test('it repeats what anyone else who wants a claimed imp is told', async () => {
  const ctx = await setupTest();

  await updateImpMove(ctx.db, ctx.imp.id, 'sending');

  const explained = await ctx.client.imps.explain({ name: 'cedar' });

  expect(explained.claimed).toStrictEqual({
    code: 'MOVING',
    message: expect.stringContaining('cedar is moving between hosts'),
  });
});
