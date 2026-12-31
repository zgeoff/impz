import { expectTypeOf, test } from 'bun:test';
import type { EgressDeps } from './egress-service';
import type { PolicyImps } from './types';

test('it takes no core that can wait for an imp', () => {
  expectTypeOf<
    Omit<PolicyImps, 'withImp'> & { readonly withImp: () => Promise<void> }
  >().not.toExtend<PolicyImps>();

  expectTypeOf<
    Omit<PolicyImps, 'tryWithImp'> & { readonly tryWithImp: () => Promise<void> }
  >().not.toExtend<PolicyImps>();

  expectTypeOf<
    Omit<PolicyImps, 'withImp'> & { readonly withImp: () => Promise<void> }
  >().not.toExtend<EgressDeps['imps']>();

  expectTypeOf<Omit<PolicyImps, 'withImp' | 'tryWithImp'>>().toExtend<PolicyImps>();
});
