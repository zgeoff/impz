import { expect, expectTypeOf, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildMockNewImp } from '../../test-utils/core/build-mock-new-imp';
import { requireAnswer } from '../../test-utils/core/require-answer';
import { buildCommitGate } from '../../test-utils/platform/build-commit-gate';
import { createImp } from '../../test-utils/platform/create-imp';
import { seedImpFact } from '../../test-utils/platform/seed-imp-fact';
import { readImpById } from '../rows/list-imps';
import type { ImpRecord } from '../rows/list-imps';
import { withImpTransaction } from '../rows/with-imp-transaction';
import { isHeldRecord } from '../turns/is-held-record';
import type { HeldRecord } from '../turns/types';
import { RECORD } from '../write-imp/constants';
import { updateLockedImpState } from './update-locked-imp-state';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {});

  return { db: harness.db, createTestImage: harness.createTestImage, turns: harness.impd.imps };
}

test('it moves a creating imp to stopped', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const stopped = await ctx.turns.withImpId(imp.id, (locked) => {
    invariant(locked);

    return updateLockedImpState(ctx.db, locked[RECORD], { kind: 'stopped' });
  });

  expect(stopped).toMatchObject({ state: 'stopped' });
});

test('it refuses a move the lifecycle table does not list', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpFact(ctx.db, imp.id, { kind: 'stopped' });

  const refusal = ctx.turns.withImpId(imp.id, (locked) => {
    invariant(locked);

    return updateLockedImpState(ctx.db, locked[RECORD], {
      kind: 'sleeping',
      how: 'vm-gone',
      sleptAt: new Date(1),
      oom: false,
      fault: null,
    });
  });

  await expect(refusal).rejects.toMatchObject({
    code: 'INVALID_STATE',
    data: { state: 'stopped', allowed: ['running'] },
  });
});

test('it refuses a record kept past the callback that held its lock', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const answer = await ctx.turns.withImpId(imp.id, (locked) => Promise.resolve(locked));

  const kept = requireAnswer(answer);

  invariant(kept);

  const refusal = updateLockedImpState(ctx.db, kept[RECORD], { kind: 'stopped' });

  await expect(refusal).rejects.toThrow(/a state write needs the imp's lock/u);
});

test('it refuses a plain imp record that carries no lock, and leaves the database as it was', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const plain = await readImpById(ctx.db, imp.id);

  invariant(plain);

  // Reflect.apply takes untyped arguments, the way a caller that lost the lock's type would call
  const called: unknown = Reflect.apply(updateLockedImpState, undefined, [
    ctx.db,
    plain,
    { kind: 'stopped' },
  ]);

  const refusal = Promise.resolve(called);

  await Promise.allSettled([refusal]);

  const after = await readImpById(ctx.db, imp.id);

  await expect(refusal).rejects.toThrow(/a state write needs the imp's lock/u);

  expect(after).toStrictEqual(plain);
});

test('it takes only an imp record that carries the lock, as its type says', () => {
  expectTypeOf<ImpRecord>().not.toExtend<HeldRecord>();
  expectTypeOf<Parameters<typeof updateLockedImpState>[1]>().toEqualTypeOf<HeldRecord>();
});

test('it refuses a row whose id changed during another imp’s turn', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('maple');

  const first = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'sprout', imageName: image.name, imageArtifactId: image.id }),
  );

  const second = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'blossom',
      slot: 1,
      ip: '10.66.0.6',
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const refusal = ctx.turns.withImpId(first.id, (held) => {
    invariant(held);

    return updateLockedImpState(ctx.db, { ...held[RECORD], id: second.id }, { kind: 'stopped' });
  });

  await expect(refusal).rejects.toThrow(/a state write needs the imp's lock/u);

  const after = await readImpById(ctx.db, second.id);

  expect(after).toStrictEqual(second);
});

test('it refuses a record passed outside the owning turn while its caller still holds it', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('pine');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const entered = Promise.withResolvers<HeldRecord>();
  const resume = Promise.withResolvers<void>();

  onTestFinished(() => {
    resume.resolve();
  });

  const owner = ctx.turns.withImpId(imp.id, (held) => {
    invariant(held);

    entered.resolve(held[RECORD]);

    return resume.promise;
  });

  const transferred = await entered.promise;

  const refused = updateLockedImpState(ctx.db, transferred, {
    kind: 'stopped',
  });

  await Promise.allSettled([refused]);

  resume.resolve();

  await owner;

  await expect(refused).rejects.toThrow(/a state write needs the imp's lock/u);

  const after = await readImpById(ctx.db, imp.id);

  expect(after).toStrictEqual(imp);
});

test('it rolls back a detached write that gets the database after its turn expires', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('spruce');

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const head = await ctx.db.log.readHead();

  const resume = Promise.withResolvers<void>();

  onTestFinished(() => {
    resume.resolve();
  });

  const answer = await ctx.turns.withImpId(imp.id, async (held) => {
    invariant(held);

    const entered = Promise.withResolvers<void>();

    const owner = withImpTransaction(ctx.db, () => {
      entered.resolve();

      return resume.promise;
    });

    await entered.promise;

    const write = updateLockedImpState(ctx.db, held[RECORD], { kind: 'stopped' });

    return { owner, write };
  });

  const queued = requireAnswer(answer);
  const observed = Promise.allSettled([queued.write]);

  resume.resolve();

  await queued.owner;
  await observed;

  const after = await readImpById(ctx.db, imp.id);
  const current = await ctx.db.log.readHead();

  expect({ after, current }).toStrictEqual({ after: imp, current: head });

  await expect(queued.write).rejects.toThrow(/a state write needs the imp's lock/u);
});

test.each(['before', 'after'] as const)(
  'it retains the turn when the driver pauses %s commit',
  async (moment) => {
    const ctx = await setupTest();
    const image = await ctx.createTestImage('sedge');

    const imp = await createImp(
      ctx.db,
      buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
    );

    const gate = buildCommitGate('imps', moment);
    const db = gate.wrap(ctx.db);
    const expired = Promise.withResolvers<void>();

    const owner = ctx.turns.withImpId(imp.id, async (held) => {
      invariant(held);

      const write = updateLockedImpState(db, held[RECORD], { kind: 'stopped' });

      await gate.reached;

      expired.resolve(
        waitFor(() => {
          expect(isHeldRecord(held[RECORD])).toBeFalse();
        }),
      );

      return { write };
    });

    await expired.promise;

    const occupied = ctx.turns.countTurnQueue(imp.id) > 0;

    gate.release();

    const result = await owner;
    const row = await requireAnswer(result).write;

    expect({
      occupied,
      after: ctx.turns.countTurnQueue(imp.id) > 0,
      state: row.state,
    }).toStrictEqual({
      occupied: true,
      after: false,
      state: 'stopped',
    });
  },
);
