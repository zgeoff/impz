# macOS: host resources

- **Status:** draft

The RAM governor, the resource sampler, the idle loop, sleep and host info read RAM, CPU and load
from `/proc` and `/sys`, through readers spread across `RamGovernorDeps`, `ImpBoundaries`,
`ResourceSamplerDeps`, `HostInfoSources` and impd's own deps. This part gathers them into one
`HostResources` interface, with a Linux and a macOS implementation. Every reader takes a `VmHandle`
in place of a pid and an API socket. The governor's logic stays the same; only where its numbers
come from changes.

## Shape

```mermaid
flowchart LR
  gov[RAM governor] --> hr[HostResources]
  sampler[resource sampler] --> hr
  idle[idle loop] --> hr
  sleep[sleep] --> hr
  info[host info] --> hr
  hr --> linux["Linux: /proc, /sys, KSM"]
  hr --> darwin["macOS: imp-vz /stats, sysctl"]
```

## Contracts

```ts
const ram = await resources.readVmRam(vm.handle);
// → { ramMib: 812, hugetlbMib: 0 }
resources.limits;
// → { cgroups: <a CpuCgroups with isEnforced false>, memoryLimit: NO_MEMORY_LIMIT }   on macOS
```

```ts
// vm/host. Adapters: createLinuxHostResources, createDarwinHostResources, and a stub in test-utils.
interface HostResources {
  readonly readVmRam: (handle: VmHandle) => Promise<VmRam | null>;
  readonly readResidentRam: (handle: VmHandle) => Promise<VmRam | null>; // a cheap upper bound
  readonly readUnsharedRamMib: (handle: VmHandle) => Promise<number | null>;
  readonly readCpuTicks: (handle: VmHandle) => Promise<number | null>; // 100 per second
  readonly readThreadIds: (handle: VmHandle) => Promise<readonly number[]>; // [] on macOS
  readonly readHeadroomMib: (handles: readonly VmHandle[]) => Promise<number>;
  readonly readHostLoad: () => HostLoad | null; // null on macOS
  readonly readHugePool: () => HugePagePool | null; // null on macOS
  readonly readHugetlbMib: (handle: VmHandle) => Promise<number>; // 0 on macOS
  readonly readKsmProfitMib: (handle: VmHandle) => Promise<number>; // 0 on macOS
  readonly readKsmHostStats: () => KsmHostStats | null; // null on macOS
  readonly readCpuInfo: () => string; // the text read-host-info parses, as now
  readonly readKernel: () => string;
  readonly hostCpus: number;
  readonly limits: { readonly cgroups: CpuCgroups; readonly memoryLimit: MemoryLimit };
}
```

`VmRam`, `HugePagePool`, `HostLoad`, `KsmHostStats`, `CpuCgroups` and `MemoryLimit` keep their
shapes.

### Where each reader goes

| Reader today                                                               | `HostResources` member                               |
| -------------------------------------------------------------------------- | ---------------------------------------------------- |
| `RamGovernorDeps.readVmRam`, `readResidentRam`, `readHugetlbMib`           | the members of the same names                        |
| `RamGovernorDeps.readHeadroomMib`, `readHugePool`                          | `readHeadroomMib`, `readHugePool`                    |
| `RamGovernorDeps.readLockedMib`                                            | stays with boot templates: it isn't a host reading   |
| `ImpBoundaries.readRamMib`, `readRssMib`, `readUnsharedRamMib`             | `readVmRam`, `readResidentRam`, `readUnsharedRamMib` |
| `ImpBoundaries.readThreadIds`, `readHostLoad`                              | the members of the same names                        |
| `ResourceSamplerDeps.readCpuTicks`, `readThreadIds`, idle's `readCpuTicks` | `readCpuTicks`, `readThreadIds`                      |
| impd's `readKsmProfitMib`, `readKsmHostStats`                              | the members of the same names                        |
| `HostInfoSources.readCpuInfo`, `readKernel`, `readHugePagePool`            | `readCpuInfo`, `readKernel`, `readHugePool`          |
| the test daemon's `readRamMib` override                                    | the test-utils stub's `readVmRam`                    |

- The `ImpBoundaries` readers are synchronous today, and sleep calls them inline. They become
  asynchronous, and sleep awaits them, because the macOS readers ask the helper over a socket.
- `ImpBoundaries` keeps its other test fields, such as `now`, `sleep` and `growFilesystem`. The
  composition root fills each missing reader from the platform's implementation.

## Constraints

- On macOS, `readVmRam` returns the `phys_footprint` of the process that holds the guest's memory,
  in MiB, as `ramMib`, and `hugetlbMib` is 0. `readResidentRam` and `readUnsharedRamMib` return the
  same figure.
- On macOS, `readHeadroomMib` reads the host's free and inactive pages through `sysctl`, with no
  native calls in impd.
- On macOS, admission reserves an imp's full `memoryMib` for a boot and a wake. macOS has no memory
  cgroup to cap a guest at what admission charged.
- On macOS, the governor counts a live helper that doesn't answer within 1 s at its full
  `memoryMib`. The sampler skips that interval, and the idle check counts the imp as active.
- On macOS, `limits.cgroups.isEnforced` and `isMemoryEnforced` are false, and every member that
  would write a limit does nothing. impd keeps `--cpu-limit` and `--cpu-weight`, reports
  `cpu.limitsEnforced: false`, and logs `CPU limits are kept, not applied` once at start.
- On macOS, `formatHostStall` prints nothing when `readHostLoad` returns `null`.
- The governor never branches on the platform. A reader whose figure doesn't exist on a platform
  returns `0`, `[]` or `null`, as its sketch comment shows, and that answer means "none". A reader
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

- **Which process holds the guest's RAM and runs its vCPUs, and does `phys_footprint` track it?**
  Virtualization.framework runs a separate `com.apple.Virtualization.VirtualMachine` process. The
  Check 5 of the [spike](./vz-runner.md#the-spike) settles which pid's footprint and CPU time track
  the guest, whether the footprint falls when the balloon reclaims memory, and whether a page the
  host also touched counts twice. Until then, no macOS reader is built.
