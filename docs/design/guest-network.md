# Guest network

- **Status:** draft
- **Decision records:** [0001](../decisions/0001-every-guest-sees-the-same-address.md)

Every guest sees the same inside address, so a saved VM wakes in any slot with no change to its
network settings. On Linux each imp gets its own network namespace, which translates the inside
address to an outside address that belongs to the imp's slot lease. impd, the broker and nftables
see only outside addresses, so the egress rules keep their shape. A lease names which imp holds a
slot, and every service that keeps state for a guest keys it by the lease, so a reused slot starts
empty.

## Shape

```mermaid
flowchart LR
  guest["guest 10.0.0.2"] -->|tap0| ns["netns: NAT, anti-spoof"]
  ns -->|veth imp7| host["host: outside 10.42.0.30"]
  host --> nft[nftables egress]
  host --> broker[broker and resolver]
  gn[GuestNetwork] -->|setupSlot, releaseSlot| ns
  gn --> leases[(slot_leases)]
```

## Contracts

```ts
const lease = await network.setupSlot({ slot: 7, impId });
// → { slot: 7, impId: '0193…', leaseId: 'l_4kq…', state: 'open', outsideIp: '10.42.0.30',
//     link: GUEST_LINK, attachment: { kind: 'netns', netns: 'imp-dev1-7', tap: 'tap0', hostIf: 'imp7' } }
const socket = await network.dialGuest(lease, 8080);
await network.releaseSlot(lease); // returns once every drain has finished and the row is gone
```

```ts
// host-net. Adapters: createNetnsGuestNetwork (Linux), createForwarderGuestNetwork (macOS, see
// macos/imp-net.md), and a stub in test-utils that records each call.
interface GuestNetwork {
  readonly traits: {
    readonly hasIpv6: boolean;
    readonly hasExposedImps: boolean; // impz expose, which forwards a public port to a guest
  };
  readonly setupSlot: (claim: SlotClaim) => Promise<SlotLease>; // idempotent for the same holder
  readonly releaseSlot: (lease: SlotLease) => Promise<void>; // idempotent; resumes after a restart
  readonly openLease: (lease: SlotLease) => Promise<void>; // 'claiming' → 'open'
  readonly findLease: (by: { slot: number } | { outsideIp: string }) => SlotLease | null; // 'open' and 'claiming' only
  readonly dialGuest: (lease: SlotLease, port: number) => Promise<Duplex>;
  readonly apply: (input: RulesetInput) => Promise<void>; // the whole egress ruleset, all or nothing
}

interface SlotClaim {
  readonly slot: number; // allocated by the caller, as today, from imps.slot and move_tickets.slot
  readonly impId: string | null; // null for the template-build VM, which no grant reaches
  readonly link: GuestLink; // GUEST_LINK, or an existing imp's stored link
  readonly state: 'open' | 'claiming'; // 'claiming' for a restore that takes a new identity
}

// Stored in the slot_leases table, so a lease survives an impd restart while VMs keep running.
interface SlotLease {
  readonly slot: number;
  readonly impId: string | null;
  readonly leaseId: string; // new for every setupSlot that changes the holder
  readonly state: 'claiming' | 'open' | 'retiring';
  readonly outsideIp: string; // from the outside pool; never two leases at once
  readonly outsideIp6: string | null;
  readonly link: GuestLink;
  readonly attachment: NetAttachment; // what the VM backend attaches the guest's NIC to
}

type NetAttachment =
  | {
      readonly kind: 'netns';
      readonly netns: string;
      readonly tap: string;
      readonly hostIf: string;
    } // Linux
  | { readonly kind: 'host-tap'; readonly tap: string } // Linux, an imp running from before namespaces
  | { readonly kind: 'datagram'; readonly slot: number; readonly attachSocket: string }; // macOS

// Each network service registers a drain at composition. host-net defines the interface, and the
// services in network/ implement it, so releaseSlot never imports a layer above it.
interface LeaseDrain {
  readonly name: string; // 'egress', 'broker', 'resolver', 'private-networks', 'conntrack'
  readonly drain: (leaseId: string) => Promise<void>; // idempotent
}
```

```ts
// host-net. The inside link of every guest booted with namespaces on. Boot args carry it.
const GUEST_LINK: GuestLink = {
  ip: '10.0.0.2/30',
  gateway: '10.0.0.1',
  mac: '06:00:0a:00:00:02',
  ip6: 'fd00:696d:70::2/64', // a fixed ULA; the namespace maps it 1:1 to the lease's outsideIp6
  gateway6: 'fd00:696d:70::1',
};
```

The imps table gains `guest_link`, the JSON of the inside link that the imp's memory holds. It is
`GUEST_LINK` for every imp cold-booted with namespaces on, and the imp's old slot link for one that
ran before.

## Constraints

### Namespaces

- impd creates the namespace in `setupSlot` and removes it in `releaseSlot`. A sleep and a wake
  leave the namespace in place.
- The namespace holds `tap0`, one end of a veth whose host end is `imp<slot>`, and one nftables
  table.
- Firecracker runs inside the namespace. With the jailer, the jailer takes `--netns`. Without it,
  the process that execs Firecracker joins the namespace with `setns` first.
- The guest reaches only its gateway. It never sees another slot's devices or the host's interfaces.
- `setupSlot` fails when the slot holds a lease of another holder. The caller releases the old lease
  first.
- Namespace names carry the dev instance name, so two impd instances on one host never collide.
- The container needs no new capability: `SYS_ADMIN` and `NET_ADMIN` already cover namespaces, veths
  and per-namespace sysctls.

### Inside the namespace

- The nft table drops a frame from `tap0` whose source is not the link's `ip` or `ip6`, except IPv6
  neighbour discovery from `::` and the link-local address.
- It translates the link's `ip` to `outsideIp` one to one, in both directions, and `ip6` to
  `outsideIp6` the same way. IPv6 uses 1:1 NAT66, not NPTv6, because the outside `/128` is chosen
  per lease.
- It forwards the gateway's broker and resolver ports to the same ports on the host end of the veth,
  so a guest reaches them at its gateway. The broker sees the connection from `outsideIp`, on the
  veth's host address, which is `outsideIp` minus one.
- Every other packet to the gateway is dropped.

### Leases

- A lease in `claiming` admits traffic only on the guest agent's vsock. `openLease` opens it once
  the new imp's identity is in place.
- `releaseSlot` first sets the lease to `retiring` in one write. From then on, `findLease` doesn't
  return it, and new tunnels, grants and flows for it are refused.
- `releaseSlot` then runs every `LeaseDrain`, removes the namespace and returns the outside address
  to the pool, and only then deletes the row.
- When a drain takes more than 10 s, `releaseSlot` fails. The lease stays `retiring` and its slot
  stays unusable, and a reconciler retries. impd never reuses a slot whose drain failed.
- After a restart, impd resumes the release of every `retiring` lease before it accepts work for
  that slot.
- Every write that adds per-lease state checks, inside its transaction, that the lease is still
  `open` or `claiming`. A dial or grant that started before `retiring` and finishes after it fails.

### Outside addresses

- Outside addresses come from a pool of `/30` blocks in `IMP_SUBNET`, apart from the slot number.
  The pool holds at least twice as many blocks as slots.
- A released address returns to the pool after 60 s, and the pool hands out the address that has
  been free the longest. A connection or datagram still queued from the old lease then matches no
  lease, and the host drops it.
- A packet or connection whose source is not the `outsideIp` of a lease in `open` is dropped.

### Host side

- The nft egress table matches outside addresses, and sets key on the veth's `imp<slot>` name, as
  they key on the tap today.
- `RulesetInput` and `buildRuleset` move into `host-net`. `EgressService` builds the input and calls
  `apply`.
- The wake proxy, the SSH gateway and every other host-side dial reach a guest through `dialGuest`.

### Existing imps

- Namespaces are behind the `IMP_GUEST_NETNS` setting. impd refuses to start with it off while any
  lease has a `netns` attachment.
- An imp running when namespaces are turned on keeps its host tap, as a `host-tap` lease, until it
  next sleeps or stops. The kernel can't move a running VM's tap into a namespace.
- A sleeping imp from before namespaces gets its namespace on its next wake, once. That wake runs
  `setupSlot` with the imp's stored link, and Firecracker renames the saved NIC to `tap0` through
  `network_overrides`.
- An imp from before namespaces keeps its old inside link, gateway and MAC until its next cold boot.
  Its namespace answers on that old gateway, and its outside address comes from the pool.
- At its next cold boot, the boot args carry `GUEST_LINK`, and impd writes `GUEST_LINK` into
  `guest_link`.
- The host ruleset carries host taps and veths side by side while any `host-tap` lease exists.

### Speed

- `setupSlot` runs at create, restore, a move's receive and the one migration wake. It never runs on
  any other wake.

## Decisions

- **Every guest sees the same inside address.**
  [0001](../decisions/0001-every-guest-sees-the-same-address.md)
- **A network namespace per imp, with NAT inside it.** Firecracker documents this network for
  restoring one snapshot many times. The host keeps one outside address per lease, so nft, the
  broker and private networks keep their rules.
- **Outside addresses belong to leases, not slots.** A reused slot gets an address that no queued
  packet of the old lease carries.
- **`GuestNetwork` owns leases.** Slot allocation stays where it is. The vm runtime takes a
  `SlotLease`, and identity reads leases and never writes them.

## Builder decides

- The namespace's nft table layout, and the pool's table layout.
- How `slot_leases` rows are laid out, and when `leaseId` is minted inside `setupSlot`.
- Whether the template-build VM keeps its link-local address inside its namespace.
- The order of the PRs. A safe order is `slot_leases` beside today's slots, then namespaces behind
  the setting with old links, then `GUEST_LINK` for new imps.

## Out of scope

- The macOS forwarder, `imp-net`. [macOS: imp-net](./macos/imp-net.md) implements `GuestNetwork`
  there.
- Which imp a connection came from, for the broker and the resolver.
  [Identity](./identity.md#guest-attribution) owns that, on top of `findLease`.

## Open questions

- **What does `setupSlot` cost?** A measurement on geoffcloud settles it: create p50 and p95 on
  `impz bench`, with and without namespaces. Until then, the target is 20 ms added to create p50,
  and namespaces stay behind the setting.
