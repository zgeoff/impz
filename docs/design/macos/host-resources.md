# macOS host resources

Use a macOS adapter for impd's `HostResources` interface. Account for guest RAM, sample the guest's
CPU and memory use, and check for idle guests. Read guest process stats from the
[Virtualization.framework helper](./vz-runner.md). Reserve the guest's full configured RAM before
boot or wake. See [guest memory](../../architecture/guests/memory.md) and
[guest lifecycle](../../architecture/guests/lifecycle.md#sleep-and-wake) for the Linux policy and
sleep accounting.

## Shape

```mermaid
flowchart LR
  governor["RAM governor"] --> adapter["macOS resource readers"]
  usage["Usage of each VM"] --> adapter
  idle["Idle loop"] --> adapter
  adapter -->|VM handle| helper["imp-vz stats"]
  adapter --> host["macOS host readings"]
```

## Contracts

Use the `HostResources` and `VmMemory` types in the host resources module. Find the helper for the
VM handle through the [VZ group record](./vz-runner.md#lifetime). Accept stats only if the reported
guest PID matches the PID in the group's recorded process identity and that identity stays valid
through the read. Record the configured RAM with the group before launch so the governor can charge
that amount during recovery even if the imp has no row.

```ts
await resources.readVmRam(vm.handle); // { ramMib: 812, hugetlbMib: 0 }
await resources.readVmMemory(vm.handle); // { ramMib: 812, rssMib: 604 }
await resources.readCpuTicks(vm.handle); // 40211 at 100 ticks per second

await resources.readVmRam(staleHandle); // null
await resources.readVmMemory(staleHandle); // { ramMib: null, rssMib: null }
await resources.readCpuTicks(staleHandle); // null

// VZ runner group record
interface VzGroup {
  // …existing fields
  readonly memoryMib: number;
}
```

## Constraints

- Select the macOS adapter in `createImpdHost`. Keep cgroup setup and operations on the Linux path.
- Use the helper's guest `footprintMib` for `readVmRam`, `readResidentRam` and `readUnsharedRamMib`.
  Charge a running guest for its measured footprint, even after the balloon reduces guest RAM. If
  the swap check before release shows that the footprint undercounts guest RAM, charge at least the
  configured RAM. Exclude the helper's CPU and memory usage.
- For `readVmMemory`, read stats once and map `footprintMib` to `ramMib` and `residentMib` to
  `rssMib`. Use the helper's guest `cpuTicks` for CPU time.
- Report `null` for `cgroups`, `memoryLimit`, `hostLoad`, `threads`, `hugePages` and `ksm`. Keep
  stored CPU settings. Report that impd applies no CPU limits. Log that fact once at startup.
- Supply the macOS kernel release, available CPU count and CPU model. If the model is unavailable,
  use the host info reader's existing behavior for an unknown CPU model.
- Return zero from `readHeadroomMib` on macOS. The governor adds the returned value to its RAM total
  to cover memory that KSM might stop sharing.
- Reserve what [host memory](../core/host-memory.md) charges for a boot or a wake before it can
  allocate guest memory. Do the same for recovery and fallback boots. Once the boot or wake commits
  and impd verifies a guest RAM reading, replace the reservation with the running guest's RAM
  charge. Count each group once.
- After a restart, restore charges for every guest that may still be alive before admitting any
  guests. Read those charges from the group records, including unresolved groups. Keep each charge
  through teardown until the runner verifies that the guest has exited.
- Limit each stats request to 1 s. Treat omitted guest figures and failed requests as missing
  readings. Return `null` for an unavailable RAM or CPU reading and for each missing memory field.
- If the guest process may still be alive and impd lacks a verified RAM reading, use configured RAM
  for admission and budget enforcement, even after helper exit. Report that charge as reserved RAM.
- If any CPU or memory field is missing, skip the sample and keep the last successful sample and
  counter baseline for that VM ID. Show the last successful sample with its original timestamp. Omit
  the sample and its RAM and RSS readings until the first successful sample.
- If a CPU reading is missing, answer `null`.
  [Idle sleep](../../../services/daemon/src/features/idle-sleep/DESIGN.md) doesn't count CPU for
  that look or for the next one, which has nothing to compare with.

## Decisions

- Read guest memory and CPU time through `imp-vz` to keep native calls out of impd.

## Designer's calls and assumptions

- The tester restored a guest holding 1.5 GiB while the host was swapping and measured 593 MiB RSS
  and a 4,152 MiB footprint. The footprint stayed at 777 MiB throughout the balloon test. See the
  [memory accounting spike](../spikes/vz-save-restore/results.md#check-5-which-process-holds-the-guests-ram).
  Before release, repeat the swap check with a guest whose memory allocation you know. Confirm that
  the measured footprint covers that allocation.

## Builder decides

- Decide how to pass the CPU model to the host info reader and how to share or reuse requests to the
  helper.

## Open questions

- **Which guest process measurement drops as the balloon reduces guest RAM and still counts
  compressed and swapped pages?** Repeat check 5 of the memory accounting spike and read the
  internal and compressed counts from `TASK_VM_INFO`. Use `phys_footprint` for RAM accounting until
  a measurement supports a replacement.
