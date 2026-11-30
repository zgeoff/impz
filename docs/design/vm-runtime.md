# VM runtime

- **Status:** draft

Code outside `vm/` starts, wakes, sleeps and stops VMs through one `VmRuntime`, and holds a
`VmHandle` in place of a pid or a Firecracker path. The runtime holds the logic that every
hypervisor shares, written once: the restore path, the fallback to a fresh boot when a wake can't
use its memory, and adopting running VMs after an impd restart. Each hypervisor is a `VmBackend`
adapter: Firecracker on Linux, and `vz` on macOS. A feature that only some hypervisors have, such as
memory hotplug, is a field that is `null` where it's missing.

## Shape

```mermaid
flowchart LR
  ops[imp operations] --> rt[VmRuntime]
  rt --> mem[memory artifacts]
  rt --> net[GuestNetwork lease]
  rt --> be{VmBackend}
  be --> fc[firecracker: jailer, uffd, cgroups]
  be --> vz[vz: one imp-vz helper per VM]
```

## Contracts

```ts
const outcome = await vms.wakeVm({
  memory: await artifacts.readTagged({ scope: { imp: imp.id }, name: 'sleep' }), // Artifact | undefined
  spec: buildVmSpec(imp),
  lease, // SlotLease, from GuestNetwork
  onUnusableMemory: 'boot', // or 'fail'
});
// → { kind: 'restored', vm: { handle: { vmm: 'firecracker', vmId: 'v_9f2…' }, … } }
//   or { kind: 'booted', vm, fallback: { reason: { code: 'incompatible', part: 'vmmVersion',
//        was: 'v1.16.0', now: 'v1.17.0' }, lost: 'processes', isMemoryKept: true } }
```

```ts
// vm/runtime. The only VM surface outside vm/.
interface VmRuntime {
  readonly traits: VmmTraits;
  readonly bootVm: (spec: VmSpec, lease: SlotLease) => Promise<RunningVm>;
  readonly wakeVm: (request: WakeRequest) => Promise<WakeOutcome>;
  readonly sleepVm: (handle: VmHandle, impId: string) => Promise<Artifact>; // a new sleep artifact
  readonly stopVm: (handle: VmHandle, options: { readonly isGraceful: boolean }) => Promise<void>; // whole group
  readonly findVms: () => Promise<readonly FoundVm[]>; // every group this impd launched, by run directory
  readonly probeVm: (handle: VmHandle) => Promise<boolean>; // checks the pid's start time
  readonly dialAgent: (handle: VmHandle) => AgentDial;
  readonly reidentifyGuest: (
    handle: VmHandle,
    identity: GuestIdentity,
  ) => Promise<{ readonly bootId: string }>;
  readonly hotplug: MemoryHotplug | null; // vz: null
  readonly templates: BootTemplates | null; // vz: null
  readonly forks: MemoryForks | null; // a memory artifact from a VM that keeps running; vz: null until the spike passes
}

interface VmHandle {
  readonly vmm: Vmm; // 'firecracker' | 'vz'
  readonly vmId: string; // minted before launch, never reused; callers compare it and read nothing else
}

// What the guest is. A backend maps pages to huge pages or ignores them, maps limits to cgroups
// or reports them kept and not enforced, and adds its jail on its own.
interface VmSpec {
  readonly arch: 'x86_64' | 'arm64';
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly maxMemoryMib: number; // equals memoryMib where hotplug is null
  readonly disk: { readonly path: string; readonly bytes: number };
  readonly system: { readonly kernel: string; readonly drive: string };
  readonly pages: 'host' | 'huge';
  readonly limits: { readonly cpuPercent: number | null; readonly cpuWeight: number | null };
  readonly guest: GuestIdentity;
}

interface GuestIdentity {
  readonly impId: string;
  readonly hostname: string;
  readonly machineId: string;
  readonly isHostKeyReset: boolean; // new SSH host keys, then an sshd restart
}

interface WakeRequest {
  readonly memory: Artifact | undefined; // undefined boots fresh with code 'none'
  readonly spec: VmSpec;
  readonly lease: SlotLease;
  readonly onUnusableMemory: 'boot' | 'fail';
}

type WakeOutcome =
  | { readonly kind: 'restored'; readonly vm: RunningVm }
  | { readonly kind: 'booted'; readonly vm: RunningVm; readonly fallback: Fallback };

interface Fallback {
  readonly reason: UnusableMemory;
  readonly lost: 'processes'; // the disk is never lost
  readonly atMs: number;
  readonly isMemoryKept: boolean; // true only when resume never started
}

type UnusableMemory =
  | { readonly code: 'none' } // there was no memory artifact
  | {
      readonly code: 'incompatible';
      readonly part: keyof MemoryIdentity;
      readonly was: string;
      readonly now: string;
    }
  | { readonly code: 'no-room'; readonly detail: string } // admission refused the restore's RAM
  | { readonly code: 'load-failed'; readonly detail: string; readonly isOomKill: boolean }
  | { readonly code: 'wrong-guest'; readonly detail: string }; // another agent, or the old boot ID, answered

// With onUnusableMemory: 'fail', wakeVm throws UnusableMemoryError carrying the same Fallback.
```

```ts
// vm/runtime. The steps the lifecycle operations run. Each takes and returns JSON, and its
// comment gives its restart rule in @impz/durable's terms. Only the lifecycle operations call
// them; an import zone keeps every other caller out.
interface VmSteps {
  readonly launch: (plan: LaunchPlan) => Promise<void>; // plan carries the vmId; unknown, then inspect
  readonly inspect: (handle: VmHandle) => Promise<VmPhase>; // a pure read
  readonly configureBoot: (handle: VmHandle, spec: VmSpec) => Promise<void>; // rerun
  readonly loadMemory: (handle: VmHandle, memory: string) => Promise<void>; // unknown, then inspect
  readonly resume: (handle: VmHandle) => Promise<void>; // rerun; a no-op when running
  readonly waitForGuest: (handle: VmHandle, expect: GuestExpectation) => Promise<RunningVm>; // rerun
  readonly claimGuest: (handle: VmHandle, claim: GuestClaim) => Promise<RunningVm>; // rerun by claimId
  readonly pause: (handle: VmHandle) => Promise<void>; // rerun
  readonly writeMemory: (handle: VmHandle, impId: string) => Promise<string>; // fail; undo drops the artifact
  readonly stop: (handle: VmHandle, options: { readonly isGraceful: boolean }) => Promise<void>; // rerun
}

type VmPhase = 'gone' | 'launched' | 'loaded' | 'running' | 'paused' | 'unresponsive';
```

```ts
// vm/backends. What one hypervisor does. Jail, uffd, cgroups and Firecracker's state names stay
// inside backends/firecracker; the imp-vz protocol stays inside backends/vz.
interface VmBackend {
  readonly traits: VmmTraits;
  readonly readHostIdentity: () => MemoryIdentity; // the host half
  readonly findIncompatibility: (
    memory: MemoryIdentity,
    host: MemoryIdentity,
  ) => UnusableMemory | null;
  readonly buildBootArgs: (spec: VmSpec, link: GuestLink) => string;
  readonly launch: (plan: LaunchPlan) => Promise<ProcessGroup>; // writes the group record before it spawns
  readonly configureBoot: (group: ProcessGroup, spec: VmSpec) => Promise<void>;
  readonly loadMemory: (
    group: ProcessGroup,
    files: MemoryFiles,
    attachment: NetAttachment,
  ) => Promise<void>;
  readonly resume: (group: ProcessGroup) => Promise<void>; // firecracker seals the jail first
  readonly pause: (group: ProcessGroup) => Promise<void>;
  readonly writeMemory: (
    group: ProcessGroup,
    files: MemoryFiles,
    mode: 'full' | 'diff',
  ) => Promise<void>;
  readonly stop: (
    group: ProcessGroup,
    options: { readonly isGraceful: boolean },
  ) => Promise<boolean>; // false: survived
  readonly readPhase: (group: ProcessGroup) => Promise<VmPhase>;
  readonly listGroups: () => readonly ProcessGroup[]; // owner proved
  readonly dialAgent: (group: ProcessGroup) => AgentDial;
  readonly hotplug: ((group: ProcessGroup, mib: number) => Promise<void>) | null;
}

interface VmmTraits {
  readonly vmm: Vmm;
  readonly hasDiffMemory: boolean;
  readonly hasHugePages: boolean;
  readonly hasJail: boolean;
  readonly isRestoreStrict: boolean; // vz: an incompatible config fails the restore outright
}

// The backend's record of a VM's processes, in run/<vmId>/. Never leaves vm/.
// firecracker: { vmm: { pid, startTicks }, jailer, pageHandler, apiSocket }; vz: { helper, controlSocket }
type ProcessGroup = JsonValue & { readonly vmId: string };

// What a restore must match, stored as the memory artifact's meta. A memory file written before
// this change reads as vmm 'firecracker', arch 'x86_64' and cpuTemplate 'none'.
interface MemoryIdentity {
  readonly vmm: Vmm;
  readonly arch: 'x86_64' | 'arm64';
  readonly vmmVersion: string; // was firecrackerVersion
  readonly formatVersion: string; // Firecracker snapshot version; vz: the save file's version
  readonly hostBuild: string; // the Linux release, or the macOS build
  readonly cpuTemplate: string; // a Firecracker CPU template or custom template hash; vz: 'host'
  readonly cpu: { readonly model: string; readonly flags: string };
  readonly guestKernel: string;
  readonly systemDrive: string;
  readonly agentVersion: string;
  readonly pages: 'host' | 'huge' | 'transparent';
}
```

The agent protocol gains one request,
`Reidentify { claimId, hostname, machineId, isHostKeyReset, seed }`. The agent answers a repeated
`claimId` with its first answer. It reseeds the entropy pool from `seed`, and answers with a new
boot ID, which it reports from then on, because the kernel's `boot_id` can't change in a running
guest.

## Constraints

### One restore path

- A wake, a boot template restore, a pool claim and a fork restore all run the same steps: `launch`,
  `loadMemory`, `resume`, `waitForGuest`, then `claimGuest` when the restore takes a new identity.
- `bootVm`, `wakeVm` and `sleepVm` are built from `VmSteps` in their fixed order. No other code
  calls the backend.
- A restore that takes a new identity gets a lease in `claiming`, which admits only the agent's
  vsock. `claimGuest` reidentifies the guest, checks that the boot ID changed, and then opens the
  lease. Broker credentials in the guest's memory name the source lease, so they fail.
- `stopVm` stops the whole process group: VMM, jailer and page handler on Firecracker, the helper on
  vz. It throws only when a process survives SIGKILL.

### Wake fallback

- `wakeVm` with `onUnusableMemory: 'boot'` boots fresh from disk for every `UnusableMemory` code and
  returns `booted` with the `Fallback`. With `'fail'`, it throws `UnusableMemoryError` and boots
  nothing.
- Memory is kept when the failure came before `resume` started, as the step table records. Once
  `resume` has started, the guest may have written its disk, so the memory is spent, even when the
  VM is `gone` by the time impd looks.
- A VM that won't stop is never a fallback. Its error goes to the caller, and the imp goes to
  `error`, because the group may still hold the disk.
- impd writes the `Fallback` into the `woke` event and the imp's status, and `explain` shows it.
- `wakeVm` never boots fresh in any other case.
- When a wake's saved kernel and system drive are still on disk, the wake uses them by path, and
  `findIncompatibility` skips `guestKernel` and `systemDrive`, as a Linux wake does today.

### Memory

- `sleepVm` writes a new sleep artifact through the [artifact service](./artifacts.md) and moves the
  imp's `sleep` tag to it.
- Firecracker maps the memory file private, so a running guest never writes to it.

### Handles and adopt

- The imps table gains `vm_id`, and `update-imp-state` compares `{ state, vmId }` where it compares
  `{ state, pid }` today.
- The lifecycle operation mints the `vmId` in a step before `launch`, so the step table names it
  even when impd dies during `launch`.
- The backend writes the group record into `run/<vmId>/` before it spawns a process. `findVms` lists
  run directories, so it finds a VM whose imp row never committed.
- After an impd restart, an operation cut during `launch` or `loadMemory` resolves through
  `inspect`: `gone` reruns the step, `launched` reruns `loadMemory`, and `loaded` goes on to
  `resume`.
- The startup reconcile stops every group whose `vmId` no imp row and no running operation holds.
- A VM that an older impd started has a pid file and no record. The first start of the new impd
  mints a `vmId` for it, writes its record and adopts it.

### Outside `vm/`

- No code outside `vm/` holds a pid, an API socket, a vsock path or a jail path. `ImpPaths` keeps
  the disk and snapshot paths, and the rest move inside `vm/`.
- The broker's guest trust keys a boot on `vmId`, in place of the UUID it mints for each pid.
- Code outside `vm/` logs the `vmId`; only `vm/` logs pids.
- The RAM governor, the sampler and the idle loop read through `HostResources`, as
  [macOS: host resources](./macos/host-resources.md) defines, which takes a `VmHandle`.
- The move status schema keeps sending `firecrackerVersion` until the next major version, and
  `OutdatedPart`'s `'firecracker'` value stands for `vmmVersion`.

## Parts

Each part lands with no change in behaviour on Firecracker, unless the part says otherwise.

1. **Handles.** `VmHandle`, `vm_id`, the group record, `findVms`, `probeVm` and `dialAgent`, over
   today's Firecracker code moved into `backends/firecracker`. `bootVm`, `wakeVm` and `sleepVm` take
   today's inputs, and the slot in place of a lease.
2. **Host readings.** `HostResources` over the Linux readers.
3. **Durable lifecycle.** Boot, wake and sleep become durable operations over `VmSteps`, with the
   fallback rules above and adopt through the step table. This part changes behaviour: it adds the
   `Fallback` and the kept-memory rule.
4. **Memory as artifacts.** Once the artifact service exists, `sleepVm` returns an artifact, and
   `MemoryIdentity` replaces today's snapshot metadata.
5. **New identities.** Once the guest network exists, `wakeVm` takes a lease, and `claimGuest` and
   `Reidentify` land with forks and pools.

## Decisions

- **A runtime over adapters, not one runner per hypervisor.** The fallback, adopt and the durable
  steps are written once, and a third hypervisor is one folder.
- **A missing feature is a `null` field.** A caller must check for `null` before it calls hotplug,
  templates or forks.
- **Memory snapshots are artifacts.** The [artifact service](./artifacts.md) owns their rows,
  references and removal.
- **No run record.** The durable operation's step table says which step ran, and `inspect` says
  where the VM is.
- **Arbitrary memory forks ship only after the settling test passes:** restore a fork's memory into
  a new slot, run `claimGuest`, check that a TCP listener in the guest accepts a new connection, and
  check that a connection open across the fork fails at once instead of hanging.

## Builder decides

- The names and layout inside `vm/runtime`, `vm/backends/firecracker` and `vm/backends/vz`, and
  their place in the `daemon-vm-folder-*` order: backends below runtime. Today's `vm/vmm` becomes
  `backends/firecracker`. `memory`, `sleep`, `templates`, `watchdog`, `agent-client` and
  `guest-channels` stay, and call the runtime or the backend's facets.
- How `VmSpec` is built from an imp row.
- Whether `@impz/testing` keeps its pid-based stand-ins behind its current API, or takes a major
  version.

## Out of scope

- The `vz` backend itself: [macOS: the vz runner](./macos/vz-runner.md).
- Pools of ready VMs. A pool takes a boot template or a fork, restores it into a `claiming` lease,
  and hands it over with `claimGuest`. It needs no new backend call.

## Code placement

```text
packages/daemon/src/vm/
  runtime/     VmRuntime, VmSteps, wake fallback, adopt
  backends/    VmBackend; firecracker/ (jailer, uffd, cgroups, client) and vz/ (helper client)
  host/        HostResources: Linux and macOS readers
```

## Chaos and explain

- The step-boundary chaos suites from the durable operations design cover every `VmSteps` call,
  before and after its commit. After each restart, every imp has exactly one process group or none,
  and no memory artifact that a guest resumed from is marked kept.
- A chaos case kills impd after `launch` spawns and before the imp row commits. After the restart,
  `findVms` finds the group, and the reconcile stops it.
- `explain` shows the last boot's cause and, for a fallback, its `UnusableMemory` code and what was
  lost.

## Open questions

- **Does a Firecracker CPU template change a restore's speed on geoffcloud?** A bench run with and
  without the template settles it. Until then, `cpuTemplate` is recorded and compared, and the
  default stays `none`.
