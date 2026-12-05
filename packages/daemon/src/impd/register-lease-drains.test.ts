import { expect, test } from 'bun:test';
import type { LeaseDrain } from '../host-net/leases/types';
import { buildMockSlotLease } from '../test-utils/host-net/build-mock-slot-lease';
import { registerLeaseDrains } from './register-lease-drains';

function setupTest() {
  const registered: LeaseDrain[] = [];
  const resolverDrained: string[] = [];
  const brokerDrained: string[] = [];
  const forgotten: string[] = [];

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
      forgetLease: (lease) => {
        forgotten.push(`${lease.leaseId} ${lease.impId}`);

        return Promise.resolve();
      },
      drainSource: (address) => {
        brokerDrained.push(address);

        return Promise.resolve();
      },
    },
    proxyHolder: { proxy: null },
  });

  return { registered, resolverDrained, brokerDrained, forgotten };
}

test('#registerLeaseDrains registers a drain for each service that keeps state for a guest', () => {
  const ctx = setupTest();

  expect(ctx.registered.map((drain) => drain.name)).toStrictEqual([
    'egress',
    'conntrack',
    'resolver',
    'broker-listener',
    'broker',
    'wake-proxy',
  ]);
});

test('#registerLeaseDrains drains the resolver and the broker listener of the outside address of the lease', async () => {
  const ctx = setupTest();
  const lease = buildMockSlotLease({ outsideIp: '10.66.0.6' });

  await ctx.registered.find((drain) => drain.name === 'resolver')?.drain(lease);
  await ctx.registered.find((drain) => drain.name === 'broker-listener')?.drain(lease);

  expect([ctx.resolverDrained, ctx.brokerDrained]).toStrictEqual([['10.66.0.6'], ['10.66.0.6']]);
});

test('#registerLeaseDrains forgets the broker state of the lease, by its leaseId and its imp', async () => {
  const ctx = setupTest();
  const lease = buildMockSlotLease({ leaseId: 'lease-9', impId: 'imp-9' });

  await ctx.registered.find((drain) => drain.name === 'broker')?.drain(lease);

  expect(ctx.forgotten).toStrictEqual(['lease-9 imp-9']);
});
