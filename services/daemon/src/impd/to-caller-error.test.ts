import { expect, test } from 'bun:test';
import { buildRamBudgetError } from '../core/host-memory/ram-budget-error';
import { buildMockImpAttributes } from '../test-utils/services/build-mock-imp-attributes';
import { buildMockPrincipal } from '../test-utils/services/build-mock-principal';
import { toCallerError } from './to-caller-error';

test('it shows a caller the protected imps it may manage, and counts the rest', () => {
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });

  const error = buildRamBudgetError({
    budgetMib: 4096,
    usedMib: 4000,
    requestedMib: 512,
    protected: [
      {
        name: 'dev-a',
        ramMib: 1024,
        leased: true,
        busy: false,
        attributes: buildMockImpAttributes({ name: 'dev-a' }),
      },
      {
        name: 'prod',
        ramMib: 2048,
        leased: false,
        busy: true,
        attributes: buildMockImpAttributes({ name: 'prod' }),
      },
    ],
  });

  expect(toCallerError(error, { principal: caller, nowMs: 1_000_000 })).toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: {
      neededMib: 416,
      protected: [{ name: 'dev-a', ramMib: 1024, leased: true, busy: false }],
      protectedHidden: 1,
    },
  });
});

test('it hides every protected imp from a caller that may only read them', () => {
  const caller = buildMockPrincipal({ grants: [{ scope: 'read', on: { names: ['dev-*'] } }] });

  const error = buildRamBudgetError({
    budgetMib: 4096,
    usedMib: 4000,
    requestedMib: 512,
    protected: [
      {
        name: 'dev-a',
        ramMib: 1024,
        leased: true,
        busy: false,
        attributes: buildMockImpAttributes({ name: 'dev-a' }),
      },
    ],
  });

  expect(toCallerError(error, { principal: caller, nowMs: 1_000_000 })).toMatchObject({
    data: { protected: [], protectedHidden: 1 },
  });
});

test('it hides every protected imp from an event’s reader', () => {
  const error = buildRamBudgetError({
    budgetMib: 4096,
    usedMib: 4000,
    requestedMib: 512,
    protected: [
      {
        name: 'dev-a',
        ramMib: 1024,
        leased: true,
        busy: false,
        attributes: buildMockImpAttributes({ name: 'dev-a' }),
      },
    ],
  });

  expect(toCallerError(error, null)).toMatchObject({
    data: { protected: [], protectedHidden: 1 },
  });
});

test('it passes an error with nothing to hide as it is', () => {
  const error = new Error('boom');

  const viewer = { principal: buildMockPrincipal(), nowMs: 1_000_000 };

  expect(toCallerError(error, viewer)).toBe(error);
});
