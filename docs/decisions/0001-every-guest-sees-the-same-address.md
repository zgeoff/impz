# 0001: Every guest sees the same address

- Date: 2026-11-30
- Decided by: the owner
- Status: decided

## Decision

Every guest gets the same inside IPv4 address, gateway and MAC address at cold boot. On Linux hosts,
guests also get the same IPv6 unique local address. On both Linux and macOS, the host assigns each
slot its own outside addresses. impd, the host firewall and the broker use only outside addresses
when handling traffic.

On Linux, the host translates between inside and outside addresses in each guest's own network
namespace. The guest must use an assigned source address. For router solicitations, neighbor
solicitations and advertisements, and multicast listener reports, the guest can also use an
unspecified or link-local IPv6 source address. On macOS, `imp-net` alone handles traffic with inside
addresses and checks that packets use the guest's assigned inside IPv4 source address.

## Why

- A guest can keep its network settings and processes across a memory fork, a restore into another
  slot, a pool claim or a macOS restore because its inside addresses stay fixed.
- When you restore a guest into another slot and its outside addresses change, the guest loses its
  open connections. It can reconnect without changing its interface or routes.
- Imp can give a guest a new hostname, machine ID, SSH host keys and boot ID while keeping its
  network identity.
- With distinct outside addresses, the host can apply egress rules and private network policy per
  slot, and the broker can tell which guest sent a request.

## Rejected alternatives

| Option                                                                                      | Why not                                                                                                                   |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Give each slot a different address inside the guest                                         | When restoring a guest into another slot, imp would have to change the guest's interface and routes while the guest runs. |
| Use TAP interfaces alone to distinguish guests that share an inside address on a Linux host | The host would need routing rules for each TAP interface, and replies could leave through the wrong interface.            |

See [guest networking](../architecture/network/guest-networking.md).
