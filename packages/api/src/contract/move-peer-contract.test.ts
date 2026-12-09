import { expect, test } from 'bun:test';
import { collectLenientInputs } from '../test-utils/collect-lenient-inputs';
import { movePeerContract } from './move-peer-contract';

test('it refuses an unknown key in every object of every procedure input', () => {
  expect(collectLenientInputs(movePeerContract)).toStrictEqual([]);
});
