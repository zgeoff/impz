# VM runtime

- **Status:** draft

Code outside `vm/` starts, wakes, sleeps and stops VMs through one `VmRuntime`, and holds a
`VmHandle` in place of a pid or a Firecracker path. The runtime owns the one restore path, the wake
fallback and adopt, written once over any hypervisor. Each hypervisor is a `VmBackend` adapter:
Firecracker on Linux, and `vz` on macOS. A feature that only one hypervisor has is a facet that is
`null` on the other.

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
  memory: await artifacts.readTagged({ scope: imp.id, name: 'sleep' }), // Artifact | undefined
  spec: buildVmSpec(imp),
  lease, // SlotLease, from GuestNetwork
  onUnusableMemory: 'boot', // or 'fail'
});
// → { kind: 'restored', vm: { handle: { vmm: 'firecracker', vmId: 'v_9f2…' }, vmmVersion: 'v1.17.0', … } }
//   or { kind: 'booted', vm, fallback: { reason: { code: 'incompatible', part: 'vmmVersion',
//        was: 'v1.16.0', now: 'v1.17.0' }, lost: 'processes', isMemoryKept: true } }
```

```ts
// vm/runtime. The only VM surface outside vm/.
interface VmRuntime {
  readonly traits: VmmTraits;
  readonly steps: VmSteps; // every lifecycle call below is these steps in a fixed order
  readonly bootVm: (spec: VmSpec, lease: SlotLease) => Promise<RunningVm>;
  readonly wakeVm: (request: WakeRequest) => Promise<WakeOutcome>;
  readonly sleepVm: (handle: VmHandle, imp: string) => Promise<Artifact>; // a memory artifact
  readonly stopVm: (handle: VmHandle, options: { readonly isGraceful: boolean }) => Promise<void>; // whole group
  readonly findVms: (impId: string) => Promise<readonly FoundVm[]>; // owner proved inside vm/
  readonly probeVm: (handle: VmHandle) => boolean; // pid reuse checked inside
  readonly dialAgent: (handle: VmHandle) => AgentDial;
  readonly reidentifyGuest: (
    handle: VmHandle,
    identity: GuestIdentity,
  ) => Promise<{ bootId: string }>;
  readonly hotplug: MemoryHotplug | null; // vz: null
  readonly templates: BootTemplates | null; // vz: null
  readonly forks: MemoryForks | null; // a memory artifact from a VM that keeps running
}

interface VmHandle {
  readonly vmm: Vmm; // 'firecracker' | 'vz'
  readonly vmId: string; // minted per launch, never reused; callers compare it and read nothing else
}

// What the guest is. A backend maps pages to huge pages or ignores them, maps limits to cgroups
// or reports them kept and not enforced, and adds its jail on its own.
interface VmSpec {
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
  readonly memory: Artifact | undefined; // a memory artifact; undefined boots fresh with code 'none'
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
  readonly isMemoryKept: boolean; // true only when the guest never ran from it
}

type UnusableMemory =
  | { readonly code: 'none' }
  | {
      readonly code: 'incompatible';
      readonly part: keyof MemoryIdentity;
      readonly was: string;
      readonly now: string;
    }
  | { readonly code: 'no-room'; readonly detail: string } // admission refused the restore's RAM
  | { readonly code: 'load-failed'; readonly detail: string; readonly isOomKill: boolean }
  | { readonly code: 'wrong-guest'; readonly detail: string }; // another agent answered

// With onUnusableMemory: 'fail', wakeVm throws UnusableMemoryError carrying the same Fallback.
```

```ts
// vm/runtime. The steps a durable operation runs. Each takes and returns JSON.
interface VmSteps {
  readonly launch: (plan: LaunchPlan) => Promise<VmHandle>; // onRestart: unknown, then inspect
  readonly inspect: (handle: VmHandle) => Promise<VmPhase>; // a pure read
  readonly configureBoot: (handle: VmHandle, spec: VmSpec) => Promise<void>; // rerun
  readonly loadMemory: (handle: VmHandle, memory: string) => Promise<void>; // unknown, then inspect
  readonly resume: (handle: VmHandle) => Promise<void>; // rerun; a no-op when running
  readonly waitForGuest: (handle: VmHandle, expect: GuestExpectation) => Promise<RunningVm>; // rerun
  readonly claimGuest: (handle: VmHandle, claim: GuestClaim) => Promise<RunningVm>; // rerun by claimId
  readonly pause: (handle: VmHandle) => Promise<void>; // rerun
  readonly writeMemory: (handle: VmHandle, imp: string) => Promise<string>; // fail; undo drops the artifact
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
  readonly launch: (plan: LaunchPlan, vmId: string) => Promise<ProcessGroup>;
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
  readonly readRam: (group: ProcessGroup) => Promise<VmRam | null>; // HostResources reads through this
  readonly hotplug: ((group: ProcessGroup, mib: number) => Promise<void>) | null;
}

interface VmmTraits {
  readonly vmm: Vmm;
  readonly hasDiffMemory: boolean;
  readonly hasHugePages: boolean;
  readonly hasJail: boolean;
  readonly isRestoreStrict: boolean; // vz: an incompatible config fails the restore outright
}

// The backend's record of a VM's processes, in the VM's run directory. Never leaves vm/.
// firecracker: { vmm: { pid, startTicks }, jailer, pageHandler, apiSocket }; vz: { helper, controlSocket }
type ProcessGroup = JsonValue & { readonly vmId: string };

// What a restore must match, stored with each memory artifact. A memory file written before this
// change reads as vmm 'firecracker' and cpuTemplate 'none'.
interface MemoryIdentity {
  readonly vmm: Vmm;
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
`claimId` with its first answer. It reseeds the entropy pool from `seed`, and reports a new boot ID
from then on, because the kernel's `boot_id` can't change in a running guest.

## Constraints

### One restore path

- A wake, a boot template restore, a pool claim and a fork restore all run the same steps: `launch`,
  `loadMemory`, `resume`, `waitForGuest`, then `claimGuest` when the restore takes a new identity.
- `bootVm`, `wakeVm` and `sleepVm` are built from `VmSteps` in their fixed order. No other code
  calls the backend.
- `stopVm` stops the whole process group: VMM, jailer and page handler on Firecracker, the helper on
  vz. It throws only when a process survives SIGKILL.

### Wake fallback

- `wakeVm` with `onUnusableMemory: 'boot'` boots fresh from disk for every `UnusableMemory` code and
  returns `booted` with the `Fallback`. With `'fail'`, it throws `UnusableMemoryError` and boots
  nothing.
- A memory artifact that reached `loadMemory` and then failed is spent, because the guest may have
  written its disk. One that failed the identity check or admission is kept.
- `isMemoryKept` is true only when `inspect` reports `launched` or `gone` after the failure. A
  failed `resume` never marks memory as kept.
- A VM that won't stop is never a fallback: its error goes to the caller, and the imp goes to
  `error`, because the group may still hold the disk.
- impd writes the `Fallback` into the `woke` event and the imp's status, and `explain` shows it.
- `wakeVm` never boots fresh in any other case.

### Memory

- `sleepVm` writes a new memory artifact through the artifact service, and never rewrites the files
  of one that exists. A diff sleep first clones the previous memory file into the new artifact, then
  writes the dirty pages over it.
- A wake holds its memory artifact with an `imp:` reference until the next sleep writes a new one.
  The previous artifact is then released, and retention removes it.
- Firecracker maps the memory file private, so a running guest never writes to it.

### Adopt

- After an impd restart, an operation cut during `launch` or `loadMemory` resolves through
  `inspect`: `gone` reruns the step, `launched` reruns `loadMemory`, and `loaded` goes on to
  `resume`. The durable step table records which step ran, so the runtime keeps no run log of its
  own.
- The startup `reconcile` step calls `findVms` for each imp and stops every group that no imp owns.

### Outside `vm/`

- No code outside `vm/` holds a pid, an API socket, a vsock path or a jail path. The broker's guest
  trust keys a boot on `vmId`.
- The RAM governor, the sampler and the idle loop read through `HostResources`, which takes a
  `VmHandle`.

## Decisions

- **A runtime over adapters, not one runner per hypervisor.** The fallback, adopt and the durable
  steps are written once, and a third hypervisor is one folder.
- **A missing feature is a `null` facet.** A missing feature is a type error at the call site.
- **Memory snapshots are artifacts.** The [artifact substrate](./artifacts.md) owns their rows,
  references and removal; the runtime reads and writes them through the artifact service.
- **No run record.** The durable operation's step table says which step ran, and `inspect` says
  where the VM is.
- **Arbitrary memory forks ship only after the settling test passes:** restore a fork's memory into
  a new slot, run `claimGuest`, and check that a TCP listener in the guest still accepts
  connections.

## Builder decides

- The names and layout inside `vm/runtime`, `vm/backends/firecracker` and `vm/backends/vz`, and
  their place in the `daemon-vm-folder-*` order: backends below runtime.
- How `VmSpec` is built from an imp row.
- The order of the PRs. The handle and `MemoryIdentity` defaults can land first, with no change in
  behaviour.

## Out of scope

- The `vz` backend itself: [macOS: the vz runner](./macos/vz-runner.md).
- Pools of ready VMs. A pool takes a boot template or a fork, restores it into an unowned lease, and
  hands it over with `claimGuest`. It needs no new backend call.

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
  and no memory artifact that a guest ran from is marked kept.
- `explain` shows the last boot's cause and, for a fallback, its `UnusableMemory` code and what was
  lost.

## Open questions

- **Does a Firecracker CPU template change a restore's speed on geoffcloud?** A bench run with and
  without the template settles it. Until then, `cpuTemplate` is recorded and compared, and the
  default stays `none`.
