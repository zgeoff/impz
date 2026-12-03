import { expect, test } from 'bun:test';
import { buildMockGuestLink } from '../../test-utils/host-net/build-mock-guest-link';
import { buildNamespaceSteps, buildStandaloneSteps } from './build-namespace-steps';

test.each([
  { name: 'adds the namespace', argv: ['ip', 'netns', 'add', 'imp-dev-0'] },
  {
    name: 'puts the veth peer in the namespace under the host end name',
    argv: [
      'ip',
      'link',
      'add',
      'imp0',
      'type',
      'veth',
      'peer',
      'name',
      'veth0',
      'netns',
      'imp-dev-0',
    ],
  },
  {
    name: 'makes the tap for the jail user',
    argv: [
      'ip',
      '-n',
      'imp-dev-0',
      'tuntap',
      'add',
      'tap0',
      'mode',
      'tap',
      'user',
      '990',
      'group',
      '990',
    ],
  },
  {
    name: 'gives the tap the MAC the guest knows its gateway by',
    argv: ['ip', '-n', 'imp-dev-0', 'link', 'set', 'tap0', 'address', '06:01:0a:42:00:01'],
  },
  {
    name: 'answers on the gateway address of the link',
    argv: ['ip', '-n', 'imp-dev-0', 'addr', 'add', '10.66.0.1/30', 'dev', 'tap0'],
  },
  {
    name: 'answers on the IPv6 gateway of the link',
    argv: ['ip', '-n', 'imp-dev-0', '-6', 'addr', 'add', 'fe80::1/64', 'dev', 'tap0', 'nodad'],
  },
  {
    name: 'gives the host end a link-local address',
    argv: ['ip', 'addr', 'add', '169.254.0.1/32', 'peer', '169.254.0.2/32', 'dev', 'imp0'],
  },
  {
    name: 'routes the outside IPv4 address through the host end',
    argv: ['ip', 'route', 'replace', '10.66.0.2/32', 'via', '169.254.0.2', 'dev', 'imp0', 'onlink'],
  },
  {
    name: 'routes the outside IPv6 address through the host end',
    argv: [
      'ip',
      '-6',
      'route',
      'replace',
      'fd12:3456:789a::a42:2/128',
      'via',
      'fe80::a9fe:2',
      'dev',
      'imp0',
    ],
  },
  {
    name: 'sends the namespace default route to the host end',
    argv: [
      'ip',
      '-n',
      'imp-dev-0',
      'route',
      'add',
      'default',
      'via',
      '169.254.0.1',
      'dev',
      'veth0',
      'onlink',
    ],
  },
] as const)('#buildNamespaceSteps $name', (row) => {
  const steps = buildNamespaceSteps({
    netns: 'imp-dev-0',
    hostIf: 'imp0',
    owner: { uid: 990, gid: 990 },
    link: buildMockGuestLink(),
    outsideIp: '10.66.0.2',
    outsideIp6: 'fd12:3456:789a::a42:2',
    ports: { broker: 7000, resolver: 7053, hostTcp: [] },
    isOpen: true,
  });

  expect(steps.map((step) => step.argv)).toContainEqual(row.argv);
});

test('#buildNamespaceSteps loads the namespace ruleset from stdin', () => {
  const steps = buildNamespaceSteps({
    netns: 'imp-dev-0',
    hostIf: 'imp0',
    owner: null,
    link: buildMockGuestLink({ ip6: null, gateway6: null }),
    outsideIp: '10.66.0.2',
    outsideIp6: null,
    ports: { broker: 7000, resolver: 7053, hostTcp: [] },
    isOpen: true,
  });

  const load = steps.find((step) => step.argv.includes('nft'));

  expect(load).toStrictEqual({
    argv: ['ip', 'netns', 'exec', 'imp-dev-0', 'nft', '-f', '-'],
    stdin: expect.stringContaining('table inet imp_ns {'),
  });
});

test('#buildNamespaceSteps leaves the tap to root and skips IPv6 for a link without it', () => {
  const steps = buildNamespaceSteps({
    netns: 'imp-dev-0',
    hostIf: 'imp0',
    owner: null,
    link: buildMockGuestLink({ ip6: null, gateway6: null }),
    outsideIp: '10.66.0.2',
    outsideIp6: null,
    ports: { broker: 7000, resolver: 7053, hostTcp: [] },
    isOpen: true,
  });

  expect(
    steps.flatMap((step) => step.argv).filter((word) => word === '-6' || word === 'user'),
  ).toStrictEqual([]);
});

test('#buildStandaloneSteps builds a namespace that holds only a tap', () => {
  const steps = buildStandaloneSteps({
    netns: 'imp-dev-tpl',
    tap: 'tap0',
    owner: null,
    gatewayIp: '169.254.255.253',
    gatewayMac: '06:01:a9:fe:ff:fd',
    prefixLength: 30,
  });

  expect(steps.map((step) => step.argv.join(' '))).toStrictEqual([
    'ip netns add imp-dev-tpl',
    'ip -n imp-dev-tpl link set lo up',
    'ip -n imp-dev-tpl tuntap add tap0 mode tap',
    'ip -n imp-dev-tpl link set tap0 address 06:01:a9:fe:ff:fd',
    'ip -n imp-dev-tpl addr add 169.254.255.253/30 dev tap0',
    'ip -n imp-dev-tpl link set tap0 up',
  ]);
});

test.each([
  { name: 'an IPv4 link', ip6: null, gateway6: null, outsideIp6: null, last: 'ip route replace' },
  {
    name: 'a dual-stack link',
    ip6: 'fd12:3456:789a::a42:2/64',
    gateway6: 'fd12:3456:789a::a42:1',
    outsideIp6: 'fd12:3456:789a::a42:2',
    last: 'ip -6 route replace',
  },
])('#buildNamespaceSteps ends with the host route of $name', (row) => {
  const steps = buildNamespaceSteps({
    netns: 'imp-dev-0',
    hostIf: 'imp0',
    owner: null,
    link: buildMockGuestLink({ ip6: row.ip6, gateway6: row.gateway6 }),
    outsideIp: '10.66.0.2',
    outsideIp6: row.outsideIp6,
    ports: { broker: 7000, resolver: 7053, hostTcp: [] },
    isOpen: true,
  });

  expect(steps.at(-1)?.argv.join(' ')).toStartWith(row.last);
});
