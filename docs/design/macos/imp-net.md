# macOS: imp-net

- **Status:** draft

On Linux, each imp's network namespace and nftables keep a guest to its own address and its egress
policy. macOS has no namespaces, no tap and no supported packet filter. On a Mac, `imp-net` carries
every guest frame and enforces the same rules. It is a user-space forwarder on gVisor's netstack,
one per impd. impd's `GuestNetwork` adapter for macOS, `createForwarderGuestNetwork`, drives it over
a control socket. `imp-net` moves the isolation boundary out of the kernel and into a process, as
[decision record 0002](../../decisions/0002-imp-net-enforces-guest-policy-on-macos.md) records.

## Shape

```mermaid
flowchart LR
  gn["GuestNetwork (forwarder)"] -->|control.sock| fwd[imp-net]
  helper[imp-vz] -->|"L2 frames, socketpair"| fwd
  fwd -->|allowed flows, as host sockets| up[uplink]
  fwd -->|"PROXY v2: slot, leaseId"| broker[broker and resolver]
```

## Contracts

`createForwarderGuestNetwork` implements [`GuestNetwork`](../guest-network.md#contracts) on top of
`imp-net`. `setupSlot` returns a lease whose attachment is
`{ kind: 'datagram', slot, attachSocket }`. The lease, its `claiming`, `open` and `retiring` states,
`RulesetInput` and `AddressGrant` come from the guest network design. `allowAddresses` sends
`allow`, `flushFlows` sends `flush`, and `releaseSlot` sends `slot.remove`. The adapter also exports
`bindHelper(leaseId, peer)`, which the `vz` backend calls once `imp-vz` has started, and which sends
`slot.bind`.

```ts
// host-net/forwarder. impd's requests on net/control.sock, one JSON object per line, each
// answered by { ok: true } or { ok: false, error }.
type ForwarderRequest =
  | { op: 'sync'; epoch: number; leases: readonly SlotLease[]; grants: readonly AddressGrant[] } // first after every connect
  | { op: 'slot.add'; lease: SlotLease }
  | { op: 'slot.bind'; leaseId: string; peer: HelperProcess } // a new socketpair; the old one closes
  | { op: 'slot.open'; leaseId: string } // 'claiming' → 'open'
  | { op: 'slot.remove'; leaseId: string } // answers after the lease's flows, dials and frames are gone
  | { op: 'apply'; epoch: number; version: number; input: RulesetInput } // the whole ruleset
  | { op: 'allow'; grant: AddressGrant } // answers once the addresses are allowed
  | { op: 'flush'; leaseId: string; peerLeaseId?: string }; // closes the lease's flows, or only those to one peer

// The imp-vz helper that may take a lease's socketpair end. The helper reads its own audit token
// at start and adds both numbers to the group record that the vz backend wrote.
interface HelperProcess {
  readonly pid: number;
  readonly pidVersion: number; // from the audit token, so a reused pid is a different process
}
```

A dial to a guest uses its own connection on `net/dial.sock`: impd writes one JSON line,
`{ leaseId, port }`, and the connection then carries the stream.

## Constraints

### Who may talk to imp-net

- impd runs as a dedicated user, and `net/` belongs to that user with mode `0700`. Any process of
  impd's user can already read impd's database and keys, so that user is the trust boundary, and
  `imp-net` adds no secret of its own on the control socket.
- `imp-net` checks every peer with `LOCAL_PEERTOKEN`, macOS's audit token, and compares its pid and
  pid version.
- `imp-net` hands a lease's socketpair end over `net/attach.sock` only to the helper that the
  lease's latest `slot.bind` named, and only once per bind. A bind for a lease that isn't current is
  refused.
- The broker and the resolver accept connections on `net/broker.sock`, `net/resolver.sock` and
  `net/resolver-udp.sock` only from `imp-net`'s audit token.

### What a guest may send

- `imp-net` drops a frame whose source MAC or source IP isn't the lease link's.
- It accepts Ethernet II frames with the IPv4 or ARP ethertype, and drops every other frame, VLAN
  tags included.
- It answers ARP for the gateway with the link's `gatewayMac`, and never forwards an ARP frame.
- It reassembles IPv4 fragments before any check, and checks only the whole packet. It holds at most
  64 fragments and 256 KiB per lease, and drops a datagram that isn't whole within 30 s.
- It accepts ICMP only as echo to the gateway.
- A lease in `claiming` sends and receives nothing.
- For a `public`, `box` or `none` lease, TCP and UDP to port 53 at any address outside the imp range
  go to impd's resolver, before the policy check.

### Private networks

- A destination inside `IMP_SUBNET` goes to peer delivery only, and never to a host socket.
- `imp-net` delivers a frame from one lease to another only when both share a private network in the
  current ruleset.
- It rewrites each delivered frame as a Linux namespace and the host would: the source IP becomes
  the sender's outside address, the destination IP becomes the receiver's inside address, the source
  MAC becomes the gateway's MAC, and the destination MAC becomes the receiver's MAC. It fixes the
  checksums.

### What a host socket may reach

- In every mode, `imp-net` refuses to dial loopback, link-local, the metadata range, the tailnet
  range, `IMP_SUBNET`, and every address on the Mac's own interfaces. It reads those addresses at
  dial time, and refuses the dial when it can't read them.
- After that check, the lease's mode applies with the ranges the Linux nft table uses: `open`
  reaches the rest, `public` only globally reachable addresses that leave by the default route,
  `box` its list's ranges and granted addresses, and `none` nothing.

### The broker and the resolver

- `imp-net` hands a guest's TCP connection to the broker or the resolver with a PROXY protocol v2
  header first. The header carries the guest's address and a TLV with the slot and the `leaseId`.
- macOS has no `SOCK_SEQPACKET` for unix sockets, so `imp-net` hands DNS datagrams over one
  `SOCK_STREAM` connection on `net/resolver-udp.sock`. Each datagram is framed as a 2-byte length, a
  PROXY v2 header of type `DGRAM`, then the payload.
- The broker and the resolver check the header by the rules in
  [Identity](../identity.md#guest-attribution).

### Changes and failures

- `imp-net` starts with every lease refused, and keeps its last ruleset in memory only.
- When impd's control connection closes, `imp-net` keeps enforcing its last ruleset, as nft keeps
  its rules on Linux while impd restarts. Address grants still expire on time. Nothing can change
  the policy while impd is down.
- After every connect from impd, `imp-net` accepts only `sync` first. `sync` drops every lease,
  attachment, grant and flow it doesn't list, and refuses an `epoch` lower than the one `imp-net`
  holds.
- Before it sends `sync`, impd drops every expired grant. `sync` lists only `open` and `claiming`
  leases, and answers only after the flows, dials and frames of each lease it drops are gone, as
  `slot.remove` does. impd then finishes the release of each `retiring` lease.
- `apply` refuses an `epoch` lower than the one `imp-net` holds, or the same `epoch` with a
  `version` that isn't higher. impd takes a new `epoch` each time it starts.
- `apply` answers only after every path the new ruleset refuses is gone: open flows, pending dials,
  UDP mappings and peer pairs that left a network.
- `imp-net` outlives impd. impd starts it detached and reconnects after a restart.
- When `imp-net` exits, every guest's open connections break, because `imp-net` held their host
  sockets. impd restarts it and sends `sync`, and `imp-net` refuses every lease until the next
  `apply`. When check 6 of the [spike](./vz-runner.md#the-spike) shows that a running VM's NIC takes
  a new socketpair, impd sends `slot.bind` for each running lease, then `apply`. Until check 6 shows
  that, impd restarts each running VM, which binds a new socketpair as it boots.
- Run a fuzz test of the frame parser in CI, and don't ship impd on macOS without it.
- On macOS, `requirePolicy` refuses to boot or wake a `public`, `box` or `none` imp while `imp-net`
  isn't running.

## Decisions

- **`imp-net` enforces guest policy on macOS.**
  [0002](../../decisions/0002-imp-net-enforces-guest-policy-on-macos.md)

- **Guest traffic goes through a user-space forwarder on the file-handle attachment.** It is the one
  attachment that hands a process outside the VM every frame, with no restricted entitlement. The
  bridged attachment needs the restricted `com.apple.vm.networking` entitlement. The NAT attachment
  gives impd no per-VM hook, and Apple's developer support has said that pf is not an API.
- **Each lease's frames travel on a socketpair with no path.** Only the process `imp-net` handed the
  end to can send on it.
- **`imp-net` keeps its last ruleset while impd is down.** Guests keep their network through an impd
  restart or upgrade, and the policy can't change until impd is back.
- **A grant's upstream on the owner's machine stays reachable.** The broker dials it, as on Linux.
  The host-socket rules cover guest traffic, and the broker's own reach rules cover the broker.

## Builder decides

- `imp-net`'s source layout, and how much of gvisor-tap-vsock it reuses.

## Out of scope

- IPv6 guests and `impz expose` on macOS.
- ICMP from guests beyond echo to the gateway.

## Open questions

- **Can a running VM's NIC take a new socketpair after `imp-net` restarts?** Check 6 of the
  [spike](./vz-runner.md#the-spike) settles it. Until then, an `imp-net` crash also restarts every
  running VM.
- **Is `imp-net` fast enough?** A measurement settles it: a guest's `iperf3` to the host and a
  download through `imp-net`, against the same guest on the NAT attachment. Until then, set no
  throughput target, and don't ship impd on macOS.
