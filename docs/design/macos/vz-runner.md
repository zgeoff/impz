# macOS: the vz runner

Connect one detached `imp-vz` helper per VM to impd so an imp on Apple Silicon can boot, sleep, wake
and survive an impd restart. impd currently selects Firecracker. The prototype uses a gateway stub
for initial network setup and live network replacement. Use the current `imp-net` lease for both
calls before running managed guests. See the
[decision to enforce guest policy in imp-net](../../decisions/0002-imp-net-enforces-guest-policy-on-macos.md).

## Shape

```mermaid
flowchart LR
  runtime["VM runtime"] --> backend["vz backend"]
  backend --> helper["imp-vz"]
  backend -->|"bind lease to helper"| forwarder["imp-net"]
  forwarder -->|"pass socketpair end"| helper
  helper -->|"attach to NIC"| guest["Linux guest"]
```

## Contracts

Implement the [shared VM runtime contract](../vm-runtime.md#contracts). See the
[helper source](../../../host/imp-vz/helper.go) for existing control calls.

```ts
// vz backend. Persist in the VM's group record.
interface VzGroup {
  // …existing group identity
  helper: { pid: number; pidVersion: number } | null;
  guest: GuestProcessIdentity | null; // verified PID and a value that detects PID reuse
}
```

Extend `PUT /network` to take the descriptor from the current `slot.bind` through the
[imp-net attachment socket](imp-net.md#contracts). Acknowledge the call once the VM takes the
descriptor. Give the helper the lease ID and attachment socket at launch for initial setup and
replacement. Keep both out of saved config. On wake, reread the lease for the durable step. Verify
that the helper's binding matches that lease before calling `loadMemory`.

## Constraints

### The VM

- Pass the user disk first and the system drive second. Keep full disk synchronization so the
  [APFS clone](apfs-storage.md) includes the writes the guest flushes when it freezes.
- Use the lease's inside MAC on boot and preserve it on restore. See
  [guest networking](../../architecture/network/guest-networking.md#inside-link-and-outside-addresses).
- Keep `hotplug`, `templates` and `forks` set to `null` for the initial macOS runtime.

### Network handoff

- Bind the lease to the verified helper before the helper takes the descriptor. Follow
  [imp-net's peer authentication rules](imp-net.md#who-may-talk-to-imp-net) during initial setup and
  replacement. Refuse boot or restore if the helper cannot take the descriptor. Treat a failed
  attachment on wake as a lease failure and keep the saved memory for retry.
- Serialize bind and attachment replacement with boot, wake and retirement for the same lease. Keep
  traffic closed if either call fails or its reply is lost. Wait for any outstanding helper call to
  finish before binding the current lease again.
- Install the replacement on the VM's dispatch queue. Let the owning connections close their vsock
  descriptors.
- Verify that a paused or loaded VM accepts a replacement before relying on a swap during recovery.
  Run the [forwarder restart check](imp-net.md#recovery-and-release) with the release helper.

### Lifetime

- Write the group record before spawning the detached helper. Record the helper's identity before
  binding its lease and the guest's identity before treating the group as running.
- Adopt the helper after an impd restart. If impd exits before recording the helper's identity, find
  the pending launch by VM ID. Verify ownership before adopting or stopping either process. If
  recovery cannot prove ownership or exit, keep the reservation, block fallback and disk reuse, and
  report the unresolved group.
- If impd loses a save or restore reply, wait for the helper's call to finish before inspecting its
  phase or files. Read recovery state under the lock that serializes helper VM mutations.
- Write each save into a fresh staging directory and keep the VM paused. Install `config` atomically
  after writing `mem`. Publish only when both parts are complete, including after a lost reply.
- Resume once the helper reports `loaded` and the runtime verifies the helper's current attachment.
  After a lost stop reply, check for surviving group members before retrying or cleaning up.
- Keep the guest's RAM charge until the runner verifies its exit. Use the verified identity and
  missing-reading rules in [macOS host resources](host-resources.md).
- Verify guest process attribution during concurrent starts and restores alongside other
  Virtualization.framework guests before shipping macOS support.

### Memory files

- Publish the helper's save bytes as `mem` and its config as `vmstate` in the same
  [artifact set](../../architecture/storage/artifacts.md#artifact-sets). Restore with the saved
  machine identifier and compatible device configuration.
- Put the hardware UUID and macOS build in `MemoryIdentity.hostBuild`. Report either mismatch as
  incompatible before loading memory and follow the runtime's fresh-boot rules. When moving to
  another Mac, [carry the disk](../../architecture/storage/moves.md#saved-memory) and boot fresh.
- Preserve the encrypted save bytes. The
  [spike found no space to reclaim by punching holes](../spikes/vz-save-restore/results.md#check-8-zero-pages-in-a-save-file).

## The spike

Repeat save and restore through impd with the release helper signed with the public virtualization
entitlement. See the [spike setup](../spikes/vz-save-restore/README.md#run-it) and
[recorded results](../spikes/vz-save-restore/results.md). Check in-place resume and restore after
helper exit. Confirm that the guest keeps its process, counter and boot ID. Check that vsock and
networking through `imp-net` work. Compare guest and helper readings with `GET /stats` before and
after filling guest memory and setting the balloon target. Freeze the guest through its agent, clone
the disk, thaw the guest and boot the clone in a second VM.

## Designer's calls and assumptions

- Require a verified guest process identity. Comparing process lists before and after VM creation,
  as the prototype does, can match an unrelated guest during concurrent launches.

## Builder decides

- How to share control-client code with Firecracker.
- How to obtain and record the guest process identity across restarts.
- How the release helper exposes live attachment replacement. The prototype uses the Go binding's
  private fields in [native.go](../../../host/imp-vz/native.go).

## Open questions

- **For the spike, can the helper restore saved memory with the disk at another path?** Restore with
  a cloned user disk and the saved machine identifier. Enable forks only after that check and the
  [runtime restart checks](../vm-runtime.md#constraints) pass.
