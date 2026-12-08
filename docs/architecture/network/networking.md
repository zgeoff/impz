# Networking

Every imp gets its own tap device and its own point-to-point subnet, routed through the host
container, and an IPv6 address when the host has IPv6 set up as [IPv6](#ipv6) describes. No two imps
share a layer-2 network, and an imp reaches another only when a private network lets it
([egress](./egress.md#networks)). Everything here lives in the imp-host container's own network
namespace, so none of it touches the host's network. [Egress](./egress.md) covers what an imp may
reach, [ingress](./ingress.md) how a request reaches an imp, and [the broker](./broker.md) the port
through which a guest reaches impd on the host.

## Addressing

impd carves each imp's subnet from one range, by slot: slot n owns one small block, with the host's
end and the guest's end of the link in it. The tap is named by the slot, the guest's MAC is derived
from the guest's address, and a new tap's MAC from the host's. An imp keeps its slot for its whole
life, so its tap name and its address survive a sleep and a restore. A container restart removes
every tap, and a warm move ([moves](../storage/moves.md#warm-moves)) puts the imp on another host.
Either way impd makes the tap again with the same MAC, so the woken guest's neighbour entry for its
gateway stays valid. A tap that exists keeps its MAC, which its guest knows.

### Slot leases

A lease in the `slot_leases` table records which imp holds a slot, so it outlives an impd restart
while the VMs keep running. Each imp holds one lease, from its first boot until its destroy, a move
out or a failed create ends it. A lease is a `netns` lease on a namespace
([a guest's namespace](#a-guests-namespace)), or, with
[`IMP_GUEST_NETNS=false`](../../guides/configuration.md), a `host-tap` lease on the slot's tap. It
holds the guest's link: its address, gateway, MACs and IPv6 pair. It starts `open`, or `claiming`
for a restore that takes a new identity, and `open` once that restore has finished. impd writes the
lease for an imp that predates leases when it starts, and stores the same link in the imp's row. A
sleep leaves the lease as it is. A wake leaves it too, except where
[a guest's namespace](#a-guests-namespace) says the wake sets the slot up: a lease on a host tap
moves to a namespace, and an imp whose lease is gone gets one. A lease that holds other outside
addresses than the slot's moves to them after an `IMP_SUBNET` change
([the inside link](#the-inside-link)).

A slot is taken while any lease holds it, in any state, so impd never gives it to another imp before
its release has finished. To release a lease, impd:

1. Marks it `retiring` in one write. From then on no lookup returns it.
2. Removes the tap, or the namespace and its veth, so no packet can carry the slot's address.
3. Runs every drain. Each one clears the state a service keeps for the guest: the egress rules and
   address sets, the tracked connections of the guest's IPv4 and IPv6 addresses, the broker's trust
   and proxy state, the wake proxy's listener, the resolver's queued queries and the broker
   listener's accept queue. A drain that fails, or runs past its time limit
   ([`create-host-tap-guest-network.ts`](../../../packages/daemon/src/host-net/leases/create-host-tap-guest-network.ts)),
   fails the release.
4. Deletes the row.

With namespaces on or off, the resolver and the broker read nothing from a source whose address has
no `open` lease, from the moment the lease is `retiring` or `claiming`. Each finds the lease from
the source address through
[`GuestAttribution`](../../../packages/daemon/src/host-net/attribution/create-guest-attribution.ts),
by the slot's IPv4 or IPv6 outside address, and keys the state it keeps for a guest by the lease's
ID, so a slot's next lease starts with none of it. The resolver reads the lease again once the
upstream has answered, and answers SERVFAIL when another lease holds the address by then. The
resolver's drain then drops the lease's query rate bucket, refuses every query from the lease's
address, cuts the connections from it, and sends the resolver one datagram and opens one connection
over loopback. It returns once the resolver has read both, even when the connection's bytes arrive
in pieces, which every query queued before them precedes, and has finished the queries it was
serving. The broker's drain closes the connections from the address and opens one connection over
loopback, and returns once the broker has accepted it, which every connection queued before it
precedes. A drain that takes over its limit fails, and its retry starts a new one. The setup script
lets loopback through its drop of the resolver's port and of the broker's port for this.

A release that fails leaves its lease `retiring` and its slot unusable. impd resumes every such
release when it starts, before it accepts work, and a reconciler retries one that still fails on a
timer
([`create-lease-releaser.ts`](../../../packages/daemon/src/host-net/leases/create-lease-releaser.ts)),
so the slot is reused only after a release has succeeded. Only one release of a lease runs at a
time: a retry that comes while one is in flight, or while a drain that ran over its limit still
works, waits for it. A create that names a slot whose release is unfinished finishes that release
first, and fails if it fails. The broker's drain waits until the proxy has closed the imp's
connections and its servers take no more, and does not wait for a request that an upstream still
holds open.

impd passes the guest its address, gateway and DNS servers on the kernel command line, and the agent
brings the network up from them. When an imp's policy routes its DNS to impd, impd redirects its
queries whatever server the guest asks ([egress](./egress.md#the-resolver)).

## A guest's namespace

impd builds a network namespace for each guest when it creates the slot's lease, and removes it when
it releases the lease. A sleep leaves it. A wake leaves it too, and sets the slot up only for a
lease that moves from a host tap, for an imp whose lease is gone, and, after an `IMP_SUBNET` change,
for a lease that holds the old outside addresses. A cold boot sets it up for an imp with no lease
and for a lease that holds another link than the boot's ([the inside link](#the-inside-link)). A
container restart removes every namespace, so impd rebuilds each lease's namespace when it starts,
before it resumes any wake. A namespace counts as built when the host's route to its outside address
stands, which is the last step of a build, so a build that a crash cut is built again.

The namespace holds the guest's `tap0`, one nftables table, and one end of a veth. The host's end is
named `imp<slot>`, as the host tap was, so the host's firewall rules and egress sets still match.
The veth carries only link-local addresses: `169.254.0.1` on the host's end and `169.254.0.2` in the
namespace. The host routes the slot's outside address through `imp<slot>`. Firecracker joins the
namespace: the jailer takes `--netns`, and without the jailer `ksm-exec` or `nsenter` calls `setns`
before it starts Firecracker. The NIC attaches to `tap0`, and a restore renames the NIC to `tap0`
whatever tap the snapshot names.

A lease that is `claiming` has a table that drops everything from `tap0`. `openLease` loads the full
table first and writes the `open` row after it. Every setup and restore loads the table that the
lease's state asks for. `tap0` answers on the guest's gateway address with the gateway MAC of the
lease's link. A packet from the guest crosses the namespace's table in this order:

1. The table drops a frame from `tap0` whose source is not the link's address, except IPv6 neighbour
   discovery from `::` and the link-local address. It drops every router advertisement and redirect
   from `tap0`, whatever its source: while the guest's link-local address is still tentative, the
   guest sends them from its own address.
2. It forwards the guest's packets to the gateway's broker and resolver ports, and its TCP packets
   to the ports in `IMP_HOST_TCP_PORTS`, to the same ports on `169.254.0.1`. It drops every other
   packet to the gateway. The broker and the resolver see the connection from the guest's outside
   address, and the broker finds the slot from that address.
3. It translates the link's address to the outside address one to one, and the IPv6 pair the same
   way. A lease from before namespaces has the same address for both, so the translation changes
   nothing. DNS to the servers in `IMP_DNS` goes out untouched, and the host redirects it to the
   resolver.
4. The packet leaves by the veth, and the host's rules treat it as they treated a packet from the
   tap.

An imp whose lease is a `host-tap` lease keeps it while it runs. Such an imp was created before
namespaces were the default, or with `IMP_GUEST_NETNS=false`. While the setting is `false`, impd
leaves the lease as it is. With namespaces on, the imp's next wake moves the lease to a namespace
with the imp's stored link, and its next cold boot, if it is stopped, replaces the lease
([the inside link](#the-inside-link)). The move writes the lease's new attachment before it builds
the namespace, so a crash that leaves a veth where the tap was finds a lease that names the
namespace, and keeps its row. It runs no drain, because a drain would clear the egress rules, the
broker's trust and the wake proxy's listener of an imp that keeps its slot and address. The host
carries host taps and veths side by side while any `host-tap` lease exists. impd refuses to start
with `IMP_GUEST_NETNS=false` while a lease holds a namespace.

The template build's guest runs in a namespace of its own with no lease and no veth. It keeps its
link-local address.

### The inside link

Every cold boot gives every guest the same inside link: address `10.0.0.2/30`, gateway `10.0.0.1`,
MAC `06:00:0a:00:00:02`, gateway MAC `06:00:0a:00:00:01`, and, on a host with IPv6, address
`fd00:696d:70::2/64` and gateway `fd00:696d:70::1`. The namespace maps it one to one to the slot's
outside address, so `imps.ip`, the private networks, DNS, the egress source checks, the broker's
trust, the wake proxy and the API keep the outside address. The kernel's boot args, Firecracker's
`guest_mac` and the template claim take the link from the imp's lease, and the boot operation keeps
it in its params, so a boot that a restart resumed uses the same link
([`pick-cold-boot-link.ts`](../../../packages/daemon/src/host-net/leases/pick-cold-boot-link.ts)).
With `IMP_GUEST_NETNS=false`, the link is the slot's host tap link and the boot is as it was.

A cold boot sets its slot up by what the imp's lease holds:

- With no lease, it sets the slot up with the boot's link.
- With a lease that holds that link and the slot's outside addresses in an open namespace, it does
  nothing.
- With a lease that holds another link, such as a `host-tap` lease or a namespace lease from before
  the fixed link, it releases that lease first, so its drains run, and then sets the slot up with
  the boot's link and the slot's addresses. The release runs the drains once, and `setupSlot` stores
  the link in the imp's row
  ([`pick-cold-boot-setup.ts`](../../../packages/daemon/src/host-net/leases/pick-cold-boot-setup.ts)).

A cold boot gives the imp the outside addresses that `IMP_SUBNET` and the IPv6 prefix derive now,
with namespaces on or off. The container source-NATs only `IMP_SUBNET`, so an address from an older
subnet never gets out. When the lease holds other outside addresses, the boot releases it and sets
the slot up again, as for another link. When `imps.ip` holds another address, the boot writes the
slot's address to it and writes the host's egress rules again, so the namespace's outside address
and the egress source checks match. With namespaces off, the guest's boot args carry that address
too; with namespaces on, they carry the fixed inside link.

A wake after an `IMP_SUBNET` change depends on the namespaces. With namespaces on, the guest's
memory holds only the fixed inside link, so the wake keeps the memory: it moves the lease to the
slot's outside addresses, writes the slot's address to `imps.ip` and writes the host's egress rules
again, as a cold boot does
([`should-replace-wake-lease.ts`](../../../packages/daemon/src/host-net/leases/should-replace-wake-lease.ts)).
With namespaces off, the snapshot holds the guest's old address, so the imp boots cold on its next
wake, with the fallback reason `IMP_SUBNET changed`. A snapshot from before impd recorded the subnet
does the same on a host with namespaces off.

A wake never changes the link, because the guest's memory holds it. When a wake sets the slot up, it
uses the link of the imp's lease, or the link in the imp's row when the lease is gone, and the
slot's host tap link only for an imp from before leases
([`pick-wake-link.ts`](../../../packages/daemon/src/host-net/leases/pick-wake-link.ts)).

A warm move carries the link in its header, and the target stores it in the imp's row. Before the
move, impd reads the MAC of `tap0` inside the namespace, with `ip -n <netns> -j link show tap0`, and
refuses when it is not the lease's gateway MAC. An imp with a `host-tap` lease keeps the check of
its host tap. A target without namespaces refuses a guest whose link is not the target's host tap
link, because only a namespace answers on the fixed link.

## The base firewall

The host container's setup script writes the rules every policy rests on, before impd starts:

- NAT for the imp range out of the container's default route.
- No traffic from one tap to another, except what impd's own table marked as two members of one
  private network.
- Nothing over IPv4 from a tap to the container itself, except replies to connections the container
  opened, the broker's port and the resolver's port. The broker and the resolver listen on every
  address, so the rules drop packets to their ports from anything but a tap. They drop them before
  the input rules, because tailscaled would otherwise accept tailnet packets first.
- The same for each port in `IMP_HOST_TCP_PORTS`, which is empty by default: a tap reaches a
  listener on that port in the container's namespace, and every other interface drops the port, over
  IPv4 and IPv6.
- Over IPv6, a tap reaches the container for neighbour discovery and the ports in
  `IMP_HOST_TCP_PORTS` only. The broker's and the resolver's ports are not open to a guest's IPv6.
  impd's input chain and ip6tables both hold this rule.
- A strict reverse-path check on the taps only, so a guest cannot send with another imp's address.
  The broker identifies an imp by its address, and this check is what makes that safe. A sysctl
  would apply the same check to the uplink and the tailnet too, and break an exit node or subnet
  routes.
- Tailscale's address ranges accepted only from the tailnet interface, so a tailnet identity always
  belongs to the real peer ([auth](../control/auth.md#tailnet-identity)).
- The TCP MSS of guest connections clamped to the uplink's real MTU. Behind a smaller uplink, the
  ICMP that would tell a guest to send smaller packets never reaches it, and large TLS records
  stall.

impd's own nftables table sits on top, written whole in one transaction. It marks private-network
traffic for the tap-to-tap rule above, and otherwise can only refuse a packet that these rules let
through ([egress](./egress.md#the-firewall)).

## IPv6

impd decides at start whether imps get IPv6, and fails closed: when the container's IPv6 rules and
settings are not all in place, or the NAT66 table cannot be written, imps get none, and IPv4 and its
firewall go on as before. With IPv6, each imp gets a /128 in one /64, either a unique local prefix
impd keeps behind NAT66, or a /64 the network routes to the container. The interface ID is the imp's
IPv4 address, so the address lasts as long as the slot and the prefix. Every tap answers as the
link-local gateway, impd routes each imp's /128 to its tap, and the agent turns off router
advertisements and redirects on the guest's side.

A guest on a tap could send router advertisements or redirects, and the container, which forwards,
could take one as its route out. So nothing a guest sends changes the container's routes: the taps
and the defaults ignore both, and the container's IPv6 input from a tap allows only neighbour
discovery and the ports in `IMP_HOST_TCP_PORTS`. impd's own table holds the same input rule under
every policy, so the rule still applies where the setup script's rules are missing.

A snapshot holds the prefix it was made under, so when the host's prefix changes, or IPv6 goes off,
an imp boots cold on its next wake. An imp that booted with no IPv6 wakes as it was, and gets IPv6
at its next cold boot. Private networks are IPv4 only.
