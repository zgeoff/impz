# macOS: the vz runner

- **Decision record:**
  [imp-net enforces guest policy on macOS](../../decisions/0002-imp-net-enforces-guest-policy-on-macos.md)

Wire the `imp-vz` helper into impd so an imp on Apple Silicon can boot, sleep, wake and survive a
daemon restart. The current daemon selects Firecracker. The helper can save and restore a guest and
replace its network attachment, but both its initial attachment and its live replacement connect to
the spike's gateway stub. Connect both paths to the lease in [imp-net](imp-net.md) before running
guests under impd.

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

Build on the [shared VM runtime](../vm-runtime.md#contracts). Use
[guest lifecycle](../../architecture/guests/lifecycle.md) and
[guest boot](../../architecture/guests/boot.md) for existing behavior, and the
[helper source](../../../host/imp-vz/helper.go) for existing control calls.

```ts
// vz backend. Persist in the VM's group record.
interface VzGroup {
  // …existing group identity
  helper: { pid: number; pidVersion: number } | null;
  guest: GuestProcessIdentity | null; // verified PID and a value that distinguishes PID reuse
}
```

```http
PUT /network
{}

HTTP/1.1 204 No Content
```

Extend `PUT /network` so that the managed helper takes the descriptor from the current `slot.bind`
through the [imp-net attachment socket](imp-net.md#contracts). The runtime gives the backend the
current lease for boot and wake. On wake, use the lease reread for the durable step to check the
helper's binding before calling `loadMemory`. Give the helper the lease ID and attachment socket at
launch for both initial configuration and later replacement. Keep both out of saved config.

## Constraints

### The VM

- Pass the user disk first and the system drive second. Keep full disk synchronization so the
  [APFS clone](apfs-storage.md) includes writes flushed by the guest freeze.
- Use the lease's inside MAC on boot and preserve it on restore. See
  [guest networking](../../architecture/network/guest-networking.md#inside-link-and-outside-addresses).
- Keep `hotplug`, `templates` and `forks` set to `null` for the initial macOS runtime.

### Network handoff

- Bind the lease to the helper's verified process identity before the helper takes the descriptor.
- Refuse boot or restore if the helper cannot take the bound descriptor. Treat a failed attachment
  on wake as a lease failure and preserve the saved memory for retry. A managed helper uses
  `imp-net` for every frame, including during recovery.
- After an `imp-net` restart, sync leases, bind each live helper and replace its attachment before
  opening its traffic under the restored policy. Existing connections break and the VM stays up.
- Have impd serialize each bind and attachment replacement with boot, wake and retirement for that
  lease. When a call fails or its reply is lost, keep traffic closed. Settle the outstanding helper
  call before issuing a fresh bind for the current lease and retrying.
- Verify that a paused or loaded VM accepts a replacement before relying on a swap during recovery.
- Run the integrated forwarder restart check with the release helper before shipping macOS support.
- Install the replacement on the VM's dispatch queue. Keep framework-owned vsock descriptors open
  until their owning connections close.

### Lifetime

- Write the group record before spawning a detached helper. Record the helper's process identity
  before binding its lease and the guest's process identity before treating the group as running.
- Adopt the existing helper after an impd restart. If impd loses a save or restore reply, wait for
  the helper's in-flight call to finish before inspecting its phase or files. Read recovery state
  under the same helper lock that serializes VM mutations.
- Write each save into a fresh staging directory and install `config` atomically after `mem`
  finishes. After a lost reply, publish only if both parts are complete. The VM stays paused
  throughout the save.
- Resume a restored VM once the helper reports `loaded` and the runtime verifies its current
  attachment. After a lost stop reply, check for surviving group members before retry or cleanup.
- Keep a RAM charge until the recorded guest process exits. Charge the full configured RAM when the
  helper exits first or the guest reading is unavailable. Follow
  [guest memory](../../architecture/guests/memory.md#ram-charges) for admission and
  [macOS host resources](host-resources.md) for sampling.
- Recover a pending launch by VM ID if impd exits before recording the helper identity. Verify
  ownership before adopting or stopping either process. If recovery cannot prove ownership or exit,
  keep the reservation, block fallback and disk reuse, and report the unresolved group.
- Verify guest process attribution during concurrent starts and restores alongside other
  Virtualization.framework guests before shipping macOS support.
- Return guest stats only while the sampled process matches the verified identity in the group
  record. Treat missing or mismatched identity as a missing reading.

### Memory files

- Have the runtime publish the save bytes as `mem` and the helper's `config` as `vmstate` in the
  same [artifact set](../../architecture/storage/artifacts.md#artifact-sets). Restore with the saved
  machine identifier and compatible device configuration.
- Put the hardware UUID and macOS build in `MemoryIdentity.hostBuild`. Report either mismatch as
  incompatible before loading memory. Apply the runtime's existing fresh-boot rules.
- Carry the disk on a move to another Mac and boot fresh there. See
  [moves between hosts](../../architecture/storage/moves.md#saved-memory) for the existing move
  contract.
- Preserve the encrypted save bytes. The spike found no space to reclaim by punching holes.

## The spike

Use the [spike script](../../../host/imp-vz/spike/run-spike.sh) on Apple Silicon with Go and Docker
before wiring the helper into impd. Download the `arm64-guest` CI artifact for `Image-arm64` and
`imp-system-arm64.squashfs`. Build and export the `images/base` root filesystem for `linux/arm64`
and pack it into an 8 GiB sparse `user.ext4` with `mkfs.ext4 -d` in an arm64 Linux container. Keep
the three files in one folder on APFS.

```sh
host/imp-vz/spike/run-spike.sh <guest-dir> 1024
host/imp-vz/spike/run-spike.sh <guest-dir> 4096
host/imp-vz/spike/run-spike.sh <guest-dir> 1024 450
```

The script signs the helper with the public virtualization entitlement, kills the test guest's
helper after saving, then checks the guest counter, PID and boot ID after restore in a new helper.
It checks vsock and a gateway ping after restore, then pings again after replacing the live NIC.
Repeat these checks through impd, with traffic through `imp-net`, when the integration is in place.

The recorded runs used an M4 with 16 GiB on macOS 15.6.1 (24G90). The host ran other apps and was
using swap.

| Check            | Recorded result                                                                                                                                                                                                                                   | What to verify for integration                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Save and restore | Seven restores kept the process and boot ID with the public entitlement. A separate save resumed in place.                                                                                                                                        | Check both restart paths with the helper built for release.                                                                                                                              |
| Restore time     | Idle saves took 72–95 MiB and restored in 254–804 ms. A guest with 450 MiB touched restored in 1,334 ms. A guest holding 1.5 GiB restored in 4,665 ms while the host was swapping.                                                                | Repeat with at least 8 GiB free before setting a wake-time target.                                                                                                                       |
| Live NIC swap    | The guest pinged the stub gateway on the replacement socketpair.                                                                                                                                                                                  | Restart `imp-net` and check policy and guest reachability on the new socketpair.                                                                                                         |
| RAM and CPU      | The guest process accounted for the CPU time. At a 400 MiB balloon target its resident size fell from 721 MiB to 273 MiB, while its footprint stayed at 777 MiB. After a 4 GiB restore the resident size was 593 MiB for a guest holding 1.5 GiB. | Compare guest and helper readings with `GET /stats` before and after touching 450 MiB in the guest and setting the balloon target. Use the guest's footprint for the initial RAM reader. |
| RAM on exit      | In one run the guest process was gone by the poll at 7 ms and free memory had risen by about 820 MiB at 76 ms.                                                                                                                                    | Poll for the recorded guest's exit. The measured delay sets no admission timer.                                                                                                          |
| Disk clone       | A clone taken during guest freeze passed `e2fsck` and booted with the marker file and no journal recovery.                                                                                                                                        | Freeze through the guest agent, clone with `cp -c`, thaw, and boot the clone in a second VM.                                                                                             |

## Designer's calls and assumptions

- **Use the existing `vmstate` artifact part for the helper's configuration.** The backend reads its
  own state bytes, so publication needs no new part name.
- **Require a verified guest process identity.** The spike compares process lists before and after
  VM creation. A concurrent launch can make that comparison ambiguous or produce an unrelated match.

## Builder decides

- How the runtime shares control-client code with Firecracker.
- How the helper obtains an unambiguous guest process identity and records it across restarts.
- How the release helper exposes the live attachment operation. The spike uses the binding's private
  fields in [native.go](../../../host/imp-vz/native.go).

## Open questions

- **For the spike, does a save restore onto a disk file at another path?** Clone the user disk,
  point the saved config at the clone and try the restore with the saved machine identifier. Enable
  forks only after that check and the [runtime's restart checks](../vm-runtime.md#constraints) pass.
