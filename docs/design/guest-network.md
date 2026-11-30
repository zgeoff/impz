# Guest network

- **Status:** draft
- **Decision records:** [0001](../decisions/0001-every-guest-sees-the-same-address.md)

Every guest sees the same inside address, so a saved VM wakes in any slot with no change to its
network. On Linux each imp gets its own network namespace, and the namespace translates the shared
inside address to the slot's unique outside address. impd, the broker and nftables see only outside
addresses, so the egress rules keep their shape. A slot lease names which imp holds a slot, and
every part of impd that keys state by guest reads that lease.

## Shape

```mermaid
flowchart LR
  guest["guest 10.0.0.2"] -->|tap| ns["netns imp7: SNAT and DNAT"]
  ns -->|veth| host["host: outside 10.42.0.30"]
  host --> nft[nftables egress]
  host --> broker[broker and resolver]
  broker -->|attribute| lease[SlotLease]
  wake[wake proxy] -->|dialGuest| host
```

## Contracts

```ts
const lease = await network.setupSlot({ slot: 7, impId });
// → { slot: 7, impId: '0193…', leaseId: 'l_4kq…', outsideIp: '10.42.0.30',
//     attachment: { kind: 'netns', netns: 'imp7', tap: 'tap0' } }
await network.releaseSlot(lease); // after every flow, tunnel and grant of the lease is gone
const socket = await network.dialGuest(lease, 8080);
```

```ts
// host-net. Adapters: createNetnsGuestNetwork (Linux), createForwarderGuestNetwork (macOS,
// see macos/imp-net.md), and a stub in test-utils that records each call.
interface GuestNetwork {
  readonly traits: { readonly hasIpv6: boolean; readonly hasExposedImps: boolean };
  readonly setupSlot: (claim: SlotClaim) => Promise<SlotLease>; // idempotent for the same impId
  readonly releaseSlot: (lease: SlotLease) => Promise<void>; // idempotent
  readonly findLease: (slot: number) => SlotLease | null; // the slot's current lease
  readonly dialGuest: (lease: SlotLease, port: number) => Promise<Duplex>;
  readonly apply: (input: RulesetInput) => Promise<void>; // the whole ruleset, all or nothing
}

interface SlotClaim {
  readonly slot: number;
  readonly impId: string;
}

// Stored in the slot_leases table, so a lease survives an impd restart while VMs keep running.
interface SlotLease {
  readonly slot: number;
  readonly impId: string;
  readonly leaseId: string; // new for every setupSlot that changes the occupant
  readonly outsideIp: string; // unique per slot; what the host, nft and the broker see
  readonly attachment: NetAttachment; // what the VM backend attaches the guest's NIC to
}

type NetAttachment =
  | { readonly kind: 'netns'; readonly netns: string; readonly tap: string } // Linux
  | { readonly kind: 'datagram'; readonly slot: number; readonly attachSocket: string }; // macOS
```

```ts
// vm/runtime. The one inside link. Boot args carry it; no claim, wake or fork carries an address.
const GUEST_LINK = {
  ip: '10.0.0.2/30',
  gateway: '10.0.0.1',
  mac: '06:00:0a:00:00:02',
  ip6: 'fd00:696d:70::2/64', // a fixed ULA; the namespace maps it to the slot's /128 with NPTv6
  gateway6: 'fd00:696d:70::1',
} as const;
```

The imps table gains `guest_ip`, the inside address an imp's snapshot holds. It is `GUEST_LINK.ip`
for every imp booted after this change.

## Constraints

### Namespaces

- impd creates an imp's namespace in `setupSlot` and removes it in `releaseSlot`. A sleep and a wake
  leave the namespace in place, so the wake path does no network setup.
- Firecracker runs inside the namespace: the jailer takes `--netns /run/netns/imp<slot>`.
- The namespace holds the tap, a veth to the host, and an nftables table with one SNAT rule
  (`guest_ip` to `outsideIp`) and one DNAT rule (`outsideIp` to `guest_ip`).
- The guest can reach only the veth's far end. It never sees another slot's tap or the host's
  interfaces.
- `setupSlot` on a slot whose lease names another imp fails. The caller releases the old lease
  first.

### Leases

- `releaseSlot` returns only after the egress sets, the broker's tunnels, the resolver's rate
  buckets, conntrack entries and the private network membership of the lease are gone. Only then
  does it delete the lease row.
- Every service that keeps per-guest state keys it by `leaseId`, never by slot.
- A packet or connection that arrives for a slot with no lease is dropped.

### Host side

- The nft egress table matches outside addresses, as it matches slot addresses today. `buildRuleset`
  takes `SlotLease` in place of the tap name.
- The anti-spoof rule moves into the namespace: the namespace drops a frame from the tap whose
  source is not `guest_ip` or `GUEST_LINK.ip6`, before SNAT.
- Private networks route between outside addresses on the host, as today.
- The wake proxy, the SSH gateway and every other host-side dial reach a guest through `dialGuest`,
  which dials the outside address.
- IPv6: the namespace runs NPTv6 between the fixed ULA and the slot's `/128`, which
  `build-nat66-ruleset` already builds for the host.

### Existing imps

- An imp created before this change keeps its slot address as `guest_ip`. Its namespace maps that
  address to the same outside address, so its sleeping snapshot wakes unchanged.
- At its next cold boot, the boot args carry `GUEST_LINK` and impd sets `guest_ip` to
  `GUEST_LINK.ip`.

### Speed

- `setupSlot` runs at create, restore and a move's receive, never on a wake. It adds at most 20 ms
  to a create's p50 on the `impz bench` create scenario.

## Decisions

- **Every guest sees the same inside address.** A memory fork, a restore into another slot, a pool
  claim and a vz restore then need no guest network change.
  [0001](../decisions/0001-every-guest-sees-the-same-address.md)
- **A network namespace per imp, with NAT inside it.** This is the clone network that Firecracker
  documents for restoring one snapshot many times. The host keeps unique addresses, so nft, the
  broker and private networks keep their rules.
- **`GuestNetwork` owns slots.** The vm runtime takes a `SlotLease` and never assigns a slot, and
  identity reads leases and never writes them.

## Builder decides

- The namespace's nft table layout and the veth names.
- How `slot_leases` rows are laid out, and when `leaseId` is minted inside `setupSlot`.
- The order of the moves: namespaces first behind the current per-slot address, then `GUEST_LINK`
  for new imps.

## Out of scope

- The macOS forwarder, `imp-net`. [macOS: imp-net](./macos/imp-net.md) implements `GuestNetwork`
  there.
- Which imp a connection came from, for the broker and the resolver.
  [Identity](./identity.md#guest-attribution) owns that, on top of `findLease`.

## Open questions

- **What does `setupSlot` cost?** A measurement on geoffcloud settles it: create p50 and p95 on
  `impz bench`, with and without namespaces. Until then, the 20 ms budget stands, and the build
  lands namespaces behind a setting.
