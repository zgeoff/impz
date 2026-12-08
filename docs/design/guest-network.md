# Guest network

- **Status:** draft
- **Decision records:** [0001](../decisions/0001-every-guest-sees-the-same-address.md)

Read this before you build or change impd's guest network, or the leases that the VM runtime takes
from it.

Every guest cold-booted with this design sees the same inside address, so a saved VM wakes in any
slot with no change to its network settings. On Linux each imp gets its own network namespace from
its first boot or wake with namespaces on, as [Existing imps](#existing-imps) says. The namespace
translates the inside address to the slot's outside address, which impd derives from the slot
number. impd, the broker, private networks and the host's nftables see only outside addresses, so
they keep their rules. A slot lease records which imp holds a slot, and every service that keeps
state for a guest keys it by the lease and drains it before the slot is reused.

## Shape

```mermaid
flowchart LR
  guest["guest 10.0.0.2"] -->|tap0| ns["netns: NAT, anti-spoof"]
  ns -->|veth imp7| host["host: outside 10.66.0.30"]
  host --> nft[nftables egress]
  host --> broker[broker and resolver]
  gn[GuestNetwork] -->|setupSlot, releaseSlot| ns
  gn --> leases[(slot_leases)]
```

## Contracts

```ts
const lease = await network.setupSlot({ slot: 7, impId, link: GUEST_LINK, state: 'open' });
// → { slot: 7, impId: '0193…', leaseId: 'l_4kq…', state: 'open', outsideIp: '10.66.0.30',
//     link: GUEST_LINK, attachment: { kind: 'netns', netns: 'imp-dev1-7', tap: 'tap0', hostIf: 'imp7' } }
const socket = await network.dialGuest(lease, 8080);
await network.releaseSlot(lease); // returns once every drain has finished and the row is gone; throws when a drain fails
```

```ts
// host-net. Adapters: createNetnsGuestNetwork (Linux), createForwarderGuestNetwork (macOS, see
// macos/imp-net.md), and a stub in test-utils that records each call.
interface GuestNetwork {
  readonly traits: {
    readonly hasIpv6: boolean;
    readonly hasExposedImps: boolean; // impz expose, which forwards a public port to a guest
  };
  readonly setupSlot: (claim: SlotClaim) => Promise<SlotLease>; // idempotent for the same impId
  readonly ensureSlots: () => Promise<void>; // at impd start: rebuilds every lease's missing namespace
  readonly releaseSlot: (lease: SlotLease) => Promise<void>; // idempotent; resumes after a restart
  readonly openLease: (lease: SlotLease) => Promise<void>; // 'claiming' → 'open'
  readonly closeLease: (lease: SlotLease) => Promise<void>; // 'open' → 'claiming', for a failed claim
  readonly findLease: (
    by: { slot: number } | { outsideIp: string } | { leaseId: string },
  ) => SlotLease | null; // 'open' only
  readonly dialGuest: (lease: SlotLease, port: number) => Promise<Duplex>;
  // The whole egress ruleset, all or nothing. On Linux it writes nft; on macOS imp-net enforces
  // it, so policy goes through GuestNetwork on both.
  readonly apply: (input: RulesetInput) => Promise<void>;
  // A box lease's granted addresses, until expiresAt. Linux: nft set elements with timeouts.
  readonly allowAddresses: (grant: AddressGrant) => Promise<void>;
  // Closes the lease's open flows, or only those to one peer. Linux: conntrack.
  readonly flushFlows: (lease: SlotLease, peerLeaseId?: string) => Promise<void>;
}

interface AddressGrant {
  readonly leaseId: string; // refused unless the lease is open
  readonly addresses: readonly string[];
  readonly expiresAt: number; // epoch ms; each address is dropped at this time
}

interface SlotClaim {
  readonly slot: number; // allocated by the caller, as today, from imps.slot and move_tickets.slot
  readonly impId: string;
  readonly link: GuestLink; // GUEST_LINK (ip6 and gateway6 null when traits.hasIpv6 is false), or an existing imp's stored link
  readonly state: 'open' | 'claiming'; // 'claiming' for a restore that takes a new identity
}

// Stored in the slot_leases table, so a lease survives an impd restart while VMs keep running.
interface SlotLease {
  readonly slot: number;
  readonly impId: string;
  readonly leaseId: string; // minted by each setupSlot that creates a row
  readonly state: 'claiming' | 'open' | 'retiring';
  readonly outsideIp: string; // the slot's guest address, as derive-slot-address gives it today
  readonly outsideIp6: string | null; // derived from outsideIp as today; the uplink masquerade stays
  readonly link: GuestLink;
  readonly attachment: NetAttachment; // what the VM backend attaches the guest's NIC to
}

interface GuestLink {
  readonly ip: string;
  readonly gateway: string;
  readonly mac: string;
  readonly gatewayMac: string; // the guest's ARP entry for its gateway
  readonly ip6: string | null;
  readonly gateway6: string | null;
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
  readonly name: string; // 'egress', 'broker', 'resolver', 'private-networks', 'wake-proxy', 'conntrack'
  readonly drain: (lease: SlotLease) => Promise<void>; // idempotent
}

// The host ports a guest reaches at its gateway. The composition root passes them in.
interface GatewayPorts {
  readonly broker: number;
  readonly resolver: number;
}
```

```ts
// host-net. The inside link of every guest cold-booted with namespaces on. Boot args carry it.
const GUEST_LINK: GuestLink = {
  ip: '10.0.0.2/30',
  gateway: '10.0.0.1',
  mac: '06:00:0a:00:00:02',
  gatewayMac: '06:00:0a:00:00:01',
  ip6: 'fd00:696d:70::2/64', // a fixed ULA; the namespace maps it 1:1 to outsideIp6
  gateway6: 'fd00:696d:70::1',
};
```

The imps table gains `guest_link`, the JSON of the inside link that the imp's memory holds. A warm
move carries it in its header, and the target stores it in the imp's row.

## Constraints

### Namespaces

- impd creates a lease's namespace in `setupSlot` and removes it in `releaseSlot`. A sleep and a
  wake leave it in place.
- A host reboot or a container restart loses every namespace. `ensureSlots` rebuilds the missing
  ones at impd start, before any wake.
- The namespace holds `tap0`, one end of a veth whose host end is `imp<slot>`, and one nftables
  table. Each dev instance runs in its own container network namespace, so host-end names never
  collide.
- The veth carries only link-local addresses: `169.254.0.1` on the host end and `169.254.0.2` in the
  namespace. The host routes `outsideIp` through `imp<slot>`.
- `ksm-exec`, which starts Firecracker, joins the namespace with `setns` before it execs. With the
  jailer, the jailer takes `--netns` instead.
- `setupSlot` fails when the slot holds a lease of another imp. The caller releases the old lease
  first.
- The container needs no new capability: `SYS_ADMIN` and `NET_ADMIN` already cover namespaces, veths
  and per-namespace sysctls.

### Inside the namespace

- The nft table drops a frame from `tap0` whose source is not the link's `ip` or `ip6`, except IPv6
  neighbour discovery from `::` and the link-local address.
- It translates the link's `ip` to `outsideIp` one to one in both directions, and `ip6` to
  `outsideIp6` the same way, with 1:1 NAT66.
- It forwards the gateway's `GatewayPorts`, and its TCP packets to the ports in
  `IMP_HOST_TCP_PORTS`, to the same ports on `169.254.0.1`, so a guest reaches the broker and the
  resolver at its gateway. The broker and the resolver listen on every address, and see the
  connection from `outsideIp`.
- Every other packet to the gateway is dropped.

### Leases

- A lease in `claiming` admits traffic only on the guest agent's vsock. `openLease` opens it once
  the new imp's identity is in place.
- Only a netns lease can be `claiming`. A host-tap lease has no closed ruleset, so `setupSlot`
  refuses a `claiming` claim for it, and for a netns claim that carries no namespaces.
- `openLease` holds the slot's lock. It loads the open ruleset before it writes the `open` row, so a
  stop between the two leaves a `claiming` row that a second call opens. It returns on an `open`
  lease, and it throws when the lease is gone or `retiring`. A failed row write throws and leaves
  the open ruleset behind a `claiming` row, as a stop does: the claim wake fails and its undo stops
  the VM, and the next setup or restore of the lease loads the closed ruleset.
- `closeLease` holds the slot's lock and undoes an opening: it writes the `claiming` row first and
  loads the closed ruleset second, so a stop between the two leaves a `claiming` row that the start
  loads the closed table for. A claim wake whose commit fails after it opened the lease calls it in
  its undo, and so does a boot template restore's undo. A cold boot of a stopped imp, whose own
  lease is `open`, calls it to restore into the namespace it kept. It returns for a lease that is
  gone or `retiring`. A setup that finds a `claiming` lease on the same link calls it again, because
  an earlier close may have written the row and failed before it loaded the closed ruleset.
- Every setup and restore of an existing netns lease, impd's start included, loads the ruleset that
  the lease's state asks for, so a namespace that drifted does not keep another state's rules.
- `pickSetupAction` refuses a claim whose state differs from the lease it finds for the slot, and
  `pickColdBootSetup` replaces a `claiming` lease, because a cold boot has no identity to claim.
- `releaseSlot` first sets the lease to `retiring` in one write. From then on, `findLease` doesn't
  return it, and new tunnels, grants and flows for it are refused.
- `releaseSlot` then removes the namespace, so no new packet can carry `outsideIp`. It then runs
  every `LeaseDrain`, and only then deletes the row.
- The broker's and the resolver's drains return once each has seen its accept queue and its receive
  queue empty after the namespace was removed. They drop everything from `outsideIp` until then. No
  input of the old lease can reach a later lease of the slot.
- When a drain takes more than 10 s, `releaseSlot` fails. The lease stays `retiring` and its slot
  stays unusable, and a reconciler retries. impd reuses the slot only once a retry of the release
  succeeds.
- After a restart, impd resumes the release of every `retiring` lease before it accepts work for
  that slot.
- Every write that adds per-lease state checks, inside its transaction, that the lease is still
  `open` or `claiming`. A dial or grant that started before `retiring` and finishes after it fails.
- A destroy, a move out, and a restore that leaves its slot each release the lease.

### Host side

- The host's nft drops a packet from `imp<slot>` whose source isn't that slot's `outsideIp` or
  `outsideIp6`.
- The nft egress table matches outside addresses, as today. Sets key on `imp<slot>`, the veth's host
  end, which keeps today's tap names.
- `RulesetInput` and `buildRuleset` move into `host-net`. `EgressService` keeps its updates per
  lease, and calls `apply` for a whole ruleset.
- The wake proxy, the SSH gateway and every other host-side dial reach a guest through `dialGuest`,
  which connects to `outsideIp`.
- Private networks and their DNS keep `imps.ip`, which is `outsideIp`.
- The tailnet port of a slot stays `portBase + slot`. The wake proxy's drain closes its connections.
- The template-build VM runs in a namespace of its own with no lease, and keeps its link-local
  address.

### Existing imps

| The imp when namespaces are turned on | What happens                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------------- |
| running                               | keeps its host tap, as a `host-tap` lease, until it next sleeps or stops                        |
| sleeping                              | its next wake runs `setupSlot` once with its stored link; Firecracker renames its NIC to `tap0` |
| stopped                               | its next cold boot runs `setupSlot` with `GUEST_LINK`                                           |

- The migration writes a `host-tap` lease and the old link for every existing imp, while namespaces
  are off.
- An imp from before namespaces keeps its old inside link until its next cold boot. Its outside
  address is the same as its inside address, and NAT between them is the identity. Its namespace
  answers on its old gateway with its old gateway MAC.
- At its next cold boot, the boot args carry `GUEST_LINK`, and impd writes `GUEST_LINK` into
  `guest_link`.
- Namespaces are behind the `IMP_GUEST_NETNS` setting. impd refuses to start with it off while any
  lease has a `netns` attachment.
- The host ruleset carries host taps and veths side by side while any `host-tap` lease exists.

### Speed

- `setupSlot` runs at create, at a restore, a fork or a pool claim into a new slot, at a move's
  receive, at a wake that needs it, and at the first cold boot of an imp that holds a `host-tap`
  lease. A wake needs it for the one migration wake, for an imp whose lease is gone, and, with
  namespaces on, for a lease that holds the outside addresses of an older `IMP_SUBNET`. Before the
  migration wake and that cold boot, impd releases the `host-tap` lease. It runs on no other wake.

## Decisions

- **Every guest sees the same inside address.**
  [0001](../decisions/0001-every-guest-sees-the-same-address.md)
- **A network namespace per imp, with NAT inside it.** Firecracker documents this network for
  restoring one snapshot many times. The host keeps one outside address per slot, so nft, the broker
  and private networks keep their rules.
- **A slot is reused only after its drains prove its old input is gone.** A hold time on the address
  would only make reuse unlikely.
- **`GuestNetwork` owns leases.** Slot allocation stays where it is. The vm runtime takes a
  `SlotLease`, and identity reads leases and never writes them.

## Builder decides

- The namespace's nft table layout, and how `slot_leases` rows are laid out.
- Whether templates rebuild on `GUEST_LINK`.
- How the warm-move check reads the MAC of `tap0` inside the namespace.
- The order of the PRs. A safe order is `slot_leases` with `host-tap` leases, then namespaces behind
  the setting with old links, then `GUEST_LINK` for new imps.

## Out of scope

- The macOS forwarder, `imp-net`, which implements `GuestNetwork` on macOS. See
  [macOS: imp-net](./macos/imp-net.md).
- Which imp a connection came from, for the broker and the resolver. See
  [Identity](./identity.md#guest-attribution) for that design, which builds on `findLease`.

## Open questions

- **What does `setupSlot` cost?** A measurement on a production host settles it: create p50 and p95
  on `impz bench`, with and without namespaces. Until then, the target is 20 ms added to create p50,
  and namespaces stay behind the setting.
