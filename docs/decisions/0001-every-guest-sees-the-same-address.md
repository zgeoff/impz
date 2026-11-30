# 0001: Every guest sees the same address

- Date: 2026-11-30
- Status: decided

## Decision

Every guest sees the same inside IPv4 address, gateway and MAC, and a fixed IPv6 ULA. On Linux each
imp runs in its own network namespace, which translates the inside address to the slot's unique
outside address. The host, nftables and the broker see only outside addresses.

## Why

- A saved VM holds its network settings in its memory. With one inside address, a memory fork, a
  restore into another slot, a pool claim and a restore on macOS need no change inside a running
  guest, and open connections survive.
- Re-identifying a guest shrinks to its hostname, machine ID, SSH host keys and boot ID.
- The host keeps one unique address per slot, so the egress rules, private networks and the broker
  keep their shape.

## Rejected alternatives

| Option                                                  | Why not                                                                                                     |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| an address per slot inside the guest, as before         | every restore into another slot changes the guest's address while it runs, and breaks its open connections  |
| one inside address with no namespace, told apart by tap | two guests with one address on one host need policy routing per tap, and replies can leave by the wrong tap |

## Consequences

- The isolation boundary for a guest's source address moves from the host's per-slot nft chain into
  the imp's namespace.
- An imp created before the change keeps its old inside address until its next cold boot.
