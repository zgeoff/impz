# macOS: host resources

- **Status:** draft

The RAM governor, the resource sampler, the idle loop, sleep and host info read RAM, CPU and load
through one `HostResources` interface, with a Linux and a macOS implementation. Every reader of one
VM takes a `VmHandle` in place of a pid and an API socket. A reading that only Linux has, such as
KSM or huge pages, is a field that is `null` on macOS, and a figure inside a shared shape, such as
`VmRam.hugetlbMib`, is 0. The governor keeps its logic. On macOS it also follows the rules under
[Constraints](#constraints), in place of the memory cgroup that macOS lacks.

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
resources.ksm;
// → null on macOS
```

```ts
// vm/host. Adapters: createLinuxHostResources, createDarwinHostResources, and a stub in test-utils.
interface HostResources {
  readonly readVmRam: (handle: VmHandle) => Promise<VmRam | null>; // null: the VM gave no answer
  readonly readResidentRam: (handle: VmHandle) => Promise<VmRam | null>; // a cheap upper bound
  readonly readUnsharedRamMib: (handle: VmHandle) => Promise<number | null>;
  readonly readCpuTicks: (handle: VmHandle) => Promise<number | null>; // 100 per second
  readonly readHeadroomMib: (handles: readonly VmHandle[]) => Promise<number>;
  readonly readCpuInfo: () => string; // the text read-host-info parses, as now
  readonly readKernel: () => string;
  readonly hostCpus: number;
  readonly cgroups: CpuCgroups | null; // macOS: null
  readonly memoryLimit: MemoryLimit | null; // macOS: null
  readonly hostLoad: { readonly read: () => HostLoad } | null; // macOS: null
  readonly threads: {
    readonly readThreadIds: (handle: VmHandle) => Promise<readonly number[]>;
  } | null; // macOS: null
  readonly hugePages: HugePageReaders | null; // macOS: null
  readonly ksm: KsmReaders | null; // macOS: null
}

interface HugePageReaders {
  readonly readPool: () => HugePagePool | null;
  readonly readHugetlbMib: (handle: VmHandle) => Promise<number>;
}

interface KsmReaders {
  readonly readProfitMib: (handle: VmHandle) => Promise<number>;
  readonly readHostStats: () => KsmHostStats | null;
  readonly checkGuestMerge: (handle: VmHandle) => Promise<GuestMerge>;
}
```

`VmRam`, `HugePagePool`, `HostLoad`, `KsmHostStats`, `CpuCgroups` and `MemoryLimit` keep their
shapes.

## Constraints

- On macOS, `readVmRam` returns the `phys_footprint` of the process that holds the guest's memory,
  in MiB, as `ramMib`, and `hugetlbMib` is 0. `readResidentRam` and `readUnsharedRamMib` return the
  same figure, so a governor check that compares them finds no difference and does nothing.
- On macOS, `readHeadroomMib` reads the host's free and inactive pages through `sysctl`, with no
  native calls in impd.
- On macOS, admission reserves an imp's full `memoryMib` for a boot and a wake. macOS has no memory
  cgroup to cap a guest at what admission charged.
- On macOS, the governor counts a live helper that doesn't answer within 1 s at its full
  `memoryMib`. The sampler skips that interval, and the idle check counts the imp as active.
- On macOS, `cgroups` and `memoryLimit` are `null`, so impd applies no limit. It keeps `--cpu-limit`
  and `--cpu-weight` in its settings, reports `cpu.limitsEnforced: false`, and logs
  `CPU limits are kept, not applied` once at start.
- Code that reads `hostLoad`, `threads`, `hugePages`, `ksm`, `cgroups` or `memoryLimit` checks for
  `null` first, and skips that reading or limit when it is `null`.
- The `ImpBoundaries` readers are synchronous today, and sleep calls them inline. They become
  asynchronous, and sleep awaits them, because the macOS readers ask the helper over a socket.
- `RamGovernorDeps.readLockedMib` stays with boot templates: it isn't a host reading.

## Decisions

- **The helper reports the guest's memory and CPU time.** impd then needs no native calls, and Bun's
  FFI stays out of the daemon.

## Builder decides

- Where the Linux readers move. They may stay in their files behind the new factory.
- How the composition root picks the implementation for the platform, and how `ImpBoundaries` test
  fields are filled from it.

## Out of scope

- KSM, huge pages and memory cgroups on macOS. macOS has none of them.

## Open questions

- **Which process holds the guest's RAM and runs its vCPUs, and does `phys_footprint` track it?**
  Virtualization.framework runs a separate `com.apple.Virtualization.VirtualMachine` process. Check
  5 of the [spike](./vz-runner.md#the-spike) settles which process's footprint and CPU time track
  the guest, and whether the footprint falls when the balloon reclaims memory. Until then, no macOS
  reader is built.
