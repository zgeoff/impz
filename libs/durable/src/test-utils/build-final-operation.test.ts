import { expect, test } from 'bun:test';
import { buildFinalOperation } from './build-final-operation';

test('it builds three steps with the final one in the middle', () => {
  const shelf = buildFinalOperation({ effects: [], answers: [] });

  expect(shelf.steps.map((step) => [step.name, step.isFinal])).toStrictEqual([
    ['stage', false],
    ['swap', true],
    ['boot', false],
  ]);
});
