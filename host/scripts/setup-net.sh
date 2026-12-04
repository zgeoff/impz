#!/bin/bash
# Host-side NAT and isolation for imp taps
# (docs/architecture/network/networking.md#the-base-firewall). Idempotent. Runs inside the host
# container's own network namespace.
set -euo pipefail

# impd's own values, its defaults included, which host/entrypoint.sh exports
# from `impd --network-env`, so this script keeps no default of its own
for name in IMP_SUBNET IMP_BROKER_PORT IMP_EGRESS_DNS_PORT; do
  if [ -z "${!name:-}" ]; then
    echo "setup-net: $name is unset; host/entrypoint.sh sets it from impd --network-env" >&2
    exit 1
  fi
done

# Debian's iptables defaults to the nf_tables backend. Fall back to legacy
# if this kernel cannot do nf_tables.
if ! iptables -t nat -S > /dev/null 2>&1; then
  update-alternatives --set iptables /usr/sbin/iptables-legacy > /dev/null
  update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy > /dev/null
  echo "setup-net: using iptables-legacy"
fi

# --sysctl sets it on docker run: /proc/sys is read-only without --privileged.
if [ "$(sysctl -n net.ipv4.ip_forward)" != 1 ]; then
  echo "setup-net: net.ipv4.ip_forward is off; run the container with --sysctl net.ipv4.ip_forward=1" >&2
  exit 1
fi

out=$(ip route show default | awk '{print $5; exit}')
if [ -z "$out" ]; then
  echo "setup-net: no default route" >&2
  exit 1
fi

# rule TABLE CHAIN ARGS...: append unless an identical rule exists.
rule() {
  local table=$1 chain=$2
  shift 2
  iptables -t "$table" -C "$chain" "$@" 2> /dev/null || iptables -t "$table" -A "$chain" "$@"
}

# IMP_SUBNET is the pool impd carves guest /30s from.
subnet=$IMP_SUBNET
rule nat POSTROUTING -s "$subnet" -o "$out" -j MASQUERADE
# No imp-to-imp traffic, except between two imps on one network: impd's
# nftables table marks those packets (docs/guides/networks.md). The ACCEPT
# goes first in FORWARD: `rule` appends, which would put it under the DROP.
# It is tagged, so a start removes any other form of it.
peer_mark=0x1000000/0x1000000
peer_rule=(-i imp+ -o imp+ -m mark --mark "$peer_mark" -m comment --comment imp-network -j ACCEPT)
stale=$(iptables -S FORWARD | grep -- '--comment imp-network' |
  grep -v -- "--mark $peer_mark .*-j ACCEPT\$" || true)
while read -r spec; do
  # shellcheck disable=SC2086 # the saved rule is split back into its words
  [ -z "$spec" ] || iptables ${spec/#-A/-D}
done <<< "$stale"
iptables -C FORWARD "${peer_rule[@]}" 2> /dev/null || iptables -I FORWARD 1 "${peer_rule[@]}"
rule filter FORWARD -i imp+ -o imp+ -j DROP
rule filter FORWARD -i imp+ -o "$out" -j ACCEPT
rule filter FORWARD -i "$out" -o imp+ -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
# Guests may not reach the host container, except replies to its own
# connections (impd's proxy dials into guests).
rule filter INPUT -i imp+ -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
rule filter INPUT -i imp+ -j DROP
# IPv6 (docs/architecture/network/networking.md#ipv6). impd decides at start whether
# imps get it; these rules hold either way. Guests reach the host container
# over IPv6 only for neighbour discovery with the gateway fe80::1.
rule6() {
  local table=$1 chain=$2
  shift 2
  ip6tables -t "$table" -C "$chain" "$@" 2> /dev/null || ip6tables -t "$table" -A "$chain" "$@"
}
out6=
have_ip6=
if ip6tables -S INPUT > /dev/null 2>&1 && [ -d /proc/sys/net/ipv6 ]; then
  have_ip6=1
  out6=$(ip -6 route show default | awk '{for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit }}')
  # A key that holds its value already (docker run --sysctl) is not
  # written, so a read-only /proc/sys works.
  set6() {
    [ "$(sysctl -n "$1")" = "$2" ] || sysctl -qw "$1=$2"
  }
  # Forwarding stops every interface taking router advertisements, unless
  # accept_ra=2: the uplink keeps its own. Without --privileged /proc/sys is
  # read-only and this fails, so a route from adverts is not supported; the
  # warning says so. Docker's default route is static and needs none. Taps
  # take none, and no redirects.
  if [ -n "$out6" ] && ! set6 "net.ipv6.conf.$out6.accept_ra" 2 2> /dev/null; then
    echo "setup-net: cannot set accept_ra=2 on $out6 (read-only /proc/sys); a route it learns from adverts will lapse" >&2
  fi
  set6 net.ipv6.conf.default.accept_ra 0
  set6 net.ipv6.conf.default.accept_redirects 0
  set6 net.ipv6.conf.all.forwarding 1

  # Router and neighbour solicitations and neighbour adverts, as only a
  # neighbour sends them (hop limit 255); never adverts or redirects.
  for type in 133 135 136; do
    ip6tables -C INPUT -i imp+ -p ipv6-icmp --icmpv6-type "$type" -m hl --hl-eq 255 -j ACCEPT 2> /dev/null ||
      ip6tables -I INPUT 1 -i imp+ -p ipv6-icmp --icmpv6-type "$type" -m hl --hl-eq 255 -j ACCEPT
  done
  rule6 filter INPUT -i imp+ -j DROP

  # No imp-to-imp traffic and nothing unasked in; out only by the uplink.
  # Replies, packet-too-big among them, come back as RELATED.
  rule6 filter FORWARD -i imp+ -o imp+ -j DROP
  if [ -n "$out6" ]; then
    rule6 filter FORWARD -i imp+ -o "$out6" -j ACCEPT
  fi
  rule6 filter FORWARD -o imp+ -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  rule6 filter FORWARD -o imp+ -j DROP
  rule6 filter FORWARD -i imp+ -j DROP

  # the reverse-path check, as for IPv4: an imp sends only from its /128
  # (and link-local, which its tap's own fe80::/64 route passes)
  rule6 raw PREROUTING -i imp+ -m rpfilter --invert -j DROP
else
  # Host ports need an IPv6 rule pair too: without ip6tables, a namespace
  # with any IPv6 address, loopback's ::1 included, leaves a wildcard listener open.
  if [ -n "${IMP_HOST_TCP_PORTS:-}" ] && grep -q . /proc/net/if_inet6 2> /dev/null; then
    echo "setup-net: IMP_HOST_TCP_PORTS is set and this namespace has IPv6, but ip6tables is unusable; refusing to leave the ports open over IPv6" >&2
    exit 1
  fi
  echo "setup-net: no ip6tables; impd gives imps no IPv6, and only impd's nft input chain keeps guests' link-local IPv6 from the host container" >&2
fi

# A guest may not send from another imp's address: the credential broker
# names the imp by it. A strict reverse-path check on the taps only, not a
# sysctl floor that would also bind eth0 and tailscale0.
rule raw PREROUTING -i imp+ -m rpfilter --invert -j DROP

# The credential broker (docs/guides/connectors.md): guests only. It listens
# on every address, so a packet for its port from anywhere else is dropped
# in raw PREROUTING, before tailscaled's ts-input chain (inserted first in
# INPUT later) can accept it. Both rules carry a comment, so a start with
# another IMP_BROKER_PORT removes the old ones. The ACCEPT goes first in
# INPUT: `rule` appends, which would put it under the DROP above.
# impd's lease drain opens a connection to the broker over loopback, to know it
# has accepted every connection that queued before (docs/architecture/network/
# networking.md). An ACCEPT in raw PREROUTING for lo goes first, ahead of the
# drop. It is tagged on its own, so a start with another IMP_BROKER_PORT
# removes the old one.
broker_port=$IMP_BROKER_PORT
broker_tag=(-m comment --comment imp-broker)
broker_lo_tag=(-m comment --comment imp-broker-lo)
# The kept rule per chain: anything else tagged is stale, including the
# INPUT DROP an older setup-net.sh added.
for where in "filter INPUT ACCEPT" "raw PREROUTING DROP"; do
  read -r table chain target <<< "$where"
  stale=$(iptables -t "$table" -S "$chain" | grep -E -- '--comment imp-broker( |$)' |
    grep -v -- "--dport $broker_port .*-j $target\$" || true)
  while read -r spec; do
    # shellcheck disable=SC2086 # the saved rule is split back into its words
    [ -z "$spec" ] || iptables -t "$table" ${spec/#-A/-D}
  done <<< "$stale"
done
# Unless IMP_GUEST_NETNS=false (it is true by default), which impd --network-env
# exports: the drain runs only with namespaces on, and a start with it off
# removes the rule.
lo_keep_port=NONE
if [ "${IMP_GUEST_NETNS:-true}" = true ]; then
  lo_keep_port=$broker_port
fi
stale=$(iptables -t raw -S PREROUTING | grep -- '--comment imp-broker-lo' |
  grep -v -- "--dport $lo_keep_port .*-j ACCEPT\$" || true)
while read -r spec; do
  # shellcheck disable=SC2086 # the saved rule is split back into its words
  [ -z "$spec" ] || iptables -t raw ${spec/#-A/-D}
done <<< "$stale"
if [ "$lo_keep_port" != NONE ]; then
  iptables -t raw -C PREROUTING -i lo -s 127.0.0.1 -d 127.0.0.1 -p tcp --dport "$broker_port" "${broker_lo_tag[@]}" -j ACCEPT 2> /dev/null ||
    iptables -t raw -I PREROUTING 1 -i lo -s 127.0.0.1 -d 127.0.0.1 -p tcp --dport "$broker_port" "${broker_lo_tag[@]}" -j ACCEPT
fi
iptables -C INPUT -i imp+ -p tcp --dport "$broker_port" "${broker_tag[@]}" -j ACCEPT 2> /dev/null ||
  iptables -I INPUT 1 -i imp+ -p tcp --dport "$broker_port" "${broker_tag[@]}" -j ACCEPT
rule raw PREROUTING ! -i imp+ -p tcp --dport "$broker_port" -m addrtype --dst-type LOCAL \
  "${broker_tag[@]}" -j DROP

# The host ports (IMP_HOST_TCP_PORTS): TCP ports of listeners in this
# namespace that guests reach, and nothing else does. The broker's pattern,
# one pair of rules per port: an ACCEPT first in INPUT for the taps, and a raw
# drop of the port for anything else, for IPv4 and IPv6. Both carry a
# comment, so a start with another list removes the rules of a port no longer
# listed. impd's nft input chain accepts guests' IPv4, so iptables decides it;
# a guest's IPv6 to this namespace gets neighbour discovery only, so IPv6 has
# the accept here and in impd's nft input chain. Empty, as by default, there
# are no rules.
host_tcp_tag=(-m comment --comment imp-host-tcp)
host_tcp_ports=()
if [ -n "${IMP_HOST_TCP_PORTS:-}" ]; then
  IFS=, read -r -a host_tcp_ports <<< "$IMP_HOST_TCP_PORTS"
fi
# the ports to keep, for grep; no port matches NONE
host_tcp_keep=NONE
if [ "${#host_tcp_ports[@]}" -gt 0 ]; then
  host_tcp_keep=$(IFS='|' && echo "${host_tcp_ports[*]}")
fi
# prune_host_tcp TOOL TABLE CHAIN TARGET: delete the tagged rules of ports that are no longer listed.
prune_host_tcp() {
  local tool=$1 table=$2 chain=$3 target=$4 saved stale spec
  saved=$("$tool" -t "$table" -S "$chain")
  stale=$(grep -E -- '--comment imp-host-tcp( |$)' <<< "$saved" |
    grep -v -E -- "--dport ($host_tcp_keep) .*-j $target\$" || true)
  while read -r spec; do
    # shellcheck disable=SC2086 # the saved rule is split back into its words
    [ -z "$spec" ] || "$tool" -t "$table" ${spec/#-A/-D}
  done <<< "$stale"
}
prune_host_tcp iptables filter INPUT ACCEPT
prune_host_tcp iptables raw PREROUTING DROP
if [ -n "$have_ip6" ]; then
  prune_host_tcp ip6tables filter INPUT ACCEPT
  prune_host_tcp ip6tables raw PREROUTING DROP
fi
for port in "${host_tcp_ports[@]}"; do
  iptables -C INPUT -i imp+ -p tcp --dport "$port" "${host_tcp_tag[@]}" -j ACCEPT 2> /dev/null ||
    iptables -I INPUT 1 -i imp+ -p tcp --dport "$port" "${host_tcp_tag[@]}" -j ACCEPT
  rule raw PREROUTING ! -i imp+ -p tcp --dport "$port" -m addrtype --dst-type LOCAL \
    "${host_tcp_tag[@]}" -j DROP
  if [ -n "$have_ip6" ]; then
    ip6tables -C INPUT -i imp+ -p tcp --dport "$port" "${host_tcp_tag[@]}" -j ACCEPT 2> /dev/null ||
      ip6tables -I INPUT 1 -i imp+ -p tcp --dport "$port" "${host_tcp_tag[@]}" -j ACCEPT
    rule6 raw PREROUTING ! -i imp+ -p tcp --dport "$port" -m addrtype --dst-type LOCAL \
      "${host_tcp_tag[@]}" -j DROP
  fi
done

# Tailnet identity (docs/guides/tokens.md) names a peer by its source
# address, so only tailscale0 may bring in Tailscale's ranges. tailscaled's
# own ts-input chain drops the rest in INPUT; this does it in raw, before
# any chain, for IPv4 and IPv6. Loopback stays: a connection to impd's own
# tailnet address comes in on lo.
rule raw PREROUTING -s 100.64.0.0/10 ! -i tailscale0 -m addrtype ! --src-type LOCAL -j DROP
if ip6tables -t raw -S PREROUTING > /dev/null 2>&1; then
  ip6tables -t raw -C PREROUTING -s fd7a:115c:a1e0::/48 ! -i tailscale0 -m addrtype ! --src-type LOCAL -j DROP 2> /dev/null ||
    ip6tables -t raw -A PREROUTING -s fd7a:115c:a1e0::/48 ! -i tailscale0 -m addrtype ! --src-type LOCAL -j DROP
fi

# The egress resolver (docs/architecture/network/egress.md#the-resolver): box and
# none guests reach it through impd's nat redirect of port 53, over UDP and
# TCP. The same pattern as the broker: an ACCEPT first in INPUT for the taps,
# and a raw drop of the port for anything else, both tagged, so a start with
# another IMP_EGRESS_DNS_PORT removes the old ones.
dns_port=$IMP_EGRESS_DNS_PORT
dns_tag=(-m comment --comment imp-egress-dns)
for where in "filter INPUT ACCEPT" "raw PREROUTING DROP"; do
  read -r table chain target <<< "$where"
  stale=$(iptables -t "$table" -S "$chain" | grep -- '--comment imp-egress-dns' |
    grep -v -- "--dport $dns_port .*-j $target\$" || true)
  while read -r spec; do
    # shellcheck disable=SC2086 # the saved rule is split back into its words
    [ -z "$spec" ] || iptables -t "$table" ${spec/#-A/-D}
  done <<< "$stale"
done
# impd's lease drain sends the resolver a datagram and opens a connection over loopback, to know
# it has read every query from before (docs/architecture/network/networking.md). The ACCEPT in raw
# PREROUTING goes first, ahead of the drop below. Tagged on its own, so a start with another
# IMP_EGRESS_DNS_PORT removes the old ones.
dns_lo_tag=(-m comment --comment imp-egress-dns-lo)
stale=$(iptables -t raw -S PREROUTING | grep -- '--comment imp-egress-dns-lo' |
  grep -v -- "--dport $dns_port .*-j ACCEPT\$" || true)
while read -r spec; do
  # shellcheck disable=SC2086 # the saved rule is split back into its words
  [ -z "$spec" ] || iptables -t raw ${spec/#-A/-D}
done <<< "$stale"
for proto in udp tcp; do
  iptables -t raw -C PREROUTING -i lo -p "$proto" --dport "$dns_port" "${dns_lo_tag[@]}" -j ACCEPT 2> /dev/null ||
    iptables -t raw -I PREROUTING 1 -i lo -p "$proto" --dport "$dns_port" "${dns_lo_tag[@]}" -j ACCEPT
  iptables -C INPUT -i imp+ -p "$proto" --dport "$dns_port" "${dns_tag[@]}" -j ACCEPT 2> /dev/null ||
    iptables -I INPUT 1 -i imp+ -p "$proto" --dport "$dns_port" "${dns_tag[@]}" -j ACCEPT
  rule raw PREROUTING ! -i imp+ -p "$proto" --dport "$dns_port" -m addrtype --dst-type LOCAL \
    "${dns_tag[@]}" -j DROP
done

# Clamp the TCP MSS of guest connections to the real uplink MTU. Behind a
# smaller-MTU uplink (WSL eth0 is 1360) frag-needed ICMP never reaches the
# guests, so large TLS records stall. IMP_UPLINK_MTU is the MTU outside this
# container; unset, fall back to the path MTU this namespace knows.
if [ -n "${IMP_UPLINK_MTU:-}" ]; then
  clamp=(--set-mss $((IMP_UPLINK_MTU - 40)))
else
  clamp=(--clamp-mss-to-pmtu)
fi
for dir in -i -o; do
  rule mangle FORWARD "$dir" imp+ -p tcp --tcp-flags SYN,RST SYN -j TCPMSS "${clamp[@]}"
done
# IPv6's header is 20 bytes longer
if [ -n "$out6" ]; then
  if [ -n "${IMP_UPLINK_MTU:-}" ]; then
    clamp6=(--set-mss $((IMP_UPLINK_MTU - 60)))
  else
    clamp6=(--clamp-mss-to-pmtu)
  fi
  for dir in -i -o; do
    rule6 mangle FORWARD "$dir" imp+ -p tcp --tcp-flags SYN,RST SYN -j TCPMSS "${clamp6[@]}"
  done
fi

echo "setup-net: forwarding imp+ ($subnet) via $out (mss: ${clamp[*]}, broker :$broker_port, dns :$dns_port${host_tcp_ports[0]:+, host ports ${IMP_HOST_TCP_PORTS}})${out6:+; IPv6 via $out6}"
