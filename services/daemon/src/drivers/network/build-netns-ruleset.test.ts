import { expect, test } from 'bun:test';
import { buildMockGuestLink } from '../../test-utils/host-net/build-mock-guest-link';
import { buildNetnsRuleset } from './build-netns-ruleset';

test.each([
  {
    name: 'drops a frame from the tap whose IPv4 source is not the link address',
    line: 'iifname "tap0" ip saddr != 10.66.0.2 drop',
  },
  {
    name: 'drops a frame from the tap whose IPv6 source is not the link address',
    line: 'iifname "tap0" ip6 saddr != fd12:3456:789a::a42:2 drop',
  },
  {
    name: 'drops a router advertisement or redirect from the tap, whatever its source',
    line: 'iifname "tap0" icmpv6 type { nd-router-advert, nd-redirect } drop',
  },
  {
    name: 'lets neighbour discovery from :: and link-local through',
    line: 'iifname "tap0" ip6 saddr { ::, fe80::/10 } icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert, mld-listener-report, mld2-listener-report } accept',
  },
  {
    name: 'forwards the broker and resolver ports of the gateway to the host end',
    line: 'iifname "tap0" ip daddr 10.66.0.1 meta l4proto { tcp, udp } th dport { 7000, 7053 } dnat ip to 169.254.0.1',
  },
  {
    name: 'forwards the host listener ports of the IPv4 gateway to the host end',
    line: 'iifname "tap0" ip daddr 10.66.0.1 tcp dport { 8080, 9418 } dnat ip to 169.254.0.1',
  },
  {
    name: 'forwards the host listener ports of the IPv6 gateway to the host end',
    line: 'iifname "tap0" ip6 daddr fe80::1 tcp dport { 8080, 9418 } dnat ip6 to fe80::a9fe:1',
  },
  {
    name: 'drops every other packet to the IPv4 gateway',
    line: 'iifname "tap0" ip daddr 10.66.0.1 drop',
  },
  {
    name: 'drops every packet to the IPv6 gateway but a neighbour probe',
    line: 'iifname "tap0" ip6 daddr fe80::1 drop',
  },
  {
    name: 'translates the outside IPv4 address to the link address inbound',
    line: 'iifname "veth0" ip daddr 10.66.0.2 dnat ip to 10.66.0.2',
  },
  {
    name: 'translates the link IPv4 address to the outside one outbound',
    line: 'oifname "veth0" ip saddr 10.66.0.2 snat ip to 10.66.0.2',
  },
  {
    name: 'translates the outside IPv6 address to the link address inbound',
    line: 'iifname "veth0" ip6 daddr fd12:3456:789a::a42:2 dnat ip6 to fd12:3456:789a::a42:2',
  },
  {
    name: 'translates the link IPv6 address to the outside one outbound',
    line: 'oifname "veth0" ip6 saddr fd12:3456:789a::a42:2 snat ip6 to fd12:3456:789a::a42:2',
  },
])('#buildNetnsRuleset $name', (row) => {
  const ruleset = buildNetnsRuleset({
    link: buildMockGuestLink(),
    outsideIp: '10.66.0.2',
    outsideIp6: 'fd12:3456:789a::a42:2',
    ports: { broker: 7000, resolver: 7053, hostTcp: [8080, 9418] },
    isOpen: true,
  });

  expect(ruleset.split('\n').map((line) => line.trim())).toContain(row.line);
});

test('#buildNetnsRuleset translates a link address that differs from the outside address', () => {
  const ruleset = buildNetnsRuleset({
    link: buildMockGuestLink({ ip: '10.0.0.2/30', ip6: null, gateway6: null }),
    outsideIp: '10.66.0.30',
    outsideIp6: null,
    ports: { broker: 7000, resolver: 7053, hostTcp: [8080, 9418] },
    isOpen: true,
  });

  expect(ruleset.split('\n').map((line) => line.trim())).toIncludeAllMembers([
    'iifname "veth0" ip daddr 10.66.0.30 dnat ip to 10.0.0.2',
    'oifname "veth0" ip saddr 10.0.0.2 snat ip to 10.66.0.30',
  ]);
});

test('#buildNetnsRuleset drops all IPv6 from the tap when the link has none', () => {
  const ruleset = buildNetnsRuleset({
    link: buildMockGuestLink({ ip6: null, gateway6: null }),
    outsideIp: '10.66.0.2',
    outsideIp6: null,
    ports: { broker: 7000, resolver: 7053, hostTcp: [8080, 9418] },
    isOpen: true,
  });

  expect(ruleset.split('\n').map((line) => line.trim())).toContain(
    'iifname "tap0" meta nfproto ipv6 drop',
  );
});

test('#buildNetnsRuleset forwards no host listener port when none is open', () => {
  const ruleset = buildNetnsRuleset({
    link: buildMockGuestLink(),
    outsideIp: '10.66.0.2',
    outsideIp6: 'fd12:3456:789a::a42:2',
    ports: { broker: 7000, resolver: 7053, hostTcp: [] },
    isOpen: true,
  });

  expect(ruleset).not.toContain('tcp dport {');
});

test('#buildNetnsRuleset of a claiming lease drops everything from the tap and translates nothing', () => {
  const ruleset = buildNetnsRuleset({
    link: buildMockGuestLink(),
    outsideIp: '10.66.0.2',
    outsideIp6: 'fd12:3456:789a::a42:2',
    ports: { broker: 7000, resolver: 7053, hostTcp: [] },
    isOpen: false,
  });

  expect(ruleset).toBe(
    [
      'table inet imp_ns {}',
      'delete table inet imp_ns',
      'table inet imp_ns {',
      '  chain guard {',
      '    type filter hook prerouting priority raw; policy accept;',
      '    iifname "tap0" drop',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
});
