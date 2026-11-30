# VM backends: host resources

- **Status:** draft

The RAM governor, the resource sampler, the idle loop and host info read RAM, CPU and load from
`/proc` and `/sys`, through readers spread across `ImpServiceDeps`, `RamGovernorDeps` and
`HostInfoSources`. This part gathers them into one `HostResources` interface with a Linux and a
macOS implementation. The governor's logic stays the same: only where its numbers come from changes.

## Shape

```mermaid
flowchart LR
  gov[RAM governor] --> hr[HostResources]
  sampler[resource sampler] --> hr
  idle[idle loop] --> hr
  info[host info] --> hr
  hr --> linux[Linux: /proc, /sys, cgroups, KSM]
  hr --> darwin[macOS: helper stats, sysctl]
```

## Contracts

```ts
const resources = createDarwinHostResources({ readHelperStats });
await resources.readVmRam(4120, '/var/lib/imp/imps/i_7f3/run/api.sock');
// → { ramMib: 812, hugetlbMib: 0 }
resources.limits;
// → { cgroups: <a CpuCgroups with isEnforced false>, memoryLimit: NO_MEMORY_LIMIT }
```

```ts
// vm/host. Adapters: createLinuxHostResources, createDarwinHostResources, and a stub in test-utils.
interface HostResources {
  readonly readVmRam: (pid: number, apiSocket: string) => Promise<VmRam | null>;
  readonly readResidentRam: (pid: number, apiSocket: string) => Promise<VmRam | null>; // cheap upper bound
  readonly readUnsharedRamMib: (pid: number, apiSocket: string) => Promise<number | null>;
  readonly readCpuTicks: (pid: number, apiSocket: string) => Promise<number | null>; // 100 per s
  readonly readThreadIds: (pid: number) => readonly number[] | null; // [] on macOS
  readonly readHostLoad: () => HostLoad | null; // null on macOS
  readonly readHugePool: () => HugePagePool | null; // null on macOS
  readonly readHugetlbMib: (pid: number, apiSocket: string) => Promise<number | null>; // 0 on macOS
  readonly readKsmProfitMib: (pid: number) => Promise<number | null>; // 0 on macOS
  readonly readKsmHostStats: () => KsmHostStats | null; // null on macOS
  readonly readCpuInfo: () => string; // the text read-host-info parses, as now
  readonly hostCpus: number;
  readonly limits: { readonly cgroups: CpuCgroups; readonly memoryLimit: MemoryLimit };
}
```

- `VmRam`, `HugePagePool`, `HostLoad`, `CpuCgroups` and `MemoryLimit` keep their shapes.
- The readers take `apiSocket` beside `pid`. The Linux readers use it to confirm the pid is still
  the imp's Firecracker, as `probeProcessAlive` does, and the macOS readers use it to reach the
  helper.
- `ImpBoundaries` takes its host-resource readers from `Partial<HostResources>` and keeps its other
  test fields, such as `now`, `sleep`, `openTap` and `growFilesystem`. The composition root fills
  each missing reader from the platform's implementation.
- The macOS readers get their figures from the `imp-vz` helper, through a `readHelperStats` function
  that the `vz` runner supplies. The helper's protocol belongs to the `vz` runner's design, as
  [lifecycle](./lifecycle.md#out-of-scope) says.

## Constraints

- On macOS, `readVmRam` returns the `phys_footprint` of the process that runs the guest, in MiB, as
  `ramMib`, and `hugetlbMib` is 0.
- On macOS, `readResidentRam` and `readUnsharedRamMib` return the same `ramMib` as `readVmRam`.
- On macOS, admission reserves an imp's full `memoryMib` for a boot and a wake. macOS has no memory
  cgroup to cap a guest at what admission charged.
- On macOS, the governor counts a live helper that doesn't report within 1 s at its full
  `memoryMib`. The sampler skips that interval, and the idle check counts the imp as active.
- On macOS, `limits.cgroups.isEnforced` and `isMemoryEnforced` are false, and every member that
  would write a limit does nothing. impd keeps `--cpu-limit` and `--cpu-weight`, reports
  `cpu.limitsEnforced: false`, and logs `CPU limits are kept, not applied` once at start.
- On macOS, `formatHostStall` prints nothing when `readHostLoad` returns `null`.
- The governor never branches on the platform. On macOS a reader whose figure doesn't exist there
  returns `0`, `[]` or `null` as its sketch comment shows, and that answer means "none". A reader
  that asks the helper returns `null` only when the helper gives no answer, which means "unknown",
  as for a dead Firecracker.

## Decisions

- **The helper reports the guest's memory and CPU time.** impd then needs no native calls, and Bun's
  FFI stays out of the daemon.

## Builder decides

- Where the Linux readers move. They may stay in their files behind the new factory.
- How the composition root picks the implementation for the platform.

## Out of scope

- KSM, huge pages and memory cgroups on macOS. macOS has none of them.

## Open questions

- **How does each existing reader map onto `HostResources`?** The sampler's RSS, sleep's synchronous
  owned and unshared readings, and the test daemon's single `readRamMib` override each need a member
  or a stated mapping. A builder test against the code settles it before this part is built. Until
  then, this part is not ready to build.
- **Is `phys_footprint` the right RAM count on macOS?** The spike's measurement settles it, against
  the guest's own memory figures. Until then, no macOS reader is built.
- **Which process holds the guest's RAM and runs its vCPUs?** Virtualization.framework starts a
  separate `com.apple.Virtualization.VirtualMachine` process, so the helper's own figures may leave
  the guest out. The [save and restore spike](./README.md#open-questions) settles which pid's
  footprint and CPU time track the guest. Until then, no macOS reader is built.
- **Does `phys_footprint` fall when the guest frees memory and the balloon reclaims it?** A
  measurement on the guest of the [save and restore spike](./README.md#open-questions) settles it.
  Until then, the governor treats `ramMib` as the VM's RAM, as it treats PSS on Linux, and a VM's
  count may stay at its peak.
- **Does `phys_footprint` count a guest page twice when the host also touched it?** Reports exist
  for Hypervisor.framework. The same measurement settles it for Virtualization.framework. Until
  then, the governor may sleep imps early, which is the safe direction.
