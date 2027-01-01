import { expect, test } from 'bun:test';
import { findMappedIpv4, formatCidr6, formatIpv6, parseIpv6 } from './parse-ipv6';

test.each([
  ['2001:0DB8:0:0:0:0:0:1', (0x20_01_0d_b8n << 96n) + 1n],
  ['::', 0n],
  ['::ffff:10.0.0.1', (0xff_ffn << 32n) + 0x0a_00_00_01n],
])('#parseIpv6 reads %s as a number', (text, value) => {
  expect(parseIpv6(text)).toBe(value);
});

test.each(['10.0.0.1', '1::2::3', 'fe80::1%eth0', '[::1]', 'example.com', '1:2:3:4:5:6:7:8:9'])(
  '#parseIpv6 refuses %p as an IPv6 address',
  (text) => {
    expect(parseIpv6(text)).toBeNull();
  },
);

test('#formatIpv6 writes an address in its canonical form', () => {
  expect(formatIpv6((0x20_01_0d_b8n << 96n) + 1n)).toBe('2001:db8::1');
});

test.each([
  ['2001:0DB8:000A::0001/64', '2001:db8:a::/64'],
  ['2001:db8::1', '2001:db8::1/128'],
  ['::/0', '::/0'],
])('#formatCidr6 writes %s canonically as %s', (text, cidr) => {
  expect(formatCidr6(text)).toBe(cidr);
});

test.each(['2001:db8::/129', '2001:db8::/-1', '2001:db8::/1.5', '2001:db8::/64/1', '10.0.0.0/8'])(
  '#formatCidr6 gives no CIDR for %p',
  (text) => {
    expect(formatCidr6(text)).toBeNull();
  },
);

test.each([
  ['::ffff:169.254.169.254', '169.254.169.254'],
  ['::ffff:a9fe:a9fe', '169.254.169.254'],
])('#findMappedIpv4 reads the IPv4-mapped address %s as %s', (address, ipv4) => {
  expect(findMappedIpv4(address)).toBe(ipv4);
});

test.each(['::169.254.169.254', '2001:db8::1', '169.254.169.254', 'example.com'])(
  '#findMappedIpv4 reads %p as holding no IPv4 address',
  (address) => {
    expect(findMappedIpv4(address)).toBeNull();
  },
);
