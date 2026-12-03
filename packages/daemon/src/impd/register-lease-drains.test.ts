import { expect, test } from 'bun:test';
import type { LeaseDrain } from '../host-net/leases/types';
import { buildMockSlotLease } from '../test-utils/host-net/build-mock-slot-lease';
import { registerLeaseDrains } from './register-lease-drains';

function setupTest(isNetnsOn: boolean) {
  const registered: LeaseDrain[] = [];
  const resolverDrained: string[] = [];
  const brokerDrained: string[] = [];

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
        resolverDrained.push(address);

        return Promise.resolve();
      },
    },
    broker: {
      forgetImp: () => Promise.resolve(),
      drainSource: (address) => {
        brokerDrained.push(address);

        return Promise.resolve();
      },
    },
    proxyHolder: { proxy: null },
    isNetnsOn,
  });

  return { registered, resolverDrained, brokerDrained };
}

test('#registerLeaseDrains registers a drain for each service that keeps state for a guest, and the resolver and broker listener with namespaces on', () => {
  const ctx = setupTest(true);

  expect(ctx.registered.map((drain) => drain.name)).toStrictEqual([
    'egress',
    'conntrack',
    'resolver',
    'broker-listener',
    'broker',
    'wake-proxy',
  ]);
});

test('#registerLeaseDrains registers no resolver or broker listener drain with namespaces off', () => {
  const ctx = setupTest(false);

  expect(ctx.registered.map((drain) => drain.name)).toStrictEqual([
    'egress',
    'conntrack',
    'broker',
    'wake-proxy',
  ]);
});

test('#registerLeaseDrains drains the resolver and the broker listener of the outside address of the lease', async () => {
  const ctx = setupTest(true);
  const lease = buildMockSlotLease({ outsideIp: '10.66.0.6' });

  await ctx.registered.find((drain) => drain.name === 'resolver')?.drain(lease);
  await ctx.registered.find((drain) => drain.name === 'broker-listener')?.drain(lease);

  expect([ctx.resolverDrained, ctx.brokerDrained]).toStrictEqual([['10.66.0.6'], ['10.66.0.6']]);
});
