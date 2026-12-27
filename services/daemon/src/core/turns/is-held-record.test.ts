import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { createTurns } from './create-turns';
import { isHeldRecord } from './is-held-record';

function setupTest() {
  return { turns: createTurns(() => {}) };
}

test('it rejects a different row carrying the hold of an active turn', async () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord({ id: 'aspen' });

  const active = await ctx.turns.withImp(imp.id, () =>
    ctx.turns.withRecord(imp, (held) => Promise.resolve(isHeldRecord({ ...held, id: 'birch' }))),
  );

  expect(active).toBe(false);
});

test('it expires the held record if the turn ends before a detached callback', async () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord();
  const gate = Promise.withResolvers<void>();
  const result = Promise.withResolvers<boolean>();

  await ctx.turns.withImp(imp.id, () => {
    result.resolve(
      ctx.turns.withRecord(imp, async (held) => {
        await gate.promise;

        return isHeldRecord(held);
      }),
    );

    return Promise.resolve();
  });

  gate.resolve();

  const active = await result.promise;

  expect(active).toBe(false);
});

test('it expires a record when its callback rejects', async () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord();
  const read = Promise.withResolvers<boolean>();

  await ctx.turns.withImp(imp.id, async () => {
    const kept = Promise.withResolvers<() => boolean>();

    const failed = ctx.turns.withRecord(imp, (held) => {
      kept.resolve(() => isHeldRecord(held));

      return Promise.reject(new Error('disk is full'));
    });

    await Promise.allSettled([failed]);

    read.resolve((await kept.promise)());
  });

  const active = await read.promise;

  expect(active).toBe(false);
});

test('it recognizes an outer record while a nested turn holds its own imp', async () => {
  const ctx = setupTest();
  const first = buildMockImpRecord({ id: 'maple' });
  const second = buildMockImpRecord({ id: 'ivy' });

  const active = await ctx.turns.withImp(first.id, () =>
    ctx.turns.withRecord(first, (outer) =>
      ctx.turns.tryWithImp(second.id, () =>
        ctx.turns.withRecord(second, (inner) =>
          Promise.resolve([isHeldRecord(outer), isHeldRecord(inner)]),
        ),
      ),
    ),
  );

  expect(active).toStrictEqual({ ran: true, value: [true, true] });
});
