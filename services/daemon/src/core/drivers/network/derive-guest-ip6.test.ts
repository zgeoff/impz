import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { buildUlaPrefix, deriveGuestIp6, parsePrefix64 } from './derive-guest-ip6';

test('#parsePrefix64 reads a /64 with no host bits as the prefix', () => {
  expect(parsePrefix64('2001:db8:c:0::/64')).toStrictEqual({
    network: 0x20_01_0d_b8_00_0c_00_00n << 64n,
    text: '2001:db8:c::/64',
  });
});

test.each([
  ['2001:db8:c::/48', 'a /48'],
  ['2001:db8:c::1/64', 'a /64 with host bits'],
  ['2001:db8:c::', 'no prefix'],
  ['2001:db8:c::/64/1', 'two prefixes'],
  ['10.0.0.0/8', 'an IPv4 CIDR'],
])('#parsePrefix64 refuses %s, %s, as a /64', (cidr) => {
  expect(parsePrefix64(cidr)).toBeNull();
});

test('#buildUlaPrefix builds a ULA prefix of fd, the 40-bit global ID and subnet 0', () => {
  const prefix = buildUlaPrefix(Uint8Array.from([0x12, 0x34, 0x56, 0x78, 0x9a, 0xff]));

  expect(prefix.text).toBe('fd12:3456:789a::/64');
});

test('#buildUlaPrefix rejects fewer than 5 random bytes for a ULA global ID', () => {
  expect(() => buildUlaPrefix(Uint8Array.from([0x12, 0x34, 0x56, 0x78]))).toThrowWithMessage(
    Error,
    'a ULA global ID needs 5 random bytes',
  );
});

test('#deriveGuestIp6 gives an imp the prefix and its IPv4 address as the interface ID', () => {
  const prefix = parsePrefix64('fd12:3456:789a::/64');

  invariant(prefix);

  expect(deriveGuestIp6(prefix, 0x0a_42_00_02)).toBe('fd12:3456:789a::a42:2');
});
