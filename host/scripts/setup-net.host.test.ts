import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildHostPortsTable,
  buildSetupNetGates,
  readHostNetfilter,
  runInNetns,
} from '@impz/daemon/test-utils';

// setup-net.sh runs as root in a fresh network namespace, through a user
// namespace when not root, with a dummy uplink. Each test skips where that or
// a tool it runs is missing, unless IMP_HOST_TESTS=required: `bun run test:host`.

// At module level: Bun's skipIf takes a boolean and has no in-body skip.
const gates = buildSetupNetGates(readHostNetfilter());

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-setup-net-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { directoryPath: directory };
}

test.skipIf(!gates.fullRun)(
  'it leaves one pair of broker rules after a port change and an older INPUT drop',
  () => {
    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
IMP_BROKER_PORT=7099 bash "$SETUP_NET" >/dev/null
iptables -A INPUT ! -i imp+ -p tcp --dport 7081 -m comment --comment imp-broker -j DROP
bash "$SETUP_NET" >/dev/null
bash "$SETUP_NET" >/dev/null
iptables -S INPUT | grep -E -- '--comment imp-broker( |$)'
iptables -t raw -S PREROUTING | grep -E -- '--comment imp-broker( |$)'
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
      },
      mount: false,
    });

    expect(run).toStrictEqual({
      stdout: [
        '-A INPUT -i imp+ -p tcp -m tcp --dport 7081 -m comment --comment imp-broker -j ACCEPT',
        '-A PREROUTING ! -i imp+ -p tcp -m tcp --dport 7081 -m addrtype --dst-type LOCAL -m comment --comment imp-broker -j DROP',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    });
  },
);

test.skipIf(!gates.fullRun)(
  'it accepts a connection to the broker port over loopback, as the lease drain makes',
  () => {
    // Waits on the listener and prints the probe's exit: 0 connected, 124 timed
    // out (a drop), 1 refused.
    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
ip link set lo up
bash "$SETUP_NET" >/dev/null
iptables -I INPUT 1 -j ACCEPT
coproc LISTENER { exec "$BUN" -e 'Bun.listen({ hostname: "0.0.0.0", port: 7081, socket: { data() {} } }); console.log("listening")'; }
read -r _ <&"\${LISTENER[0]}"
code=0
timeout 1 bash -c "exec 3<>/dev/tcp/127.0.0.1/7081" 2>/dev/null || code=$?
echo "$code"
kill "$LISTENER_PID"
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        BUN: process.execPath,
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
        IMP_GUEST_NETNS: 'true',
      },
      mount: false,
    });

    expect(run).toStrictEqual({ stdout: '0\n', stderr: '', exitCode: 0 });
  },
);

test.skipIf(!gates.fullRun)(
  'it drops a connection to the broker port over loopback with guest namespaces off',
  () => {
    // 0 connected, 124 timed out (a drop), 1 refused.
    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
ip link set lo up
bash "$SETUP_NET" >/dev/null
iptables -I INPUT 1 -j ACCEPT
coproc LISTENER { exec "$BUN" -e 'Bun.listen({ hostname: "0.0.0.0", port: 7081, socket: { data() {} } }); console.log("listening")'; }
read -r _ <&"\${LISTENER[0]}"
code=0
timeout 1 bash -c "exec 3<>/dev/tcp/127.0.0.1/7081" 2>/dev/null || code=$?
echo "$code"
kill "$LISTENER_PID"
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        BUN: process.execPath,
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
        IMP_GUEST_NETNS: 'false',
      },
      mount: false,
    });

    expect(run).toStrictEqual({ stdout: '124\n', stderr: '', exitCode: 0 });
  },
);

test.skipIf(!gates.fullRun)(
  'it keeps one loopback rule for the broker port with namespaces on, and none once they are off',
  () => {
    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
IMP_BROKER_PORT=7099 bash "$SETUP_NET" >/dev/null
bash "$SETUP_NET" >/dev/null
iptables -t raw -S PREROUTING | grep imp-broker-lo || true
IMP_GUEST_NETNS=false bash "$SETUP_NET" >/dev/null
echo "after off: $(iptables -t raw -S PREROUTING | grep -c imp-broker-lo || true)"
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
        IMP_GUEST_NETNS: 'true',
      },
      mount: false,
    });

    expect(run).toStrictEqual({
      stdout: [
        '-A PREROUTING -s 127.0.0.1/32 -d 127.0.0.1/32 -i lo -p tcp -m tcp --dport 7081 -m comment --comment imp-broker-lo -j ACCEPT',
        'after off: 0',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    });
  },
);

test.skipIf(!gates.fullRun)(
  'it drops a connection to the broker port from outside the taps',
  () => {
    // lo stands in for eth0 and tailscale0: anything that is not imp+. The
    // first INPUT rule accepts it all, as tailscaled's ts-input does later.

    // Each probe waits on the listener and prints its exit: 0 connected, 124
    // timed out (a drop), 1 refused, so a reset does not pass as a drop.
    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
ip link set lo up
bash "$SETUP_NET" >/dev/null
iptables -I INPUT 1 -j ACCEPT
coproc LISTENER { exec "$BUN" -e 'for (const port of [7081, 7082]) Bun.listen({ hostname: "0.0.0.0", port, socket: { data() {} } }); console.log("listening")'; }
read -r _ <&"\${LISTENER[0]}"
for port in 7081 7082; do
  code=0
  timeout 1 bash -c "exec 3<>/dev/tcp/192.0.2.2/$port" 2>/dev/null || code=$?
  echo "$port $code"
done
kill "$LISTENER_PID"
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        BUN: process.execPath,
        TABLE: buildHostPortsTable({ hostTcpPorts: [9418], tap: 'imp0' }),
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
      },
      mount: false,
    });

    expect(run).toStrictEqual({ stdout: '7081 124\n7082 0\n', stderr: '', exitCode: 0 });
  },
);

test.skipIf(!gates.refusals)('it refuses to start with IPv4 forwarding off', () => {
  const run = runInNetns({
    script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
sysctl -qw net.ipv4.ip_forward=0
bash "$SETUP_NET"
`,
    env: {
      SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
      IMP_SUBNET: '10.66.0.0/16',
      IMP_BROKER_PORT: '7081',
      IMP_EGRESS_DNS_PORT: '7053',
    },
    mount: false,
  });

  expect(run).toStrictEqual({
    stdout: '',
    stderr:
      'setup-net: net.ipv4.ip_forward is off; run the container with --sysctl net.ipv4.ip_forward=1\n',
    exitCode: 1,
  });
});

test.skipIf(!gates.refusals)('it refuses to start without a default route', () => {
  const run = runInNetns({
    script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
sysctl -qw net.ipv4.ip_forward=1
bash "$SETUP_NET"
`,
    env: {
      SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
      IMP_SUBNET: '10.66.0.0/16',
      IMP_BROKER_PORT: '7081',
      IMP_EGRESS_DNS_PORT: '7053',
    },
    mount: false,
  });

  expect(run).toStrictEqual({ stdout: '', stderr: 'setup-net: no default route\n', exitCode: 1 });
});

test.skipIf(!gates.fullRun)(
  'it leaves one UDP and one TCP pair of egress DNS rules after a resolver port change',
  () => {
    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
IMP_EGRESS_DNS_PORT=7099 bash "$SETUP_NET" >/dev/null
bash "$SETUP_NET" >/dev/null
bash "$SETUP_NET" >/dev/null
iptables -S INPUT | grep imp-egress-dns
iptables -t raw -S PREROUTING | grep imp-egress-dns
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
      },
      mount: false,
    });

    expect(run).toStrictEqual({
      stdout: [
        '-A INPUT -i imp+ -p tcp -m tcp --dport 7053 -m comment --comment imp-egress-dns -j ACCEPT',
        '-A INPUT -i imp+ -p udp -m udp --dport 7053 -m comment --comment imp-egress-dns -j ACCEPT',
        '-A PREROUTING -i lo -p tcp -m tcp --dport 7053 -m comment --comment imp-egress-dns-lo -j ACCEPT',
        '-A PREROUTING -i lo -p udp -m udp --dport 7053 -m comment --comment imp-egress-dns-lo -j ACCEPT',
        '-A PREROUTING ! -i imp+ -p udp -m udp --dport 7053 -m addrtype --dst-type LOCAL -m comment --comment imp-egress-dns -j DROP',
        '-A PREROUTING ! -i imp+ -p tcp -m tcp --dport 7053 -m addrtype --dst-type LOCAL -m comment --comment imp-egress-dns -j DROP',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    });
  },
);

test.skipIf(!gates.fullRun)(
  'it writes the IPv6 guest rules, the MSS clamp and the forwarding sysctls once, with an IPv6 uplink',
  () => {
    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
ip -6 addr add 2001:db8:a::2/64 dev up0 nodad
ip -6 route add default via 2001:db8:a::1
IMP_UPLINK_MTU=1280 bash "$SETUP_NET" >/dev/null
IMP_UPLINK_MTU=1280 bash "$SETUP_NET" >/dev/null
ip6tables -S INPUT | grep imp+
ip6tables -S FORWARD | grep imp+
ip6tables -t raw -S PREROUTING | grep imp+
ip6tables -t mangle -S FORWARD | grep imp+
sysctl -n net.ipv6.conf.up0.accept_ra net.ipv6.conf.default.accept_ra net.ipv6.conf.default.accept_redirects net.ipv6.conf.all.forwarding
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
      },
      mount: false,
    });

    expect(run).toStrictEqual({
      stdout: [
        '-A INPUT -i imp+ -p ipv6-icmp -m icmp6 --icmpv6-type 136 -m hl --hl-eq 255 -j ACCEPT',
        '-A INPUT -i imp+ -p ipv6-icmp -m icmp6 --icmpv6-type 135 -m hl --hl-eq 255 -j ACCEPT',
        '-A INPUT -i imp+ -p ipv6-icmp -m icmp6 --icmpv6-type 133 -m hl --hl-eq 255 -j ACCEPT',
        '-A INPUT -i imp+ -j DROP',
        '-A FORWARD -i imp+ -o imp+ -j DROP',
        '-A FORWARD -i imp+ -o up0 -j ACCEPT',
        '-A FORWARD -o imp+ -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT',
        '-A FORWARD -o imp+ -j DROP',
        '-A FORWARD -i imp+ -j DROP',
        '-A PREROUTING -i imp+ -m rpfilter --invert -j DROP',
        '-A FORWARD -i imp+ -p tcp -m tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1220',
        '-A FORWARD -o imp+ -p tcp -m tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1220',
        '2',
        '0',
        '0',
        '1',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    });
  },
);

test.skipIf(!gates.fullRun)(
  'it replaces an older 0x2/0x2 network mark rule with the 0x1000000 one, ahead of the drop between taps',
  () => {
    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
iptables -A FORWARD -m mark --mark 0x2/0x2 -m comment --comment imp-network -j ACCEPT
bash "$SETUP_NET" >/dev/null
bash "$SETUP_NET" >/dev/null
iptables -S FORWARD | grep -- '-i imp+ -o imp+'
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
      },
      mount: false,
    });

    expect(run).toStrictEqual({
      stdout: [
        '-A FORWARD -i imp+ -o imp+ -m mark --mark 0x1000000/0x1000000 -m comment --comment imp-network -j ACCEPT',
        '-A FORWARD -i imp+ -o imp+ -j DROP',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    });
  },
);

test.skipIf(!gates.fullRun)(
  'it writes the host port rules per listed port, and the IPv6 rules with them',
  () => {
    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
IMP_HOST_TCP_PORTS=9418 bash "$SETUP_NET" >/dev/null
IMP_HOST_TCP_PORTS=9418 bash "$SETUP_NET" >/dev/null
iptables -S INPUT | grep imp-host-tcp
iptables -t raw -S PREROUTING | grep imp-host-tcp
ip6tables -t raw -S PREROUTING | grep imp-host-tcp
ip6tables -S INPUT | grep imp-host-tcp
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
      },
      mount: false,
    });

    expect(run).toStrictEqual({
      stdout: [
        '-A INPUT -i imp+ -p tcp -m tcp --dport 9418 -m comment --comment imp-host-tcp -j ACCEPT',
        '-A PREROUTING ! -i imp+ -p tcp -m tcp --dport 9418 -m addrtype --dst-type LOCAL -m comment --comment imp-host-tcp -j DROP',
        '-A PREROUTING ! -i imp+ -p tcp -m tcp --dport 9418 -m addrtype --dst-type LOCAL -m comment --comment imp-host-tcp -j DROP',
        '-A INPUT -i imp+ -p tcp -m tcp --dport 9418 -m comment --comment imp-host-tcp -j ACCEPT',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    });
  },
);

test.skipIf(!gates.fullRun)('it keeps one rule set for a changed list', () => {
  const run = runInNetns({
    script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
IMP_HOST_TCP_PORTS=9418,9419 bash "$SETUP_NET" >/dev/null
IMP_HOST_TCP_PORTS=9419,9420 bash "$SETUP_NET" >/dev/null
{ iptables-save; ip6tables-save; } | grep imp-host-tcp | grep -o 'dport [0-9]*' | sort | uniq -c
`,
    env: {
      SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
      IMP_SUBNET: '10.66.0.0/16',
      IMP_BROKER_PORT: '7081',
      IMP_EGRESS_DNS_PORT: '7053',
    },
    mount: false,
  });

  expect(run).toStrictEqual({
    stdout: ['      4 dport 9419', '      4 dport 9420', ''].join('\n'),
    stderr: '',
    exitCode: 0,
  });
});

// setup-net.default-rules.txt is what the script wrote before IMP_HOST_TCP_PORTS existed, so
// a change that is not behind the setting shows as a difference from it.
test.skipIf(!gates.fullRun)(
  'it leaves the rules as the script wrote them before the setting, for an empty list',
  () => {
    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
IMP_HOST_TCP_PORTS=9418 bash "$SETUP_NET" >/dev/null
echo "rules after the first run: $({ iptables-save; ip6tables-save; } | grep -E -- '--comment imp-host-tcp( |$)' | grep -c 'dport 9418 ')"
IMP_HOST_TCP_PORTS= bash "$SETUP_NET" >/dev/null
{ iptables-save; ip6tables-save; } | grep -v '^#'
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',

        // The fixture predates the loopback rule that namespaces on add.
        IMP_GUEST_NETNS: 'false',
      },
      mount: false,
    });

    expect(run).toStrictEqual({
      stdout: `rules after the first run: 4\n${readFileSync(join(import.meta.dir, 'setup-net.default-rules.txt'), 'utf8')}`,
      stderr: '',
      exitCode: 0,
    });
  },
);

test.skipIf(!gates.fullRun)(
  'it keeps an unrelated rule whose comment starts like the host port tag',
  () => {
    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
iptables -t raw -A PREROUTING ! -i imp+ -p tcp --dport 9420 -m comment --comment imp-host-tcp-audit -j DROP
IMP_HOST_TCP_PORTS= bash "$SETUP_NET" >/dev/null
iptables -t raw -S PREROUTING | grep imp-host-tcp
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
      },
      mount: false,
    });

    expect(run).toStrictEqual({
      stdout:
        '-A PREROUTING ! -i imp+ -p tcp -m tcp --dport 9420 -m comment --comment imp-host-tcp-audit -j DROP\n',
      stderr: '',
      exitCode: 0,
    });
  },
);

test.skipIf(!gates.fullRun)(
  'it lets a guest-side tap reach a host port and no other interface, over IPv4 and IPv6',
  () => {
    // imp0 and eth1 each face a namespace of their own; 9418 is listed and 9419 is
    // not. impd's nft table is loaded too, because its input chain decides a guest's IPv6. A probe prints 0 connected or 124 timed out (a drop), so a reset
    // does not pass as a drop.
    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
mount -t tmpfs tmpfs /run
mkdir -p /run/netns
while read -r dev peer a4 b4 a6 b6; do
  ip netns add "$peer"
  ip link add "$dev" type veth peer name eth0 netns "$peer"
  ip addr add "$a4/30" dev "$dev"
  ip -6 addr add "$a6/64" dev "$dev" nodad
  ip link set "$dev" up
  ip netns exec "$peer" ip addr add "$b4/30" dev eth0
  ip netns exec "$peer" ip -6 addr add "$b6/64" dev eth0 nodad
  ip netns exec "$peer" ip link set eth0 up
  ip netns exec "$peer" ip link set lo up
done <<'PEERS'
imp0 tap 10.66.0.1 10.66.0.2 fd66::1 fd66::2
eth1 other 10.77.0.1 10.77.0.2 fd77::1 fd77::2
PEERS
IMP_HOST_TCP_PORTS=9418 bash "$SETUP_NET" >/dev/null
printf '%s' "$TABLE" | nft -f -
coproc LISTENER { exec "$BUN" -e 'for (const port of [9418, 9419]) Bun.listen({ hostname: "::", port, socket: { data() {} } }); console.log("listening")'; }
read -r _ <&"\${LISTENER[0]}"
probe() {
  code=0
  ip netns exec "$1" timeout 1 bash -c "exec 3<>/dev/tcp/$2/$3" 2>/dev/null || code=$?
  echo "$1 $2 $3 $code"
}
for port in 9418 9419; do
  probe tap 10.66.0.1 $port
  probe tap fd66::1 $port
  probe other 10.77.0.1 $port
  probe other fd77::1 $port
done
kill "$LISTENER_PID"
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        BUN: process.execPath,
        TABLE: buildHostPortsTable({ hostTcpPorts: [9418], tap: 'imp0' }),
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
      },
      mount: true,
    });

    expect(run).toStrictEqual({
      stdout: [
        'tap 10.66.0.1 9418 0',
        'tap fd66::1 9418 0',
        'other 10.77.0.1 9418 124',
        'other fd77::1 9418 124',
        'tap 10.66.0.1 9419 124',
        'tap fd66::1 9419 124',
        'other 10.77.0.1 9419 0',
        'other fd77::1 9419 0',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    });
  },
);

test.skipIf(!gates.fullRun)(
  'it refuses to leave a host port open over IPv6 when ip6tables is unusable',
  () => {
    const ctx = setupTest();

    const run = runInNetns({
      script: `
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip -6 addr add fd66::2/64 dev up0 nodad
ip route add default via 192.0.2.1
printf '#!/bin/sh\\nexit 42\\n' > "$WORK/ip6tables"
chmod +x "$WORK/ip6tables"
code=0
PATH="$WORK:$PATH" IMP_HOST_TCP_PORTS=9418 bash "$SETUP_NET" >/dev/null 2>"$WORK/err" || code=$?
echo "exit=$code"
cat "$WORK/err"
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        WORK: ctx.directoryPath,
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
      },
      mount: false,
    });

    expect(run).toStrictEqual({
      stdout: [
        'exit=1',
        'setup-net: IMP_HOST_TCP_PORTS is set and this namespace has IPv6, but ip6tables is unusable; refusing to leave the ports open over IPv6',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    });
  },
);

test.skipIf(!gates.fullRun)(
  'it refuses to leave a host port open on loopback IPv6 when ip6tables is unusable',
  () => {
    const ctx = setupTest();

    const run = runInNetns({
      script: `
ip link set lo up
sysctl -qw net.ipv6.conf.default.disable_ipv6=1
ip link add up0 type dummy
ip link set up0 up
ip addr add 192.0.2.2/24 dev up0
ip route add default via 192.0.2.1
printf '#!/bin/sh\\nexit 42\\n' > "$WORK/ip6tables"
chmod +x "$WORK/ip6tables"
code=0
PATH="$WORK:$PATH" IMP_HOST_TCP_PORTS=9418 bash "$SETUP_NET" >/dev/null 2>"$WORK/err" || code=$?
echo "exit=$code"
cat "$WORK/err"
`,
      env: {
        SETUP_NET: join(import.meta.dir, 'setup-net.sh'),
        WORK: ctx.directoryPath,
        IMP_SUBNET: '10.66.0.0/16',
        IMP_BROKER_PORT: '7081',
        IMP_EGRESS_DNS_PORT: '7053',
      },
      mount: false,
    });

    expect(run).toStrictEqual({
      stdout: [
        'exit=1',
        'setup-net: IMP_HOST_TCP_PORTS is set and this namespace has IPv6, but ip6tables is unusable; refusing to leave the ports open over IPv6',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    });
  },
);
