import { expect, expectTypeOf, test } from 'bun:test';
import type { Fallback as ApiFallback } from '@impz/api';
import type { Fallback } from '../imps-contract/types';
import type { WakeOutcome } from './wake-outcome';

test('it keeps the fallback of the vm layer and the api in step', () => {
  expectTypeOf<Fallback>().toExtend<ApiFallback>();
  expectTypeOf<ApiFallback>().toExtend<Fallback>();

  expect(true).toBeTrue();
});

test('it gives a wake that booted its fallback and one that restored none', () => {
  expectTypeOf<Extract<WakeOutcome, { kind: 'booted' }>['fallback']>().toEqualTypeOf<Fallback>();
  expectTypeOf<Extract<WakeOutcome, { kind: 'restored' }>>().not.toHaveProperty('fallback');

  expect(true).toBeTrue();
});
