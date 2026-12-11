# 0001: Every guest sees the same address

- Date: 2026-11-30
- Decided by: the owner
- Status: decided

## Decision

Every guest gets the same inside IPv4 address, gateway and MAC address at cold boot. On Linux hosts,
guests also get the same IPv6 unique local address. On both Linux and macOS, the host assigns each
slot its own outside addresses. The host firewall and broker use only the outside addresses.

On Linux, the host translates between inside and outside addresses in each guest's own network
namespace. In that namespace, the host accepts packets from the guest only if they use an assigned
source address. The host exempts IPv6 neighbor discovery from that check. On macOS, the guest
network service handles the inside addresses and checks that packets come from the guest's assigned
inside IPv4 address.

## Why

- A guest keeps its network settings in saved memory. Because the inside addresses stay fixed, imp
  can reuse the saved interface and routes when it forks a guest or restores it into another slot.
  The host uses the destination slot's outside addresses.
- With distinct outside addresses, the host can apply egress rules and private network policy per
  slot, and the broker can tell which guest sent a request.

## Rejected alternatives

| Option                                                                                      | Why not                                                                                                                   |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Give each slot a different address inside the guest                                         | When restoring a guest into another slot, imp would have to change the guest's interface and routes while the guest runs. |
| Use TAP interfaces alone to distinguish guests that share an inside address on a Linux host | The host would need routing rules for each TAP interface, and replies could leave through the wrong interface.            |

See [guest networking](../architecture/network/guest-networking.md).
