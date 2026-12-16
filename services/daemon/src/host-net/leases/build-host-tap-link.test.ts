import { expect, test } from 'bun:test';
import { parsePrefix64 } from '../net/derive-guest-ip6';
import { deriveSlotAddress, parseSubnet } from '../net/derive-slot-address';
import { buildHostTapLink } from './build-host-tap-link';

test('it builds the link a guest has on its host tap, with no IPv6 on a host without it', () => {
  const address = deriveSlotAddress(1, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });

  expect(buildHostTapLink(address)).toStrictEqual({
    ip: '10.66.0.6/30',
    gateway: '10.66.0.5',
    mac: '06:00:0a:42:00:06',
    gatewayMac: '06:01:0a:42:00:05',
    ip6: null,
    gateway6: null,
  });
});

test('it adds the IPv6 pair when the host has a prefix', () => {
  const address = deriveSlotAddress(1, {
    subnet: parseSubnet('10.66.0.0/16'),
    portBase: 20_000,
    prefix6: parsePrefix64('fd12:3456:789a::/64'),
  });

  expect(buildHostTapLink(address)).toMatchObject({
    ip6: 'fd12:3456:789a::a42:6/128',
    gateway6: 'fe80::1',
  });
});
