import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../test-utils/core/build-mock-imp-record';
import { requireAnswer } from '../../test-utils/core/require-answer';
import { createTurns } from './create-turns';
import { isHeldRecord } from './is-held-record';
import { toHeldRecord } from './to-held-record';

function setupTest() {
  return { turns: createTurns(() => {}) };
}

test('it carries the turn through a fresh read of the same imp', async () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord();
  const next = buildMockImpRecord({ id: imp.id, name: 'renamed' });

  const observed = await ctx.turns.withImp(imp.id, () =>
    ctx.turns.withRecord(imp, (held) => {
      const refreshed = toHeldRecord(held, next);

      return Promise.resolve({ active: isHeldRecord(refreshed), name: refreshed.name });
    }),
  );

  expect(observed).toStrictEqual({ active: true, name: 'renamed' });
});

test('it refuses to transfer a turn between two imps', async () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord({ id: 'elm' });
  const other = buildMockImpRecord({ id: 'ash' });

  const refused = ctx.turns.withImp(imp.id, () =>
    ctx.turns.withRecord(imp, (held) => Promise.resolve(toHeldRecord(held, other))),
  );

  await expect(refused).rejects.toThrow(/own active turn/u);
});

test('it refuses a refresh after a turn has ended', async () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord();

  const kept = await ctx.turns.withImp(imp.id, () =>
    ctx.turns.withRecord(imp, (held) => Promise.resolve(held)),
  );

  expect(() => toHeldRecord(requireAnswer(kept), imp)).toThrow(/own active turn/u);
});
