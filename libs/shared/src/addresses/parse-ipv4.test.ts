import { expect, test } from 'bun:test';
import { formatCidr4, formatIpv4, formatSubnet, parseIpv4 } from './parse-ipv4';

test('#parseIpv4 reads a dotted IPv4 address as a number', () => {
  expect(parseIpv4('10.66.0.2')).toBe(0x0a_42_00_02);
});

test('#parseIpv4 refuses the v4-mapped form unless asked for it', () => {
  expect(parseIpv4('::ffff:10.66.0.2')).toBeNull();
});

test('#parseIpv4 reads the v4-mapped form when asked for it', () => {
  expect(parseIpv4('::ffff:10.66.0.2', true)).toBe(0x0a_42_00_02);
});

test.each(['10.66.0', '10.66.0.256', '::1', 'a.b.c.d', '10.66.0.2 '])(
  '#parseIpv4 refuses %p as an IPv4 address',
  (text) => {
    expect(parseIpv4(text, true)).toBeNull();
  },
);

test.each([
  ['172.17.0.2/16', '172.17.0.0/16'],
  ['10.66.0.9', '10.66.0.9/32'],
  ['0.0.0.0/0', '0.0.0.0/0'],
  ['010.066.0.9/16', '10.66.0.0/16'],
])('#formatCidr4 writes %s as the network %s', (text, network) => {
  expect(formatCidr4(text)).toBe(network);
});

test.each(['10.66.0.0/33', '10.66.0.0/1/2', '10.66.0.0/x', 'fd00::/8', ''])(
  '#formatCidr4 gives no network for %p',
  (text) => {
    expect(formatCidr4(text)).toBeNull();
  },
);

test('#formatSubnet writes a subnet above 128.0.0.0 without sign overflow', () => {
  expect(formatSubnet({ network: 0xc0_a8_00_00, prefixLength: 24 })).toBe('192.168.0.0/24');
});

test('#formatIpv4 writes a number as a dotted IPv4 address', () => {
  expect(formatIpv4(0x0a_42_00_02)).toBe('10.66.0.2');
});
