import { expect, test } from 'bun:test';
import { pickCheckpointBudgetRefusal } from './pick-checkpoint-budget-refusal';

test.each([
  {
    name: 'a create one past the count',
    held: { count: 2, bytes: 20 },
    budget: { maxCount: 2, maxBytes: 0 },
    expected: { budget: 'count', limit: 2, used: 2, requested: 1 },
  },
  {
    name: 'a create at the count',
    held: { count: 1, bytes: 10 },
    budget: { maxCount: 2, maxBytes: 0 },
    expected: null,
  },
  {
    name: 'a create one past the bytes',
    held: { count: 1, bytes: 25 },
    budget: { maxCount: 0, maxBytes: 30 },
    expected: { budget: 'bytes', limit: 30, used: 25, requested: 10 },
  },
  {
    name: 'a create that fills the bytes exactly',
    held: { count: 1, bytes: 20 },
    budget: { maxCount: 0, maxBytes: 30 },
    expected: null,
  },
  {
    name: 'both budgets off',
    held: { count: 500, bytes: 5000 },
    budget: { maxCount: 0, maxBytes: 0 },
    expected: null,
  },
  {
    name: 'both budgets passed',
    held: { count: 3, bytes: 90 },
    budget: { maxCount: 3, maxBytes: 100 },
    expected: { budget: 'count', limit: 3, used: 3, requested: 1 },
  },
])('#pickCheckpointBudgetRefusal returns $name', (row) => {
  expect(pickCheckpointBudgetRefusal(row.held, row.budget, 10)).toStrictEqual(row.expected);
});
