import { expect, test } from 'bun:test';
import { parsePrefix64 } from '../net/derive-guest-ip6';
import { deriveSlotAddress, parseSubnet } from '../net/derive-slot-address';
import { pickColdBootLink } from './pick-cold-boot-link';

test('#pickColdBootLink gives the fixed inside link with namespaces on and IPv6 on the host', () => {
  const address = deriveSlotAddress(1, {
    subnet: parseSubnet('10.66.0.0/16'),
    portBase: 20_000,
    prefix6: parsePrefix64('fd12:3456:789a::/64'),
  });

  expect(pickColdBootLink(true, true, address)).toStrictEqual({
    ip: '10.0.0.2/30',
    gateway: '10.0.0.1',
    mac: '06:00:0a:00:00:02',
    gatewayMac: '06:00:0a:00:00:01',
    ip6: 'fd00:696d:70::2/64',
    gateway6: 'fd00:696d:70::1',
  });
});

test('#pickColdBootLink drops the IPv6 pair with namespaces on and no IPv6 on the host', () => {
  const address = deriveSlotAddress(1, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });

  expect(pickColdBootLink(true, false, address)).toStrictEqual({
    ip: '10.0.0.2/30',
    gateway: '10.0.0.1',
    mac: '06:00:0a:00:00:02',
    gatewayMac: '06:00:0a:00:00:01',
    ip6: null,
    gateway6: null,
  });
});

test('#pickColdBootLink gives the slot host tap link with namespaces off', () => {
  const address = deriveSlotAddress(1, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 });

  expect(pickColdBootLink(false, false, address)).toStrictEqual({
    ip: '10.66.0.6/30',
    gateway: '10.66.0.5',
    mac: '06:00:0a:42:00:06',
    gatewayMac: '06:01:0a:42:00:05',
    ip6: null,
    gateway6: null,
  });
});
