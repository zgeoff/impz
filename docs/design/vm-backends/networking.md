# VM backends: networking

- **Status:** draft

On macOS this part moves the egress and isolation boundary out of the kernel and into a user-space
process. On Linux each imp gets a tap device, and nftables enforces its egress policy, its private
networks and the check that it sends only from its own address. macOS has no tap and no supported
packet filter, so `imp-net`, a forwarder that impd runs, carries every guest frame and enforces the
same rules. `GuestNetwork` puts both behind one interface. `EgressService`, `NetworkService` and the
DNS resolver keep deciding what each imp may reach.

## Shape

```mermaid
flowchart LR
  egress[EgressService] -->|"apply(RulesetInput)"| gn[GuestNetwork]
  gn --> nft[Linux: taps + nftables]
  gn --> fwd[imp-net]
  guest[guest NIC] -->|"L2 frames, socketpair"| fwd
  fwd -->|"allowed flows, as host sockets"| internet[uplink]
  fwd -->|"PROXY v2 + imp id"| broker[broker and resolver]
  proxy[wake proxy] -->|dialGuest| gn
```

## Contracts

```ts
const attachment = await network.setupSlot(address, impId);
// Linux → { kind: 'tap', tap: 'imp7', guestMac: '06:00:0a:42:00:1e' }
// macOS → { kind: 'datagram', slot: 7, attachSocket: '/var/lib/imp/net/attach.sock', guestMac: '06:00:0a:42:00:1e' }
await network.apply(rulesetInput); // the whole ruleset, as one change
const socket = await network.dialGuest(7, 8080); // a connected stream to the guest's port 8080
```

```ts
// host-net. Adapters: createLinuxGuestNetwork (TapDevices and nft), createForwarderGuestNetwork
// (imp-net), and a stub in test-utils that records each call. NetAttachment is defined in
// the lifecycle part.
interface GuestNetwork {
  readonly traits: { readonly hasIpv6: boolean; readonly hasExposedImps: boolean };
  readonly setupSlot: (address: SlotAddress, impId: string) => Promise<NetAttachment>; // idempotent
  readonly bindSlot: (slot: number, peerPid: number) => Promise<void>; // the VM process that may attach
  readonly removeSlot: (slot: number) => Promise<void>; // idempotent
  readonly apply: (input: RulesetInput) => Promise<void>; // all or nothing
  readonly allowAddresses: (grant: AddressGrant) => Promise<void>; // the resolver's answers
  readonly flushConnections: (guestIp: string) => Promise<void>;
  readonly flushPair: (a: string, b: string) => Promise<void>;
  readonly dialGuest: (slot: number, port: number) => Promise<Duplex>;
  readonly isEnforcing: boolean; // false where policy can't be enforced: no nft, or no imp-net
}

interface AddressGrant {
  readonly slot: number;
  readonly impId: string; // refused unless it is the slot's current occupant
  readonly addresses: readonly string[];
  readonly expiresAt: number; // epoch ms; imp-net drops each address at this time
}
```

- `RulesetInput` keeps its shape and gains `epoch` and `version`. `FirewallSlot` and `NetworkPeer`
  take `impId` and `attachment: NetAttachment` in place of `tap`.
- `EgressDeps.runNft`, `flushConnections`, `flushPair` and `readForwardRules` move behind
  `GuestNetwork`. `requirePolicy` reads `isEnforcing` in place of probing nft.
- On Linux, `bindSlot` does nothing: the jailer's uid owns the tap.
- `GuestNetwork.traits` is false for IPv6 and for exposed imps on macOS. impd refuses `impz expose`
  and turns the IPv6 plan off when they are false. The `public` egress mode works on macOS.

### imp-net

`imp-net` is a Go binary on gVisor's netstack, one per impd, started by impd. For each slot it makes
a `SOCK_DGRAM` socketpair and keeps one end. The slot's VM process gets the other end over
`net/attach.sock`, and uses it as its file-handle network attachment, so no frame socket has a path.
`imp-net` takes impd's requests on `net/control.sock`, one JSON object per line.

```ts
// host-net/forwarder. Requests from impd, each answered by { ok: true } or { ok: false, error }.
type ForwarderRequest =
  | {
      op: 'slot.add';
      slot: number;
      impId: string;
      guestIp: string;
      guestMac: string;
      hostIp: string;
    }
  | { op: 'slot.bind'; slot: number; peerPid: number } // a new socketpair; the old one is closed
  | { op: 'slot.remove'; slot: number } // answers after the slot's flows, dials and frames are gone
  | { op: 'apply'; input: RulesetInput } // replaces the whole ruleset
  | { op: 'allow'; grant: AddressGrant } // answers once the addresses are allowed
  | { op: 'flush'; guestIp: string; peerIp?: string } // closes the matching flows
  | { op: 'dial'; slot: number; port: number }; // the control connection becomes the stream
```

## Constraints

- On Linux, `GuestNetwork` changes no behaviour. The egress, network and broker tests and the
  `setup-net` host tests change only where they build a `FirewallSlot`, a `NetworkPeer` or a
  `RulesetInput`, and `buildRuleset` writes the same nft script for the same imps.
- Each rule below that refers to Linux behaviour matches
  [egress](../../architecture/network/egress.md) and
  [networking](../../architecture/network/networking.md).

### Who sent a frame

- `net/` belongs to impd's user with mode `0700`, so no other user can reach `imp-net`'s sockets.
- `imp-net` hands a slot's socketpair end over `net/attach.sock` only to the process whose pid
  `slot.bind` named, checked with `LOCAL_PEERPID`, and only once per bind.
- `imp-net` drops a frame whose source MAC or source IP is not the slot's. This replaces rpfilter
  and the source check at the top of each nft slot chain.
- `imp-net` applies a rule, an address grant or a flow to a slot only when its `impId` matches the
  slot's current occupant. A reused slot starts with no flows, no grants and no queued frames.

### What a guest may send

- `imp-net` accepts Ethernet II frames with the IPv4 or ARP ethertype, and drops every other frame,
  VLAN tags included.
- `imp-net` answers ARP for the slot's `hostIp` itself, and never forwards an ARP frame.
- `imp-net` reassembles IPv4 fragments before any check, and checks only the whole packet.
- ICMP is accepted only as echo to the slot's `hostIp`.
- For a `public`, `box` or `none` slot, TCP and UDP to port 53 at any address outside the imp range
  go to impd's resolver, before the policy check.
- A destination inside `IMP_SUBNET` goes to peer delivery only, and never to a host socket.
- `imp-net` delivers a frame from one slot to another only when both slots share a private network
  in the current ruleset.

### What a host socket may reach

- In every mode, `imp-net` refuses to dial loopback, link-local, the metadata range, the tailnet
  range, `IMP_SUBNET`, and every address on the Mac's own interfaces. It reads those addresses at
  dial time, and refuses the dial when it can't read them.
- After that check, the slot's mode applies with the same ranges as the nft table: `open` reaches
  the rest, `public` only globally reachable addresses that leave by the default route, `box` its
  list's ranges and granted addresses, and `none` nothing.
- A connection to the host from a guest reaches only the broker's port, the resolver's port and
  replies to connections the host opened.

### The broker and the resolver

- `imp-net` hands a guest's connection to the broker or the resolver over a unix socket in `net/`.
  It writes a PROXY protocol v2 header first, with the guest's address and a TLV that holds the
  `impId`.
- The broker and the resolver accept that socket's connections only from `imp-net`'s pid, checked
  with `LOCAL_PEERPID`. They close a connection whose header is missing or invalid, or whose `impId`
  is not the slot's current occupant, before they read a byte of the guest's data.

### Changes and failures

- `imp-net` starts with every slot refused, and stays so until its first `apply`.
- `apply` refuses an `epoch` lower than the one `imp-net` holds, or the same `epoch` with a
  `version` that is not higher. impd takes a new `epoch` each time it starts.
- When impd's control connection closes, `imp-net` refuses all traffic on every slot, `open` ones
  included, until a new `apply` arrives. Guests keep running.
- `apply` answers only after every path the new ruleset refuses is gone: open flows, pending dials,
  UDP mappings and peer pairs that left a network. The broker then closes the imp's tunnels the new
  policy denies, as on Linux.
- `allow` answers only after the addresses are allowed, so the resolver replies to the guest after
  the guest's first connection can pass.
- When `imp-net` exits, every guest loses its socketpair. impd restarts `imp-net`, sends `slot.add`
  and `slot.bind` for each slot, then `apply`. Each running VM then gets its NIC back as the
  [open question](#open-questions) on reattaching says.
- On macOS, `requirePolicy` refuses to boot or wake a `public`, `box` or `none` imp while `imp-net`
  isn't running, as Linux does without nft.
- The wake proxy and every other host-side dial to a guest go through `dialGuest`. On macOS the host
  has no route to `IMP_SUBNET`.

## Decisions

- **macOS guest traffic goes through a user-space forwarder on the file-handle attachment.** It is
  the attachment that hands impd every frame on macOS 15 with no restricted entitlement. The bridged
  attachment needs the restricted `com.apple.vm.networking` entitlement. The NAT attachment gives
  impd no per-VM hook, and an Apple DTS engineer has said in the developer forums that pf is not an
  API. Whether an unsandboxed process may use vmnet without the entitlement is unverified, and
  custom vmnet networks for VMs need macOS 26. This choice moves a security boundary, so it gets a
  decision record once the owner approves it.
- **Each slot's frames travel on a socketpair with no path.** Only the process `imp-net` handed the
  end to can send on it, so a slot's frames can't come from another local process.
- **`GuestNetwork` takes `RulesetInput`, above `buildRuleset`.** Both backends enforce the same
  input, so `EgressService`'s tests cover the policy logic for both.
- **The broker and resolver name an imp from `imp-net`'s header on macOS.** Every guest flow reaches
  the host from `imp-net`, so the connection's address belongs to no imp.
- **`imp-net` outlives impd, as the `imp-vz` helpers do.** impd starts it detached and reconnects
  after a restart, so an impd restart keeps every VM's socketpair. Guests have no network from the
  moment impd's control connection closes until impd sends a new `apply`.
- **`imp-net` fails closed when it loses impd.** An impd restart costs every guest its network for
  the restart. Keeping the last ruleset would let a stale policy outlive the impd that wrote it.
- **A grant's upstream on the owner's machine stays reachable on macOS.** The broker dials it, as on
  Linux, where a secret may name a service on the owner's machine on purpose. The host-socket rules
  above cover guest traffic, and the broker's own reach rules cover the broker.

## Builder decides

- `imp-net`'s source layout, and how much of gvisor-tap-vsock it reuses.

## Out of scope

- IPv6 guests, and imps exposed to the internet with `impz expose`, on macOS. `GuestNetwork.traits`
  reports both as false.
- ICMP from guests on macOS beyond echo to the gateway.

## Open questions

- **Can a running VM's NIC take a new socketpair after `imp-net` restarts?** The
  [save and restore spike](./README.md#open-questions) settles it. Until then, an `imp-net` crash
  also restarts every running VM. An impd restart doesn't, because `imp-net` outlives it.
- **Is `imp-net` fast enough?** A measurement settles it: a guest's `iperf3` to the host and a
  download through `imp-net`, against the same guest on the NAT attachment. Until then, no
  throughput target is set.
