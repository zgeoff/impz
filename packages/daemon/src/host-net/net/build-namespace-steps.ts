import type { GuestLink } from '../../platform/db/slot-lease';
import { buildNetnsRuleset, stripPrefix } from './build-netns-ruleset';
import type { GatewayPorts } from './build-netns-ruleset';
import {
  GATEWAY_V4,
  GATEWAY_V6,
  GUEST_TAP,
  NAMESPACE_V4,
  NAMESPACE_V6,
  VETH_IF,
} from './constants';

export interface NamespaceStep {
  readonly argv: readonly string[];
  readonly stdin?: string;
}

export interface NamespaceOwner {
  readonly uid: number;
  readonly gid: number;
}

export interface NamespacePlan {
  readonly netns: string;
  readonly hostIf: string;
  readonly owner: NamespaceOwner | null;
  readonly link: GuestLink;
  readonly outsideIp: string;
  readonly outsideIp6: string | null;
  readonly ports: GatewayPorts;

  // a claiming lease admits nothing from the tap
  readonly isOpen: boolean;
}

// Writes each key that does not hold its value yet, so a read-only /proc/sys that already holds
// them works. The remount covers a /proc/sys that is read-only in the container: `ip netns exec`
// runs it in a mount namespace of its own.
const SYSCTL_SCRIPT = `mount -o remount,rw /proc/sys 2> /dev/null
for pair in "$@"; do
  [ "$(sysctl -n "\${pair%%=*}" 2> /dev/null)" = "\${pair#*=}" ] || sysctl -qw "$pair" || exit 1
done`;

// whether the namespace carries IPv6: the link, and the slot's outside address, both have it
export function hasNamespaceIpv6(plan: Pick<NamespacePlan, 'link' | 'outsideIp6'>): boolean {
  return plan.link.ip6 !== null && plan.link.gateway6 !== null && plan.outsideIp6 !== null;
}

// The commands that build a guest's namespace: its tap, a veth to the host, its firewall, and the
// host's routes to its outside addresses, which come last. Each step is an argv, and a step with a
// stdin is a script for the command.
export function buildNamespaceSteps(plan: Readonly<NamespacePlan>): readonly NamespaceStep[] {
  const link = plan.link;
  const netns = plan.netns;
  const hasIpv6 = hasNamespaceIpv6(plan);
  const prefix = link.ip.split('/')[1] ?? '30';

  const inNs = (...argv: readonly string[]): NamespaceStep => ({
    argv: ['ip', '-n', netns, ...argv],
  });

  const ownerArgs = buildOwnerArgs(plan.owner);

  const namespaceSysctls = [
    'net.ipv4.ip_forward=1',
    ...(hasIpv6
      ? [
          'net.ipv6.conf.all.forwarding=1',
          `net.ipv6.conf.${GUEST_TAP}.accept_ra=0`,
          `net.ipv6.conf.${VETH_IF}.accept_ra=0`,
        ]
      : []),
  ];

  return [
    onHost('netns', 'add', netns),
    onHost('link', 'add', plan.hostIf, 'type', 'veth', 'peer', 'name', VETH_IF, 'netns', netns),
    inNs('link', 'set', 'lo', 'up'),
    inNs('tuntap', 'add', GUEST_TAP, 'mode', 'tap', ...ownerArgs),

    // the guest's ARP entry for its gateway holds this MAC
    inNs('link', 'set', GUEST_TAP, 'address', link.gatewayMac),
    inNs('addr', 'add', `${link.gateway}/${prefix}`, 'dev', GUEST_TAP),
    ...(hasIpv6
      ? [
          inNs('-6', 'addr', 'add', `${link.gateway6 ?? ''}/64`, 'dev', GUEST_TAP, 'nodad'),
          inNs('-6', 'addr', 'add', `${NAMESPACE_V6}/64`, 'dev', VETH_IF, 'nodad'),
        ]
      : []),
    inNs('addr', 'add', `${NAMESPACE_V4}/32`, 'peer', `${GATEWAY_V4}/32`, 'dev', VETH_IF),
    {
      argv: ['ip', 'netns', 'exec', netns, 'sh', '-c', SYSCTL_SCRIPT, 'sh', ...namespaceSysctls],
    },
    inNs('link', 'set', GUEST_TAP, 'up'),
    inNs('link', 'set', VETH_IF, 'up'),
    inNs('route', 'add', 'default', 'via', GATEWAY_V4, 'dev', VETH_IF, 'onlink'),
    ...(hasIpv6
      ? [
          inNs('-6', 'route', 'add', 'default', 'via', GATEWAY_V6, 'dev', VETH_IF),
          inNs('-6', 'route', 'replace', toHostRoute(link.ip6 ?? ''), 'dev', GUEST_TAP),
        ]
      : []),
    buildRulesetStep(plan),
    {
      argv: [
        'sh',
        '-c',
        'for pair in "$@"; do sysctl -qw "$pair" 2> /dev/null || true; done',
        'sh',
        `net.ipv6.conf.${plan.hostIf}.accept_ra=0`,
        `net.ipv6.conf.${plan.hostIf}.accept_redirects=0`,
      ],
    },
    onHost('addr', 'add', `${GATEWAY_V4}/32`, 'peer', `${NAMESPACE_V4}/32`, 'dev', plan.hostIf),
    ...(hasIpv6
      ? [onHost('-6', 'addr', 'add', `${GATEWAY_V6}/64`, 'dev', plan.hostIf, 'nodad')]
      : []),
    onHost('link', 'set', plan.hostIf, 'up'),
    onHost(
      'route',
      'replace',
      `${plan.outsideIp}/32`,
      'via',
      NAMESPACE_V4,
      'dev',
      plan.hostIf,
      'onlink',
    ),
    ...(hasIpv6 && plan.outsideIp6 !== null
      ? [
          onHost(
            '-6',
            'route',
            'replace',
            `${plan.outsideIp6}/128`,
            'via',
            NAMESPACE_V6,
            'dev',
            plan.hostIf,
          ),
        ]
      : []),
  ];
}

// loads the namespace's table, which replaces the one that stands
export function buildRulesetStep(plan: Readonly<NamespacePlan>): NamespaceStep {
  return {
    argv: ['ip', 'netns', 'exec', plan.netns, 'nft', '-f', '-'],
    stdin: buildNetnsRuleset({
      link: plan.link,
      outsideIp: plan.outsideIp,
      outsideIp6: plan.outsideIp6,
      ports: plan.ports,
      isOpen: plan.isOpen,
    }),
  };
}

function buildOwnerArgs(owner: Readonly<NamespaceOwner> | null): readonly string[] {
  return owner === null ? [] : ['user', String(owner.uid), 'group', String(owner.gid)];
}

function onHost(...argv: readonly string[]): NamespaceStep {
  return { argv: ['ip', ...argv] };
}

function toHostRoute(cidr: string): string {
  return `${stripPrefix(cidr)}/128`;
}

export interface StandalonePlan {
  readonly netns: string;
  readonly tap: string;
  readonly owner: NamespaceOwner | null;
  readonly gatewayIp: string;
  readonly gatewayMac: string;
  readonly prefixLength: number;
}

// A namespace that holds only a tap, for the template build's guest, which reaches nothing.
export function buildStandaloneSteps(plan: Readonly<StandalonePlan>): readonly NamespaceStep[] {
  const ownerArgs = buildOwnerArgs(plan.owner);

  const inNs = (...argv: readonly string[]): NamespaceStep => ({
    argv: ['ip', '-n', plan.netns, ...argv],
  });

  return [
    { argv: ['ip', 'netns', 'add', plan.netns] },
    inNs('link', 'set', 'lo', 'up'),
    inNs('tuntap', 'add', plan.tap, 'mode', 'tap', ...ownerArgs),
    inNs('link', 'set', plan.tap, 'address', plan.gatewayMac),
    inNs('addr', 'add', `${plan.gatewayIp}/${String(plan.prefixLength)}`, 'dev', plan.tap),
    inNs('link', 'set', plan.tap, 'up'),
  ];
}
