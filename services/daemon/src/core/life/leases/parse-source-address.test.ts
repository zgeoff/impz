import { expect, test } from 'bun:test';
import { parseSourceAddress } from './parse-source-address';

test.each([
  ['10.66.0.30', '10.66.0.30', 'an IPv4 address'],
  ['::ffff:10.66.0.30', '10.66.0.30', 'an IPv4-mapped IPv6 address'],
  ['::FFFF:A42:1E', '10.66.0.30', 'an IPv4-mapped address in hex groups'],
  ['fd00:696d:70::2', 'fd00:696d:70::2', 'an IPv6 address'],
  ['FD00:696D:0070:0:0:0:0:2', 'fd00:696d:70::2', 'an IPv6 address in long form'],
])('#parseSourceAddress reads %s as %s: %s', (text, expected) => {
  expect(parseSourceAddress(text)).toBe(expected);
});

test.each([
  ['', 'nothing'],
  ['example.com', 'a name'],
  ['fe80::1%eth0', 'a zone'],
  ['10.66.0.256', 'an octet over 255'],
])('#parseSourceAddress reads no address from %p, %s', (text) => {
  expect(parseSourceAddress(text)).toBeNull();
});
