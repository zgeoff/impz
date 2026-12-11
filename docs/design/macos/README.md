# impd on macOS

- **Decision records:** [0002](../../decisions/0002-imp-net-enforces-guest-policy-on-macos.md)

Run arm64 Linux imps on Apple Silicon. Wire the Virtualization.framework helper, macOS resource
readers, and APFS storage into impd. Enforce every guest's network policy through `imp-net`. Start
with the existing arm64 guest and the
[save and restore prototype](../spikes/vz-save-restore/results.md).

Use the [host architecture](../../architecture/overview.md),
[guest boot](../../architecture/guests/boot.md),
[durable lifecycle](../../architecture/guests/lifecycle.md),
[memory admission](../../architecture/guests/memory.md),
[network leases](../../architecture/network/guest-networking.md),
[guest credentials](../../architecture/network/guest-credentials.md), and
[artifact storage](../../architecture/storage/artifacts.md) as the baseline.

## Shape

```mermaid
flowchart LR
  impd --> vz[vz runtime adapter]
  vz --> helper[imp-vz per VM]
  helper --> guest[arm64 guest]
  impd --> readers[macOS resource readers]
  readers --> helper
  impd --> network[imp-net]
  network <-->|Ethernet over socketpair| helper
  network --> sockets[Host sockets and impd listeners]
  impd --> storage[APFS storage]
```

## Contracts

### Platform and VM

```dotenv
# impd configuration. Default to vz on macOS and firecracker on Linux.
IMP_VMM=vz
```

Use the prototype's control and vsock sockets. Bind the current lease to the helper before
configuring the initial attachment or replacing it on a running VM. Pass the same attachment fields
with the initial machine spec. Supply the forwarder's current process identity with those fields so
the helper can authenticate the socket peer. Return success after the VM takes the descriptor.

```http
PUT /network
{"leaseId":"7c9f","attachSocket":"/run/impd/net/attach.sock","forwarder":{"pid":4121,"pidVersion":9}}

HTTP/1.1 204 No Content
```

```text
vz memory artifact
  mem      Opaque helper save file.
  vmstate  The helper's config file, with the saved machine identifier and device set.

vz runtime group record (additional fields)
  helper    PID and PID version.
  guest     PID and a verified process identity that detects PID reuse.
```

### Guest forwarder

Bind the helper to the current datagram lease before passing the helper its socketpair end. Use the
existing lease records as inputs to the Mac adapter. Publish the policy and grants from
`EgressService`.

```ts
await forwarder.request({ v: 1, op: 'slot.bind', leaseId: '7c9f', peer });
// { ok: true }

// egress. Inject the macOS adapter at composition.
interface EgressEnforcement {
  apply(policy: ForwarderPolicy): Promise<EnforcementResult>;
  allow(grant: AddressGrant): Promise<EnforcementResult>;
  flush(leaseId: string, peerLeaseId?: string): Promise<EnforcementResult>;
}

type EnforcementResult =
  | { kind: 'applied' }
  | { kind: 'refused'; reason: string }
  | { kind: 'unknown' }; // the request may have applied

interface ForwarderPolicy {
  readonly subnet: string;
  readonly dnsServers: readonly string[];
  readonly privateRanges: readonly string[];
  readonly publicDenyRanges: readonly string[];
  readonly leases: readonly {
    leaseId: string;
    mode: EgressPolicy['mode'];
    cidrs: readonly string[];
  }[];
  readonly peerPairs: readonly (readonly [string, string])[]; // pairs of lease IDs
  readonly grants: readonly AddressGrant[];
}

interface AddressGrant {
  readonly leaseId: string; // current open box lease
  readonly addresses: readonly string[];
  readonly expiresAt: number; // Unix milliseconds
}

// host-net/forwarder. Send one JSON object per line on net/control.sock.
type ForwarderRequest = { v: 1 } & (
  | { op: 'sync'; epoch: number; leases: readonly SlotLease[]; grants: readonly AddressGrant[] }
  | { op: 'slot.add'; lease: SlotLease }
  | { op: 'slot.bind'; leaseId: string; peer: ProcessIdentity }
  | { op: 'slot.open' | 'slot.close' | 'slot.remove'; leaseId: string }
  | { op: 'apply'; epoch: number; version: number; policy: ForwarderPolicy }
  | { op: 'allow'; grant: AddressGrant }
  | { op: 'flush'; leaseId: string; peerLeaseId?: string }
);

type ProcessIdentity = { pid: number; pidVersion: number };
type ForwarderReply = { ok: true } | { ok: false; error: string };
```

```text
dial.sock           JSON line { v: 1, leaseId, port }, reply line, then stream on success.
attach.sock         JSON line { v: 1, leaseId }, then a reply with the descriptor on success.
broker.sock         PROXY v2 stream header, then TCP payload.
resolver.sock       PROXY v2 stream header, then DNS over TCP.
resolver-udp.sock   Two-byte big-endian length of the PROXY v2 DGRAM header and DNS payload.
```

Pass the attachment descriptor as ancillary data. Frame DNS datagrams in both directions. Carry the
lease's outside IPv4 address and a TLV with the slot and lease ID in each PROXY header. Require the
receiving listener to authenticate the forwarder and match the header's slot, address, and ID to the
same open lease before accepting guest data.

### Resources and storage

```ts
const resources: HostResources = createDarwinHostResources();
await resources.readVmMemory(handle);
// { ramMib: 812, rssMib: 604 }
const storage = createStorageBackend({ ...config, storageBackend: 'apfs' });
// Returns a StorageBackend with kind 'apfs'.

// vm-config.
type StorageBackendKind = 'xfs' | 'zfs' | 'apfs';
```

## Constraints

### VM lifecycle

- Refuse startup when the selected backend cannot run on the host.
- Select optional behavior by capability. On macOS, omit boot templates, memory hotplug, huge pages,
  IPv6, and host port exposure. Keep CPU settings and report that limits are unenforced.
- Use the released arm64 kernel and system drive with one detached helper per VM.
- Write the group record before spawning the helper. Record the helper identity before binding its
  lease. Record the guest identity before treating the group as running. If the helper identity is
  missing, recover the pending launch by VM ID. If impd cannot confirm ownership or exit, keep the
  reservation, block fallback and disk reuse, and report the unresolved group.
- When impd exits during save or restore, let the helper finish and leave the VM paused for
  adoption.
- If impd loses a save or restore reply, have the helper confirm that the operation has finished
  before impd resumes the VM or cleans up. A paused phase alone cannot confirm this. On an
  interrupted write, follow the existing recovery path after the helper settles.
- Publish both memory parts together. Record a format identity for `vz` and keep reading existing
  Firecracker metadata.
- Restore with the saved machine identifier and the lease's MAC. Check the Mac's hardware UUID and
  macOS build in `MemoryIdentity.hostBuild` before attempting restore. On a mismatch, follow the
  lifecycle's cold-boot rules. Read the current lease on restore and on replay. Carry the disk in a
  [move to another Mac](../../architecture/storage/moves.md#saved-memory).
- Keep the prototype's device order and full disk synchronization so the disk files reflect a guest
  freeze before the storage backend clones them.
- Run framework calls on the VM dispatch queue and leave descriptors owned by the framework open.

### Guest traffic

- Run one detached `imp-net` per impd under the daemon's dedicated user. Keep the socket directory
  private to that user with mode `0700`.
- Admit control and dial connections from impd's user. Check helper and forwarder identities with
  `LOCAL_PEERTOKEN` using PID and PID version. Refuse a bind for a stale lease. Pass the socketpair
  end once to the helper named by the latest bind, and close the previous pair.
- Open traffic only when the lease is open, its attachment is active, and its policy is installed.
  Reject dials until then. Refuse boot or restore if the helper cannot take its bound descriptor.
  Report an attachment failure separately from a memory load failure. On wake, handle it before
  resume as a lease failure and keep the saved memory for retry.
- Refuse traffic on claiming and retiring leases. Accept Ethernet II IPv4 and ARP only. Drop an IPv4
  packet with the wrong lease source address or MAC.
- Reassemble IPv4 before checking IP policy. Hold at most 64 fragments and 256 KiB per lease and
  expire incomplete datagrams after 30 seconds.
- Answer ARP for the gateway locally. Accept ICMP only for echo to the gateway.
- Send external TCP and UDP port 53 traffic from `public`, `box`, and `none` leases to impd's
  resolver before applying egress policy.
- Route imp subnet destinations only to peers that share a private network. Rewrite addresses and
  MACs to match the Linux peer path and update checksums. Use the sender's outside IP, the
  receiver's inside IP, and the receiver's gateway and guest MACs.
- Before dialing a host socket, deny loopback, link-local, metadata, tailnet, imp subnet, and
  addresses on the Mac's own interfaces. Read interface addresses at dial time and refuse the dial
  if the read fails.
- Apply the Linux egress mode rules after the host address check. Keep granted credential upstreams
  reachable through the broker under the broker's rules for upstream access.

### Forwarder recovery

- Start with traffic closed. When impd disconnects, keep enforcing the last ruleset and expire
  grants on time.
- Require `sync` first on every control connection. Sync only current open and claiming leases.
  Include only unexpired grants. Drain omitted leases before acknowledging, then finish retiring
  them in impd. Apply the current policy before marking the connection ready.
- Reject an older epoch on `sync` or `apply`. Within an epoch, accept only increasing `apply`
  versions. Persist and increment the epoch on startup. Supersede the previous connection on an
  accepted sync and preserve still-admitted flows for leases that remain current.
- Generate the wire types for Go and TypeScript from one schema and check them with a shared
  fixture.
- Serialize policy rebuilds and DNS grants. Resolve updates to current lease IDs in lease order and
  discard updates for retired leases. Replace the grant set on each `apply` and publish the new
  policy atomically. Flush both directions when revoking a peer pair.
- Acknowledge a policy change or lease close or release only after draining disallowed flows, queued
  frames, pending dials, UDP mappings, and grants. Wait for broker and resolver drains before
  reusing a lease slot.
- Wait for the forwarder before returning a newly granted DNS answer or opening a new peer path.
  Roll back a failed policy or membership update. Reconcile an unknown outcome before reporting
  enforcement ready.
- After a forwarder exit, restart it with traffic closed, sync, rebind each running lease, replace
  each VM's attachment, then apply current policy. Keep the VMs running. Close traffic for an failed
  or unconfirmed attachment until a fresh bind and retry succeed. Serialize binding and installing
  the attachment for each lease. See the results of the
  [live NIC swap against the prototype's gateway stub](../spikes/vz-save-restore/results.md#check-6-nic-swap).
- Refuse boot and wake for `public`, `box`, and `none` guests until impd confirms the forwarder can
  enforce their policy. Allow an `open` guest to start with an active attachment while policy loads,
  with traffic closed until its policy is ready.

### Resource readings

- Use the guest process's resident size for RSS, physical footprint for charged RAM, and CPU time
  for activity. Report CPU time at 100 ticks per second. Exclude the helper's own usage.
- Use the physical footprint for both resident and unshared memory in the governor's comparison to
  exclude any savings from the balloon. Report zero huge-page RAM.
- Reserve full configured RAM for boot and wake. Keep charging it until the recorded guest process
  exits, even when the helper exits first.
- After one second without readings, charge a live VM its full configured RAM, skip its sample, and
  count it as active.
- Return zero from `readHeadroomMib`. The governor treats it as a reserve for lost KSM savings.
- Report the Mac's kernel release, CPU count, and CPU model through the host readers. Return `null`
  for cgroups, memory limits, load, thread IDs, huge pages, and KSM.

### Storage and release

- Require an APFS data volume and run the backend without root. Clone a frozen guest's user disk
  with `clonefile`. Keep clone sources and destinations on the same volume. If cloning fails, return
  the failure.
- Clone and grow the source file for a new imp from an artifact or imp disk. Create an empty file
  when there is no source.
- Provide the storage backend operations used by [moves](../../architecture/storage/moves.md) and
  [backups](../../architecture/storage/backups.md).
- Return no disk origins for APFS clones. Report volume used and available bytes and logical
  artifact sizes. Return no per-imp sizes and mark the result partial when asked to measure imps.
- Accept `apfs` in system info and move host metadata.
- Keep the opaque memory file as written by the helper.
- Ship e2fsprogs with libarchive in the Mac distribution and use the existing ext4 image writer.
- Sign the release helper with `com.apple.security.virtualization`.
- Before release, build e2fsprogs on the Mac CI runner, run the frame parser fuzz test in CI, and
  measure the forwarder's throughput.

## Build order

1. Move Firecracker-specific operations behind the runtime boundary as needed for `vz`. Exercise
   durable boot, sleep, and wake on a Mac with the release guest and stand-ins that use the Mac host
   adapter contracts.
2. Wire the macOS readers, APFS backend, and `imp-net` into impd. Check adoption with a running
   guest. Across wake, check the guest process and its counter, boot ID, and vsock. Check a frozen
   disk clone and verify traffic and policy after restarting the forwarder without a guest reboot.
3. Run the Mac release checks.

## Decisions

- Run impd under launchd on the host and use the host's tailscaled.
- Run one Go helper per VM using Code-Hex/vz. Keep the helper running when impd exits. Read native
  guest process statistics in the helper.
- Enforce every guest's network policy in `imp-net` on gVisor's netstack. Use the file-handle
  network attachment and an unnamed socketpair for each lease.
- Hand finished ext4 files to APFS storage.

## Designer's calls and assumptions

- Reuse the existing runtime and storage contracts at composition. Move the Firecracker operations
  that depend on Linux behind the runtime boundary as needed for the Mac adapter.
- Keep the prototype's state and stats endpoints. Extend attachment handling where the prototype
  connects to a gateway stub.
- The prototype compares process lists to find a guest. Check attribution during concurrent starts
  and restores alongside other Virtualization.framework VMs before relying on that method.

## Accepted risks

- A forwarder exit breaks open connections. The operator sees the disconnect, and clients can
  reconnect after impd replaces the attachments.

## Builder decides

- Helper and forwarder package layout, use of gvisor-tap-vsock, and error response wording.
- How to expose the required framework calls safely through the Go binding and how to share the
  helper client code.
- How to build and package e2fsprogs and collect logical artifact sizes.

## Out of scope

- Mac installer and launchd service files.
- Cross-architecture guests, fleet placement by architecture, and an arm64 Linux host image.
- Per-artifact accounting for shared APFS blocks.

## Open questions

- **For the save and restore spike, can the helper restore saved memory with a disk at another
  path?** Restore with a cloned disk at a new path. Keep memory forks disabled until that check and
  the [runtime restart checks](../vm-runtime.md#constraints) pass.
- **For the resource spike, which reading drops when the balloon grows and includes compressed and
  swapped pages?** Repeat
  [the process memory check](../spikes/vz-save-restore/results.md#check-5-which-process-holds-the-guests-ram)
  with `TASK_VM_INFO` internal and compressed counts. Use physical footprint until then.
- **For the owner, is `imp-net` fast enough to ship?** Compare guest-to-host `iperf3` and a large
  download under `imp-net` and under the NAT attachment. Hold release until the owner decides.
- **For Mac CI, does e2fsprogs build with libarchive?** Build it on the Mac runner and check that it
  writes an ext4 image from a tar file. Hold the APFS release until it passes.
