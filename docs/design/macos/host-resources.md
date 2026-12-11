# macOS host resources

Use a macOS adapter for impd's `HostResources` interface to account for guest RAM, sample guest CPU
and memory, and check for idle guests. Read guest process stats from the
[Virtualization.framework helper](./vz-runner.md). Reserve the guest's full configured RAM before
boot or wake. See [guest memory](../../architecture/guests/memory.md) and
[guest lifecycle](../../architecture/guests/lifecycle.md#sleep-and-wake) for the Linux policy and
sleep accounting.

## Shape

```mermaid
flowchart LR
  governor["RAM governor"] --> adapter["macOS resource readers"]
  sampler["Resource sampler"] --> adapter
  idle["Idle loop"] --> adapter
  adapter -->|VM handle| helper["imp-vz stats"]
  adapter --> host["macOS host readings"]
```

## Contracts

Use the `HostResources` and `VmMemory` types in the host resources module. Find the helper for the
VM handle through the [VZ group record](./vz-runner.md#lifetime). Accept stats only if the reported
guest PID matches the group's recorded process identity and that identity stays valid through the
read. Record the configured RAM with the group before launch so the governor can charge that amount
during recovery without an imp row.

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
  Charge a running guest for its measured footprint, including after a balloon shrink. If the
  pre-release swap check shows that footprint undercounts guest RAM, use configured RAM as the
  minimum charge. Exclude the helper's CPU and memory usage.
- For `readVmMemory`, read stats once and map `footprintMib` to `ramMib` and `residentMib` to
  `rssMib`. Use the helper's guest `cpuTicks` for CPU time.
- Report `null` for `cgroups`, `memoryLimit`, `hostLoad`, `threads`, `hugePages` and `ksm`. Keep
  stored CPU settings. Report that impd applies no CPU limits. Log that fact once at startup.
- Supply the macOS kernel release, available CPU count and CPU model. If the model is unavailable,
  use the host info reader's existing unknown-CPU behavior.
- Return zero from `readHeadroomMib` on macOS. The governor adds the returned value to its RAM total
  to cover memory that KSM might stop sharing.
- Reserve the full configured `memoryMib` in the governor before a boot or wake can allocate guest
  memory, including recovery and fallback boots. Once the boot or wake commits and impd verifies a
  guest RAM reading, replace the reservation with the running guest's RAM charge. Count each group
  once.
- After a restart, restore charges for every guest that may still be alive before admitting any
  guests. Read those charges from the group records, including unresolved groups. Keep each charge
  through teardown until the runner verifies that the guest has exited.
- Limit each stats request to 1 s. Treat omitted guest figures and failed requests as missing
  readings. Return `null` for an unavailable RAM or CPU reading and for each missing sampler memory
  field.
- If the guest process may still be alive and impd lacks a verified RAM reading, use configured RAM
  for admission and budget enforcement, even after helper exit. Report that charge as reserved RAM.
- If any CPU or memory field is missing, skip the sample and keep the last successful sample and
  counter baseline for that VM ID. Show the last successful sample with its original timestamp. Omit
  the sample and its RAM and RSS readings until the first successful sample.
- If a CPU reading is missing, refresh the imp's last-active time. Require two valid CPU readings
  for that VM ID after the gap before the idle loop can put the imp to sleep.

## Decisions

- Read guest memory and CPU time through `imp-vz` to keep native calls out of impd.

## Designer's calls and assumptions

- After restoring a guest holding 1.5 GiB while the host was swapping, the tester measured 593 MiB
  RSS and a 4,152 MiB footprint. Footprint stayed at 777 MiB throughout the balloon test. See the
  [memory accounting spike](../spikes/vz-save-restore/results.md#check-5-which-process-holds-the-guests-ram).
  Before release, repeat the swap check with a guest whose allocation is known. Confirm that the
  measured footprint covers that allocation.

## Builder decides

- Choose how to expose the CPU model to the host info reader and how to share or reuse helper
  requests.

## Open questions

- **For the memory spike, which guest process figure falls with the balloon and still counts
  compressed and swapped pages?** Repeat check 5 and read the internal and compressed counts from
  `TASK_VM_INFO`. Use `phys_footprint` for RAM accounting until a measurement supports a
  replacement.
