# Networking

Every imp gets its own tap device and its own point-to-point subnet, routed through the host
container, and an IPv6 address when the host has IPv6. No two imps share a layer-2 network, so they
cannot see each other unless a private network puts both on it ([egress](./egress.md#networks)).
Everything here lives in the imp-host container's own network namespace, so none of it touches the
host's network. [Egress](./egress.md) covers what an imp may reach, [ingress](./ingress.md) how a
request reaches an imp, and [the broker](./broker.md) the one port a guest reaches on the host.

## Addressing

impd carves each imp's subnet from one range, by slot: slot n owns one small block, with the host's
end and the guest's end of the link in it. The tap is named by the slot, the guest's MAC is derived
from the guest's address, and a new tap's MAC from the host's. An imp keeps its slot for its whole
life, so its tap name and its address survive a sleep and a restore, and a woken guest's neighbour
entry for its gateway stays valid on a tap made again: after a container restart, which removes
every tap, or on another host after a warm move ([moves](../storage/moves.md#warm-moves)). A tap
that exists keeps its MAC, which its guest knows.

### Slot leases

A lease in the `slot_leases` table records which imp holds a slot, so it outlives an impd restart
while the VMs keep running. Each imp holds one lease, from its first boot until its destroy, a move
out or a failed create ends it. Today every lease is a `host-tap` lease on the slot's tap, in the
`open` state, and holds the guest's link: its address, gateway, MACs and IPv6 pair. impd writes the
lease for an imp that predates leases when it starts, and stores the same link in the imp's row. A
sleep and a wake leave the lease as it is, and a wake of an imp that holds one writes nothing.

A slot is taken while any lease holds it, in any state, so impd never gives it to another imp before
its release has finished. To release a lease, impd:

1. Marks it `retiring` in one write. From then on no lookup returns it.
2. Removes the tap, so no packet can carry the slot's address.
3. Runs every drain. Each one clears the state a service keeps for the guest: the egress rules and
   address sets, the tracked connections of the guest's IPv4 and IPv6 addresses, the broker's trust
   and proxy state, and the wake proxy's listener. A drain that fails, or runs past its time limit
   ([`create-host-tap-guest-network.ts`](../../../packages/daemon/src/host-net/leases/create-host-tap-guest-network.ts)),
   fails the release.
4. Deletes the row.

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
brings the network up from them. An imp whose policy routes its DNS to impd has its queries
redirected whatever server the guest asks ([egress](./egress.md#the-resolver)).

## The base firewall

The host container's setup script writes the rules every policy rests on, before impd starts:

- NAT for the imp range out of the container's default route.
- No traffic from one tap to another, except what impd's own table marked as two members of one
  private network.
- Over IPv4, nothing from a tap to the container itself, except replies to connections the container
  opened, the broker's port and the resolver's port. The broker and the resolver listen on every
  address, so their ports are dropped for anything but a tap before the input rules, where
  tailscaled would otherwise accept tailnet packets first.
- The same for each port in `IMP_HOST_TCP_PORTS`, which is empty by default: a tap reaches a
  listener on that port in the container's namespace, and every other interface drops the port, over
  IPv4 and IPv6.
- Over IPv6, a tap reaches the container for neighbour discovery and the ports in
  `IMP_HOST_TCP_PORTS` only. The broker's and the resolver's ports are not open to a guest's IPv6.
  impd's input chain and ip6tables both hold this rule.
- A strict reverse-path check on the taps only, so a guest cannot send with another imp's address.
  The broker names an imp by its address, so this check is what makes that safe. A sysctl would set
  the same floor for the uplink and the tailnet too, and break an exit node or subnet routes.
- Tailscale's address ranges accepted only from the tailnet interface, so a tailnet identity always
  names the real peer ([auth](../control/auth.md#tailnet-identity)).
- The TCP MSS of guest connections clamped to the uplink's real MTU. Behind a smaller uplink, the
  ICMP that would tell a guest to send smaller packets never reaches it, and large TLS records
  stall.

impd's own nftables table sits on top, written whole in one transaction, and only drops and rejects
([egress](./egress.md#the-firewall)).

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
and the defaults ignore both, and the container's input from a tap allows only neighbour discovery
and the ports in `IMP_HOST_TCP_PORTS`. impd's own table holds the same input rule under every
policy, so it holds where the setup script's rules are missing.

A snapshot holds the prefix it was made under, so when the host's prefix changes, or IPv6 goes off,
an imp boots cold on its next wake. An imp that booted with no IPv6 wakes as it was, and gets IPv6
at its next cold boot. Private networks are IPv4 only.
