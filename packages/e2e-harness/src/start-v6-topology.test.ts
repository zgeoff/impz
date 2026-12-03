import { expect, test } from 'bun:test';
import {
  buildGuestIpv6,
  buildRaCounterRuleset,
  buildRaCounterTable,
  buildV6Names,
  buildV6Plan,
  parseGlobalAddress,
  parseRaCounts,
  parseSlotNetns,
  parseUlaNetwork,
} from './start-v6-topology';

test('#buildV6Plan gives offset 0 the 6a, 6b and 6c /64s', () => {
  expect(buildV6Plan(0)).toStrictEqual({
    near: '2001:db8:6a::',
    far: '2001:db8:6b::',
    routed: '2001:db8:6c::',
    routerNear: '2001:db8:6a::100',
    routerFar: '2001:db8:6b::100',
    server: '2001:db8:6b::200',
    serverOther: '2001:db8:6b::201',
  });
});

test('#buildV6Plan moves each offset three /64s on', () => {
  expect(buildV6Plan(700).near).toBe('2001:db8:89e::');
});

test('#buildGuestIpv6 puts the IPv4 address in the interface ID', () => {
  expect(buildGuestIpv6('fd12:3456:789a::', '10.66.0.6')).toBe('fd12:3456:789a::a42:6');
});

test('#buildGuestIpv6 writes each half of the IPv4 address as one group', () => {
  expect(buildGuestIpv6('2001:db8:6c::', '10.66.1.254')).toBe('2001:db8:6c::a42:1fe');
});

test('#buildV6Names names the networks and containers after the instance', () => {
  expect(buildV6Names('imp-e2e-a')).toStrictEqual({
    near: 'imp-e2e-a-v6',
    far: 'imp-e2e-a-v6far',
    router: 'imp-e2e-a-v6-router',
    server: 'imp-e2e-a-v6-server',
  });
});

test('#parseUlaNetwork reads the NAT66 prefix impd logged', () => {
  const log =
    'INFO impd.api api on :7070\nINFO impd.ipv6 fd4e:2a1b:9c00::/64, NAT66 behind 2001:db8:6a::2\n';

  expect(parseUlaNetwork(log)).toBe('fd4e:2a1b:9c00::');
});

test('#parseUlaNetwork throws on a log without the NAT66 prefix', () => {
  expect(() => parseUlaNetwork('INFO impd.api api on :7070\n')).toThrowWithMessage(
    TypeError,
    'impd logged no NAT66 prefix:\nINFO impd.api api on :7070\n',
  );
});

test('#parseGlobalAddress reads the global /128 of a guest on a host tap', () => {
  const shown = [
    '2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 state UP qlen 1000',
    '    inet6 fd4e:2a1b:9c00::a42:6/128 scope global',
    '       valid_lft forever preferred_lft forever',
  ].join('\n');

  expect(parseGlobalAddress(shown)).toBe('fd4e:2a1b:9c00::a42:6');
});

test('#parseGlobalAddress reads the inside link’s /64 of a guest in a namespace', () => {
  const shown = [
    '2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 state UP qlen 1000',
    '    inet6 fd00:696d:70::2/64 scope global',
    '       valid_lft forever preferred_lft forever',
  ].join('\n');

  expect(parseGlobalAddress(shown)).toBe('fd00:696d:70::2');
});

test('#parseGlobalAddress throws on no global address', () => {
  expect(() => parseGlobalAddress('2: eth0: <UP> mtu 1500\n')).toThrowWithMessage(
    Error,
    String.raw`no global address in "2: eth0: <UP> mtu 1500\n"`,
  );
});

test('#buildRaCounterTable names the table with the run’s prefix', () => {
  expect(buildRaCounterTable('e2e-v6-')).toBe('e2e-v6-ra');
});

test('#buildRaCounterRuleset counts the tap’s adverts and solicits on ingress, and accepted adverts and solicits on input', () => {
  expect(buildRaCounterRuleset('e2e-v6-ra', 'tap0')).toBe(
    [
      'table netdev e2e-v6-ra {',
      '  chain ingress {',
      '    type filter hook ingress device "tap0" priority 0;',
      '    icmpv6 type nd-router-advert counter',
      '    icmpv6 type nd-router-solicit counter',
      '  }',
      '}',
      'table inet e2e-v6-ra {',
      '  chain input {',
      '    type filter hook input priority filter + 10; policy accept;',
      '    iifname "tap0" icmpv6 type nd-router-advert counter',
      '    iifname "tap0" icmpv6 type nd-router-solicit counter',
      '  }',
      '}',
    ].join('\n'),
  );
});

test('#parseRaCounts reads the ingress counters and the input counter of the tables nft lists', () => {
  const ingress = [
    'table netdev e2e-v6-ra {',
    '\tchain ingress {',
    '\t\ttype filter hook ingress device "tap0" priority filter; policy accept;',
    '\t\ticmpv6 type nd-router-advert counter packets 3 bytes 264',
    '\t\ticmpv6 type nd-router-solicit counter packets 2 bytes 112',
    '\t}',
    '}',
  ].join('\n');

  const input = [
    'table inet e2e-v6-ra {',
    '\tchain input {',
    '\t\ttype filter hook input priority filter + 10; policy accept;',
    '\t\tiifname "tap0" icmpv6 type nd-router-advert counter packets 0 bytes 0',
    '\t\tiifname "tap0" icmpv6 type nd-router-solicit counter packets 1 bytes 56',
    '\t}',
    '}',
  ].join('\n');

  expect(parseRaCounts({ ingress, input })).toStrictEqual({
    adverts: 3,
    solicits: 2,
    acceptedAdverts: 0,
    acceptedSolicits: 1,
  });
});

test('#parseRaCounts throws on an ingress listing without the counters', () => {
  expect(() =>
    parseRaCounts({
      ingress: '',
      input:
        'nd-router-advert counter packets 0 bytes 0\nnd-router-solicit counter packets 0 bytes 0',
    }),
  ).toThrowWithMessage(Error, 'no nd-router-advert counter in ""');
});

test('#parseRaCounts throws on an input listing without the solicit counter', () => {
  expect(() =>
    parseRaCounts({
      ingress:
        'nd-router-advert counter packets 0 bytes 0\nnd-router-solicit counter packets 0 bytes 0',
      input: 'nd-router-advert counter packets 0 bytes 0',
    }),
  ).toThrowWithMessage(
    Error,
    'no nd-router-solicit counter in "nd-router-advert counter packets 0 bytes 0"',
  );
});

test('#parseSlotNetns finds the namespace of a slot and not the template build’s', () => {
  const listing = 'imp-dev-tpl (id: 2)\nimp-dev-13 (id: 1)\nimp-dev-3 (id: 0)\n';

  expect(parseSlotNetns(listing, 3)).toBe('imp-dev-3');
  expect(parseSlotNetns(listing, 4)).toBeUndefined();
});
