import { expect, test } from 'bun:test';
import { parseIpv6Setting } from './parse-ipv6-setting';

test.each(['auto', 'off'] as const)(
  '#parseIpv6Setting reads IMP_SUBNET6=%s as that setting',
  (text) => {
    expect(parseIpv6Setting(text)).toStrictEqual({ kind: text });
  },
);

test('#parseIpv6Setting reads a /64 IMP_SUBNET6 as a routed prefix', () => {
  expect(parseIpv6Setting('2001:db8:c::/64')).toStrictEqual({
    kind: 'routed',
    prefix: { network: 0x20_01_0d_b8_00_0c_00_00n << 64n, text: '2001:db8:c::/64' },
  });
});

test('#parseIpv6Setting rejects an IMP_SUBNET6 that is not auto, off or a /64', () => {
  expect(() => parseIpv6Setting('2001:db8:c::/56')).toThrowWithMessage(
    Error,
    'IMP_SUBNET6 must be auto, off or an IPv6 /64, got 2001:db8:c::/56',
  );
});
