import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { sql } from 'kysely';
import invariant from 'tiny-invariant';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { createImage } from './create-image';
import { createImp, readImpById } from './list-imps';
import { updateImpState, writeImpStateChange } from './update-imp-state';

async function setupTest() {
  const clock = createFakeClock();

  const database = await createTestDatabase(clock.now);

  return { ...database, clock };
}

test('#updateImpState sets the state and the fields the change names', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const running = await updateImpState(ctx.db, imp.id, {
    reason: 'booted',
    state: 'running',
    vmId: 'v_first',
    firecrackerVersion: 'v1.17.0',
  });

  expect(running).toMatchObject({
    state: 'running',
    vmId: 'v_first',
    firecrackerVersion: 'v1.17.0',
  });
});

test('#updateImpState keeps the fields the change leaves out', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, {
    reason: 'booted',
    state: 'running',
    vmId: 'v_first',
  });

  await updateImpState(ctx.db, imp.id, {
    reason: 'slept',
    state: 'sleeping',
    vmId: null,
    sleptAt: new Date('2026-10-02T00:00:00Z'),
    firecrackerVersion: 'v1.17.0',
  });

  const failed = await updateImpState(ctx.db, imp.id, {
    reason: 'failed',
    state: 'error',
    error: 'boot timed out',
  });

  expect(failed).toMatchObject({
    state: 'error',
    error: 'boot timed out',
    sleptAt: new Date('2026-10-02T00:00:00Z'),
    firecrackerVersion: 'v1.17.0',
  });
});

test('#updateImpState keeps the oops hold through a change that writes no error', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, {
    reason: 'booted',
    state: 'running',
    vmId: 'v_first',
  });

  await updateImpState(ctx.db, imp.id, {
    reason: 'repaired',
    state: 'running',
    error: 'a kernel oops killed firecracker',
    hasOopsHold: true,
  });

  const slept = await updateImpState(ctx.db, imp.id, { reason: 'repaired', state: 'sleeping' });

  expect(slept).toMatchObject({ hasOopsHold: true, error: 'a kernel oops killed firecracker' });
});

test('#updateImpState ends the oops hold with an error write that does not set it', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, {
    reason: 'repaired',
    state: 'stopped',
    error: 'a kernel oops killed firecracker',
    hasOopsHold: true,
  });

  const failed = await updateImpState(ctx.db, imp.id, {
    reason: 'failed',
    state: 'error',
    error: 'boot timed out',
  });

  expect(failed).toMatchObject({ hasOopsHold: false, error: 'boot timed out' });
});

test('#updateImpState logs the change with its reason', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const head = await ctx.db.log.readHead();
  const running = await updateImpState(ctx.db, imp.id, { reason: 'booted', state: 'running' });
  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    { ev: 'ImpChanged', imp: running, reason: 'booted', seq: head + 1, at: expect.any(Date) },
  ]);
});

test('#updateImpState leaves the imp as it was when its event fails to write', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await sql`
    CREATE TRIGGER fail_point BEFORE INSERT ON events
    BEGIN SELECT RAISE(ABORT, 'fail point'); END
  `.execute(ctx.db);

  const update = updateImpState(ctx.db, imp.id, { reason: 'booted', state: 'running' });

  await expect(update).rejects.toThrow('fail point');

  const after = await readImpById(ctx.db, imp.id);

  expect(after?.state).toBe('creating');
});

test('#updateImpState counts a wake', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const woken = await updateImpState(ctx.db, imp.id, { reason: 'woke', state: 'running' });

  expect(woken.wakeCount).toBe(1);
});

test('#updateImpState adds the awake span to the awake time when the imp stops', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const running = await updateImpState(ctx.db, imp.id, { reason: 'booted', state: 'running' });

  invariant(running.awakeSince);

  const stopped = await updateImpState(ctx.db, imp.id, {
    reason: 'stopped',
    state: 'stopped',
    awakeUntil: new Date(running.awakeSince.getTime() + 5000),
  });

  expect(stopped.awakeMs).toBe(5000);
});

test('#updateImpState keeps the awake span of a running imp marked running again as adopted', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const awakeSince = Date.now() - 3_600_000;

  await ctx.db
    .updateTable('imps')
    .set({ state: 'running', awake_since: awakeSince })
    .where('id', '=', imp.id)
    .execute();

  const adopted = await updateImpState(ctx.db, imp.id, { reason: 'adopted', state: 'running' });

  expect(adopted.awakeSince).toStrictEqual(new Date(awakeSince));
});

test('#updateImpState throws for an imp that is not there', async () => {
  const ctx = await createTestDatabase();

  await expect(
    updateImpState(ctx.db, 'imp-missing', { reason: 'stopped', state: 'stopped' }),
  ).rejects.toThrow();
});

test('#updateImpState adds no awake time when a repair ends the span before its start', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const running = await updateImpState(ctx.db, imp.id, {
    reason: 'booted',
    state: 'running',
    vmId: 'v_first',
  });

  invariant(running.awakeSince);

  const repaired = await updateImpState(
    ctx.db,
    imp.id,
    {
      reason: 'repaired',
      state: 'stopped',
      vmId: null,
      awakeUntil: new Date(running.awakeSince.getTime() - 5000),
    },
    { state: 'running', vmId: 'v_first' },
  );

  expect(repaired?.awakeMs).toBe(running.awakeMs);
});

test('#updateImpState leaves an expected row whose vmId changed first', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, {
    reason: 'booted',
    state: 'running',
    vmId: 'v_first',
  });

  const stale = await updateImpState(
    ctx.db,
    imp.id,
    { reason: 'stopped', state: 'stopped', vmId: null },
    { state: 'running', vmId: 'v_other' },
  );

  expect(stale).toBeUndefined();
});

test('#updateImpState leaves an expected row that a new VM took over under the same state', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, {
    reason: 'booted',
    state: 'running',
    vmId: 'v_second',
  });

  const stale = await updateImpState(
    ctx.db,
    imp.id,
    { reason: 'stopped', state: 'stopped', vmId: null },
    { state: 'running', vmId: 'v_first' },
  );

  expect(stale).toBeUndefined();
});

test('#updateImpState clears the vmId when it stops the imp', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, {
    reason: 'booted',
    state: 'running',
    vmId: 'v_first',
  });

  const stopped = await updateImpState(ctx.db, imp.id, {
    reason: 'stopped',
    state: 'stopped',
    vmId: null,
  });

  expect(stopped).toMatchObject({ vmId: null });
});

test('#updateImpState applies the change while the row matches what it expects', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, {
    reason: 'booted',
    state: 'running',
    vmId: 'v_first',
  });

  const fresh = await updateImpState(
    ctx.db,
    imp.id,
    { reason: 'stopped', state: 'stopped', vmId: null },
    { state: 'running', vmId: 'v_first' },
  );

  expect(fresh).toMatchObject({ state: 'stopped', vmId: null });
});

test('#updateImpState matches an expected row with no VM', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const stopped = await updateImpState(
    ctx.db,
    imp.id,
    { reason: 'stopped', state: 'stopped' },
    { state: 'creating', vmId: null },
  );

  expect(stopped?.state).toBe('stopped');
});

test('#updateImpState keeps the firecracker version a compare-and-set write carries', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'stopped', state: 'stopped' });

  const running = await updateImpState(
    ctx.db,
    imp.id,
    { reason: 'booted', state: 'running', vmId: 'v_first', firecrackerVersion: 'v1.18.2' },
    { state: 'stopped', vmId: null },
  );

  expect(running?.firecrackerVersion).toBe('v1.18.2');
});

test('#updateImpState refuses a move the lifecycle table does not list', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'stopped', state: 'stopped' });

  await expect(
    updateImpState(ctx.db, imp.id, { reason: 'repaired', state: 'sleeping' }),
  ).rejects.toMatchObject({ code: 'INVALID_STATE' });
});

test('#updateImpState refuses a compare-and-set move the lifecycle table does not list', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'stopped', state: 'stopped' });

  await expect(
    updateImpState(
      ctx.db,
      imp.id,
      { reason: 'repaired', state: 'sleeping' },
      { state: 'stopped', vmId: null },
    ),
  ).rejects.toMatchObject({ code: 'INVALID_STATE' });
});

test('#writeImpStateChange writes inside the transaction of the caller, and returns null for an imp that is not as expected', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'booted', state: 'running', vmId: 'v_first' });

  const written = await ctx.db.transaction().execute((trx) =>
    writeImpStateChange(trx, {
      id: imp.id,
      at: 1_800_000_000_000,
      change: { reason: 'slept', state: 'sleeping', vmId: null },
      expected: { state: 'sleeping', vmId: null },
    }),
  );

  const read = await readImpById(ctx.db, imp.id);

  expect({ written, state: read?.state }).toStrictEqual({ written: null, state: 'running' });
});

test('#writeImpStateChange appends the event of the change in the same transaction', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpState(ctx.db, imp.id, { reason: 'booted', state: 'running', vmId: 'v_first' });
  await updateImpState(ctx.db, imp.id, { reason: 'slept', state: 'sleeping', vmId: null });

  await ctx.db.transaction().execute((trx) =>
    writeImpStateChange(trx, {
      id: imp.id,
      at: 1_800_000_000_000,
      change: { reason: 'woke', state: 'running', vmId: 'v_second' },
      expected: { state: 'sleeping', vmId: null },
    }),
  );

  const events = await readLoggedEvents(ctx.db, 0);

  expect(events.at(-1)).toMatchObject({ ev: 'ImpChanged', reason: 'woke' });
});

test('#updateImpState stamps a wake with the time of the database clock', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_700_000_000_000);

  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const woken = await updateImpState(ctx.db, imp.id, { reason: 'woke', state: 'running' });

  expect(woken.awakeSince).toStrictEqual(new Date(1_700_000_000_000));
});
