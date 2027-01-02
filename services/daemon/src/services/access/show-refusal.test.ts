import { expect, test } from 'bun:test';
import { buildAddressTakenRefusal } from '../../core/errors/build-address-taken-refusal';
import { buildRamBudgetRefusal } from '../../core/host-memory/build-ram-budget-refusal';
import { buildRefused } from '../../core/tables/refused';
import { buildMockImpAttributes } from '../../test-utils/services/build-mock-imp-attributes';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { showRefusal } from './show-refusal';

test('it names the imp that has the address to a caller who may read it', () => {
  const caller = buildMockPrincipal({ grants: [{ scope: 'read', on: { names: ['dev-*'] } }] });

  const refused = buildAddressTakenRefusal(
    { kind: 'imp', name: 'shop/web', message: 'the address of shop/web is taken' },
    {
      fullMessage: 'the address of shop/web is that of dev-a',
      holder: buildMockImpAttributes({ name: 'dev-a' }),
    },
  );

  const shown = showRefusal(refused, { principal: caller, nowMs: 1_000_000 });

  expect(shown).toStrictEqual(
    buildRefused('CONFLICT', 'the address of shop/web is that of dev-a', {
      kind: 'imp',
      name: 'shop/web',
    }),
  );
});

test.each([
  { title: 'that the caller may not read', holder: buildMockImpAttributes({ name: 'prod' }) },
  { title: 'that no caller may hear of', holder: null },
])('it leaves out an imp $title', (row) => {
  const caller = buildMockPrincipal({ grants: [{ scope: 'read', on: { names: ['dev-*'] } }] });

  const refused = buildAddressTakenRefusal(
    { kind: 'imp', name: 'shop/web', message: 'the address of shop/web is taken' },
    { fullMessage: 'the address of shop/web is that of another imp', holder: row.holder },
  );

  const shown = showRefusal(refused, { principal: caller, nowMs: 1_000_000 });

  expect(shown).toStrictEqual(
    buildRefused('CONFLICT', 'the address of shop/web is taken', {
      kind: 'imp',
      name: 'shop/web',
    }),
  );
});

test('it shows a caller the imps it may manage that keep their memory, and counts the rest', () => {
  const caller = buildMockPrincipal({ grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] });

  const refused = buildRamBudgetRefusal({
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

  const shown = showRefusal(refused, { principal: caller, nowMs: 1_000_000 });

  expect(shown).toStrictEqual(
    buildRefused('RAM_BUDGET_EXCEEDED', refused.message, {
      budgetMib: 4096,
      usedMib: 4000,
      requestedMib: 512,
      neededMib: 416,
      protected: [{ name: 'dev-a', ramMib: 1024, leased: true, busy: false }],
      protectedHidden: 1,
    }),
  );
});

test('it hides every imp that keeps its memory from a caller that may only read them', () => {
  const caller = buildMockPrincipal({ grants: [{ scope: 'read', on: { names: ['dev-*'] } }] });

  const refused = buildRamBudgetRefusal({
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

  const shown = showRefusal(refused, { principal: caller, nowMs: 1_000_000 });

  expect(shown.data).toStrictEqual({
    budgetMib: 4096,
    usedMib: 4000,
    requestedMib: 512,
    neededMib: 416,
    protected: [],
    protectedHidden: 1,
  });
});

test('it passes a refusal with nothing to hide as it is', () => {
  const refused = buildRefused('BUSY', 'The imp is in use.');
  const shown = showRefusal(refused, { principal: buildMockPrincipal(), nowMs: 1_000_000 });

  expect(shown).toBe(refused);
});
