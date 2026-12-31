import { expect, expectTypeOf, test } from 'bun:test';
import type { Fallback as ApiFallback } from '@impz/api';
import type { Fallback } from '../imps-contract/types';

test('it keeps the fallback of the vm layer and the api in step', () => {
  expectTypeOf<Fallback>().toExtend<ApiFallback>();
  expectTypeOf<ApiFallback>().toExtend<Fallback>();

  expect(true).toBeTrue();
});
