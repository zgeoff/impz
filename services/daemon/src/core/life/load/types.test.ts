import { expect, expectTypeOf, test } from 'bun:test';
import type { Fallback } from '../../../vm/imps-contract/types';
import type { WakeOutcome } from './types';

test('it gives a wake that booted its fallback and one that restored none', () => {
  expectTypeOf<Extract<WakeOutcome, { kind: 'booted' }>['fallback']>().toEqualTypeOf<Fallback>();
  expectTypeOf<Extract<WakeOutcome, { kind: 'restored' }>>().not.toHaveProperty('fallback');

  expect(true).toBeTrue();
});
