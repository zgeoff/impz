import { expect, test } from 'bun:test';
import { pickGatewayTapMismatch } from './pick-gateway-tap-mismatch';

test.each([
  {
    name: 'a host tap that is gone',
    tap: { place: 'host', name: 'imp3', mac: null, gatewayMac: '06:01:0a:42:00:0d' },
    expected: 'it has no tap imp3 since a restart; wake it once first',
  },
  {
    name: 'a host tap with an old MAC',
    tap: { place: 'host', name: 'imp3', mac: '02:aa:bb:cc:dd:ee', gatewayMac: '06:01:0a:42:00:0d' },
    expected: 'its tap imp3 has a MAC from before slot MACs (02:aa:bb:cc:dd:ee)',
  },
  {
    name: 'a host tap with the slot MAC',
    tap: { place: 'host', name: 'imp3', mac: '06:01:0a:42:00:0d', gatewayMac: '06:01:0a:42:00:0d' },
    expected: null,
  },
  {
    name: 'a namespace tap that is gone',
    tap: { place: 'netns', name: 'tap0', mac: null, gatewayMac: '06:00:0a:00:00:01' },
    expected: 'its namespace has no tap tap0; wake it once first',
  },
  {
    name: 'a namespace tap with another MAC',
    tap: {
      place: 'netns',
      name: 'tap0',
      mac: '02:aa:bb:cc:dd:ee',
      gatewayMac: '06:00:0a:00:00:01',
    },
    expected:
      "its namespace's tap tap0 has MAC 02:aa:bb:cc:dd:ee, not the gateway MAC 06:00:0a:00:00:01 that the guest holds",
  },
  {
    name: 'a namespace tap with the gateway MAC',
    tap: {
      place: 'netns',
      name: 'tap0',
      mac: '06:00:0a:00:00:01',
      gatewayMac: '06:00:0a:00:00:01',
    },
    expected: null,
  },
] as const)('#pickGatewayTapMismatch answers for $name', (row) => {
  expect(pickGatewayTapMismatch(row.tap)).toBe(row.expected);
});
