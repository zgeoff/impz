import { expect, test } from 'bun:test';
import { parsePrefix64 } from './derive-guest-ip6';
import { countSlots, deriveSlotAddress, findGuestSlot, parseSubnet } from './derive-slot-address';

test('#countSlots gives a /16 16384 slots', () => {
  expect(countSlots(parseSubnet('10.66.0.0/16'))).toBe(16_384);
});

test('#countSlots gives a /24 64 slots', () => {
  expect(countSlots(parseSubnet('10.66.0.0/24'))).toBe(64);
});

test('#deriveSlotAddress addresses slot 0 at the start of the subnet', () => {
  const plan = { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 };

  expect(deriveSlotAddress(0, plan)).toStrictEqual({
    slot: 0,
    tap: 'imp0',
    hostIp: '10.66.0.1',
    guestIp: '10.66.0.2',
    prefixLength: 30,
    netmask: '255.255.255.252',
    guestMac: '06:00:0a:42:00:02',
    hostMac: '06:01:0a:42:00:01',
    guestIp6: null,
    tailnetPort: 20_000,
  });
});

test('#deriveSlotAddress addresses a slot that crosses an octet boundary', () => {
  const plan = { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 };

  expect(deriveSlotAddress(64, plan)).toStrictEqual({
    slot: 64,
    tap: 'imp64',
    hostIp: '10.66.1.1',
    guestIp: '10.66.1.2',
    prefixLength: 30,
    netmask: '255.255.255.252',
    guestMac: '06:00:0a:42:01:02',
    hostMac: '06:01:0a:42:01:01',
    guestIp6: null,
    tailnetPort: 20_064,
  });
});

test('#deriveSlotAddress addresses the last slot at the end of the subnet', () => {
  const plan = { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 };
  const address = deriveSlotAddress(16_383, plan);

  expect(address.hostIp).toBe('10.66.255.253');
  expect(address.guestIp).toBe('10.66.255.254');
  expect(address.tailnetPort).toBe(36_383);
});

test("#deriveSlotAddress gives a slot an IPv6 address in the plan's /64", () => {
  const plan = {
    subnet: parseSubnet('10.66.0.0/16'),
    portBase: 20_000,
    prefix6: parsePrefix64('fd12:3456:789a::/64'),
  };

  expect(deriveSlotAddress(1, plan).guestIp6).toBe('fd12:3456:789a::a42:6');
});

test.each([
  ['the first slot past the end', 16_384],
  ['a negative slot', -1],
  ['a fractional slot', 1.5],
])('#deriveSlotAddress rejects %s', (_label, slot) => {
  const plan = { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 };

  expect(() => deriveSlotAddress(slot, plan)).toThrowWithMessage(
    RangeError,
    `slot ${String(slot)} is outside the subnet`,
  );
});

test('#parseSubnet parses a subnet above 128.0.0.0 without sign overflow', () => {
  const subnet = parseSubnet('192.168.0.0/24');

  expect(subnet).toStrictEqual({ network: 0xc0_a8_00_00, prefixLength: 24 });
});

test('#deriveSlotAddress addresses the last slot of a subnet above 128.0.0.0', () => {
  const subnet = parseSubnet('192.168.0.0/24');

  expect(deriveSlotAddress(63, { subnet, portBase: 20_000 }).guestIp).toBe('192.168.0.254');
});

test.each([
  ['10.66.0.0', 'no prefix'],
  ['10.66.0.300/16', 'an octet over 255'],
  ['10.66.0/16', 'three octets'],
  ['10.66.0.0/16/1', 'two prefixes'],
  ['10.66.0.0/x', 'a prefix that is not a number'],
])('#parseSubnet rejects %s, which has %s, as not a CIDR', (cidr) => {
  expect(() => parseSubnet(cidr)).toThrowWithMessage(Error, `subnet is not an IPv4 CIDR: ${cidr}`);
});

test('#parseSubnet rejects a subnet with host bits set', () => {
  expect(() => parseSubnet('10.66.0.1/16')).toThrowWithMessage(
    Error,
    'subnet has host bits set: 10.66.0.1/16',
  );
});

test.each([
  ['10.66.0.0/31', 'too small'],
  ['10.0.0.0/7', 'too large'],
])('#parseSubnet rejects %s as %s for slots', (cidr) => {
  expect(() => parseSubnet(cidr)).toThrowWithMessage(
    Error,
    `subnet prefix must be between /8 and /30: ${cidr}`,
  );
});

test.each([
  ['10.0.0.0/8', 8],
  ['10.66.0.0/30', 30],
])('#parseSubnet accepts %s at the edge of the prefix range', (cidr, prefixLength) => {
  expect(parseSubnet(cidr).prefixLength).toBe(prefixLength);
});

test.each([
  ['10.66.0.2', 0],
  ['::ffff:10.66.1.6', 65],
])('#findGuestSlot finds the slot whose guest address is %s', (address, slot) => {
  expect(findGuestSlot(address, parseSubnet('10.66.0.0/16'))).toBe(slot);
});

test.each([
  ['10.66.0.1', "a slot's host end"],
  ['10.66.0.3', "a slot's broadcast address"],
  ['10.67.0.2', 'an address outside the subnet'],
  ['example.com', 'a name'],
])('#findGuestSlot finds no slot for %s, %s', (address) => {
  expect(findGuestSlot(address, parseSubnet('10.66.0.0/16'))).toBeNull();
});
