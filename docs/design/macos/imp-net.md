# macOS guest forwarder

- **Decision records:** [0002](../../decisions/0002-imp-net-enforces-guest-policy-on-macos.md)

Support all four egress modes for guests on a Mac. Run one `imp-net` forwarder per impd on gVisor's
netstack. Send every guest frame through `imp-net`. Manage leases through `GuestNetwork` and publish
policy changes from `EgressService`.

For leases, release drains and policy, see
[Guest networking](../../architecture/network/guest-networking.md). For broker attribution and
upstream access, see [Guest credentials](../../architecture/network/guest-credentials.md).

## Shape

```mermaid
flowchart LR
  egress[EgressService] -->|policy, grants, flow cleanup| forwarder[imp-net]
  leases[GuestNetwork] -->|lease lifecycle and guest dials| forwarder
  helper[imp-vz] <-->|Ethernet over socketpair| forwarder
  forwarder -->|host sockets| uplink[Uplink]
  forwarder -->|attributed traffic| services[Broker and resolver]
```

## Contracts

```ts
await enforcement.apply(policy); // { kind: 'applied' }
await enforcement.allow(grant); // { kind: 'applied' }
await enforcement.flush(leaseId, peerLeaseId); // { kind: 'applied' }
```

```ts
// egress. Inject the macOS adapter at composition.
interface EgressEnforcement {
  apply(policy: ForwarderPolicy): Promise<EnforcementResult>;
  allow(grant: AddressGrant): Promise<EnforcementResult>;
  flush(leaseId: string, peerLeaseId?: string): Promise<EnforcementResult>; // omit peer to flush all flows of the lease
}

type EnforcementResult =
  | { kind: 'applied' }
  | { kind: 'refused'; reason: string }
  | { kind: 'unknown' }; // the request may have applied

interface ForwarderPolicy {
  readonly subnet: string;
  readonly dnsServers: readonly string[];
  readonly gatewayPorts: Pick<GatewayPorts, 'broker' | 'resolver'>;
  readonly privateRanges: readonly string[];
  readonly publicDenyRanges: readonly string[]; // includes configured denies and connected ranges
  // Entries, grants and private network pairs refer to lease IDs.
  readonly leases: readonly {
    leaseId: string;
    mode: EgressPolicy['mode'];
    cidrs: readonly string[];
  }[];
  readonly peerPairs: readonly (readonly [string, string])[];
  readonly grants: readonly AddressGrant[];
}

interface AddressGrant {
  readonly leaseId: string; // current open box lease only
  readonly addresses: readonly string[];
  readonly expiresAt: number; // Unix time in milliseconds
}
```

```ts
await control.send({ v: 1, op: 'slot.bind', leaseId, peer: { pid: 4121, pidVersion: 9 } });
// { ok: true }

// host-net/forwarder. Send one JSON object per line on net/control.sock.
type ForwarderRequest = { v: 1 } & (
  | { op: 'sync'; epoch: number; leases: readonly SlotLease[]; grants: readonly AddressGrant[] }
  | { op: 'slot.add'; lease: SlotLease }
  | { op: 'slot.bind'; leaseId: string; peer: { pid: number; pidVersion: number } }
  | { op: 'slot.open' | 'slot.close' | 'slot.remove'; leaseId: string }
  | { op: 'apply'; epoch: number; version: number; policy: ForwarderPolicy }
  | { op: 'allow'; grant: AddressGrant }
  | { op: 'flush'; leaseId: string; peerLeaseId?: string }
);

type ForwarderReply = { ok: true } | { ok: false; error: string };
```

- On `net/dial.sock`, send `v: 1`, `leaseId` and TCP `port` as one JSON line. Read one
  `ForwarderReply` line. On success, use the connection as the guest stream.
- On `net/attach.sock`, send `v: 1` and `leaseId` as one JSON line. Read the `ForwarderReply`. On
  success, receive the socketpair descriptor as ancillary data.
- On `net/broker.sock` and `net/resolver.sock`, send a PROXY v2 stream header before the TCP
  payload. Include the lease's outside IPv4 address and a TLV with the slot and lease ID.
- On `net/resolver-udp.sock`, stream DNS datagrams. For each datagram, write the combined length of
  the PROXY v2 DGRAM header and DNS payload as two big-endian bytes before the header. Echo the
  header in the response.

## Constraints

### Policy and lease changes

- On macOS, inject the forwarder adapter into `EgressService` at composition. Send the whole policy
  on table rebuilds and DNS grants on answer updates. Flush flows through the existing policy,
  network and lease drain paths.
- Generate Go and TypeScript wire types from one schema and check both against the same fixture.
- Register new leases as closed in the forwarder. Trigger an egress rebuild from composition after
  the lease row exists because `addSlot` can run before lease creation. Read open and claiming
  leases from storage starting with the first policy build.
- Capture lease IDs before queuing address-based flushes. Flush both directions for a peer pair, or
  all flows of the lease for a restrictive policy change.
- Serialize policy rebuilds and DNS grants. Replace all grants on `apply`. Use `apply` to revoke
  grants. Reject stale grants. Wait for the reply before answering DNS queries or announcing new
  peers through DNS.
- Apply the policy atomically. Acknowledge `apply` after removing disallowed flows, pending dials,
  UDP mappings and queued frames. Use the service's rollback path if a policy or membership update
  fails. If the result is unknown, reconnect and send the current state before reporting that
  enforcement is ready.
- Allow traffic only while the lease is open, its policy is installed and its attachment is active.
  Refuse boot or wake in any mode if the helper cannot attach.
- On `slot.close` or `slot.remove`, stop delivery and drain flows, dials, grants and queued frames
  before replying. Treat repeated removal as success.
- Use the egress policy checks on startup and wake to refuse restrictive policies until impd
  confirms that the forwarder can enforce them.

### Who may talk to imp-net

- Give impd's dedicated user sole access to the socket directory with mode `0700`. Admit control and
  dial connections from that user. Check process identities by PID and PID version from
  `LOCAL_PEERTOKEN`.
- When composing impd or replacing the forwarder, send the current forwarder's identity from impd
  to the helpers over their control connection. Send the identity to the broker and resolver
  listeners too.
- Read the helper's identity from its control connection before binding it to a current lease. Pass
  the descriptor once to that helper. If delivery fails, rebind and discard the old pair.
- In the broker and resolver, authenticate the forwarder before reading the header. Match the slot,
  address and lease ID to the same open lease before accepting guest data.

### Frame and destination checks

- Accept Ethernet II IPv4 and ARP only. Drop VLAN tags and frames with a source MAC or address
  outside the lease link. Answer ARP only for the gateway and ICMP only for gateway echo.
- Reassemble IPv4 before checking transport policy. Limit incomplete datagrams to 64 fragments and
  256 KiB per lease, and discard each incomplete datagram after 30 seconds.
- Route destinations inside `IMP_SUBNET` only to peers that share a private network. Translate the
  source IP to the sender's outside IP and the destination IP to the receiver's inside IP. Use the
  receiver's gateway and guest MACs, and fix the checksums.
- Intercept TCP and UDP DNS before direct egress checks. Match the redirect cases in
  [Guest networking](../../architecture/network/guest-networking.md#egress-and-dns).
- Before each direct host dial, exclude loopback, link-local, metadata, tailnet, the guest subnet,
  and addresses on the Mac's own interfaces. Refuse the dial when interface lookup fails.
- Apply the egress mode after excluding those addresses. Use the shared reach ranges for `public`
  and `box`, and a default-route interface for each `public` dial.
- At the guest gateway, route the configured broker TCP port and resolver TCP and UDP port to their
  service sockets. Refuse other gateway service ports.

### Recovery and release

- Start the forwarder detached and refuse all traffic. Reconnect after impd restarts. Keep the last
  policy on disconnect. Block new uses of a grant when it expires.
- Require `sync` first on each control connection. Reject older epochs and replace the previous
  connection when `sync` succeeds. Persist the epoch across impd restarts and increment it on
  startup. Reject `apply` outside the active epoch and require increasing versions within it.
- Sync only open and claiming leases and unexpired grants still held by impd. Drain omitted leases
  as in `slot.remove` before replying. Keep surviving attachments and still-admitted flows.
- After `sync`, retry unfinished lease retirements and publish the current policy before marking
  enforcement ready.
- When the forwarder exits, restart it, sync leases and rebind running helpers. Swap the live NIC to
  the replacement descriptor and apply the policy before restoring traffic.
- On a Mac, restart the forwarder while a guest runs. Check that the guest keeps its boot ID. On
  the replacement attachment, check that the forwarder still enforces the policy and that the
  guest can still reach the same destinations.
- Run the frame parser fuzz test in CI before shipping macOS support.

## Decisions

- Use the file-handle attachment and a pathless socketpair per lease.
- Keep the broker's own reach rules for granted upstreams on the Mac.

## Designer's calls and assumptions

- Publish policy through the egress service's enforcement adapter to preserve the lease API. Key
  policy and cleanup by lease ID to keep queued work from affecting the next lease for a slot.

## Accepted risks

- A crash breaks open connections. Guests can reconnect once impd restores forwarding. Keep their
  VMs running.

## Builder decides

- Choose the source layout, whether to reuse gvisor-tap-vsock, how to store flows, and which PROXY
  TLV encoding both ends use.

## Out of scope

- IPv6 guests, `impz expose` on macOS, and guest ICMP beyond gateway echo.

## Open questions

- Is `imp-net` fast enough to ship? Run a guest-to-host `iperf3` test and a large download. Repeat
  both with the same guest on the NAT attachment and compare the results. Leave the target unset
  and hold the release until the owner decides.
