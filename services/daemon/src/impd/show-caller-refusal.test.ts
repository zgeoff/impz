import { expect, test } from 'bun:test';
import { buildRamBudgetRefusal } from '../core/host-memory/build-ram-budget-refusal';
import { buildMockImpAttributes } from '../test-utils/services/build-mock-imp-attributes';
import { showCallerRefusal } from './show-caller-refusal';

test('it only counts the imps that keep their memory when the work has no caller', () => {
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

  const shown = showCallerRefusal(refused, null, 1_000_000);

  expect(shown).toStrictEqual({
    kind: 'refused',
    code: 'RAM_BUDGET_EXCEEDED',
    message: refused.message,
    data: {
      budgetMib: 4096,
      usedMib: 4000,
      requestedMib: 512,
      neededMib: 416,
      protected: [],
      protectedHidden: 1,
    },
  });
});
