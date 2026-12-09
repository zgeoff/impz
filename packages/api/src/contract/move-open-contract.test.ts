import { expect, test } from 'bun:test';
import { collectLenientInputs } from './collect-lenient-inputs';
import { moveOpenContract } from './move-open-contract';

test('it refuses an unknown key in every object of every procedure input', () => {
  expect(collectLenientInputs(moveOpenContract)).toStrictEqual([]);
});
