import { expect, test } from 'bun:test';
import { buildMockImpAttributes } from '../../test-utils/identity/build-mock-imp-attributes';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildRamBudgetError } from '../../vm/imps-contract/ram-budget-error';
import { toCallerError } from './to-caller-error';

function setupTest() {
  return {
    viewAs: (principal: ReturnType<typeof buildMockPrincipal>) => ({
      principal,
      nowMs: 1_000_000,
    }),
  };
}

test('it shows a caller the protected imps it may manage, and counts the rest', () => {
  const ctx = setupTest();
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

  expect(toCallerError(error, ctx.viewAs(caller))).toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: {
      neededMib: 416,
      protected: [{ name: 'dev-a', ramMib: 1024, leased: true, busy: false }],
      protectedHidden: 1,
    },
  });
});

test('it hides every protected imp from a caller that may only read them', () => {
  const ctx = setupTest();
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

  expect(toCallerError(error, ctx.viewAs(caller))).toMatchObject({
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
  const ctx = setupTest();

  const error = new Error('boom');

  const viewer = ctx.viewAs(buildMockPrincipal());

  expect(toCallerError(error, viewer)).toBe(error);
});
