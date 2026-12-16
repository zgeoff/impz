import { expect, test } from 'bun:test';
import { buildMockGuestLink } from '../../test-utils/host-net/build-mock-guest-link';
import { buildNamespaceSteps, buildStandaloneSteps } from './build-namespace-steps';

function setupTest() {
  return {
    steps: buildNamespaceSteps({
      netns: 'imp-dev-0',
      hostIf: 'imp0',
      owner: { uid: 990, gid: 990 },
      link: buildMockGuestLink(),
      outsideIp: '10.66.0.2',
      outsideIp6: 'fd12:3456:789a::a42:2',
      ports: { broker: 7000, resolver: 7053, hostTcp: [] },
      isOpen: true,
    }),
  };
}

test('#buildNamespaceSteps builds a dual-stack namespace in five commands', () => {
  const ctx = setupTest();

  expect(ctx.steps.map((step) => step.argv.join(' ').slice(0, 24))).toStrictEqual([
    'ip -batch -',
    'ip -n imp-dev-0 -batch -',
    'ip netns exec imp-dev-0 ',
    'sh -c for pair in "$@"; ',
    'ip -batch -',
  ]);
});

test('#buildNamespaceSteps adds the namespace and the veth in one host batch', () => {
  const ctx = setupTest();

  expect(ctx.steps[0]).toStrictEqual({
    argv: ['ip', '-batch', '-'],
    stdin: 'netns add imp-dev-0\nlink add imp0 type veth peer name veth0 netns imp-dev-0\n',
  });
});

test('#buildNamespaceSteps sets the namespace up in one batch inside it', () => {
  const ctx = setupTest();

  expect(ctx.steps[1]).toStrictEqual({
    argv: ['ip', '-n', 'imp-dev-0', '-batch', '-'],
    stdin: [
      'link set lo up',
      'tuntap add tap0 mode tap user 990 group 990',
      'link set tap0 address 06:01:0a:42:00:01',
      'addr add 10.66.0.1/30 dev tap0',
      'addr add fe80::1/64 dev tap0 nodad',
      'addr add fe80::a9fe:2/64 dev veth0 nodad',
      'addr add 169.254.0.2/32 peer 169.254.0.1/32 dev veth0',
      'link set tap0 up',
      'link set veth0 up',
      'route add default via 169.254.0.1 dev veth0 onlink',
      'route add default via fe80::a9fe:1 dev veth0',
      'route replace fd12:3456:789a::a42:2/128 dev tap0',
      '',
    ].join('\n'),
  });
});

test('#buildNamespaceSteps writes the sysctls and loads the ruleset in one command', () => {
  const ctx = setupTest();

  expect(ctx.steps[2]).toStrictEqual({
    argv: [
      'ip',
      'netns',
      'exec',
      'imp-dev-0',
      'sh',
      '-c',
      expect.stringMatching(/^mount -o remount,rw \/proc\/sys[^]*done\nnft -f -$/v),
      'sh',
      'net.ipv4.ip_forward=1',
      'net.ipv6.conf.all.forwarding=1',
      'net.ipv6.conf.tap0.accept_ra=0',
      'net.ipv6.conf.veth0.accept_ra=0',
    ],
    stdin: expect.stringContaining('table inet imp_ns {'),
  });
});

test('#buildNamespaceSteps sets the veth host end up, with its routes last', () => {
  const ctx = setupTest();

  expect(ctx.steps.slice(3)).toStrictEqual([
    {
      argv: [
        'sh',
        '-c',
        'for pair in "$@"; do sysctl -qw "$pair" 2> /dev/null || true; done',
        'sh',
        'net.ipv6.conf.imp0.accept_ra=0',
        'net.ipv6.conf.imp0.accept_redirects=0',
      ],
    },
    {
      argv: ['ip', '-batch', '-'],
      stdin: [
        'addr add 169.254.0.1/32 peer 169.254.0.2/32 dev imp0',
        'addr add fe80::a9fe:1/64 dev imp0 nodad',
        'link set imp0 up',
        'route replace 10.66.0.2/32 via 169.254.0.2 dev imp0 onlink',
        'route replace fd12:3456:789a::a42:2/128 via fe80::a9fe:2 dev imp0',
        '',
      ].join('\n'),
    },
  ]);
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

  expect([steps[1], steps[4]]).toStrictEqual([
    {
      argv: ['ip', '-n', 'imp-dev-0', '-batch', '-'],
      stdin: [
        'link set lo up',
        'tuntap add tap0 mode tap',
        'link set tap0 address 06:01:0a:42:00:01',
        'addr add 10.66.0.1/30 dev tap0',
        'addr add 169.254.0.2/32 peer 169.254.0.1/32 dev veth0',
        'link set tap0 up',
        'link set veth0 up',
        'route add default via 169.254.0.1 dev veth0 onlink',
        '',
      ].join('\n'),
    },
    {
      argv: ['ip', '-batch', '-'],
      stdin: [
        'addr add 169.254.0.1/32 peer 169.254.0.2/32 dev imp0',
        'link set imp0 up',
        'route replace 10.66.0.2/32 via 169.254.0.2 dev imp0 onlink',
        '',
      ].join('\n'),
    },
  ]);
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
