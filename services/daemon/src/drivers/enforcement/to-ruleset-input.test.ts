import { expect, test } from 'bun:test';
import { buildMockForwarderPolicy } from '../../test-utils/network/build-mock-forwarder-policy';
import { toRulesetInput } from './to-ruleset-input';

test('it names the tap, the addresses and the grants of each lease', () => {
  const policy = buildMockForwarderPolicy({
    leases: [
      {
        leaseID: 'lease-a',
        slot: 3,
        address: '10.66.0.14',
        address6: 'fd00::e',
        mode: 'box',
        cidrs: ['192.0.2.0/24'],
        testRegistry: null,
      },
      {
        leaseID: 'lease-b',
        slot: 4,
        address: '10.66.0.18',
        address6: null,
        mode: 'public',
        cidrs: [],
        testRegistry: { address: '10.0.0.9', port: 5000 },
      },
    ],
    grants: [{ leaseID: 'lease-a', addresses: ['198.51.100.7'] }],
  });

  expect(toRulesetInput(policy).slots).toStrictEqual([
    {
      slot: 3,
      tap: 'imp3',
      guestIp: '10.66.0.14',
      guestIp6: 'fd00::e',
      mode: 'box',
      cidrs: ['192.0.2.0/24'],
      addresses: ['198.51.100.7'],
      testRegistry: null,
    },
    {
      slot: 4,
      tap: 'imp4',
      guestIp: '10.66.0.18',
      guestIp6: null,
      mode: 'public',
      cidrs: [],
      addresses: [],
      testRegistry: { address: '10.0.0.9', port: 5000 },
    },
  ]);
});

test('it splits each list of ranges by family, in order', () => {
  const policy = buildMockForwarderPolicy({
    privateRanges: ['10.0.0.0/8', 'fc00::/7', '192.168.0.0/16'],
    publicDenyRanges: ['fe80::/10', '100.64.0.0/10'],
  });

  expect(toRulesetInput(policy)).toMatchObject({
    privateRanges: ['10.0.0.0/8', '192.168.0.0/16'],
    blocked6: ['fc00::/7'],
    public4: ['100.64.0.0/10'],
    public6: ['fe80::/10'],
  });
});

test('it connects the leases of a network, and leaves out one that has no rules', () => {
  const policy = buildMockForwarderPolicy({
    leases: [
      {
        leaseID: 'lease-a',
        slot: 0,
        address: '10.66.0.2',
        address6: null,
        mode: 'open',
        cidrs: [],
        testRegistry: null,
      },
    ],
    peerGroups: [['lease-a', 'lease-gone']],
  });

  expect(toRulesetInput(policy).networks).toStrictEqual([[{ tap: 'imp0', guestIp: '10.66.0.2' }]]);
});
