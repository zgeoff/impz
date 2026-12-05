import { expect, test } from 'bun:test';
import { createRefusalBudget } from './refusal-budget';

test('it counts an imp’s entries up to the budget, and refuses the next in the same second', () => {
  const budget = createRefusalBudget({ perSecond: 2, now: () => 5000 });
  const claims = [budget.tryClaim('imp-1'), budget.tryClaim('imp-1'), budget.tryClaim('imp-1')];

  expect(claims).toStrictEqual([true, true, false]);
});

test('it keeps a budget of its own for each imp', () => {
  const budget = createRefusalBudget({ perSecond: 1, now: () => 5000 });

  budget.tryClaim('imp-1');

  expect(budget.tryClaim('imp-2')).toBeTrue();
});

test('it gives an imp its whole budget again once the next second starts', () => {
  const clock = { durationMs: 5999 };
  const budget = createRefusalBudget({ perSecond: 1, now: () => clock.durationMs });

  budget.tryClaim('imp-1');

  clock.durationMs = 6000;

  expect(budget.tryClaim('imp-1')).toBeTrue();
});

test('it drops the count of each key it does not keep, and leaves the kept keys alone', () => {
  const budget = createRefusalBudget({ perSecond: 1, now: () => 5000 });

  budget.tryClaim('lease-1');
  budget.tryClaim('lease-2');
  budget.forgetExcept((key) => key === 'lease-2');

  expect([budget.tryClaim('lease-1'), budget.tryClaim('lease-2')]).toStrictEqual([true, false]);
});

test('it has a count for a key it claimed in this second, and none for a key it never claimed', () => {
  const budget = createRefusalBudget({ perSecond: 1, now: () => 5000 });

  budget.tryClaim('lease-1');

  expect([budget.hasCount('lease-1'), budget.hasCount('lease-2')]).toStrictEqual([true, false]);
});

test('it has no count for a key whose claim was in an earlier second', () => {
  const clock = { durationMs: 5000 };
  const budget = createRefusalBudget({ perSecond: 1, now: () => clock.durationMs });

  budget.tryClaim('lease-1');

  clock.durationMs = 6000;

  expect(budget.hasCount('lease-1')).toBeFalse();
});
