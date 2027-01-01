import type { GuestLink } from '../../core/drivers/network/slot-lease';
import { GATEWAY_V4, GATEWAY_V6, GUEST_TAP, NAMESPACE_TABLE, VETH_IF } from './constants';

export interface GatewayPorts {
  readonly broker: number;
  readonly resolver: number;

  // the TCP ports of a listener in the host's network namespace that guests may reach
  readonly hostTcp: readonly number[];
}

export interface NetnsRulesetInput {
  readonly link: GuestLink;
  readonly outsideIp: string;
  readonly outsideIp6: string | null;
  readonly ports: GatewayPorts;

  // a claiming lease admits nothing from the tap: its traffic runs on the agent's vsock
  readonly isOpen: boolean;
}

// The table inside a guest's namespace: it checks what the guest sends, translates between the
// guest's addresses and the slot's outside ones, and lets the guest reach only the broker, the
// resolver and the host's listener ports at its gateway.
export function buildNetnsRuleset(input: Readonly<NetnsRulesetInput>): string {
  const link = input.link;
  const ip = stripPrefix(link.ip);
  const ip6 = link.ip6 === null ? null : stripPrefix(link.ip6);
  const hasIpv6 = ip6 !== null && input.outsideIp6 !== null && link.gateway6 !== null;
  const ports = `{ ${[input.ports.broker, input.ports.resolver].join(', ')} }`;

  const hostPorts =
    input.ports.hostTcp.length === 0 ? null : `{ ${input.ports.hostTcp.join(', ')} }`;

  if (!input.isOpen) {
    return [
      `table ${NAMESPACE_TABLE} {}`,
      `delete table ${NAMESPACE_TABLE}`,
      `table ${NAMESPACE_TABLE} {`,
      '  chain guard {',
      '    type filter hook prerouting priority raw; policy accept;',
      `    iifname "${GUEST_TAP}" drop`,
      '  }',
      '}',
      '',
    ].join('\n');
  }

  const lines = [
    `table ${NAMESPACE_TABLE} {}`,
    `delete table ${NAMESPACE_TABLE}`,
    `table ${NAMESPACE_TABLE} {`,

    // before connection tracking and routing: a frame whose source is not the guest's own, and a
    // router advertisement or redirect from any source, never goes further. Neighbour discovery
    // and multicast listener reports come from `::` and the link-local address.
    '  chain guard {',
    '    type filter hook prerouting priority raw; policy accept;',
    `    iifname "${GUEST_TAP}" icmpv6 type { nd-router-advert, nd-redirect } drop`,
    `    iifname "${GUEST_TAP}" ip saddr != ${ip} drop`,
    `    iifname "${GUEST_TAP}" ip6 saddr { ::, fe80::/10 } icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert, mld-listener-report, mld2-listener-report } accept`,
    hasIpv6
      ? `    iifname "${GUEST_TAP}" ip6 saddr != ${ip6} drop`
      : `    iifname "${GUEST_TAP}" meta nfproto ipv6 drop`,
    '  }',

    // The gateway is the namespace's own address on the tap. What the nat chain does not forward
    // to the host is dropped, except a neighbour probe of the IPv6 gateway.
    '  chain input {',
    '    type filter hook input priority filter; policy accept;',
    ...(hasIpv6 && link.gateway6 !== null
      ? [
          `    iifname "${GUEST_TAP}" ip6 daddr ${link.gateway6} icmpv6 type nd-neighbor-solicit accept`,
          `    iifname "${GUEST_TAP}" ip6 daddr ${link.gateway6} drop`,
        ]
      : []),
    `    iifname "${GUEST_TAP}" ip daddr ${link.gateway} drop`,
    '  }',
    '  chain prerouting {',
    '    type nat hook prerouting priority dstnat; policy accept;',
    `    iifname "${GUEST_TAP}" ip daddr ${link.gateway} meta l4proto { tcp, udp } th dport ${ports} dnat ip to ${GATEWAY_V4}`,
    ...(hostPorts === null
      ? []
      : [
          `    iifname "${GUEST_TAP}" ip daddr ${link.gateway} tcp dport ${hostPorts} dnat ip to ${GATEWAY_V4}`,
        ]),
    ...(hostPorts !== null && hasIpv6 && link.gateway6 !== null
      ? [
          `    iifname "${GUEST_TAP}" ip6 daddr ${link.gateway6} tcp dport ${hostPorts} dnat ip6 to ${GATEWAY_V6}`,
        ]
      : []),
    `    iifname "${VETH_IF}" ip daddr ${input.outsideIp} dnat ip to ${ip}`,
    ...(hasIpv6 && input.outsideIp6 !== null
      ? [`    iifname "${VETH_IF}" ip6 daddr ${input.outsideIp6} dnat ip6 to ${ip6}`]
      : []),
    '  }',
    '  chain postrouting {',
    '    type nat hook postrouting priority srcnat; policy accept;',
    `    oifname "${VETH_IF}" ip saddr ${ip} snat ip to ${input.outsideIp}`,
    ...(hasIpv6 && input.outsideIp6 !== null
      ? [`    oifname "${VETH_IF}" ip6 saddr ${ip6} snat ip6 to ${input.outsideIp6}`]
      : []),
    '  }',
    '}',
  ];

  return `${lines.join('\n')}\n`;
}

export function stripPrefix(cidr: string): string {
  return cidr.split('/')[0] ?? cidr;
}
