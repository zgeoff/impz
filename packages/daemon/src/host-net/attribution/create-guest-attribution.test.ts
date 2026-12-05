import { expect, test } from 'bun:test';
import { P, match } from 'ts-pattern';
import { buildMockSlotLease } from '../../test-utils/host-net/build-mock-slot-lease';
import type { GuestNetwork, SlotLease } from '../leases/types';
import { createGuestAttribution } from './create-guest-attribution';

// like the guest network, it finds only an open lease, by either outside address
function setupTest(leases: readonly SlotLease[]) {
  const network: Pick<GuestNetwork, 'findLease'> = {
    findLease: (by) =>
      leases.find(
        (lease) =>
          lease.state === 'open' &&
          match(by)
            .with(
              { outsideIp: P.string },
              (found) =>
                lease.outsideIp === found.outsideIp || lease.outsideIp6 === found.outsideIp,
            )
            .with({ slot: P.number }, () => false)
            .with({ leaseId: P.string }, () => false)
            .exhaustive(),
      ) ?? null,
  };

  return { attribution: createGuestAttribution(() => network) };
}

test.each([
  ['10.66.0.30', 'an IPv4 address'],
  ['::ffff:10.66.0.30', 'an IPv4-mapped IPv6 address'],
  ['fd00:696d:70::a42:1e', 'an IPv6 address'],
  ['FD00:696D:0070:0:0:0:A42:1E', 'an IPv6 address in long form'],
])('#attributeConnection finds the open lease of %s, %s', (address) => {
  const lease = buildMockSlotLease({ outsideIp: '10.66.0.30', outsideIp6: 'fd00:696d:70::a42:1e' });
  const ctx = setupTest([lease]);

  expect(ctx.attribution.attributeConnection({ remoteAddress: address })).toStrictEqual(lease);
});

test.each([
  ['10.66.0.30', 'an IPv4 address'],
  ['::ffff:10.66.0.30', 'an IPv4-mapped IPv6 address'],
  ['fd00:696d:70::a42:1e', 'an IPv6 address'],
])('#attributeDatagram finds the open lease of %s, %s', (address) => {
  const lease = buildMockSlotLease({ outsideIp: '10.66.0.30', outsideIp6: 'fd00:696d:70::a42:1e' });
  const ctx = setupTest([lease]);

  expect(ctx.attribution.attributeDatagram({ address, port: 5353 })).toStrictEqual(lease);
});

test.each([
  ['retiring', '10.66.0.30'],
  ['claiming', '10.66.0.30'],
  ['retiring', '::ffff:10.66.0.30'],
  ['claiming', '::ffff:10.66.0.30'],
  ['retiring', 'fd00:696d:70::a42:1e'],
  ['claiming', 'fd00:696d:70::a42:1e'],
] as const)('#attributeConnection finds nothing for a %s lease, from %s', (state, address) => {
  const ctx = setupTest([
    buildMockSlotLease({ outsideIp: '10.66.0.30', outsideIp6: 'fd00:696d:70::a42:1e', state }),
  ]);

  expect(ctx.attribution.attributeConnection({ remoteAddress: address })).toBeNull();
});

test.each([
  ['retiring', '10.66.0.30'],
  ['claiming', '10.66.0.30'],
  ['retiring', '::ffff:10.66.0.30'],
  ['claiming', '::ffff:10.66.0.30'],
  ['retiring', 'fd00:696d:70::a42:1e'],
  ['claiming', 'fd00:696d:70::a42:1e'],
] as const)('#attributeDatagram finds nothing for a %s lease, from %s', (state, address) => {
  const ctx = setupTest([
    buildMockSlotLease({ outsideIp: '10.66.0.30', outsideIp6: 'fd00:696d:70::a42:1e', state }),
  ]);

  expect(ctx.attribution.attributeDatagram({ address, port: 53 })).toBeNull();
});

test.each([
  [undefined, 'no address'],
  ['not-an-address', 'a name'],
  ['10.66.0.99', 'an address with no lease'],
  ['fd00:696d:70::a42:63', 'an IPv6 address with no lease'],
])('#attributeConnection finds nothing for %s, %s', (address) => {
  const ctx = setupTest([
    buildMockSlotLease({ outsideIp: '10.66.0.30', outsideIp6: 'fd00:696d:70::a42:1e' }),
  ]);

  expect(ctx.attribution.attributeConnection({ remoteAddress: address })).toBeNull();
});

test('#attributeConnection finds nothing before the guest network exists', () => {
  const attribution = createGuestAttribution(() => null);

  expect(attribution.attributeConnection({ remoteAddress: '10.66.0.30' })).toBeNull();
});
