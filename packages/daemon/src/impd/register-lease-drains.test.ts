import { expect, test } from 'bun:test';
import type { LeaseDrain } from '../host-net/leases/types';
import { buildMockSlotLease } from '../test-utils/host-net/build-mock-slot-lease';
import { registerLeaseDrains } from './register-lease-drains';

function setupTest() {
  const registered: LeaseDrain[] = [];
  const drained: string[] = [];

  registerLeaseDrains({
    network: {
      registerDrain: (drain) => {
        registered.push(drain);
      },
    },
    egress: {
      releaseSlot: () => Promise.resolve(),
      flushFlows: () => Promise.resolve(),
      drainResolver: (address) => {
        drained.push(address);

        return Promise.resolve();
      },
    },
    broker: { forgetImp: () => Promise.resolve() },
    proxyHolder: { proxy: null },
  });

  return { registered, drained };
}

test('#registerLeaseDrains registers a drain for each service that keeps state for a guest', () => {
  const ctx = setupTest();

  expect(ctx.registered.map((drain) => drain.name)).toStrictEqual([
    'egress',
    'conntrack',
    'resolver',
    'broker',
    'wake-proxy',
  ]);
});

test('#registerLeaseDrains drains the resolver of the outside address of the lease', async () => {
  const ctx = setupTest();
  const resolver = ctx.registered.find((drain) => drain.name === 'resolver');

  await resolver?.drain(buildMockSlotLease({ outsideIp: '10.66.0.6' }));

  expect(ctx.drained).toStrictEqual(['10.66.0.6']);
});
