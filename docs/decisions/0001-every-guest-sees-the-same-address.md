# 0001: Every guest sees the same address

- Date: 2026-11-30
- Status: decided

## Decision

Every guest cold-booted after this change sees the same inside IPv4 address, gateway and MAC, and on
Linux a fixed IPv6 ULA. On Linux each imp runs in its own network namespace, which translates the
inside address to the slot's outside address. impd, the host's egress rules and the broker see only
outside addresses. Only the imp's own namespace sees the inside address, and the namespace checks
that the guest sends from that address, except for the IPv6 neighbour discovery allowed in the
[guest network](../design/guest-network.md#inside-the-namespace) design. On macOS, `imp-net` alone
sees the inside address and checks the sender.

## Why

- A saved VM holds its network settings in its memory. With one inside address, a memory fork, a
  restore into another slot, a pool claim and a restore on macOS need no change to the guest's
  network settings, and the guest's processes keep running.
- Connections that were open across a restore into another slot break, because the outside address
  changes. The guest opens new ones at once, with no change to its interface or routes. A wake in
  the same slot keeps its connections, as today.
- Re-identifying a guest means changing only its hostname, machine ID, SSH host keys and boot ID.
- The host keeps one unique address per slot, so the egress rules, private networks and the broker
  keep their shape.

## Rejected alternatives

| Option                                                  | Why not                                                                                                     |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| an address per slot inside the guest, as before         | every restore into another slot must change the guest's interface and routes while it runs                  |
| one inside address with no namespace, told apart by tap | two guests with one address on one host need policy routing per tap, and replies can leave by the wrong tap |

## Consequences

- Build this from the [guest network](../design/guest-network.md) design.
- The check that a guest sends only from its inside address moves from the host's per-slot nft chain
  into the imp's namespace. The host still drops a packet from a veth whose source isn't that slot's
  outside address.
- An imp created before the change keeps its old inside link until its next cold boot.
- On macOS, a restart of `imp-net` also breaks the guest's open connections, because `imp-net` holds
  their host sockets.
