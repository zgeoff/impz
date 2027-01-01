# macOS: the vz runner

Connect one detached `imp-vz` helper per VM to impd so an imp on Apple Silicon can boot, sleep, wake
and survive an impd restart. impd currently selects Firecracker. The prototype uses a gateway stub
for initial network setup and live network replacement. Use the current `imp-net` lease for both
calls before running managed guests. See the
[decision to enforce guest policy in imp-net](../../decisions/0002-imp-net-enforces-guest-policy-on-macos.md).

## Shape

```mermaid
flowchart LR
  core["core"] --> driver["vz driver"]
  driver --> helper["imp-vz"]
  driver -->|"bind lease to helper"| forwarder["imp-net"]
  forwarder -->|"pass socketpair end"| helper
  helper -->|"attach to NIC"| guest["Linux guest"]
```

## Contracts

Implement [`VmDriver`](../core/drivers.md#the-vm-driver). See the
[helper source](../../../host/imp-vz/helper.go) for existing control calls. Keep these fields in the
VM's group record, because a [restarted impd](#lifetime) reads them to adopt the helper:

```ts
interface VzGroup {
  // …existing group identity
  helper: { pid: number; pidVersion: number } | null;
  guest: GuestProcessIdentity | null; // verified PID and a value that detects PID reuse
}
```

Extend `PUT /network` to receive the descriptor from the current `slot.bind` through the
[imp-net attachment socket](imp-net.md#contracts). Acknowledge the call once the VM takes the
descriptor. At launch, give the helper the lease ID and attachment socket to use for initial setup
and replacement. Keep both out of saved config. On wake, reread the lease for the durable step.
Before calling `loadMemory`, verify that the helper is bound to that lease.

## Constraints

### The VM

- Pass the user disk first and the system drive second. Keep full disk synchronization so the
  [APFS clone](apfs-storage.md) includes the writes the guest flushes when it freezes.
- Use the lease's inside MAC on boot and preserve it on restore. See
  [guest networking](../../architecture/network/guest-networking.md#inside-link-and-outside-addresses).
- Set `VmDriver.hotplug` and `VmDriver.templates` to `null` in the first macOS driver.
- Refuse to resume memory that names the disk of another imp.

### Network handoff

- Bind the lease to the verified helper before the helper takes the descriptor. Follow
  [imp-net's peer authentication rules](imp-net.md#who-may-talk-to-imp-net) during initial setup and
  replacement. Refuse boot or restore if the helper cannot take the descriptor. After a failed
  attachment on a wake, the guest hasn't run, so the core treats it as memory that
  [doesn't load](../core/life.md#the-kinds-of-work): it boots cold, and keeps the saved memory until
  that boot has its host memory.
- Serialize the bind call and attachment replacement with boot, wake and retirement for the same
  lease. Keep traffic closed if either call fails or its reply is lost. Wait for any outstanding
  helper call to finish before binding the current lease again.
- Install the replacement on the VM's dispatch queue. Close each vsock descriptor from the
  connection that owns it.
- Verify that a paused or loaded VM accepts a replacement before relying on a swap during recovery.
  Run the [forwarder restart check](imp-net.md#recovery-and-release) with the release helper.

### Lifetime

- Write the group record before spawning the detached helper. Record the helper's identity before
  binding its lease and the guest's identity before treating the group as running.
- Adopt the helper after an impd restart. If impd exits before recording the helper's identity, find
  the pending launch by VM ID. Verify ownership before adopting or stopping either process. During
  recovery, if you can confirm neither ownership nor exit, keep the reservation, block fallback and
  disk reuse, and report the unresolved group.
- If impd loses a save or restore reply, wait for the helper's call to finish before inspecting its
  phase or files. Read recovery state under the lock that serializes helper VM mutations.
- Write each save into a fresh staging directory and keep the VM paused. Install `config` atomically
  after writing `mem`. Publish only when both parts are complete, including after a lost reply.
- On a restore, when the helper reports `loaded` and its current attachment is the right one,
  resume. After a lost stop reply, check for surviving group members before retrying or cleaning up.
- Keep the guest's RAM charge until the runner verifies its exit. Use the verified identity and
  missing-reading rules in [macOS host resources](host-resources.md).
- Before shipping macOS support, verify that you can identify the guest process during concurrent
  starts and restores alongside other Virtualization.framework guests.

### Memory files

- Publish the helper's save bytes as `mem` and its config as `vmstate` in the same
  [artifact set](../../architecture/storage/artifacts.md#artifact-sets). Restore with the saved
  machine identifier and compatible device configuration.
- Put the hardware UUID and macOS build in `MemoryIdentity.hostBuild`. If either differs, report the
  saved memory as incompatible before loading it. The core decides
  [what the imp boots from](../core/life.md#the-kinds-of-work). When moving to another Mac,
  [carry the disk](../../architecture/storage/moves.md#saved-memory) and boot fresh.
- Preserve the encrypted save bytes because
  [punching holes reclaimed no space in the spike](../spikes/vz-save-restore/results.md#check-8-zero-pages-in-a-save-file).

## The spike

Repeat save and restore through impd with the release helper signed with the public virtualization
entitlement. See the [spike setup](../spikes/vz-save-restore/README.md#run-it) and
[recorded results](../spikes/vz-save-restore/results.md). Check in-place resume and restore after
helper exit. Confirm that the guest keeps its process, counter and boot ID. Check that vsock and
networking through `imp-net` work. Compare guest and helper readings with `GET /stats` before and
after filling guest memory and setting the balloon target. Freeze the guest through its agent, clone
the disk, thaw the guest and boot the clone in a second VM.

## Designer's calls and assumptions

- Require a verified guest process identity. During concurrent launches, you can pick an unrelated
  guest if you compare process lists before and after VM creation, as the prototype does.

## Builder decides

- How to share control-client code with Firecracker.
- How to obtain and record the guest process identity across restarts.
- How the release helper exposes live attachment replacement. The prototype uses the Go binding's
  private fields in [native.go](../../../host/imp-vz/native.go).

## Open questions

- **For the spike, can the helper restore saved memory with the disk at another path?** Restore with
  a cloned user disk and the saved machine identifier. Enable forks only after that check passes,
  and the helper passes the
  [suite of driver tests and the check of a restart](../core/drivers.md#done-when).
